import { z } from 'zod';

export const BaselineKindSchema = z.enum(['abi-so', 'python-callable', 'recorded']);
export type BaselineKind = z.infer<typeof BaselineKindSchema>;

const BaselineProvenanceSchema = z.object({
  source: z.string().min(1).optional(),
  version: z.string().min(1).optional(),
  url: z.string().min(1).optional(),
  notes: z.string().optional(),
});

export type BaselineProvenance = z.infer<typeof BaselineProvenanceSchema>;

/**
 * User-supplied competitor declaration accepted at task creation (or by baseline-store staging).
 * Local artifacts are copied into an immutable revision snapshot outside the frozen spec.
 */
export const BaselineDeclarationSchema = z.object({
  baselineId: z.string().min(1).optional(),
  label: z.string().min(1),
  kind: BaselineKindSchema,
  /** Local file or directory on the daemon host for runnable baselines. */
  artifactPath: z.string().min(1).optional(),
  /** Module import path for `python-callable` (relative to an uploaded source root or preinstalled). */
  module: z.string().min(1).optional(),
  /** Callable name inside the module; defaults to `run`. */
  callable: z.string().min(1).optional(),
  /** Entry point for `abi-so` (defaults to launch_op) or python (module:callable). */
  entryPoint: z.string().min(1).optional(),
  abiVersion: z.number().int().min(1).max(2).optional(),
  /** Recorded latency for `recorded` baselines (microseconds). */
  latencyUs: z.number().positive().optional(),
  runtimeProfileId: z.string().min(1).optional(),
  provenance: BaselineProvenanceSchema.optional(),
});

export type BaselineDeclaration = z.infer<typeof BaselineDeclarationSchema>;

export const BaselineRunStatusSchema = z.enum(['measured', 'recorded', 'error']);
export type BaselineRunStatus = z.infer<typeof BaselineRunStatusSchema>;

export const BaselineAccuracyStatusSchema = z.enum(['verified', 'failed', 'unverified']);
export type BaselineAccuracyStatus = z.infer<typeof BaselineAccuracyStatusSchema>;

/**
 * Persisted, immutable competitor snapshot metadata stored under
 * `<taskDir>/baselines/<baselineId>/<revisionId>/baseline.json`.
 */
export const BaselineRevisionSchema = z.object({
  schemaVersion: z.literal('1.0').default('1.0'),
  baselineId: z.string().min(1),
  revisionId: z.string().min(1),
  label: z.string().min(1),
  kind: BaselineKindSchema,
  artifactSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  artifactBytes: z.number().int().nonnegative().optional(),
  /** Relative artifact location inside the revision directory (e.g. `artifact/libmultiops_op.so`, `src`). */
  artifactRelPath: z.string().min(1).optional(),
  adapter: z.enum(['abi-so', 'python-callable']).optional(),
  entryPoint: z.string().min(1).optional(),
  module: z.string().min(1).optional(),
  callable: z.string().min(1).optional(),
  abiVersion: z.number().int().min(1).max(2).optional(),
  runtimeProfileId: z.string().min(1).optional(),
  recordedLatencyUs: z.number().positive().optional(),
  provenance: BaselineProvenanceSchema.optional(),
  createdAt: z.string().datetime(),
});

export type BaselineRevision = z.infer<typeof BaselineRevisionSchema>;

/** Result attached to Stage 2 profile and Stage 3 verification reports. */
export const BaselineBenchmarkResultSchema = z.object({
  baselineId: z.string().min(1),
  revisionId: z.string().min(1),
  label: z.string().min(1),
  kind: BaselineKindSchema,
  status: BaselineRunStatusSchema,
  latencyUs: z.number().positive().optional(),
  samplesUs: z.array(z.number().positive()).default([]),
  candidateLatencyUs: z.number().positive().optional(),
  candidateSamplesUs: z.array(z.number().positive()).optional(),
  /** baselineLatencyUs / candidateLatencyUs (>1 means candidate is faster). */
  speedupVsBaseline: z.number().positive().optional(),
  confirmed: z.boolean().default(false),
  evidenceKind: z.enum(['paired', 'recorded']).default('paired'),
  order: z.array(z.enum(['candidate', 'baseline'])).optional(),
  accuracyStatus: BaselineAccuracyStatusSchema.default('unverified'),
  accuracyNote: z.string().optional(),
  measurementMethod: z.string().optional(),
  runtimeFingerprint: z.string().optional(),
  baselineRuntimeFingerprint: z.string().optional(),
  error: z.string().optional(),
});

export type BaselineBenchmarkResult = z.infer<typeof BaselineBenchmarkResultSchema>;
