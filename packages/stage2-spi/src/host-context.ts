import type {
  AccuracyResult,
  AntiPatternDraft,
  BottleneckClass,
  BudgetSnapshot,
  CandidateMetrics,
  FailureClass,
  FidelityRung,
  FrozenSpecContract,
  HardwareValidity,
  ProfilingBottleneckSummary,
  RagBottleneckQuery,
  RagBottleneckQueryInput,
  RagCollectionName,
  RagKnowledgeSnippet,
  RagRefactorCase,
  RagSnippet,
  RagSpecQuery,
  RejectionDiagnostic,
  RooflineMetrics,
  SanitizerResult,
  Stage2DomainEvent,
  SealedRef,
  SealedBuildResult,
  BinaryInspectionResult,
  PairedBenchmarkResult,
  HardwareMechanismEntry,
  HardwareMechanismDraft,
} from '@multiops/contracts';
import type { AgentHarnessInstance, ScopedMcpEndpoint } from './harness.js';

export type {
  BottleneckClass,
  FailureClass,
  FidelityRung,
  HardwareValidity,
  RagCollectionName,
  RagSnippet,
};

/**
 * Isolated workspace handle backing a Stage 2 architecture exploration branch.
 */
export interface BranchWorkspaceHandle {
  branchId: string;
  worktreePath: string;
  baseCandidateRef?: string;
  headCandidateRef?: string;
  createdAt: string;
}

/**
 * Metadata recorded when promoting a verified candidate snapshot on a branch.
 */
export interface CandidateCommitMeta {
  candidateId?: string;
  summary: string;
  metrics?: CandidateMetrics;
  tags?: string[];
}

/**
 * Immutable candidate snapshot reference persisted in the task-local Git repository.
 */
export interface CandidateSnapshot {
  candidateId: string;
  branchId: string;
  candidateRef: string;
  commitSha: string;
  summary: string;
  metrics?: CandidateMetrics;
  createdAt: string;
}

/**
 * Unified diff between two candidate snapshots for UI inspection and batch review.
 */
export interface UnifiedDiffResult {
  baseRef: string;
  targetRef: string;
  patch: string;
  filesChanged: string[];
  insertions: number;
  deletions: number;
}

/**
 * Result of initializing an Ascend operator project skeleton inside a branch workspace.
 */
export interface InitProjectResult {
  ok: boolean;
  branchId: string;
  projectPath: string;
  generatedFiles: string[];
  message?: string;
}

/**
 * Structured compiler diagnostic extracted from msOpGen / bisheng build logs.
 */
export interface BuildDiagnostic {
  severity: 'error' | 'warning' | 'note';
  file: string;
  line?: number;
  column?: number;
  code?: string;
  message: string;
}

/**
 * Result of compiling an Ascend operator branch via bisheng + ccache.
 */
export interface BuildResult {
  ok: boolean;
  durationMs: number;
  exitCode: number;
  diagnostics: BuildDiagnostic[];
  rawLogRef: string;
  artifactPath?: string;
  failureSource?: 'candidate' | 'tool';
  toolFailure?: { phase: 'build' | 'verify' | 'profile'; reason: string };
}

/**
 * Result of executing double-golden accuracy verification and msSanitizer memory checks.
 */
export interface VerifyResult {
  ok: boolean;
  accuracy: AccuracyResult;
  sanitizer: SanitizerResult;
  achievedRung?: FidelityRung;
  evalConsumed: number;
  durationMs: number;
  rawLogRef: string;
  failureSource?: 'candidate' | 'tool';
  toolFailure?: { phase: 'build' | 'verify' | 'profile'; reason: string };
  failurePhase?: 'compile' | 'build' | 'verify' | 'profile';
  failureExitCode?: number;
  compileDiagnostics?: BuildDiagnostic[];
}

export interface VerifyWithFidelityResult {
  ok: boolean;
  smoke?: VerifyResult;
  full: VerifyResult;
  achievedRung: 'rung1_smoke' | 'rung2_full_verify';
  evalsConsumed: number;
}

/**
 * Result of stream-synchronized ACLNN latency benchmarking and msprof bottleneck profiling.
 */
export interface ProfileResult {
  ok: boolean;
  medianLatencyUs: number;
  timing?: import('@multiops/contracts').TimingEvidence;
  toolFailure?: { phase: 'build' | 'verify' | 'profile'; reason: string };
  failureSource?: 'candidate' | 'tool';
  failurePhase?: 'compile' | 'build' | 'verify' | 'profile';
  failureExitCode?: number;
  compileDiagnostics?: BuildDiagnostic[];
  speedupVsBase?: number;
  gainVsFirst?: number;
  roofline?: RooflineMetrics;
  bottleneck: ProfilingBottleneckSummary;
  achievedRung?: FidelityRung;
  evalConsumed: number;
  durationMs: number;
  rawLogRef: string;
}

/**
 * Optional source-level batch review annotation attached to a human steering message.
 */
export interface HumanSteeringAnnotation {
  file: string;
  lineStart?: number;
  lineEnd?: number;
  comment: string;
}

/**
 * Live steering directive sent by a human operator while Stage 2 is running.
 */
export interface HumanSteeringMessage {
  messageId: string;
  taskId: string;
  branchId?: string;
  instruction: string;
  annotations?: HumanSteeringAnnotation[];
  createdAt: string;
}

/**
 * Request raised by a Stage 2 plugin when blocked and requiring human intervention.
 */
export interface HumanAssistanceRequest {
  requestId: string;
  branchId?: string;
  reason: string;
  suggestedActions: string[];
  contextSummary?: string;
}

/**
 * Operator response resolving a pending human assistance request.
 */
export interface HumanAssistanceResponse {
  requestId: string;
  decision: 'resume' | 'abort' | 'override_instruction';
  instruction?: string;
  selectedAction?: string;
  respondedAt: string;
}

/**
 * Categorized reason passed to `Stage2StrategyPlugin.onAbort`.
 */
export type AbortReasonCode =
  | 'budget_exhausted'
  | 'user_paused'
  | 'user_cancelled'
  | 'host_shutdown'
  | 'error';

/**
 * Reason descriptor delivered when the host aborts an active Stage 2 execution.
 */
export interface AbortReason {
  code: AbortReasonCode;
  message: string;
  budgetSnapshot?: BudgetSnapshot;
}

/**
 * Host request to seal a compiled reference generation outside branch worktrees.
 */
export interface SealGenerationRequest {
  genId: string;
  soPath?: string;
  soBytes?: Uint8Array;
  sourceCandidateRef?: string;
  sourceCommitSha?: string;
  frozenManifestSha256?: string;
  entryPoint?: string;
  abiVersion?: string;
  socVersion?: string;
  npuArch?: string;
  cannVersion?: string;
  referenceLatencyUs?: number;
  inspection?: BinaryInspectionResult;
  disasmText?: string;
  sourceFiles?: Record<string, string>;
  provenance?: Record<string, unknown>;
}

/**
 * Host port 1: isolated branch workspace and Git hidden-ref candidate management.
 */
export interface Stage2WorkspacePort {
  createBranch(
    branchId: string,
    fromCandidateRef?: string,
    opts?: { cleanSlate?: boolean },
  ): Promise<BranchWorkspaceHandle>;
  listBranches(): Promise<BranchWorkspaceHandle[]>;
  commitCandidate(branchId: string, meta: CandidateCommitMeta): Promise<CandidateSnapshot>;
  rollbackBranch(branchId: string, toCandidateRef: string): Promise<void>;
  diffCandidates(baseRef: string, targetRef: string): Promise<UnifiedDiffResult>;
  sealGeneration?(req: SealGenerationRequest): Promise<SealedRef>;
  getSealedStoreDir?(): string;
}

/**
 * Optional flags controlling multi-fidelity verification depth on `Stage2ToolchainPort`.
 */
export interface ToolchainVerifyOptions {
  timeoutMs?: number;
  smokeOnly?: boolean;
  maxRung?: FidelityRung;
  skipSanitizer?: boolean;
}

/**
 * Optional flags controlling benchmarking and multi-fidelity profiling depth on `Stage2ToolchainPort`.
 */
export interface ToolchainProfileOptions {
  warmupRuns?: number;
  repeatRuns?: number;
  timeoutMs?: number;
  smokeOnly?: boolean;
  maxRung?: FidelityRung;
  skipSanitizer?: boolean;
}

/**
 * Host port 2: deterministic Ascend toolchain execution with NPU leases and budget metering.
 */
export interface Stage2ToolchainPort {
  initOperatorProject(
    branchId: string,
    opts?: { skeletonOnly?: boolean },
  ): Promise<InitProjectResult>;
  build(branchId: string, opts?: { clean?: boolean; timeoutMs?: number }): Promise<BuildResult>;
  buildSealedRelease?(
    branchId: string,
    opts?: { stripDebug?: boolean },
  ): Promise<SealedBuildResult>;
  benchmarkAgainstSealed?(
    branchId: string,
    sealed: SealedRef,
    opts?: ToolchainProfileOptions & { refInJob?: boolean },
  ): Promise<ProfileResult & { paired: PairedBenchmarkResult }>;
  inspectArtifact?(
    soPath: string,
    opts?: { allowDisasm?: boolean },
  ): Promise<BinaryInspectionResult>;
  verifyAccuracyAndMemory(branchId: string, opts?: ToolchainVerifyOptions): Promise<VerifyResult>;
  /** Host-only R1→R2 chain sharing one admission and lease; optional for legacy mocks. */
  verifyWithFidelity?(
    branchId: string,
    opts?: ToolchainVerifyOptions & { enableMultiFidelity?: boolean; operationId?: string },
  ): Promise<VerifyWithFidelityResult>;
  benchmarkAndProfile(
    branchId: string,
    opts?: ToolchainProfileOptions,
  ): Promise<ProfileResult>;
  issueBranchMcpRelay(
    branchId: string,
    opts: { maxEvalQuota: number; allowRag: boolean },
  ): Promise<ScopedMcpEndpoint>;
  /** Wave-merge hook: fix and durably persist the first valid baseline sample. */
  persistBaselineSample?(
    latencyUs: number,
  ): Promise<{ baselineLatencyUs: number; firstCandidateLatencyUs: number } | undefined>;
}

/**
 * Host port 3: role-based resolution into Layer 2 heterogeneous agent harnesses.
 */
export interface Stage2HarnessPort {
  resolveForRole(role: 'stage2_leader' | 'stage2_subagent' | (string & {})): AgentHarnessInstance;
}

/**
 * Query parameters for retrieving historical failure anti-patterns scoped by hardware/failure class.
 */
export interface RagAntiPatternQuery {
  operatorName: string;
  failureClass?: FailureClass;
  bottleneck?: BottleneckClass;
  targetSoc?: string;
  cannVersion?: string;
  topK?: number;
}

/**
 * Host port 4: local hybrid RAG retrieval and anti-pattern recording.
 */
export interface Stage2RagPort {
  readonly enabled: boolean;
  queryStaticSpecs(query: RagSpecQuery): Promise<RagKnowledgeSnippet[]>;
  queryRefactorCases(
    query: RagBottleneckQuery | RagBottleneckQueryInput,
  ): Promise<RagRefactorCase[]>;
  queryAntiPatterns?(query: RagAntiPatternQuery): Promise<RagSnippet[]>;
  queryMechanisms?(query: {
    arch?: string;
    soc?: string;
    cannVersion?: string;
    symptom?: string;
    topK?: number;
  }): Promise<HardwareMechanismEntry[]>;
  submitMechanism?(draft: HardwareMechanismDraft): Promise<HardwareMechanismEntry>;
  recordAntiPattern(record: AntiPatternDraft): Promise<void>;
}

/**
 * Host port 5: read-only budget B visibility enforced by the host runtime.
 */
export interface Stage2BudgetPort {
  getSnapshot(): BudgetSnapshot;
  hasEvalBudget(needed?: number): boolean;
}

/**
 * Host port 6: atomic checkpoint persistence, observability events, and human-in-the-loop gates.
 */
export interface Stage2StatePort {
  saveStrategyCheckpoint<T>(opaqueState: T): Promise<void>;
  loadStrategyCheckpoint<T>(): Promise<T | undefined>;
  emitEvent(event: Stage2DomainEvent): Promise<void>;
  requestHumanAssistance(req: HumanAssistanceRequest): Promise<HumanAssistanceResponse>;
}

/**
 * Guardrailed host capability surface injected into Stage 2 strategy plugins.
 */
export interface Stage2HostContext {
  readonly taskId: string;
  readonly stageRevision: number;
  readonly frozenContract: Readonly<FrozenSpecContract>;
  readonly frozenDirReadOnlyPath: string;
  readonly reworkDiagnostic?: Readonly<RejectionDiagnostic>;
  readonly abortSignal: AbortSignal;
  readonly workspace: Stage2WorkspacePort;
  readonly toolchain: Stage2ToolchainPort;
  readonly harnesses: Stage2HarnessPort;
  readonly rag: Stage2RagPort;
  readonly budget: Stage2BudgetPort;
  readonly state: Stage2StatePort;
}
