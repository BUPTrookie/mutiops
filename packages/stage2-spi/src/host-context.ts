import type {
  AccuracyResult,
  AgentCommsKind,
  AgentCommsMessage,
  AntiPatternDraft,
  BottleneckClass,
  BudgetSnapshot,
  CandidateMetrics,
  FailureClass,
  FidelityRung,
  FrozenSpecContract,
  HardwareValidity,
  HumanGateDecision,
  HumanGateResolutionPayload,
  HumanSteeringPayload,
  ProfilingBottleneckSummary,
  QuestionAnswerPayload,
  RagBottleneckQuery,
  RagBottleneckQueryInput,
  RagCollectionName,
  RagKnowledgeSnippet,
  RagRefactorCase,
  RagSnippet,
  RagSpecQuery,
  RejectionDiagnostic,
  RooflineMetrics,
  RunSummary,
  SanitizerResult,
  Stage2DomainEvent,
  StudentQuestionPayload,
  StudentReportSummary,
  StudentStructuredReport,
  TaskBrief,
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
 * Host port 5: read-only usage/limit telemetry (advisory only; never enforces ceilings).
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
 * Direct peer message input persisted by the host mailbox.
 */
export interface Stage2CollabMessageInput {
  fromRole: string;
  toRole: string;
  kind: AgentCommsKind;
  subject: string;
  body: string;
  branchId?: string;
  replyToId?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Request to durably retain a Stage 2 collaboration artifact (dispatch brief, Student report, ...).
 */
export interface Stage2CollabArtifactInput {
  kind: string;
  name: string;
  content: string;
  extension?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Durable artifact reference returned after atomic persistence.
 */
export interface Stage2CollabArtifactRef {
  artifactId: string;
  kind: string;
  name: string;
  path: string;
  createdAt: string;
  bytes: number;
  sha256: string;
}

/**
 * Host port 7: direct Stage 2 peer communication mailbox and artifact retention.
 */
export interface Stage2CollaborationPort {
  postMessage(input: Stage2CollabMessageInput): Promise<AgentCommsMessage>;
  saveArtifact(input: Stage2CollabArtifactInput): Promise<Stage2CollabArtifactRef>;
  listMessages?(opts?: { afterSeq?: number; branchId?: string }): Promise<AgentCommsMessage[]>;
}

// ---------------------------------------------------------------------------
// Host port 7b: capability-gated v2 collaboration (durable dispatch mailbox)
// ---------------------------------------------------------------------------

/**
 * Terminal-ish dispatch states a strategy has to reason about.
 * `open` means the harness may be running or about to run.
 *
 * `waiting_reply` / `waiting_gate` (阶段3) are *non-terminal parks*: the attempt keeps
 * its identity, worktree reference and session binding while an outstanding question
 * or human gate is answered, so the same attempt resumes instead of being re-dispatched.
 */
export type Stage2CollabDispatchState =
  | 'planned'
  | 'dispatched'
  | 'running'
  | 'waiting_reply'
  | 'waiting_gate'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'unknown';

/** Artifact payload attached to a v2 dispatch or report message. */
export interface Stage2CollabV2ArtifactInput {
  /** Artifact classifier, e.g. `leader_dispatch` or `student_report` (safe path segment). */
  kind: string;
  /** Logical artifact name inside the run, including its extension (used for deterministic ids). */
  name: string;
  content: string;
  mimeType?: string;
}

/** Durable reference handed back after v2 persistence. */
export interface Stage2CollabV2ArtifactRef {
  artifactId: string;
  kind: string;
  name: string;
  /** Absolute path of the persisted blob (kept for legacy `leaderArtifactPath` consumers). */
  path: string;
  sha256: string;
  bytes: number;
  mimeType: string;
  createdAt: string;
  /** Message the artifact is attached to, when it was attached. */
  messageId?: string;
}

/** One slot of a dispatch wave (one Student per slot). */
export interface Stage2CollabSlotPlan {
  /** Wave slot identity; for leader-subagent this is the branch id. */
  slot: string;
  /** Brief the Student must execute; persisted verbatim as the dispatch payload. */
  brief: TaskBrief;
  /** Extra artifacts attached to the dispatch message (design document, ...). */
  artifacts?: Stage2CollabV2ArtifactInput[];
}

export interface Stage2CollabPlanWaveInput {
  /** Stable policy step identity — replays of the same step return the original batch. */
  stepId: string;
  /** Idempotency key for the whole wave; the host derives per-slot request ids. */
  requestId: string;
  slots: Stage2CollabSlotPlan[];
}

/** A slot after the host committed (or replayed) its dispatch. */
export interface Stage2CollabPlannedSlot {
  slot: string;
  branchId: string;
  assignmentId: string;
  /** Store identity of the dispatch attempt (`attemptNo` distinguishes retries). */
  dispatchId: string;
  attemptNo: number;
  /** Session the Student turn must be opened on. */
  sessionId: string;
  /** Dispatch message persisted by the host (authoritative brief source). */
  messageId: string;
  deliveryId?: string;
  /** Brief read back from the persisted dispatch, not from the in-memory plan. */
  brief: TaskBrief;
  artifacts: Stage2CollabV2ArtifactRef[];
  /** True when this invocation replayed an existing dispatch instead of creating one. */
  replayed: boolean;
  /** Dispatch state at planning time; settled states mean "do not start a harness". */
  state: Stage2CollabDispatchState;
  /** True when the attempt already reached a terminal state (recovery/replay). */
  settled: boolean;
}

export interface Stage2CollabWave {
  stepId: string;
  requestId: string;
  runId: string;
  slots: Stage2CollabPlannedSlot[];
}

export interface Stage2CollabCollectWaveInput {
  stepId: string;
  /** Optional abort signal for hosts that reconcile while waiting. */
  signal?: AbortSignal;
}

export interface Stage2CollabBeginTurnInput {
  /** Planned slot returned by {@link Stage2CollaborationV2Port.planWave}. */
  slot: Stage2CollabPlannedSlot;
  /** Preferred deterministic turn id (replays reuse an already open turn). */
  turnId?: string;
  /** Provider session id observed by the harness when resuming an existing conversation. */
  providerSessionId?: string;
  /** One-line summary persisted with the turn. */
  description?: string;
}

/** An opened (claimed) harness turn. */
export interface Stage2CollabTurn {
  turnId: string;
  dispatchId: string;
  sessionId: string;
  claimedDeliveryIds: string[];
  /** True when an interrupted incarnation already opened this turn. */
  reused: boolean;
  /**
   * Durable messages the claim bundled with this turn (Leader/human answers, steering).
   * The host acknowledges them only when the turn settles, so a strategy may inject them
   * into the prompt exactly once. Absent on ports that predate 阶段3.
   */
  claimedMessages?: Stage2CollabClaimedMessage[];
}

/** One claimed inbound message of a turn (already owned by that turn). */
export interface Stage2CollabClaimedMessage {
  deliveryId: string;
  messageId: string;
  kind: 'dispatch' | 'reply' | 'steering' | 'question' | 'escalation' | 'status' | string;
  subject?: string;
  body: string;
  branchId?: string;
  dispatchId?: string;
  fromRole: string;
  seq: number;
  steering?: HumanSteeringPayload;
  answer?: QuestionAnswerPayload;
  metadata?: Record<string, unknown>;
}

/**
 * Business outcome of a worker turn as reported to the durable mailbox.
 */
export type Stage2CollabWorkerOutcome = 'completed' | 'failed' | 'cancelled' | 'unknown';

/**
 * Result of one harness turn.
 *
 * `completed` means the worker finished the agreed work even if defects or
 * regressions were found — host validation is reported separately. Technical
 * interruption (exception, abort, permission/environment failure) must use
 * `failed` / `cancelled` / `unknown` so no attempt dangles.
 */
export interface Stage2CollabTurnOutcome {
  outcome: Stage2CollabWorkerOutcome;
  /** Structured Student report (parsed harness output). */
  report?: StudentStructuredReport;
  /** Text-only fallback report when structured parsing failed. */
  textReport?: string;
  /** Distilled Leader-facing summary of the report (persisted for later rounds). */
  reportSummary?: StudentReportSummary;
  /** Report artifacts to persist before the messages reference them. */
  artifacts?: Stage2CollabV2ArtifactInput[];
  /** Machine-readable failure attached to a technical interruption. */
  error?: { code?: string; message?: string; retryable?: boolean };
  /**
   * 1-based report ordinal on this dispatch. A resumed attempt (after a question was
   * answered) reports again on the *same* dispatch, so the durable report id must be
   * scoped; omitted means the first report of the dispatch.
   */
  continuation?: number;
  metadata?: Record<string, unknown>;
}

export interface Stage2CollabWorkerDoneReceipt {
  dispatchId: string;
  /** Dispatch state the attempt was settled to. */
  state: Stage2CollabDispatchState;
  turnId: string;
  reportMessageId?: string;
  workerDoneMessageId?: string;
  artifacts: Stage2CollabV2ArtifactRef[];
  /**
   * False when the report could not be committed. The caller must then surface a
   * degrade decision instead of a silent success (no re-dispatch happens).
   */
  committed: boolean;
  /** True when the claim delivery was left unacknowledged. */
  deliveryUnacked: boolean;
  error?: string;
}

export interface Stage2CollabFailTurnInput {
  /** Technical interruption classification (never a business "finished" result). */
  outcome?: Exclude<Stage2CollabWorkerOutcome, 'completed'>;
  reason?: string;
  result?: Record<string, unknown>;
}

export interface Stage2CollabValidationInput {
  dispatchId: string;
  slot?: string;
  /** Host verdict for the dispatch. */
  verdict: 'accepted' | 'rejected' | 'inconclusive';
  reason?: string;
  /** Authoritative run summary produced by the host validation loop. */
  runSummary?: RunSummary;
  artifacts?: Stage2CollabV2ArtifactInput[];
  /** 1-based verdict ordinal on this dispatch (resumed attempts report again). */
  continuation?: number;
  metadata?: Record<string, unknown>;
}

/** Persisted Student report as read back for the next Leader turn. */
export interface Stage2CollabReportEntry {
  slot: string;
  dispatchId: string;
  attemptNo: number;
  messageId: string;
  createdAt: string;
  outcome?: Stage2CollabWorkerOutcome;
  summary?: StudentReportSummary;
  report?: StudentStructuredReport;
  textReport?: string;
  runSummary?: RunSummary;
  artifacts: Stage2CollabV2ArtifactRef[];
}

export interface Stage2CollabReadReportsInput {
  /** Restrict to one wave step; omit to read every report of the run. */
  stepId?: string;
  slot?: string;
  /** Only reports created after this run sequence number. */
  afterSeq?: number;
}

// ---------------------------------------------------------------------------
// 阶段3: resumable interactions (Student questions, human gates, persistent steering)
// ---------------------------------------------------------------------------

/** Interaction classes a strategy may read/claim on the durable mailbox. */
export type Stage2CollabInteractionKind = 'question' | 'reply' | 'steering' | 'gate';

/**
 * Delivery/gate state of an interaction entry as seen by the strategy.
 * `pending` is claimable, `claimed` means somebody owns it right now, `acked` /
 * `resolved` mean closed, `unknown` means "consumption cannot be proven" (frozen,
 * never silently re-delivered).
 */
export type Stage2CollabInteractionState =
  | 'pending'
  | 'claimed'
  | 'acked'
  | 'resolved'
  | 'cancelled'
  | 'expired'
  | 'failed'
  | 'unknown';

/** Why a claim/release attempt ended the way it did (explicit, never silent). */
export type Stage2CollabClaimStatus =
  | 'claimed'
  | 'released'
  | 'already_claimed'
  | 'already_closed'
  | 'not_found'
  | 'rejected';

export interface Stage2CollabQuestionInput {
  /** Student turn that produced the question (its dispatch/assignment identity is reused). */
  turn: Stage2CollabTurn;
  question: StudentQuestionPayload;
  /** Partial structured report captured before the Student blocked. */
  report?: StudentStructuredReport;
  textReport?: string;
  reportSummary?: StudentReportSummary;
  artifacts?: Stage2CollabV2ArtifactInput[];
  /** 1-based question ordinal on this dispatch (defaults to 1). */
  continuation?: number;
  metadata?: Record<string, unknown>;
}

export interface Stage2CollabQuestionReceipt {
  dispatchId: string;
  assignmentId: string;
  branchId: string;
  questionMessageId: string;
  threadId: string;
  target: 'leader' | 'human';
  /** Delivery carrying the question to its answerer. */
  deliveryId?: string;
  /** Set when `target === 'human'` (the durable `human_assistance` gate). */
  gateId?: string;
  turnId: string;
  /** Dispatch park state (`waiting_reply` / `waiting_gate`). */
  state: Stage2CollabDispatchState;
  /** False when persistence failed: the caller must degrade instead of park. */
  committed: boolean;
  replayed: boolean;
  error?: string;
}

export interface Stage2CollabPendingInteractionsInput {
  /** Restrict to these interaction classes; defaults to questions + steering + replies. */
  kinds?: Stage2CollabInteractionKind[];
  /** Only interactions addressed to this inbox. */
  role?: 'leader' | 'student' | 'human';
  branchId?: string;
  dispatchId?: string;
  /** Only interactions after this run sequence number (cursor for live polling). */
  afterSeq?: number;
  /** Include already closed interactions (audit/reconciliation). Defaults to false. */
  includeClosed?: boolean;
  limit?: number;
}

/** One durable interaction row (message + delivery, or gate) handed to the strategy. */
export interface Stage2CollabInteractionEntry {
  kind: Stage2CollabInteractionKind;
  state: Stage2CollabInteractionState;
  seq: number;
  createdAt: string;
  fromRole: string;
  recipientKey?: string;
  messageId?: string;
  deliveryId?: string;
  turnId?: string;
  gateId?: string;
  threadId?: string;
  replyToMessageId?: string;
  branchId?: string;
  dispatchId?: string;
  assignmentId?: string;
  subject?: string;
  body: string;
  question?: StudentQuestionPayload;
  answer?: QuestionAnswerPayload;
  steering?: HumanSteeringPayload;
  resolution?: HumanGateResolutionPayload;
  /** Gate record for `kind === 'gate'` entries. */
  gate?: Stage2CollabHumanGateEntry;
  artifacts: Stage2CollabV2ArtifactRef[];
  metadata: Record<string, unknown>;
}

export interface Stage2CollabClaimInteractionInput {
  kind: 'question' | 'reply' | 'steering';
  /** Claim by delivery id when known (exact), else by message id. */
  deliveryId?: string;
  messageId?: string;
  /** Extra fence: reject the claim when the message is not bound to this dispatch. */
  dispatchId?: string;
  reason?: string;
}

export interface Stage2CollabClaimOutcome {
  status: Stage2CollabClaimStatus;
  claimed: boolean;
  interaction?: Stage2CollabInteractionEntry;
  deliveryId?: string;
  error?: string;
}

export interface Stage2CollabReleaseInteractionInput {
  deliveryId: string;
  /** `pending` re-queues (provably not executed), `unknown` freezes. */
  status: 'acked' | 'pending' | 'unknown' | 'cancelled' | 'failed';
  reason?: string;
  result?: Record<string, unknown>;
}

export interface Stage2CollabAnswerInput {
  /** Question being answered; the reply is threaded onto it. */
  questionMessageId: string;
  /** Optional exact dispatch fence (validated against the question message). */
  dispatchId?: string;
  answer: string;
  answeredBy: 'leader' | 'human' | 'host';
  gateId?: string;
  decision?: string;
  selectedAction?: string;
  artifacts?: Stage2CollabV2ArtifactInput[];
  metadata?: Record<string, unknown>;
  /** Idempotency key; derived from the question id when omitted. */
  requestId?: string;
}

export interface Stage2CollabAnswerReceipt {
  dispatchId: string;
  branchId: string;
  questionMessageId: string;
  replyMessageId: string;
  /** Delivery of the reply to the Student session (claimed by its next turn). */
  deliveryId?: string;
  questionDeliveryId?: string;
  /** True when the question delivery was acknowledged by this call. */
  questionAcked: boolean;
  /** True when the parked dispatch moved back to `running`. */
  resumed: boolean;
  state: Stage2CollabDispatchState;
  replayed: boolean;
}

export interface Stage2CollabHumanGateInput {
  /** Durable identity of the assistance request; reused verbatim as the gate id. */
  assistanceRequestId: string;
  reason: string;
  suggestedActions?: string[];
  contextSummary?: string;
  branchId?: string;
  dispatchId?: string;
  /** Question message that opened the gate, so the resolution threads back to it. */
  sourceMessageId?: string;
}

export interface Stage2CollabHumanGateEntry {
  gateId: string;
  kind: string;
  status: 'pending' | 'resolved' | 'cancelled' | 'expired';
  version: number;
  createdAt: string;
  resolvedAt?: string;
  decision?: string;
  responder?: string;
  instruction?: string;
  message?: string;
  options: string[];
  branchId?: string;
  dispatchId?: string;
  assignmentId?: string;
  sourceMessageId?: string;
  assistanceRequestId: string;
  replyMessageId?: string;
}

export interface Stage2CollabReadGatesInput {
  status?: 'pending' | 'resolved' | 'cancelled' | 'expired';
  dispatchId?: string;
  branchId?: string;
}

export interface Stage2CollabResolveGateInput {
  gateId: string;
  decision: HumanGateDecision;
  responder?: string;
  instruction?: string;
  selectedAction?: string;
  message?: string;
  /** CAS fence; the current version is read first when omitted. */
  expectedVersion?: number;
  /** Idempotency key (the same key replays the original receipt). */
  requestId?: string;
  /** Deliver the decision as a reply to the parked Student dispatch (default true). */
  deliver?: boolean;
}

export interface Stage2CollabResolveGateReceipt {
  gateId: string;
  decision: string;
  responder: string;
  version: number;
  /** `resolved` (this call won the CAS) or `already_resolved` (somebody else did). */
  status: 'resolved' | 'already_resolved';
  won: boolean;
  replyMessageId?: string;
  dispatchId?: string;
  resumed: boolean;
  replayed: boolean;
}

export interface Stage2CollabSteeringInput {
  instruction: string;
  /** `student` requires a branch (steering is never broadcast to every branch). */
  targetRole?: 'leader' | 'student';
  branchId?: string;
  dispatchId?: string;
  /** Legacy v1 steering message id (dedupe across the in-memory queue). */
  legacyMessageId?: string;
  gateId?: string;
  annotations?: Record<string, unknown>;
  requestId?: string;
}

export interface Stage2CollabSteeringReceipt {
  messageId: string;
  deliveryId?: string;
  recipientKey: string;
  targetRole: 'leader' | 'student';
  branchId?: string;
  dispatchId?: string;
  state: Stage2CollabInteractionState;
  replayed: boolean;
}

export interface Stage2CollabClaimSteeringInput {
  targetRole: 'leader' | 'student';
  /** Required for `student`: never defaults to "the newest branch". */
  branchId?: string;
  dispatchId?: string;
  limit?: number;
  reason?: string;
}

/** A persistent steering note this caller now owns (ack only after injection). */
export interface Stage2CollabClaimedSteering {
  deliveryId: string;
  messageId: string;
  instruction: string;
  branchId?: string;
  dispatchId?: string;
  gateId?: string;
  legacyMessageId?: string;
  seq: number;
  createdAt: string;
}

export interface Stage2CollabReleaseSteeringInput {
  /** Delivery ids returned by {@link Stage2CollaborationV2Port.claimSteering}. */
  deliveryIds: string[];
  /** `acked` after injection, `pending` when provably not executed, else `unknown`. */
  status: 'acked' | 'pending' | 'unknown' | 'failed';
  reason?: string;
}

export interface Stage2CollabCloseParkedInput {
  /** Parked dispatch (`waiting_reply` / `waiting_gate`) to finalize without re-dispatch. */
  dispatchId: string;
  /** Terminal state to settle to (human abort, budget stop, revision/cancel close). */
  outcome: 'cancelled' | 'failed' | 'unknown';
  reason?: string;
}

/** Receipt of a parked-dispatch close: every interaction that was explicitly terminated. */
export interface Stage2CollabCloseReceipt {
  dispatchId: string;
  assignmentId: string;
  branchId: string;
  state: Stage2CollabDispatchState;
  /** Open turn of the dispatch that was closed on the way out (usually absent). */
  turnId?: string;
  /** Answer/steering/question deliveries cancelled instead of left queued. */
  closedDeliveryIds: string[];
  /** Gates terminated because their dispatch is gone. */
  closedGateIds: string[];
  committed: boolean;
  /** True when the dispatch was already terminal and only the sweep ran. */
  replayed: boolean;
  error?: string;
}

/**
 * Host port 7b: durable Leader→Student dispatch/report mailbox.
 *
 * The adapter hides storage details (runs, assignments, deliveries, receipts):
 * a strategy only plans waves, opens one turn per harness call and settles it
 * with a worker report. Every method may throw a transport/commit error; the
 * strategy must then stop rather than start a harness without a dispatch.
 * Presence of this port is the capability switch — when it is absent the
 * strategy keeps using {@link Stage2CollaborationPort}.
 */
export interface Stage2CollaborationV2Port {
  /** Capability descriptor, useful for logs/tests; must not change mid-stage. */
  readonly version: 2;
  /** Create or reuse the collaboration run for this task/stage revision. */
  ensureRun(): Promise<{ runId: string; epoch: number }>;
  /** Commit a wave of dispatches (assignment + attempt + message + delivery + artifacts). */
  planWave(input: Stage2CollabPlanWaveInput): Promise<Stage2CollabWave>;
  /** Re-read the committed wave (recovery/reconciliation) without side effects. */
  collectWave(input: Stage2CollabCollectWaveInput): Promise<Stage2CollabWave>;
  /**
   * Open a turn on the dispatch session, claim its pending deliveries and mark the
   * dispatch running. Throws when the dispatch is already settled, so a recovered
   * run can never re-execute a finished attempt.
   */
  beginTurn(input: Stage2CollabBeginTurnInput): Promise<Stage2CollabTurn>;
  /**
   * Close a turn with the worker outcome: persists report artifacts, the `report`
   * and `worker_done` messages, settles the dispatch and only then acknowledges the
   * claimed delivery. Returns `committed: false` (dispatch/delivery settled as
   * `unknown`) when persistence failed.
   */
  completeTurn(
    turn: Stage2CollabTurn,
    outcome: Stage2CollabTurnOutcome,
  ): Promise<Stage2CollabWorkerDoneReceipt>;
  /** Abort/fail a turn so no dispatch attempt or delivery is left dangling. */
  failTurn(
    turn: Stage2CollabTurn,
    input?: Stage2CollabFailTurnInput,
  ): Promise<Stage2CollabWorkerDoneReceipt>;
  /** Alias of {@link Stage2CollaborationV2Port.completeTurn} for report-driven callers. */
  recordWorkerDone(
    turn: Stage2CollabTurn,
    outcome: Stage2CollabTurnOutcome,
  ): Promise<Stage2CollabWorkerDoneReceipt>;
  /** Record the authoritative host validation verdict for a dispatch. */
  recordValidation(input: Stage2CollabValidationInput): Promise<{ messageId: string }>;
  /** Read persisted Student reports (next-round Leader context). */
  readReports(input?: Stage2CollabReadReportsInput): Promise<Stage2CollabReportEntry[]>;

  // -- 阶段3: resumable interactions -----------------------------------------
  // Every read below is side-effect free: observing an interaction never acknowledges
  // it. A strategy must claim explicitly and settle the claim (ack / requeue / unknown)
  // after it can prove what it did with the content. Repeating a write with the same
  // request id replays the original receipt instead of creating a second item.

  /**
   * Park the dispatch on a blocking Student question instead of settling it:
   * persists the partial report + question message, moves the attempt/assignment to
   * `waiting_reply` (or opens a `human_assistance` gate for `target: 'human'`), and
   * closes the harness turn while acknowledging only the dispatch claim.
   */
  submitQuestion?(
    turn: Stage2CollabTurn,
    input: Stage2CollabQuestionInput,
  ): Promise<Stage2CollabQuestionReceipt>;
  /** List open (and optionally closed) interactions without consuming them. */
  readPendingInteractions?(
    input?: Stage2CollabPendingInteractionsInput,
  ): Promise<Stage2CollabInteractionEntry[]>;
  /** Take ownership of one pending interaction (delivery `pending → claimed`). */
  claimInteraction?(input: Stage2CollabClaimInteractionInput): Promise<Stage2CollabClaimOutcome>;
  /** Settle a claimed interaction (`acked`, `pending` requeue, or `unknown` fence). */
  releaseInteraction?(
    input: Stage2CollabReleaseInteractionInput,
  ): Promise<Stage2CollabClaimOutcome>;
  /**
   * Persist the answer to a question and hand it to the parked Student dispatch.
   * The reply lands on the Student session inbox so the resumed turn claims it; the
   * question delivery is acknowledged and the dispatch returns from its waiting park.
   */
  deliverAnswerToDispatch?(input: Stage2CollabAnswerInput): Promise<Stage2CollabAnswerReceipt>;
  /** Open (or replay) a durable `human_assistance` gate. */
  createHumanGate?(input: Stage2CollabHumanGateInput): Promise<Stage2CollabHumanGateEntry>;
  /** Read gates for the Inbox/restart path; never resolves anything. */
  readHumanGates?(input?: Stage2CollabReadGatesInput): Promise<Stage2CollabHumanGateEntry[]>;
  /**
   * Resolve a human gate with CAS on its version: only the winning call reports
   * `won: true` and produces the durable reply that resumes the parked dispatch.
   */
  resolveHumanGate?(input: Stage2CollabResolveGateInput): Promise<Stage2CollabResolveGateReceipt>;
  /** Persist a human steering note addressed to the Leader or one exact branch/dispatch. */
  postSteering?(input: Stage2CollabSteeringInput): Promise<Stage2CollabSteeringReceipt>;
  /** Claim the pending steering this caller must inject this round. */
  claimSteering?(input: Stage2CollabClaimSteeringInput): Promise<Stage2CollabClaimedSteering[]>;
  /** Settle claimed steering (never re-injected once claimed). */
  releaseSteering?(input: Stage2CollabReleaseSteeringInput): Promise<number>;
  /**
   * Finalize a parked dispatch when the human aborts or the stage is cancelled/revised:
   * the attempt/assignment reach a terminal state and every interaction still addressed to
   * the dispatch (answers, steering, open gates) is explicitly terminated, so a restart or
   * an Inbox read can never resurrect work that will not run again.
   */
  closeParkedDispatch?(input: Stage2CollabCloseParkedInput): Promise<Stage2CollabCloseReceipt>;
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
  readonly collaboration?: Stage2CollaborationPort;
  /** v2 durable dispatch mailbox; absent means the strategy stays on v1 semantics. */
  readonly collaborationV2?: Stage2CollaborationV2Port;
}
