import type {
  AccuracyResult,
  BaselineBenchmarkResult,
  BaselineRevision,
  BinaryInspectionResult,
  FidelityRung,
  FinalAcceptanceTriadResult,
  FrozenSpecContract,
  HardwareDiagnosticDetails,
  KernelInvocationAdapter,
  PairedBenchmarkResult,
  ProfilingBottleneckSummary,
  RooflineMetrics,
  SanitizerResult,
  SealedBuildResult,
  SealedRef,
  SimulatorProfileResult,
  VendorBaselineComparison,
  VerificationEvidence,
} from '@multiops/contracts';

export interface InitProjectRequest {
  workDir: string;
  contract: FrozenSpecContract;
  overwrite?: boolean;
  signal?: AbortSignal;
  /** Emit only an ABI/minimal placeholder kernel instead of a full working baseline. */
  skeletonOnly?: boolean;
}

export interface InitProjectResult {
  ok: boolean;
  projectDir: string;
  operatorName: string;
  generatedFiles: string[];
  kernelSourceRelPath: string;
  tilingHeaderRelPath: string;
  cmakeRelPath: string;
  /** Invocation adapter implied by the task's kernel language (`abi-so` or `python-callable`). */
  invocationAdapter?: KernelInvocationAdapter;
  /** Resolved entry point (e.g. `launch_op` or `op_kernel/foo_kernel.py::run`). */
  entryPoint?: string;
  durationMs: number;
  message?: string;
}

export interface BuildRequest {
  workDir: string;
  operatorName?: string;
  clean?: boolean;
  useCcache?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Extra CMake configure flags used by sealed-release builds. */
  cmakeExtraArgs?: string[];
  /** Frozen contract of the task being built (selects language/adapter when present). */
  contract?: FrozenSpecContract;
  /** Language-specific options from TaskConfig.kernelLanguageOptions. */
  languageOptions?: Readonly<Record<string, unknown>>;
  /** Optional runtime profile id selecting a configured Python environment. */
  runtimeProfileId?: string;
}

export interface BuildDiagnostic {
  severity: 'error' | 'warning' | 'note';
  file: string;
  line?: number;
  column?: number;
  code?: string;
  message: string;
}

export interface BuildResult {
  ok: boolean;
  exitCode: number;
  durationMs: number;
  ccacheHitRate?: number;
  artifactPath?: string;
  artifactKind?: 'abi-so' | 'python-source';
  sourceSha256?: string;
  diagnostics: BuildDiagnostic[];
  rawLog: string;
  failureSource?: 'candidate' | 'tool';
  toolFailure?: { phase: 'build' | 'verify' | 'profile'; reason: string };
}

export interface ArtifactIdentity {
  artifactSha256?: string;
  sourceSha256?: string;
  manifestSha256?: string;
  abiVersion?: number;
  /** SHA-256 of the runner-built sanitizer-instrumented shared library. */
  sanitizerArtifactSha256?: string;
}

export interface VerifyRequest {
  workDir: string;
  /** Stable id for budget/outbox ledger accounting (host-generated). */
  operationId?: string;
  /** R2 must execute on exactly the R1 artifact/source/frozen identity. */
  expectedArtifactIdentity?: ArtifactIdentity;
  contract: FrozenSpecContract;
  frozenDirPath?: string;
  timeoutMs?: number;
  runSanitizer?: boolean;
  smokeOnly?: boolean;
  maxRung?: FidelityRung;
  skipSanitizer?: boolean;
  deviceEnv?: Readonly<Record<string, string>>;
  /** Language options from TaskConfig.kernelLanguageOptions. */
  languageOptions?: Readonly<Record<string, unknown>>;
  /** Runtime profile id selecting a configured Python environment. */
  runtimeProfileId?: string;
  signal?: AbortSignal;
}

export interface FinalAcceptanceRequest {
  workDir: string;
  operationId?: string;
  expectedArtifactIdentity?: ArtifactIdentity;
  contract: FrozenSpecContract;
  frozenDirPath?: string;
  determinismRuns?: number;
  timeoutMs?: number;
  deviceEnv?: Readonly<Record<string, string>>;
  languageOptions?: Readonly<Record<string, unknown>>;
  runtimeProfileId?: string;
  signal?: AbortSignal;
}

/** A persisted immutable competitor baseline alongside its local revision directory. */
export interface RuntimeBaselineSpec {
  revision: BaselineRevision;
  /** Absolute local directory of the immutable revision snapshot. */
  revisionDir: string;
}

export interface VerifyResult {
  ok: boolean;
  accuracy: AccuracyResult;
  sanitizer: SanitizerResult;
  achievedRung?: FidelityRung;
  durationMs: number;
  rawLog: string;
  verificationEvidence?: VerificationEvidence;
  /** Set when the run could not produce trustworthy evidence (tool fault, not candidate fault). */
  toolFailure?: { reason: string };
  failureSource?: 'candidate' | 'tool';
  failurePhase?: 'compile' | 'build' | 'verify' | 'profile';
  failureExitCode?: number;
  compileDiagnostics?: BuildDiagnostic[];
}

export interface ProfileRequest {
  workDir: string;
  operationId?: string;
  contract: FrozenSpecContract;
  frozenDirPath?: string;
  baselineLatencyUs?: number;
  firstCandidateLatencyUs?: number;
  pPeakOpsPerSec?: number;
  bPeakBytesPerSec?: number;
  warmupRuns?: number;
  repeatRuns?: number;
  timeoutMs?: number;
  smokeOnly?: boolean;
  maxRung?: FidelityRung;
  skipSanitizer?: boolean;
  deviceEnv?: Readonly<Record<string, string>>;
  languageOptions?: Readonly<Record<string, unknown>>;
  runtimeProfileId?: string;
  /** Competitor baselines to measure on the same device when profiling completes. */
  competitorBaselines?: readonly RuntimeBaselineSpec[];
  /** Run optional one-time golden accuracy validation for runnable baselines. */
  validateBaselineAccuracy?: boolean;
  /** Reuse prior validated accuracy verdicts keyed by revisionId. */
  baselineAccuracyCache?: Readonly<Record<string, { status: 'verified' | 'failed'; note?: string }>>;
  /** Best-effort collect fine-grained `msprof op` hardware diagnostics (default true). */
  collectDetailedHardware?: boolean;
  /** Best-effort compare candidate latency against an official vendor baseline (default true for r2_full). */
  compareVendorBaseline?: boolean;
  /** Opt-in cold-cache device profile (`--warm-up=0 --replay-mode=application`). */
  coldCache?: boolean;
  /** Opt-in `Source` PC hotspot sampling using an isolated debug build. */
  collectSource?: boolean;
  signal?: AbortSignal;
}

export interface ProfileResult {
  ok: boolean;
  profiling: ProfilingBottleneckSummary;
  roofline: RooflineMetrics;
  samplesUs: number[];
  timing?: import('@multiops/contracts').TimingEvidence;
  perCaseLatenciesUs?: Record<string, number>;
  primaryShapeLatencyUs?: number;
  geoMeanLatencyUs?: number;
  achievedRung?: FidelityRung;
  warmupRuns: number;
  repeatRuns: number;
  durationMs: number;
  rawLog: string;
  verificationEvidence?: VerificationEvidence;
  /** Fine-grained hardware diagnostics from `msprof op` when available. */
  hardwareDetails?: HardwareDiagnosticDetails;
  /** Optional official vendor baseline comparison when available. */
  vendorBaseline?: VendorBaselineComparison;
  /** Competitor comparison results measured (or recorded) during profiling. */
  baselineBenchmarks?: BaselineBenchmarkResult[];
  /** Set when profiling tooling failed or produced no usable measurement. */
  toolFailure?: { reason: string };
  failureSource?: 'candidate' | 'tool';
  failurePhase?: 'compile' | 'build' | 'verify' | 'profile';
  failureExitCode?: number;
  compileDiagnostics?: BuildDiagnostic[];
}

export interface SimulateProfileRequest {
  workDir: string;
  contract: FrozenSpecContract;
  frozenDirPath?: string;
  caseId?: string;
  maxOuterRows?: number;
  reduceOuterDim?: boolean;
  coreId?: number;
  socVersion?: string;
  withDebugSymbols?: boolean;
  timeoutMs?: number;
  /** Simulator wall-clock timeout in seconds (CANN CLI unit is minutes, rounded up). */
  simTimeoutSec?: number;
  /** Opt-in simulator `PMSampling,Overhead` collection. */
  collectOverhead?: boolean;
  languageOptions?: Readonly<Record<string, unknown>>;
  signal?: AbortSignal;
}

export type CleanBuildGate =
  | 'clean_build'
  | 'double_golden'
  | 'ms_sanitizer'
  | 'profiling'
  | 'perf_target';

export interface CleanBuildVerifyRequest {
  cleanDir: string;
  operationId?: string;
  sourceDir: string;
  contract: FrozenSpecContract;
  frozenDirPath?: string;
  expectedManifestSha256?: string;
  baselineLatencyUs?: number;
  firstCandidateLatencyUs?: number;
  pPeakOpsPerSec?: number;
  bPeakBytesPerSec?: number;
  warmupRuns?: number;
  repeatRuns?: number;
  timeoutMs?: number;
  deviceEnv?: Readonly<Record<string, string>>;
  languageOptions?: Readonly<Record<string, unknown>>;
  runtimeProfileId?: string;
  competitorBaselines?: readonly RuntimeBaselineSpec[];
  validateBaselineAccuracy?: boolean;
  baselineAccuracyCache?: Readonly<Record<string, { status: 'verified' | 'failed'; note?: string }>>;
  signal?: AbortSignal;
}

export interface CleanBuildVerifyResult {
  passed: boolean;
  failedGates: CleanBuildGate[];
  cleanDir: string;
  manifestVerified: boolean;
  build: BuildResult;
  verify?: VerifyResult;
  profile?: ProfileResult;
  perfTargetMet?: boolean;
  durationMs: number;
  rawReport: string;
  verificationEvidence?: VerificationEvidence;
  toolFailure?: { reason: string };
  failureSource?: 'candidate' | 'tool';
}

/**
 * Metadata describing a scoped per-dispatch MCP tool relay endpoint issued to a coding agent.
 */
export interface ScopedMcpEndpoint {
  endpointId: string;
  token: string;
  taskId: string;
  branchId: string;
  worktreePath: string;
  allowedTools: readonly string[];
  maxEvalQuota: number;
  allowRag: boolean;
}

/**
 * Unified Ascend toolchain abstraction implemented by both MockAscendToolchainRunner
 * (local development/tests) and RealCANNToolchainRunner (Ascend NPU Linux hosts).
 */
export interface AscendToolchainPort {
  readonly kind: 'mock' | 'real-cann';
  initOperatorProject(req: InitProjectRequest): Promise<InitProjectResult>;
  build(req: BuildRequest): Promise<BuildResult>;
  buildSealedRelease?(
    req: BuildRequest,
    opts?: { stripDebug?: boolean },
  ): Promise<SealedBuildResult>;
  inspectArtifact?(
    soPath: string,
    opts?: { allowDisasm?: boolean },
  ): Promise<BinaryInspectionResult>;
  benchmarkAgainstSealed?(
    req: ProfileRequest,
    sealed: SealedRef,
    opts?: { refInJob?: boolean; order?: Array<'ref' | 'candidate'> },
  ): Promise<ProfileResult & { paired: PairedBenchmarkResult }>;
  verifyAccuracyAndMemory(req: VerifyRequest): Promise<VerifyResult>;
  runFinalAcceptanceTriad?(req: FinalAcceptanceRequest): Promise<FinalAcceptanceTriadResult>;
  benchmarkAndProfile(req: ProfileRequest): Promise<ProfileResult>;
  simulateProfile?(req: SimulateProfileRequest): Promise<SimulatorProfileResult>;
  runCleanBuildVerification(req: CleanBuildVerifyRequest): Promise<CleanBuildVerifyResult>;
}
