import {
  Stage2CoordinatorFeedbackEventSchema,
  TaskBriefSchema,
  type FidelityRungStats,
  type PrimaryBottleneck,
  type RagKnowledgeSnippet,
  type RagRefactorCase,
  type RagSnippet,
  type TaskBrief,
} from '@multiops/contracts';
import {
  Stage2PublicSnapshotSchema,
  type AbortReason,
  type AgentSessionHandle,
  type BranchWorkspaceHandle,
  type HumanAssistanceResponse,
  type HumanSteeringMessage,
  type Stage2CollabClaimedSteering,
  type Stage2CollabHumanGateEntry,
  type Stage2CollabInteractionEntry,
  type Stage2CollabPlannedSlot,
  type Stage2CollabReportEntry,
  type Stage2CollabResolveGateReceipt,
  type Stage2HostContext,
  type Stage2Outcome,
  type Stage2PublicSnapshot,
  type Stage2PublicTriageEntry,
  type Stage2StrategyCapabilities,
  type Stage2StrategyPlugin,
} from '@multiops/stage2-spi';
import type { DeadEndDirection } from '../forge-ascend/types.js';
import {
  ensureBranchExists,
  formatRejectionDiagnostic,
  isExplicitTargetMet,
  runHarnessTurn,
  type StoredCandidateRecord,
} from '../shared/host-helpers.js';
import { createEmptyRungStats } from '../shared/multi-fidelity.js';
import { queryBranchAntiPatterns } from '../shared/triage.js';
import { LeaderSubagentConfigSchema, type LeaderSubagentConfig } from './config.js';
import {
  analyzeStagnation,
  computeBranchPriority,
  guardLeaderDecision,
  LeaderDecisionSchema,
  LeaderQuestionAnswerTurnSchema,
  synthesizeExperienceDraft,
  type BranchPoolEntry,
  type LeaderDecision,
  type LeaderPolicyState,
  type LeaderQuestionAnswerTurn,
  type RoundHistoryEntry,
} from './leader-policy.js';
import {
  buildLeaderAnswerPrompt,
  buildLeaderDecisionPrompt,
  buildLeaderStaticBrief,
  type LeaderGateContextLine,
  type LeaderQuestionContextLine,
  type LeaderStudentReportLine,
} from './prompts.js';
import {
  queryInitialStaticSpecs,
  queryOuterLoopRefactorCases,
  refactorCasesToSnippets,
} from './rag-context-builder.js';
import { runSubagentBrief, type RunSubagentBriefResult } from './subagent-runner.js';

export interface LeaderStrategyCheckpoint {
  stageRevision: number;
  currentRound: number;
  roundsInRevision: number;
  activeBranchId: string;
  nextBranchIndex: number;
  branchPool: BranchPoolEntry[];
  globalBest?: StoredCandidateRecord;
  initialBottleneck?: PrimaryBottleneck;
  history: RoundHistoryEntry[];
  staticSpecsQueried: boolean;
  staticSpecs: RagKnowledgeSnippet[];
  lastRefactorCases: RagRefactorCase[];
  deadEndDirections: DeadEndDirection[];
  rungStats: FidelityRungStats;
  triageHistory: Stage2PublicTriageEntry[];
  publicSnapshot?: Stage2PublicSnapshot;
  reworkResolvedInRevision: boolean;
  lastFeedback?: string;
  leaderProviderSessionId?: string;
  /**
   * 阶段3: dispatches parked on an unanswered Student question (or an open human gate).
   * The durable mailbox is authoritative; this list only tells a restart which dispatches
   * and waves to look at, so a pending question survives the process that created it.
   */
  parked?: ParkedInteractionRecord[];
}

const INITIAL_BRANCH_ID = 'arch-0';

const PRIMARY_BOTTLENECK_VALUES = [
  'compute_cube',
  'compute_vector',
  'memory_gm_ub',
  'pipeline_bubble',
  'sync_overhead',
  'balanced',
] as const;

/** Leaders often decorate enums with prose ("memory_gm_ub: ..."); recover the bare enum value. */
function normalizePrimaryBottleneck(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const lowered = value.trim().toLowerCase();
  if ((PRIMARY_BOTTLENECK_VALUES as readonly string[]).includes(lowered)) {
    return lowered;
  }
  return PRIMARY_BOTTLENECK_VALUES.find((candidate) => lowered.startsWith(candidate));
}

function coerceLeaderDecisionObject(obj: Record<string, unknown>): LeaderDecision | undefined {
  const attempts: Array<Record<string, unknown>> = [obj];
  // Leaders occasionally emit taskBrief as a free-form string; accept it as the objective.
  if (typeof obj.taskBrief === 'string') {
    attempts.push({ ...obj, taskBrief: { objective: obj.taskBrief } });
  }
  const draft = obj.experienceDraft;
  if (typeof draft === 'object' && draft !== null) {
    const normalized = normalizePrimaryBottleneck((draft as Record<string, unknown>).initialBottleneck);
    if (normalized) {
      const patchedDraft = { ...(draft as Record<string, unknown>), initialBottleneck: normalized };
      attempts.push({ ...obj, experienceDraft: patchedDraft });
      if (typeof obj.taskBrief === 'string') {
        attempts.push({ ...obj, taskBrief: { objective: obj.taskBrief }, experienceDraft: patchedDraft });
      }
    }
  }
  for (const attempt of attempts) {
    const parsed = LeaderDecisionSchema.safeParse(attempt);
    if (parsed.success) {
      return parsed.data;
    }
  }
  return undefined;
}

function parseLeaderDecisionOutput(
  structuredOutput: unknown,
  outputText: string,
): LeaderDecision | undefined {
  if (structuredOutput !== undefined) {
    const parsed = LeaderDecisionSchema.safeParse(structuredOutput);
    if (parsed.success) {
      return parsed.data;
    }
  }

  const trimmed = outputText.trim();
  if (!trimmed) {
    return undefined;
  }

  const candidates: string[] = [trimmed];
  const fenceRegex = /```(?:json)?\s*\r?\n?([\s\S]*?)```/gi;
  const fencedMatches: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(trimmed)) !== null) {
    if (match[1]) {
      fencedMatches.push(match[1].trim());
    }
  }
  for (let i = fencedMatches.length - 1; i >= 0; i -= 1) {
    candidates.push(fencedMatches[i]!);
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const candidateJson of candidates) {
    try {
      const raw = JSON.parse(candidateJson);
      const parsed = LeaderDecisionSchema.safeParse(raw);
      if (parsed.success) {
        return parsed.data;
      }
      if (typeof raw === 'object' && raw !== null) {
        const coerced = coerceLeaderDecisionObject(raw as Record<string, unknown>);
        if (coerced) {
          return coerced;
        }
      }
    } catch {
      // Try next candidate
    }
  }
  return undefined;
}

function buildFallbackDesignDocument(
  brief: TaskBrief,
  meta: { round: number; action: LeaderDecision['action']; reason: string; guardNotes: readonly string[] },
): string {
  const lines = [
    `# Stage 2 Leader Dispatch (Round ${meta.round})`,
    `- Action: ${meta.action}`,
    `- Branch: ${brief.branchId}`,
    `- Loop Kind: ${brief.loopKind}`,
    `- Objective: ${brief.objective}`,
    '',
    '## Rationale',
    meta.reason,
  ];
  if (brief.architecturePlan) {
    lines.push(
      '',
      '## Architecture Plan',
      `- Tiling: ${brief.architecturePlan.tilingStrategy}`,
      `- UB Layout & Reuse: ${brief.architecturePlan.ubLayoutAndReuse}`,
      `- Pipeline: ${brief.architecturePlan.pipelineStages}`,
      `- Sync: ${brief.architecturePlan.syncStrategy}`,
      `- Compute: ${brief.architecturePlan.computeInstructions}`,
    );
  }
  if (meta.guardNotes.length > 0) {
    lines.push('', '## Guardrail Notes', ...meta.guardNotes.map((note) => `- ${note}`));
  }
  lines.push(
    '',
    '## Constraints',
    ...(brief.constraints.length > 0
      ? brief.constraints.map((constraint) => `- ${constraint}`)
      : ['- Preserve frozen mathematical semantics and pass double-golden + msSanitizer.']),
  );
  return lines.join('\n');
}

/** What the Leader recorded about one dispatch (used for the document + mailbox metadata). */
interface LeaderDispatchMeta {
  action: LeaderDecision['action'];
  reason: string;
  guardApplied: boolean;
  guardNotes: readonly string[];
}

/** One wave member: the branch, the (persisted) brief it must run and its durable slot. */
interface WaveEntry {
  branch: BranchPoolEntry;
  brief: TaskBrief;
  roundNum: number;
  document: string;
  dispatch: LeaderDispatchMeta;
  /** Policy step of the wave this entry belongs to (mailbox recovery identity). */
  stepId: string;
  slot?: Stage2CollabPlannedSlot;
}

/** Outcome flags the wave loop accumulates while settling its entries. */
interface WaveStatus {
  interrupted: boolean;
  fatal?: { errorCode: string; retryable: boolean; message: string };
  toolFailure?: string;
  successful: boolean;
  degraded: string[];
  /** Dispatches parked on a durable question (阶段3): still open, awaiting an answer. */
  parked: string[];
  /** Dispatches durably closed out of a park (abort, exhausted park budget). */
  closed: string[];
}

/**
 * Minimal durable-question checkpoint (阶段3): everything needed to find the same parked
 * dispatch again after a restart, so a pending question is never dropped just because the
 * in-memory wave loop is gone. The mailbox stays authoritative for the interaction state.
 */
export interface ParkedInteractionRecord {
  stepId: string;
  round: number;
  branchId: string;
  dispatchId: string;
  assignmentId?: string;
  questionMessageId: string;
  target: 'leader' | 'human';
  /** 1-based question ordinal already spent on this dispatch. */
  continuation: number;
  question?: string;
  gateId?: string;
  providerSessionId?: string;
}

const MAX_QUESTION_RESUMES = 2;
const MAX_CONTINUATION = 3;
/** How often one wave may chase parked interactions before it has to move on. */
const MAX_DRAIN_PASSES = 4;

/** One claimed Leader-target question plus the context the Leader needs to answer it. */
interface ParkedQuestionClaim {
  record: ParkedInteractionRecord;
  deliveryId: string;
  questionMessageId: string;
  line: LeaderQuestionContextLine;
}

function parseLeaderAnswerTurnText(text: string): LeaderQuestionAnswerTurn | undefined {
  const fence = /```(?:json|JSON)?\s*([\s\S]*?)```/.exec(text ?? '');
  for (const candidate of [text ?? '', fence?.[1] ?? '']) {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start < 0 || end <= start) continue;
    try {
      const parsed = LeaderQuestionAnswerTurnSchema.safeParse(JSON.parse(candidate.slice(start, end + 1)));
      if (parsed.success) return parsed.data;
    } catch {
      // No JSON object on this answer turn: the question stays unanswered (never guessed).
    }
  }
  return undefined;
}

/** Coerce a durable gate decision string onto the HumanAssistanceResponse vocabulary. */
function normalizeGateDecision(
  value: string | undefined,
  fallback: HumanAssistanceResponse['decision'],
): HumanAssistanceResponse['decision'] {
  return value === 'resume' || value === 'abort' || value === 'override_instruction'
    ? value
    : fallback;
}

async function persistLeaderDispatch(
  ctx: Stage2HostContext,
  brief: TaskBrief,
  round: number,
  meta: LeaderDispatchMeta,
  options: { mailbox?: boolean } = {},
): Promise<{ brief: TaskBrief; document: string }> {
  const leaderMessage =
    brief.leaderMessage ?? `${brief.objective}\n\nLeader rationale: ${meta.reason}`;
  const designDocument =
    brief.designDocument ?? buildFallbackDesignDocument(brief, { round, ...meta });
  const artifactContent = [
    `# Stage 2 Leader Dispatch — Round ${round}`,
    '',
    `- Action: ${meta.action}`,
    `- Branch: ${brief.branchId}`,
    `- Loop Kind: ${brief.loopKind}`,
    `- Brief ID: ${brief.briefId}`,
    `- Base Candidate Ref: ${brief.baseCandidateRef ?? 'none (fresh branch)'}`,
    ...(meta.guardApplied ? [`- Guardrail Notes: ${meta.guardNotes.join('; ')}`] : []),
    '',
    '## Direct Message to Student',
    leaderMessage,
    '',
    '## Design Document & Architecture',
    designDocument,
    '',
    '## Constraints',
    brief.constraints.length > 0
      ? brief.constraints.map((constraint) => `- ${constraint}`).join('\n')
      : '- Preserve frozen mathematical semantics and pass double-golden + msSanitizer.',
  ].join('\n');

  if (ctx.collaborationV2 !== undefined) {
    // The durable mailbox owns the document artifact and the Leader→Student message
    // (`planWave` is the single write point), so the legacy JSONL writes are skipped:
    // importing both would duplicate every Inbox entry.
    return {
      brief: TaskBriefSchema.parse({ ...brief, leaderMessage, designDocument }),
      document: artifactContent,
    };
  }

  const enriched = {
    brief: TaskBriefSchema.parse({ ...brief, leaderMessage, designDocument }),
    document: artifactContent,
  };
  if (!ctx.collaboration || options.mailbox === false) {
    return enriched;
  }

  let artifact: { artifactId?: string; path?: string } = {};
  let messageId: string | undefined;
  if (ctx.collaboration) {
    try {
      const saved = await ctx.collaboration.saveArtifact({
        kind: 'leader_dispatch',
        name: `leader-dispatch-r${round}-${brief.branchId}`,
        content: artifactContent,
        extension: '.md',
        metadata: {
          briefId: brief.briefId,
          branchId: brief.branchId,
          round,
          action: meta.action,
          loopKind: brief.loopKind,
          reason: meta.reason,
          guardApplied: meta.guardApplied,
          guardNotes: [...meta.guardNotes],
        },
      });
      artifact = { artifactId: saved.artifactId, path: saved.path };
    } catch {
      artifact = {};
    }

    try {
      const message = await ctx.collaboration.postMessage({
        fromRole: 'stage2_leader',
        toRole: 'stage2_subagent',
        kind: 'brief',
        branchId: brief.branchId,
        subject: `Leader dispatch — round ${round} (${meta.action})`,
        body: [
          leaderMessage,
          '',
          `- Branch: ${brief.branchId}`,
          `- Loop Kind: ${brief.loopKind}`,
          `- Objective: ${brief.objective}`,
          `- Design Artifact: ${artifact.path ?? 'unavailable'}`,
        ].join('\n'),
        metadata: {
          channel: 'stage2_direct',
          briefId: brief.briefId,
          round,
          action: meta.action,
          loopKind: brief.loopKind,
          guardApplied: meta.guardApplied,
          guardNotes: [...meta.guardNotes],
          ...(artifact.artifactId ? { artifactId: artifact.artifactId } : {}),
          ...(artifact.path ? { artifactPath: artifact.path } : {}),
        },
      });
      messageId = message.messageId;
    } catch {
      messageId = undefined;
    }
  }
  void messageId;

  return {
    brief: TaskBriefSchema.parse({
      ...brief,
      leaderMessage,
      designDocument,
      ...(artifact.path ? { leaderArtifactPath: artifact.path } : {}),
    }),
    document: artifactContent,
  };
}

function buildCrossoverHints(
  state: LeaderStrategyCheckpoint,
  targetBranchId: string,
  config: LeaderSubagentConfig,
  refactorCases: readonly RagRefactorCase[],
): string[] {
  if (config.enableCrossBranchCrossover === false) {
    return [];
  }

  const hints: string[] = [];
  const siblingsWithPerf = state.branchPool
    .filter(
      (b) =>
        b.branchId !== targetBranchId &&
        b.bestLatencyUs !== undefined &&
        b.bestLatencyUs > 0 &&
        b.mechanismSummary,
    )
    .sort((a, b) => (a.bestLatencyUs ?? Infinity) - (b.bestLatencyUs ?? Infinity));

  for (const sib of siblingsWithPerf.slice(0, 2)) {
    hints.push(
      `Best sibling "${sib.branchId}" reached ${sib.bestLatencyUs!.toFixed(2)}us (bottleneck=${sib.bottleneck ?? 'unknown'}) using: ${sib.mechanismSummary}`,
    );
  }

  for (const rc of refactorCases.slice(0, 2)) {
    hints.push(`RAG pattern [${rc.id}]: ${rc.refactorAction}`);
  }

  return hints;
}

/**
 * Strategy B: Leader-Subagent Dual-Loop Strategy (`leader-subagent-dual-loop`).
 * Integrates K-Search Open/Closed branch pool scheduling, multi-branch parallel
 * execution (`Promise.allSettled`), ASCENDEVOLVE cross-branch mechanism crossover,
 * KernelBrain 4-rung multi-fidelity evaluation, and DRDebug bounded failure triage.
 */
export class LeaderSubagentDualLoopStrategy
  implements Stage2StrategyPlugin<LeaderSubagentConfig>
{
  readonly id = 'leader-subagent-dual-loop';
  readonly displayName = 'Leader-Subagent Dual-Loop Strategy';
  readonly version = '0.2.0';
  readonly configSchema = LeaderSubagentConfigSchema;
  readonly optionKeys = [
    'enableOuterLoop','enableRag','enableMultiFidelity','enableFailureTriage',
    'enableCrossBranchCrossover','parallelBranches','maxDebugRetries',
    'stagnationWindowW','minGainThreshold','maxBranchesK',
    'localEvalQuotaPerRound','maxTotalRounds',
  ];
  readonly capabilities: Stage2StrategyCapabilities = {
    supportsReworkResume: true,
    supportsMultiBranch: true,
    supportsLiveSteering: true,
    supportsCheckpointResume: true,
    supportsRagToggle: true,
    supportsOuterLoopToggle: true,
    supportsParallelExecution: true,
    supportsMultiFidelity: true,
  };

  private readonly pendingSteering: HumanSteeringMessage[] = [];
  private readonly pendingBranchSteering = new Map<string, HumanSteeringMessage[]>();
  private readonly activeSessions = new Set<AgentSessionHandle>();
  private leaderSession: AgentSessionHandle | undefined;
  private readonly branchSessions = new Map<string, AgentSessionHandle>();
  /** Host context of the current run; only used to reach the durable mailbox. */
  private host: Stage2HostContext | undefined;
  /** Gates this instance already announced (the durable row is the source of truth). */
  private readonly announcedGates = new Set<string>();
  private aborted = false;
  private abortReason: AbortReason | undefined;

  async onHumanSteering(message: HumanSteeringMessage): Promise<void> {
    const port = this.host?.collaborationV2;
    if (port?.postSteering !== undefined) {
      try {
        await port.postSteering({
          instruction: message.instruction,
          // A branch-addressed note goes to exactly that Student, never to every branch.
          targetRole: message.branchId !== undefined ? 'student' : 'leader',
          ...(message.branchId !== undefined ? { branchId: message.branchId } : {}),
          legacyMessageId: message.messageId,
          requestId: `stage2|steering|${message.messageId}`,
        });
        // The note is now durable and will be claimed by exactly one turn: keep the v1 queue
        // from injecting the same instruction a second time.
        this.dropMemorySteering(message.messageId);
        return;
      } catch {
        // Mailbox unavailable / no session for that branch yet: fall back to v1 routing.
      }
    }
    if (message.branchId !== undefined) {
      const session = this.branchSessions.get(message.branchId);
      if (session?.steer) {
        try {
          await session.steer(`[${message.messageId}] ${message.instruction}`);
          return;
        } catch {
          // Fall back to that branch's queue.
        }
      }
      const queue = this.pendingBranchSteering.get(message.branchId) ?? [];
      queue.push(message);
      this.pendingBranchSteering.set(message.branchId, queue);
      return;
    }
    if (this.leaderSession?.steer) {
      try {
        await this.leaderSession.steer(`[${message.messageId}] ${message.instruction}`);
        return;
      } catch {
        // Fall back to queuing for the next Leader turn.
      }
    }
    this.pendingSteering.push(message);
  }

  async onAbort(reason: AbortReason): Promise<void> {
    this.aborted = true;
    this.abortReason = reason;
    const sessions = Array.from(this.activeSessions);
    await Promise.allSettled(
      sessions.map(async (s) => {
        try {
          await s.abort(reason.message);
        } catch {
          // Ignore session abort errors during teardown.
        }
      }),
    );
  }

  private isInterrupted(ctx: Stage2HostContext): boolean {
    return this.aborted || ctx.abortSignal.aborted;
  }

  private registerLeaderSession(session: AgentSessionHandle): void {
    this.activeSessions.add(session);
    this.leaderSession = session;
  }

  private registerBranchSession(branchId: string, session: AgentSessionHandle): void {
    this.activeSessions.add(session);
    this.branchSessions.set(branchId, session);
  }

  private unregisterSession(session: AgentSessionHandle): void {
    this.activeSessions.delete(session);
    if (this.leaderSession === session) {
      this.leaderSession = undefined;
    }
    for (const [branchId, candidate] of this.branchSessions) {
      if (candidate === session) {
        this.branchSessions.delete(branchId);
      }
    }
  }

  private consumeBranchSteering(branchId: string): HumanSteeringMessage[] {
    const queued = this.pendingBranchSteering.get(branchId) ?? [];
    this.pendingBranchSteering.delete(branchId);
    return queued;
  }

  /** Drop a note the durable mailbox already owns (dedupe across the v1 queues). */
  private dropMemorySteering(messageId: string): void {
    const kept = this.pendingSteering.filter((entry) => entry.messageId !== messageId);
    if (kept.length !== this.pendingSteering.length) {
      this.pendingSteering.splice(0, this.pendingSteering.length, ...kept);
    }
    for (const [branchId, queue] of this.pendingBranchSteering) {
      const next = queue.filter((entry) => entry.messageId !== messageId);
      if (next.length === queue.length) continue;
      if (next.length === 0) this.pendingBranchSteering.delete(branchId);
      else this.pendingBranchSteering.set(branchId, next);
    }
  }

  private async saveCheckpoint(
    ctx: Stage2HostContext,
    state: LeaderStrategyCheckpoint,
  ): Promise<void> {
    this.refreshPriorities(state);
    state.publicSnapshot = Stage2PublicSnapshotSchema.parse({
      strategyId: this.id,
      activeBranchId: state.activeBranchId,
      branches: state.branchPool.map((b) => ({
        branchId: b.branchId,
        status: b.status,
        priorityScore: b.priorityScore,
        bestLatencyUs: b.bestLatencyUs,
        bestCandidateRef: b.bestCandidateRef,
        stagnationCount: b.stagnationCount,
        bottleneck: b.bottleneck,
        mechanismSummary: b.mechanismSummary,
      })),
      rungStats: { ...state.rungStats },
      deadEnds: state.deadEndDirections.map((d) => ({
        direction: d.direction,
        reason: d.reason,
        round: d.round,
      })),
      triageHistory: [...state.triageHistory],
    });
    await ctx.state.saveStrategyCheckpoint(state);
  }

  private refreshPriorities(state: LeaderStrategyCheckpoint): void {
    const globalBestUs = state.globalBest?.metrics.medianLatencyUs;
    for (const branch of state.branchPool) {
      branch.priorityScore = computeBranchPriority(branch, globalBestUs, state.currentRound);
    }
  }

    createInstance(): LeaderSubagentDualLoopStrategy {
    return new LeaderSubagentDualLoopStrategy();
  }

async execute(ctx: Stage2HostContext, rawConfig: LeaderSubagentConfig): Promise<Stage2Outcome> {
    const config = LeaderSubagentConfigSchema.parse(rawConfig ?? {});
    this.aborted = false;
    this.abortReason = undefined;
    this.activeSessions.clear();
    this.leaderSession = undefined;
    this.branchSessions.clear();
    this.announcedGates.clear();
    this.host = ctx;

    const loaded = await ctx.state.loadStrategyCheckpoint<LeaderStrategyCheckpoint>();
    const state = this.initializeState(ctx, loaded);

    if (this.isInterrupted(ctx)) {
      await this.saveCheckpoint(ctx, state);
      return { kind: 'interrupted', checkpointSaved: true };
    }

    // Ensure initial branch & operator project exist.
    const activeBranchState = await this.ensureBranchReady(ctx, state, state.activeBranchId);
    if (!activeBranchState.ok) {
      return activeBranchState.failure;
    }

    // Seed initial parallel open branches when parallelBranches > 1 and strategy maxBranchesK permit.
    if (
      config.parallelBranches > 1 &&
      config.enableOuterLoop &&
      state.currentRound === 0 &&
      !ctx.reworkDiagnostic
    ) {
      const desiredInitial = Math.min(config.parallelBranches, config.maxBranchesK);
      if (desiredInitial >= 2) {
        while (state.branchPool.length < desiredInitial) {
          const branchName = `arch-${state.nextBranchIndex}`;
          state.nextBranchIndex += 1;
          const seeded = await this.ensureBranchReady(ctx, state, branchName);
          if (!seeded.ok) {
            break;
          }
        }
      }
    }

    // Initial static CANN spec recall (only once per task, gated by enableRag).
    if (!state.staticSpecsQueried && config.enableRag && ctx.rag.enabled) {
      state.staticSpecs = await queryInitialStaticSpecs(ctx, config);
      state.staticSpecsQueried = true;
      await this.saveCheckpoint(ctx, state);
    }

    const leaderHarness = ctx.harnesses.resolveForRole('stage2_leader');
    const leaderStaticBrief = buildLeaderStaticBrief(ctx, state.staticSpecs, config);

    // 阶段3: parked dispatches of a previous incarnation are answered/resumed before any new
    // wave is planned, so an already-delivered answer never waits for another round.
    if (ctx.collaborationV2 !== undefined && (state.parked?.length ?? 0) > 0) {
      const restart: WaveStatus = {
        interrupted: false,
        successful: false,
        degraded: [],
        parked: [],
        closed: [],
      };
      const drained = await this.drainParkedInteractions(
        ctx,
        state,
        config,
        leaderHarness,
        leaderStaticBrief,
        restart,
      );
      const note = [
        restart.degraded.length > 0
          ? `Mailbox degraded (parked dispatch): ${restart.degraded.join('; ')}`
          : undefined,
        restart.parked.length > 0 ? `Still parked: ${restart.parked.join('; ')}` : undefined,
        restart.closed.length > 0 ? `Closed parked: ${restart.closed.join('; ')}` : undefined,
      ]
        .filter((line) => line !== undefined)
        .join(' | ');
      if (note.length > 0) {
        state.lastFeedback = [state.lastFeedback, note]
          .filter((line) => line !== undefined && line.length > 0)
          .join(' | ')
          .slice(0, 900);
      }
      await this.saveCheckpoint(ctx, state);
      if (drained.interrupted || restart.degraded.length > 0) {
        return { kind: 'interrupted', checkpointSaved: true };
      }
    }

    while (state.roundsInRevision < config.maxTotalRounds) {
      if (this.isInterrupted(ctx)) {
        await this.saveCheckpoint(ctx, state);
        return { kind: 'interrupted', checkpointSaved: true };
      }

      // K-Search: recompute branch priorities and pick highest-scoring open branch.
      this.refreshPriorities(state);
      const parkedBranchIds = new Set((state.parked ?? []).map((record) => record.branchId));
      let openBranches = state.branchPool
        .filter((b) => b.status === 'open' && !parkedBranchIds.has(b.branchId))
        .sort((a, b) => b.priorityScore - a.priorityScore);

      if (openBranches.length === 0) {
        // Reopen best non-pruned (or best overall) branch so execution never deadlocks.
        const fallback = [...state.branchPool]
          .filter((branch) => !parkedBranchIds.has(branch.branchId))
          .sort((a, b) => (a.bestLatencyUs ?? Infinity) - (b.bestLatencyUs ?? Infinity))[0];
        if (fallback) {
          fallback.status = 'open';
          fallback.stagnationCount = 0;
          this.refreshPriorities(state);
          openBranches = [fallback];
        }
      }

      if (openBranches.length === 0) {
        // Every runnable branch is durably parked. Stop without starting another Student;
        // the answer or human gate resolution resumes the same dispatch from the checkpoint.
        if (parkedBranchIds.size > 0 && state.currentRound < config.maxTotalRounds) {
          state.lastFeedback = `Waiting for durable answers on: ${[...parkedBranchIds].join(', ')}`;
          await this.saveCheckpoint(ctx, state);
          return { kind: 'interrupted', checkpointSaved: true };
        }
        break;
      }

      state.activeBranchId = openBranches[0]?.branchId ?? state.activeBranchId;
      const activeBranch = this.requireBranchState(state, state.activeBranchId);
      const stagnation = analyzeStagnation(
        state.history,
        config.stagnationWindowW,
        config.minGainThreshold,
        state.activeBranchId,
      );

      const effectiveMaxBranches = config.maxBranchesK;
      let refactorCases: RagRefactorCase[] = state.lastRefactorCases;
      if (
        stagnation.isStagnant &&
        config.enableOuterLoop &&
        state.branchPool.length < effectiveMaxBranches
      ) {
        refactorCases = await queryOuterLoopRefactorCases(
          ctx,
          config,
          stagnation.lastBottleneck ?? activeBranch.bottleneck ?? state.initialBottleneck,
        );
        state.lastRefactorCases = refactorCases;
      }

      const antiPatterns = await queryBranchAntiPatterns(ctx, {
        enableRag: config.enableRag,
        failureClass: activeBranch.lastFailureClass,
        bottleneck: activeBranch.bottleneck ?? state.initialBottleneck,
        refactorCases,
      });

      const steeringBatch = this.pendingSteering.splice(0, this.pendingSteering.length);
      const nextRound = state.currentRound + 1;

      let primaryBranch = activeBranch;
      let primaryBrief: TaskBrief;
      let primaryLeaderDispatch: LeaderDispatchMeta | undefined;
      let canRunParallelAfterDecision =
        config.parallelBranches > 1 &&
        openBranches.length >= 2 &&
        !(ctx.reworkDiagnostic && !state.reworkResolvedInRevision);

      if (activeBranch.pendingDebugResume) {
        primaryBrief = this.buildDebugResumeBrief(ctx, activeBranch, nextRound, config);
      } else {
        const crossoverHints = buildCrossoverHints(
          state,
          activeBranch.branchId,
          config,
          refactorCases,
        );

        // 阶段3: durable steering is claimed for exactly this Leader round, and the parked
        // questions/gates are shown as context only (reads never consume anything).
        const durableSteering = await this.claimLeaderSteering(ctx, nextRound);
        for (const note of durableSteering) {
          if (note.legacyMessageId !== undefined) {
            this.dropMemorySteering(note.legacyMessageId);
          }
        }
        const openQuestions = await this.openQuestionLines(ctx, state);
        const openGates = await this.pendingGateLines(ctx);

        const decisionResult = await this.invokeLeaderDecision(
          ctx,
          leaderHarness,
          leaderStaticBrief,
          state,
          activeBranch,
          stagnation,
          refactorCases,
          antiPatterns,
          crossoverHints,
          steeringBatch,
          nextRound,
          config,
          { durableSteering, openQuestions, openGates },
        );

        await this.releaseLeaderSteering(
          ctx,
          durableSteering,
          decisionResult.interrupted
            ? decisionResult.harnessStarted === true
              ? 'unknown'
              : 'pending'
            : 'acked',
          decisionResult.interrupted
            ? 'Leader decision turn was interrupted'
            : 'steering injected into the Leader decision prompt',
        );

        if (decisionResult.interrupted) {
          await this.saveCheckpoint(ctx, state);
          return { kind: 'interrupted', checkpointSaved: true };
        }

        if (decisionResult.fatalFailure) {
          await this.saveCheckpoint(ctx, state);
          return {
            kind: 'failed',
            ...decisionResult.fatalFailure,
          };
        }

        const policyState: LeaderPolicyState = {
          stageRevision: state.stageRevision,
          currentRound: state.currentRound,
          roundsInRevision: state.roundsInRevision,
          activeBranchId: state.activeBranchId,
          nextBranchIndex: state.nextBranchIndex,
          existingBranchIds: state.branchPool.map((b) => b.branchId),
          branchesCount: state.branchPool.length,
          activeBranchBest: activeBranch.bestCandidate,
          globalBest: state.globalBest,
          initialBottleneck: state.initialBottleneck,
          reworkResolvedInRevision: state.reworkResolvedInRevision,
          history: state.history,
        };

        const guarded = guardLeaderDecision(decisionResult.decision, ctx, policyState, config);

        if (guarded.action === 'converge') {
          await this.saveCheckpoint(ctx, state);
          const best = state.globalBest!;
          return {
            kind: 'candidate_ready',
            candidateId: best.candidateId,
            branchId: best.branchId,
            candidateRef: best.candidateRef,
            metricsSummary: best.metrics,
            experienceDraft: guarded.experienceDraft,
          };
        }

        if (guarded.action === 'request_human') {
          const requestId = `req-${ctx.taskId}-r${ctx.stageRevision}-${nextRound}`;
          const suggestedActions = guarded.suggestedActions ?? [
            'Provide implementation hint',
            'Abort task',
          ];
          // 阶段3: the request is a durable gate first, so the Inbox can answer it and a
          // restart can see that the strategy is waiting on a human. Without a mailbox (or
          // when the gate cannot be written) this stays the legacy blocking wait.
          const gate = await this.openHumanGate(ctx, state, {
            assistanceRequestId: requestId,
            reason: guarded.reason,
            suggestedActions,
            branchId: state.activeBranchId,
          });
          // A gate resolved before this turn ran again (offline Inbox answer) already holds
          // the human decision: adopt it instead of blocking on a wait nobody will answer.
          const preResolved = gate !== undefined && gate.status !== 'pending';
          let response: HumanAssistanceResponse;
          let durableDecision: HumanAssistanceResponse['decision'];
          if (preResolved) {
            durableDecision =
              gate.decision === 'resume' || gate.decision === 'override_instruction'
                ? gate.decision
                : 'abort';
            response = {
              requestId,
              decision: durableDecision,
              ...(gate.instruction !== undefined ? { instruction: gate.instruction } : {}),
              respondedAt: gate.resolvedAt ?? new Date().toISOString(),
            };
          } else {
            await ctx.state.emitEvent({
              kind: 'human.assistance_requested',
              requestId,
              reason: guarded.reason,
              suggestedActions,
            });
            response = await ctx.state.requestHumanAssistance({
              requestId,
              branchId: state.activeBranchId,
              reason: guarded.reason,
              suggestedActions,
              contextSummary: state.lastFeedback,
            });
            const receipt = await this.resolveHumanGateDurable(
              ctx,
              state,
              requestId,
              response.decision,
              {
                ...(response.instruction !== undefined
                  ? { instruction: response.instruction }
                  : {}),
                ...(response.selectedAction !== undefined
                  ? { selectedAction: response.selectedAction }
                  : {}),
              },
            );
            // The durable winner is authoritative when a concurrent responder won the CAS.
            durableDecision = normalizeGateDecision(receipt?.decision, response.decision);
          }

          if (durableDecision === 'abort') {
            // The gate is already resolved (by this turn or a concurrent responder); never
            // leave it pending behind a blocked outcome.
            await this.saveCheckpoint(ctx, state);
            return {
              kind: 'blocked_needs_human',
              reason: guarded.reason,
              suggestedActions,
            };
          }

          if (
            gate === undefined &&
            durableDecision === 'override_instruction' &&
            response.instruction
          ) {
            // A durable mailbox already turns the override into Leader steering; the
            // in-memory queue is only the fallback when no gate could be written.
            this.pendingSteering.push({
              messageId: `assist-${requestId}`,
              taskId: ctx.taskId,
              branchId: state.activeBranchId,
              instruction: response.instruction,
              createdAt: response.respondedAt,
            });
          }
          continue;
        }

        if (guarded.action === 'report_coordinator') {
          const feedback = Stage2CoordinatorFeedbackEventSchema.parse({
            kind: 'coordinator.feedback',
            feedbackId: `fb-${ctx.taskId}-r${ctx.stageRevision}-${nextRound}-${Date.now().toString(36)}`,
            fromRole: 'stage2_leader',
            category: guarded.feedbackCategory ?? 'strategy_blocked',
            summary: guarded.reason,
            ...(guarded.feedbackDetails !== undefined
              ? { details: guarded.feedbackDetails }
              : {}),
            branchId: state.activeBranchId,
            blocking: true,
            suggestedActions:
              guarded.suggestedActions && guarded.suggestedActions.length > 0
                ? guarded.suggestedActions
                : [
                    'Inspect coordinator feedback and decide whether to revise the frozen specification',
                    'Reopen Stage 1, adjust the spec/test manifest, then re-freeze and resume Stage 2',
                  ],
            createdAt: new Date().toISOString(),
          });
          await ctx.state.emitEvent(feedback);
          await this.saveCheckpoint(ctx, state);
          return {
            kind: 'escalated_to_coordinator',
            feedbackId: feedback.feedbackId,
            fromRole: feedback.fromRole,
            category: feedback.category,
            reason: feedback.summary,
            ...(feedback.details !== undefined ? { details: feedback.details } : {}),
            branchId: state.activeBranchId,
            suggestedActions: feedback.suggestedActions,
          };
        }

        primaryBrief = guarded.taskBrief!;
        primaryLeaderDispatch = {
          action: guarded.action,
          reason: guarded.reason,
          guardApplied: guarded.guardApplied,
          guardNotes: guarded.guardNotes,
        };

        if (guarded.action === 'trigger_outer_refactor') {
          const fromBranchId = state.activeBranchId;
          const fromBranch = activeBranch;
          const newBranchId = guarded.newBranchName ?? `arch-${state.nextBranchIndex}`;
          state.nextBranchIndex += 1;

          // Mark stagnant source branch in serial mode, or retain promising branch as open for parallel exploration.
          if (config.parallelBranches <= 1 && stagnation.isStagnant) {
            fromBranch.status = 'stagnated';
          } else if (
            fromBranch.stagnationCount >= config.stagnationWindowW * 2 &&
            state.globalBest?.branchId !== fromBranch.branchId
          ) {
            fromBranch.status = 'stagnated';
          }

          const baseRef = primaryBrief.baseCandidateRef ?? state.globalBest?.candidateRef;
          const created = await this.ensureBranchReady(ctx, state, newBranchId, baseRef);
          if (!created.ok) {
            return created.failure;
          }
          primaryBranch = created.branchState;
          state.activeBranchId = newBranchId;

          await ctx.state.emitEvent({
            kind: 'outer_loop.triggered',
            fromBranchId,
            toBranchId: newBranchId,
            stagnationRounds: stagnation.stagnationRounds,
            primaryBottleneck:
              stagnation.lastBottleneck ?? fromBranch.bottleneck ?? state.initialBottleneck,
            reason: guarded.reason,
          });

          if (
            config.enableRag &&
            ctx.rag.enabled &&
            refactorCases.length > 0 &&
            primaryBrief.ragSnippets.length === 0
          ) {
            primaryBrief = {
              ...primaryBrief,
              ragSnippets: refactorCasesToSnippets(refactorCases),
            };
          }

          const currentOpen = state.branchPool.filter((b) => b.status === 'open');
          canRunParallelAfterDecision =
            config.parallelBranches > 1 &&
            currentOpen.length >= 2 &&
            !(ctx.reworkDiagnostic && !state.reworkResolvedInRevision);
        }

        if (primaryLeaderDispatch) {
          if (ctx.collaborationV2) {
            // v2: only enrich the brief; `commitLeaderWave` below is the single write point.
            primaryBrief = (
              await persistLeaderDispatch(ctx, primaryBrief, nextRound, primaryLeaderDispatch, {
                mailbox: false,
              })
            ).brief;
          } else {
            primaryBrief = (
              await persistLeaderDispatch(ctx, primaryBrief, nextRound, primaryLeaderDispatch, {
                mailbox: true,
              })
            ).brief;
          }
        }
      }

      // Build wave of 1 (serial) or up to min(parallelBranches, openBranches) (parallel Promise.allSettled).
      const remainingRounds = Math.max(1, config.maxTotalRounds - state.roundsInRevision);
      const maxWave = canRunParallelAfterDecision
        ? Math.min(config.parallelBranches, remainingRounds)
        : 1;

      const waveStepId = `stage2.r${ctx.stageRevision}.round${nextRound}`;
      const waveBranches: WaveEntry[] = [
        {
          branch: primaryBranch,
          brief: primaryBrief,
          roundNum: nextRound,
          document: '',
          stepId: waveStepId,
          dispatch:
            primaryLeaderDispatch ??
            ({
              action: 'dispatch_inner',
              reason: activeBranch.pendingDebugResume
                ? `DRDebug resume on ${activeBranch.branchId}`
                : `Leader dispatch round ${nextRound}`,
              guardApplied: false,
              guardNotes: [],
            } satisfies LeaderDispatchMeta),
        },
      ];

      if (maxWave > 1) {
        const extraOpen = state.branchPool
          .filter(
            (b) =>
              b.status === 'open' &&
              b.branchId !== primaryBranch.branchId &&
              !parkedBranchIds.has(b.branchId),
          )
          .sort((a, b) => b.priorityScore - a.priorityScore)
          .slice(0, maxWave - 1);

        for (let idx = 0; idx < extraOpen.length; idx += 1) {
          const sib = extraOpen[idx]!;
          const sibReady = await this.ensureBranchReady(ctx, state, sib.branchId);
          if (!sibReady.ok) {
            continue;
          }
          const sibRound = nextRound + idx + 1;
          const sibBrief = sib.pendingDebugResume
            ? this.buildDebugResumeBrief(ctx, sib, sibRound, config)
            : this.buildParallelSiblingBrief(ctx, state, sib, sibRound, refactorCases, config);
          waveBranches.push({
            branch: sibReady.branchState,
            brief: sibBrief,
            roundNum: sibRound,
            document: '',
            stepId: waveStepId,
            dispatch: {
              action: 'dispatch_inner',
              reason: sib.pendingDebugResume
                ? `DRDebug resume on ${sib.branchId}`
                : `Parallel exploration on ${sib.branchId}`,
              guardApplied: false,
              guardNotes: [],
            },
          });
        }
      }

      // Every Leader brief path (main dispatch, outer-refactor sibling, debug resume and
      // parallel wave) is committed through the durable mailbox before a harness starts.
      const degradedDispatches: string[] = [];
      const recoveredDispatches: string[] = [];
      const runnable: WaveEntry[] = [];
      const runnableIndex = new Map<WaveEntry, number>();
      if (ctx.collaborationV2 !== undefined) {
        for (const entry of waveBranches) {
          const prepared = await persistLeaderDispatch(ctx, entry.brief, entry.roundNum, entry.dispatch, {
            mailbox: false,
          });
          entry.brief = prepared.brief;
          entry.document = prepared.document;
        }
        const committed = await this.commitLeaderWave(ctx, waveStepId, waveBranches);
        if (committed.failed !== undefined) {
          await this.saveCheckpoint(ctx, state);
          return {
            kind: 'interrupted',
            checkpointSaved: true,
          };
        }
        for (let idx = 0; idx < waveBranches.length; idx += 1) {
          const entry = waveBranches[idx]!;
          const slot = committed.slots.get(idx);
          entry.slot = slot;
          if (slot === undefined) {
            continue;
          }
          // Read the dispatch back: the Student prompt must use the persisted brief and
          // the persisted document path, not the in-memory composition.
          const dispatchArtifact = slot.artifacts.find(
            (artifact) => artifact.kind === 'leader_dispatch',
          );
          entry.brief = TaskBriefSchema.parse({
            ...slot.brief,
            ...(dispatchArtifact !== undefined ? { leaderArtifactPath: dispatchArtifact.path } : {}),
          });
          if (slot.settled) {
            // A previous incarnation already finished this dispatch: never re-run it,
            // but keep the recovered report visible to the Leader.
            recoveredDispatches.push(
              `round ${entry.roundNum} on ${entry.brief.branchId}: dispatch ${slot.dispatchId} already ${slot.state}`,
            );
            this.recordRecoveredDispatch(state, entry, slot);
            continue;
          }
          runnableIndex.set(entry, runnable.length);
          runnable.push(entry);
        }
      } else {
        for (const entry of waveBranches) {
          runnableIndex.set(entry, runnable.length);
          runnable.push(entry);
        }
      }

      // Execute single or parallel wave via Promise.allSettled
      const waveResults = await Promise.allSettled(
        runnable.map(async (item, idx) => {
          const branchWorkspace: BranchWorkspaceHandle = {
            branchId: item.branch.branchId,
            worktreePath: item.branch.worktreePath,
            baseCandidateRef: item.branch.baseCandidateRef,
            headCandidateRef: item.branch.bestCandidate?.candidateRef,
            createdAt: new Date().toISOString(),
          };
          const crossoverHints = buildCrossoverHints(
            state,
            item.branch.branchId,
            config,
            refactorCases,
          );
          const sessionHooks: {
            onSessionStarted: (s: AgentSessionHandle) => void;
            onSessionEnded: () => void;
          } = (() => {
            let captured: AgentSessionHandle | undefined;
            return {
              onSessionStarted: (s: AgentSessionHandle) => {
                captured = s;
                this.registerBranchSession(item.branch.branchId, s);
              },
              onSessionEnded: () => {
                if (captured) {
                  this.unregisterSession(captured);
                }
              },
            };
          })();

          // 阶段3: persistent steering for exactly this branch/dispatch. Claiming here (before
          // `beginTurn`) means the note can only be injected by this Student, once.
          const claimedSteering = await this.claimStudentSteering(ctx, item);
          for (const note of claimedSteering) {
            if (note.legacyMessageId !== undefined) {
              this.dropMemorySteering(note.legacyMessageId);
            }
          }

          return runSubagentBrief(ctx, item.brief, config, {
            round: item.roundNum,
            branchWorkspace,
            bestCandidateOnBranch: item.branch.bestCandidate,
            firstLatencyOnBranchUs: item.branch.firstLatencyUs,
            pendingSteering: [
              ...(idx === 0 ? steeringBatch : []),
              ...this.consumeBranchSteering(item.branch.branchId),
            ],
            ...(claimedSteering.length > 0 ? { claimedSteering } : {}),
            reworkDiagnostic:
              ctx.reworkDiagnostic && !state.reworkResolvedInRevision
                ? ctx.reworkDiagnostic
                : undefined,
            lastFeedback: item.branch.triageFeedback ? undefined : state.lastFeedback,
            triageFeedback: item.branch.triageFeedback,
            resumeSessionId: item.branch.pendingDebugResume
              ? item.branch.lastSessionId
              : undefined,
            consecutiveDebugRetries: item.branch.consecutiveDebugRetries,
            canOuterRefactor:
              config.enableOuterLoop &&
              state.branchPool.length < effectiveMaxBranches,
            deadEndDirections: state.deadEndDirections,
            antiPatterns,
            crossoverHints,
            workspaceFiles: item.branch.workspaceFiles,
            rungStats: state.rungStats,
            recentHistory: state.history,
            onSessionStarted: sessionHooks.onSessionStarted,
            onSessionEnded: sessionHooks.onSessionEnded,
            isAborted: () => this.aborted,
            ...(item.slot !== undefined ? { dispatch: item.slot } : {}),
            stepId: waveStepId,
          });
        }),
      );

      // Map the executed results back onto plan order (skipped slots stay undefined).
      const settledResults: Array<
        PromiseSettledResult<RunSubagentBriefResult> | undefined
      > = waveBranches.map(() => undefined);
      for (const [entry, runIdx] of runnableIndex) {
        const planIdx = waveBranches.indexOf(entry);
        const result = waveResults[runIdx];
        if (planIdx >= 0 && result !== undefined) {
          settledResults[planIdx] = result;
        }
      }

      const status: WaveStatus = {
        interrupted: false,
        successful: false,
        degraded: degradedDispatches,
        parked: [],
        closed: [],
      };

      // Fix the baseline in plan order over the whole wave, never by completion order.
      let waveBaseline:
        | { baselineLatencyUs: number; firstCandidateLatencyUs: number }
        | undefined;
      if (ctx.toolchain.persistBaselineSample !== undefined) {
        for (let planIdx = 0; planIdx < waveBranches.length; planIdx += 1) {
          const settledCandidate = settledResults[planIdx];
          if (settledCandidate === undefined || settledCandidate.status !== 'fulfilled') {
            continue;
          }
          const candidate = settledCandidate.value;
          if (
            candidate.interrupted ||
            candidate.fatalFailure !== undefined ||
            candidate.profileValid !== true ||
            candidate.profileLatencyUs === undefined ||
            candidate.profileLatencyUs <= 0 ||
            candidate.metrics?.accuracyPassed !== true ||
            candidate.metrics.sanitizerZeroError !== true
          ) {
            continue;
          }
          waveBaseline = await ctx.toolchain.persistBaselineSample(
            candidate.profileLatencyUs,
          );
          break;
        }
      }

      for (let idx = 0; idx < waveBranches.length; idx += 1) {
        await this.settleWaveEntry(
          ctx,
          state,
          config,
          waveBranches[idx]!,
          settledResults[idx],
          waveBaseline,
          status,
        );
      }

      // 阶段3: a parked Student is answered and resumed on the SAME dispatch before the next
      // Leader decision, while sibling dispatches that already settled stay untouched.
      if (ctx.collaborationV2 !== undefined && (state.parked?.length ?? 0) > 0) {
        const drained = await this.drainParkedInteractions(
          ctx,
          state,
          config,
          leaderHarness,
          leaderStaticBrief,
          status,
        );
        if (drained.interrupted) status.interrupted = true;
      }

      const parkNote =
        status.parked.length > 0 || status.closed.length > 0
          ? [
              status.parked.length > 0
                ? `Parked ${status.parked.length} dispatch(es) on Student questions: ${status.parked.join('; ')}`
                : undefined,
              status.closed.length > 0
                ? `Closed ${status.closed.length} parked dispatch(es): ${status.closed.join('; ')}`
                : undefined,
            ]
              .filter((line) => line !== undefined)
              .join(' | ')
          : undefined;

      if (recoveredDispatches.length > 0) {
        state.lastFeedback = [
          state.lastFeedback,
          `Recovered ${recoveredDispatches.length} settled dispatch(es) from the durable mailbox: ${recoveredDispatches.join('; ')}`,
        ]
          .filter((line) => line !== undefined && line.length > 0)
          .join(' | ')
          .slice(0, 900);
      }

      if (parkNote !== undefined) {
        state.lastFeedback = [state.lastFeedback, parkNote]
          .filter((line) => line !== undefined && line.length > 0)
          .join(' | ')
          .slice(0, 900);
      }

      if (status.degraded.length > 0) {
        // Explicit degrade: the mailbox could not prove these Student reports, so pause
        // the round on the checkpoint instead of planning on unproven dispatch state.
        state.lastFeedback =
          `Collaboration mailbox degraded (report commit failed): ${status.degraded.join('; ')}` +
          (parkNote !== undefined ? ` | ${parkNote}` : '');
        state.lastFeedback = state.lastFeedback.slice(0, 900);
        await this.saveCheckpoint(ctx, state);
        return { kind: 'interrupted', checkpointSaved: true };
      }

      if (status.interrupted) {
        await this.saveCheckpoint(ctx, state);
        return { kind: 'interrupted', checkpointSaved: true };
      }

      if (status.toolFailure !== undefined && !status.successful && status.fatal === undefined) {
        await this.saveCheckpoint(ctx, state);
        return {
          kind: 'failed',
          errorCode: 'TOOLCHAIN_TOOL_ERROR',
          retryable: true,
          message: `Host tool failure: ${status.toolFailure}. Current candidates are preserved; host evaluation is pending.`,
        };
      }

      if (status.fatal !== undefined) {
        await this.saveCheckpoint(ctx, state);
        return {
          kind: 'failed',
          ...status.fatal,
        };
      }

      await this.saveCheckpoint(ctx, state);

      if (
        isExplicitTargetMet(ctx.frozenContract, state.globalBest?.metrics) &&
        (!ctx.reworkDiagnostic || state.reworkResolvedInRevision)
      ) {
        const best = state.globalBest!;
        return {
          kind: 'candidate_ready',
          candidateId: best.candidateId,
          branchId: best.branchId,
          candidateRef: best.candidateRef,
          metricsSummary: best.metrics,
          experienceDraft: synthesizeExperienceDraft(ctx, {
            globalBest: best,
            initialBottleneck: state.initialBottleneck,
            history: state.history,
          }),
        };
      }
    }

    if (
      ctx.frozenContract.deliveryMode.kind === 'budget_optimal' &&
      state.globalBest &&
      (!ctx.reworkDiagnostic || state.reworkResolvedInRevision)
    ) {
      const best = state.globalBest;
      return {
        kind: 'candidate_ready',
        candidateId: best.candidateId,
        branchId: best.branchId,
        candidateRef: best.candidateRef,
        metricsSummary: best.metrics,
        experienceDraft: synthesizeExperienceDraft(ctx, {
          globalBest: best,
          initialBottleneck: state.initialBottleneck,
          history: state.history,
        }),
      };
    }

    return {
      kind: 'budget_exhausted',
      bestCandidateRef: state.globalBest?.candidateRef,
          candidateId: state.globalBest?.candidateId,
          branchId: state.globalBest?.branchId,
          metrics: state.globalBest?.metrics,
      summary: `Reached maxTotalRounds=${config.maxTotalRounds} without satisfying convergence criteria.`,
    };
  }

  private buildDebugResumeBrief(
    ctx: Stage2HostContext,
    branch: BranchPoolEntry,
    round: number,
    config: LeaderSubagentConfig,
  ): TaskBrief {
    const loopKind = ctx.reworkDiagnostic ? 'rework_fix' : branch.bestCandidate ? 'inner_tuning' : 'initial_impl';
    return TaskBriefSchema.parse({
      briefId: `brief-debug-${ctx.taskId}-r${ctx.stageRevision}-${round}-${branch.branchId}`,
      branchId: branch.branchId,
      baseCandidateRef: branch.bestCandidateRef,
      loopKind,
      objective: `DRDebug repair (${branch.lastFailureClass ?? 'fault'}) on ${branch.branchId}: reproduce -> diagnose -> patch -> validate while preserving valid kernel structure.`,
      ragSnippets: [],
      constraints: [
        'Keep existing structural intent; repair only the diagnosed compiler, memory, or near-miss accuracy fault.',
        'Do not modify files under the read-only frozen directory.',
      ],
      maxLocalEvalBudget: config.localEvalQuotaPerRound,
    });
  }

  private buildParallelSiblingBrief(
    ctx: Stage2HostContext,
    state: LeaderStrategyCheckpoint,
    branch: BranchPoolEntry,
    round: number,
    refactorCases: readonly RagRefactorCase[],
    config: LeaderSubagentConfig,
  ): TaskBrief {
    const hints = buildCrossoverHints(state, branch.branchId, config, refactorCases);
    const hintNote = hints.length > 0 ? ` Apply crossover insights: ${hints[0]}` : '';
    const objective = branch.bestCandidate
      ? `Explore independent inner-loop optimization on ${branch.branchId} targeting bottleneck=${branch.bottleneck ?? 'balanced'}.${hintNote}`
      : `Implement distinct ${ctx.frozenContract.operatorName} kernel variant on ${branch.branchId} exploring ${branch.bottleneck ?? 'vector/UB tiling'}.${hintNote}`;

    return TaskBriefSchema.parse({
      briefId: `brief-par-${ctx.taskId}-r${ctx.stageRevision}-${round}-${branch.branchId}`,
      branchId: branch.branchId,
      baseCandidateRef: branch.bestCandidateRef ?? state.globalBest?.candidateRef,
      loopKind: branch.bestCandidate ? 'inner_tuning' : 'initial_impl',
      objective,
      ragSnippets:
        config.enableRag && ctx.rag.enabled && refactorCases.length > 0
          ? refactorCasesToSnippets(refactorCases.slice(0, 2))
          : [],
      constraints: [
        'Preserve frozen mathematical semantics and pass double-golden + msSanitizer.',
        'Do not modify files under the read-only frozen directory.',
      ],
      maxLocalEvalBudget: config.localEvalQuotaPerRound,
    });
  }

  private applySubagentOutcome(
    ctx: Stage2HostContext,
    state: LeaderStrategyCheckpoint,
    targetBranchState: BranchPoolEntry,
    targetBrief: TaskBrief,
    round: number,
    subagentOutcome: RunSubagentBriefResult,
    config: LeaderSubagentConfig,
  ): void {
    state.currentRound = Math.max(state.currentRound, round);
    state.roundsInRevision += 1;
    targetBranchState.attempts += 1;

    state.history.push({
      round,
      branchId: targetBrief.branchId,
      loopKind: targetBrief.loopKind,
      summary: subagentOutcome.summary,
      ...(subagentOutcome.studentReport ? { studentReport: subagentOutcome.studentReport } : {}),
    });

    if (subagentOutcome.summary.outcome === 'tool_error') {
      state.lastFeedback = subagentOutcome.summary.changeSummary;
      return;
    }

    if (!state.initialBottleneck && subagentOutcome.summary.profilingFeatures) {
      state.initialBottleneck = subagentOutcome.summary.profilingFeatures.primaryBottleneck;
    }

    if (subagentOutcome.summary.profilingFeatures) {
      targetBranchState.bottleneck = subagentOutcome.summary.profilingFeatures.primaryBottleneck;
    }

    if (subagentOutcome.failureClass && subagentOutcome.triageAction) {
      state.triageHistory.push({
        round,
        branchId: targetBrief.branchId,
        failureClass: subagentOutcome.failureClass,
        action: subagentOutcome.triageAction,
        summary: subagentOutcome.summary.changeSummary,
      });
    }

    if (subagentOutcome.triageAction === 'debug_resume') {
      targetBranchState.consecutiveDebugRetries += 1;
      targetBranchState.pendingDebugResume = true;
      targetBranchState.triageFeedback = subagentOutcome.triageFeedback;
      targetBranchState.lastFailureClass = subagentOutcome.failureClass;
      if (subagentOutcome.providerSessionId && !subagentOutcome.resumeRejected) {
        targetBranchState.lastSessionId = subagentOutcome.providerSessionId;
      } else if (subagentOutcome.resumeRejected) {
        targetBranchState.lastSessionId = undefined;
      }
      state.lastFeedback = `Round ${round} [${targetBrief.branchId}] DRDebug debug_resume (${subagentOutcome.failureClass}): keeping worktree edits for bounded repair.`;
      return;
    }

    // Clear debug resume state on completion or exhausted revert
    targetBranchState.consecutiveDebugRetries = 0;
    targetBranchState.pendingDebugResume = false;
    targetBranchState.triageFeedback = undefined;

    if (subagentOutcome.deadEndRecorded) {
      state.deadEndDirections.push(subagentOutcome.deadEndRecorded);
    }

    if (subagentOutcome.promotedSnapshot && subagentOutcome.metrics) {
      const snap = subagentOutcome.promotedSnapshot;
      const promotedRecord: StoredCandidateRecord = {
        candidateId: snap.candidateId,
        branchId: snap.branchId,
        candidateRef: snap.candidateRef,
        metrics: subagentOutcome.metrics,
        summary: snap.summary,
      };

      const prevBranchBestUs = targetBranchState.bestLatencyUs;
      const newLat = subagentOutcome.metrics.medianLatencyUs;

      if (targetBranchState.firstLatencyUs === undefined && newLat !== undefined) {
        targetBranchState.firstLatencyUs = newLat;
      }

      if (newLat !== undefined && prevBranchBestUs !== undefined && prevBranchBestUs > 0) {
        const relGain = (prevBranchBestUs - newLat) / prevBranchBestUs;
        if (relGain >= config.minGainThreshold) {
          targetBranchState.stagnationCount = 0;
        } else {
          targetBranchState.stagnationCount += 1;
        }
      } else {
        targetBranchState.stagnationCount = 0;
      }

      targetBranchState.bestCandidate = promotedRecord;
      targetBranchState.bestCandidateRef = snap.candidateRef;
      targetBranchState.bestLatencyUs = newLat;
      targetBranchState.mechanismSummary = subagentOutcome.summary.changeSummary;
      targetBranchState.lastFailureClass = undefined;
      if (subagentOutcome.providerSessionId && !subagentOutcome.resumeRejected) {
        targetBranchState.lastSessionId = subagentOutcome.providerSessionId;
      }

      const mustReplaceForRework = Boolean(
        ctx.reworkDiagnostic && !state.reworkResolvedInRevision,
      );
      const globalBestLat = state.globalBest?.metrics.medianLatencyUs;
      const isGloballyBetter =
        !state.globalBest ||
        (newLat !== undefined && (globalBestLat === undefined || newLat < globalBestLat));

      if (mustReplaceForRework || isGloballyBetter) {
        state.globalBest = promotedRecord;
      }
      if (ctx.reworkDiagnostic) {
        state.reworkResolvedInRevision = true;
      }
    } else if (subagentOutcome.summary.outcome === 'promoted') {
      // Companion intermediate exemption
      if (subagentOutcome.providerSessionId && !subagentOutcome.resumeRejected) {
        targetBranchState.lastSessionId = subagentOutcome.providerSessionId;
      }
    } else if (subagentOutcome.summary.outcome !== 'budget_reached') {
      // Reverted failure after triage exhaustion
      targetBranchState.lastSessionId = undefined;
      targetBranchState.lastFailureClass = subagentOutcome.failureClass;
      targetBranchState.stagnationCount += 1;

      const openCount = state.branchPool.filter((b) => b.status === 'open').length;
      if (
        openCount > 1 &&
        targetBranchState.stagnationCount >= config.stagnationWindowW * 2 &&
        state.globalBest?.branchId !== targetBranchState.branchId
      ) {
        targetBranchState.status = 'pruned';
      }
    }

    state.lastFeedback = `Round ${round} [${targetBrief.branchId}/${targetBrief.loopKind}]: outcome=${subagentOutcome.summary.outcome}, summary=${subagentOutcome.summary.changeSummary}`;
  }

  private initializeState(
    ctx: Stage2HostContext,
    loaded: LeaderStrategyCheckpoint | undefined,
  ): LeaderStrategyCheckpoint {
    if (!loaded) {
      return {
        stageRevision: ctx.stageRevision,
        currentRound: 0,
        roundsInRevision: 0,
        activeBranchId: INITIAL_BRANCH_ID,
        nextBranchIndex: 1,
        branchPool: [],
        history: [],
        staticSpecsQueried: false,
        staticSpecs: [],
        lastRefactorCases: [],
        deadEndDirections: [],
        rungStats: createEmptyRungStats(),
        triageHistory: [],
        reworkResolvedInRevision: !ctx.reworkDiagnostic,
      };
    }

    const legacyBranches = (loaded as unknown as { branches?: Array<Record<string, unknown>> })
      .branches;
    const rawPool: BranchPoolEntry[] = Array.isArray(loaded.branchPool)
      ? loaded.branchPool.map((b) => ({ ...b }))
      : Array.isArray(legacyBranches)
        ? legacyBranches.map((b) => ({
            branchId: String(b.branchId ?? INITIAL_BRANCH_ID),
            status: 'open' as const,
            attempts: 0,
            stagnationCount: 0,
            worktreePath: String(b.worktreePath ?? ''),
            baseCandidateRef:
              typeof b.baseCandidateRef === 'string' ? b.baseCandidateRef : undefined,
            projectInitialized: Boolean(b.projectInitialized),
            bestCandidate: b.bestCandidate as StoredCandidateRecord | undefined,
            bestCandidateRef: (b.bestCandidate as StoredCandidateRecord | undefined)?.candidateRef,
            bestLatencyUs: (b.bestCandidate as StoredCandidateRecord | undefined)?.metrics
              .medianLatencyUs,
            firstLatencyUs: typeof b.firstLatencyUs === 'number' ? b.firstLatencyUs : undefined,
            consecutiveDebugRetries: 0,
            priorityScore: 0,
          }))
        : [];

    if (loaded.stageRevision !== ctx.stageRevision) {
      return {
        ...loaded,
        stageRevision: ctx.stageRevision,
        roundsInRevision: 0,
        branchPool: rawPool,
        history: [...loaded.history],
        staticSpecs: [...loaded.staticSpecs],
        lastRefactorCases: [...(loaded.lastRefactorCases ?? [])],
        deadEndDirections: [...(loaded.deadEndDirections ?? [])],
        rungStats: loaded.rungStats ? { ...loaded.rungStats } : createEmptyRungStats(),
        triageHistory: [...(loaded.triageHistory ?? [])],
        reworkResolvedInRevision: !ctx.reworkDiagnostic,
        lastFeedback: ctx.reworkDiagnostic
          ? formatRejectionDiagnostic(ctx.reworkDiagnostic)
          : loaded.lastFeedback,
        // A new revision is a new mailbox run: parks of the old revision belong to dispatches
        // this run can no longer resume, so they are dropped instead of chased forever.
        parked: [],
      };
    }

    return {
      ...loaded,
      branchPool: rawPool,
      history: [...loaded.history],
      staticSpecs: [...loaded.staticSpecs],
      lastRefactorCases: [...(loaded.lastRefactorCases ?? [])],
      deadEndDirections: [...(loaded.deadEndDirections ?? [])],
      rungStats: loaded.rungStats ? { ...loaded.rungStats } : createEmptyRungStats(),
      triageHistory: [...(loaded.triageHistory ?? [])],
    };
  }

  private requireBranchState(
    state: LeaderStrategyCheckpoint,
    branchId: string,
  ): BranchPoolEntry {
    const found = state.branchPool.find((b) => b.branchId === branchId);
    if (!found) {
      throw new Error(`Internal state error: missing branch "${branchId}" in branchPool`);
    }
    return found;
  }

  private async ensureBranchReady(
    ctx: Stage2HostContext,
    state: LeaderStrategyCheckpoint,
    branchId: string,
    fromCandidateRef?: string,
  ): Promise<
    | { ok: true; branchState: BranchPoolEntry }
    | { ok: false; failure: Stage2Outcome }
  > {
    let branchState = state.branchPool.find((b) => b.branchId === branchId);
    const { branch } = await ensureBranchExists(ctx, branchId, fromCandidateRef);

    if (!branchState) {
      branchState = {
        branchId: branch.branchId,
        status: 'open',
        attempts: 0,
        stagnationCount: 0,
        worktreePath: branch.worktreePath,
        baseCandidateRef: fromCandidateRef ?? branch.baseCandidateRef,
        bestCandidateRef: fromCandidateRef,
        projectInitialized: Boolean(fromCandidateRef),
        consecutiveDebugRetries: 0,
        priorityScore: computeBranchPriority(
          { status: 'open', attempts: 0, stagnationCount: 0 },
          state.globalBest?.metrics.medianLatencyUs,
          state.currentRound,
        ),
      };
      state.branchPool.push(branchState);
    }

    if (!branchState.projectInitialized) {
      const initRes = await ctx.toolchain.initOperatorProject(branchId);
      if (!initRes.ok) {
        return {
          ok: false,
          failure: {
            kind: 'failed',
            errorCode: 'TOOLCHAIN_BUILD_ERROR',
            retryable: true,
            message: initRes.message ?? `Failed to initialize operator project on ${branchId}`,
          },
        };
      }
      branchState.projectInitialized = true;
      branchState.workspaceFiles = initRes.generatedFiles;
      await this.saveCheckpoint(ctx, state);
    }

    return { ok: true, branchState };
  }

  /**
   * Commit one Leader wave through the durable mailbox (v2 only).
   *
   * `requestId`/`stepId` derive from the policy step (task + stage revision + round),
   * so replaying the same wave returns the original assignment/dispatch/message/delivery
   * ids and never creates a second dispatch. A commit failure is returned to the caller
   * as an explicit degrade instead of starting a harness without a dispatch.
   */
  private async commitLeaderWave(
    ctx: Stage2HostContext,
    stepId: string,
    entries: Array<{ branch: BranchPoolEntry; brief: TaskBrief; roundNum: number; document: string }>,
  ): Promise<{ slots: Map<number, Stage2CollabPlannedSlot>; failed?: string }> {
    const slots = new Map<number, Stage2CollabPlannedSlot>();
    const port = ctx.collaborationV2;
    if (port === undefined) return { slots };
    try {
      const wave = await port.planWave({
        stepId,
        requestId: `stage2|wave|${ctx.taskId}|${stepId}`,
        slots: entries.map((entry) => ({
          slot: entry.brief.branchId,
          brief: entry.brief,
          artifacts: [
            {
              kind: 'leader_dispatch',
              name: `leader-dispatch-r${entry.roundNum}-${entry.brief.branchId}`,
              content: entry.document,
              mimeType: 'text/markdown',
            },
          ],
        })),
      });
      for (let index = 0; index < entries.length; index += 1) {
        const slot = wave.slots.find((candidate) => candidate.slot === entries[index]!.brief.branchId);
        if (slot !== undefined) slots.set(index, slot);
      }
      return { slots };
    } catch (err) {
      return {
        slots,
        failed: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /** Keep recovered (never re-executed) dispatches visible in the round bookkeeping. */
  private recordRecoveredDispatch(
    state: LeaderStrategyCheckpoint,
    entry: { brief: TaskBrief; roundNum: number },
    slot: Stage2CollabPlannedSlot,
  ): void {
    state.currentRound = Math.max(state.currentRound, entry.roundNum);
    // The durable report itself reaches the next Leader turn through
    // `leaderStudentReports` (read back from the mailbox), so nothing is re-dispatched
    // here and no duplicate harness work happens on resume.
    void slot;
  }

  /**
   * Settles one committed wave entry. 阶段3: a Student that parked on a question is recorded
   * and returned here — the host must not evaluate, promote, roll back, learn an anti-pattern
   * or register a dead end for a turn that asked instead of guessing. The same dispatch settles
   * after its answer is delivered.
   */
  private async settleWaveEntry(
    ctx: Stage2HostContext,
    state: LeaderStrategyCheckpoint,
    config: LeaderSubagentConfig,
    item: WaveEntry,
    settled: PromiseSettledResult<RunSubagentBriefResult> | undefined,
    waveBaseline: { baselineLatencyUs: number; firstCandidateLatencyUs: number } | undefined,
    status: WaveStatus,
  ): Promise<void> {
    if (settled === undefined) {
      // Recovered slot whose dispatch is already settled: never re-executed here.
      return;
    }

    if (settled.status === 'rejected') {
      state.currentRound = Math.max(state.currentRound, item.roundNum);
      state.roundsInRevision += 1;
      item.branch.attempts += 1;
      item.branch.stagnationCount += 1;
      state.triageHistory.push({
        round: item.roundNum,
        branchId: item.branch.branchId,
        failureClass: 'timeout',
        action: 'revert_and_replan',
        summary: `Dispatch rejected: ${String(settled.reason)}`,
      });
      return;
    }

    const subagentOutcome = settled.value;
    if (subagentOutcome.collabDegrade !== undefined) {
      status.degraded.push(
        `round ${item.roundNum} on ${item.brief.branchId} (${subagentOutcome.collabDispatchId ?? 'dispatch?'}): ${subagentOutcome.collabDegrade.error}`,
      );
    }
    if (subagentOutcome.questionPark !== undefined) {
      this.recordParkedDispatch(state, item, subagentOutcome.questionPark, status);
      return;
    }
    if (subagentOutcome.interrupted || this.isInterrupted(ctx)) {
      status.interrupted = true;
      return;
    }
    if (subagentOutcome.fatalFailure !== undefined) {
      status.fatal = subagentOutcome.fatalFailure;
      return;
    }

    if (subagentOutcome.summary.outcome === 'tool_error') {
      status.toolFailure ??=
        subagentOutcome.summary.toolFailure?.reason ?? subagentOutcome.summary.changeSummary;
      this.applySubagentOutcome(
        ctx,
        state,
        item.branch,
        item.brief,
        item.roundNum,
        subagentOutcome,
        config,
      );
      return;
    }
    status.successful = true;

    const adjustedOutcome =
      waveBaseline !== undefined &&
      subagentOutcome.metrics !== undefined &&
      subagentOutcome.profileLatencyUs !== undefined &&
      subagentOutcome.profileLatencyUs > 0
        ? (() => {
            const fixedLatency = subagentOutcome.profileLatencyUs!;
            const speedup = waveBaseline!.baselineLatencyUs / fixedLatency;
            const gain = waveBaseline!.firstCandidateLatencyUs / fixedLatency;
            const metrics = {
              ...subagentOutcome.metrics,
              speedupVsBase: speedup,
              gainVsFirst: gain,
              ...(subagentOutcome.metrics.roofline !== undefined
                ? {
                    roofline: {
                      ...subagentOutcome.metrics.roofline,
                      speedup,
                      gainOpt: gain,
                    },
                  }
                : {}),
            };
            return {
              ...subagentOutcome,
              metrics,
              ...(subagentOutcome.promotedSnapshot !== undefined
                ? {
                    promotedSnapshot: {
                      ...subagentOutcome.promotedSnapshot,
                      metrics,
                    },
                  }
                : {}),
              summary: {
                ...subagentOutcome.summary,
                metrics: {
                  accuracyPassed: metrics.accuracyPassed,
                  sanitizerZeroError: metrics.sanitizerZeroError,
                  medianLatencyUs: metrics.medianLatencyUs,
                  speedupVsBase: metrics.speedupVsBase,
                  gainVsFirst: metrics.gainVsFirst,
                  etaHw: metrics.etaHw,
                },
              },
            };
          })()
        : subagentOutcome;
    if (
      adjustedOutcome !== subagentOutcome &&
      adjustedOutcome.metrics !== undefined &&
      adjustedOutcome.promotedSnapshot !== undefined
    ) {
      const snapshot = adjustedOutcome.promotedSnapshot;
      await ctx.state.emitEvent({
        kind: 'candidate.committed',
        branchId: snapshot.branchId,
        candidateId: snapshot.candidateId,
        candidateRef: snapshot.candidateRef,
        metrics: adjustedOutcome.metrics,
      });
      await ctx.state.emitEvent({
        kind: 'dispatch.completed',
        dispatchId: adjustedOutcome.summary.dispatchId,
        branchId: snapshot.branchId,
        summary: adjustedOutcome.summary,
      });
    }
    this.applySubagentOutcome(
      ctx,
      state,
      item.branch,
      item.brief,
      item.roundNum,
      adjustedOutcome,
      config,
    );
  }

  /**
   * Keeps a parked dispatch in the checkpoint so a restart finds it. Deliberately no branch
   * bookkeeping here: attempts, stagnation and history belong to the settled turn.
   */
  private recordParkedDispatch(
    state: LeaderStrategyCheckpoint,
    item: WaveEntry,
    park: NonNullable<RunSubagentBriefResult['questionPark']>,
    status: WaveStatus,
  ): void {
    state.currentRound = Math.max(state.currentRound, item.roundNum);
    const parked = (state.parked ??= []);
    const record: ParkedInteractionRecord = {
      stepId: item.stepId,
      round: item.roundNum,
      branchId: park.branchId,
      dispatchId: park.dispatchId,
      assignmentId: park.assignmentId,
      questionMessageId: park.questionMessageId,
      target: park.target,
      continuation: park.continuation,
      ...(park.question !== undefined ? { question: park.question.slice(0, 1500) } : {}),
      ...(park.gateId !== undefined ? { gateId: park.gateId } : {}),
      ...(park.providerSessionId !== undefined
        ? { providerSessionId: park.providerSessionId }
        : {}),
    };
    const existing = parked.findIndex((entry) => entry.dispatchId === record.dispatchId);
    if (existing >= 0) parked[existing] = record;
    else parked.push(record);
    status.parked.push(
      `round ${item.roundNum} on ${park.branchId}: ${park.target}-target question ${park.questionMessageId} (${park.state})`,
    );
  }

  private dropParkedRecord(state: LeaderStrategyCheckpoint, dispatchId: string): void {
    if (state.parked === undefined) return;
    const index = state.parked.findIndex((entry) => entry.dispatchId === dispatchId);
    if (index >= 0) state.parked.splice(index, 1);
  }

  /** Claim the persistent steering addressed to exactly this Student dispatch. */
  private async claimStudentSteering(
    ctx: Stage2HostContext,
    item: WaveEntry,
  ): Promise<Stage2CollabClaimedSteering[]> {
    const port = ctx.collaborationV2;
    if (port?.claimSteering === undefined || item.slot === undefined) return [];
    try {
      return await port.claimSteering({
        targetRole: 'student',
        branchId: item.slot.branchId,
        dispatchId: item.slot.dispatchId,
        reason: `stage2 wave ${item.stepId} round ${item.roundNum}`,
      });
    } catch {
      // A note that could not be claimed stays pending and is retried by a later turn.
      return [];
    }
  }

  /** Claim the persistent steering this Leader decision round must apply. */
  private async claimLeaderSteering(
    ctx: Stage2HostContext,
    round: number,
  ): Promise<Stage2CollabClaimedSteering[]> {
    const port = ctx.collaborationV2;
    if (port?.claimSteering === undefined) return [];
    try {
      return await port.claimSteering({
        targetRole: 'leader',
        reason: `stage2 leader decision round ${round}`,
      });
    } catch {
      return [];
    }
  }

  /**
   * Settle claimed Leader steering by provability: injected and the turn settled → `acked`,
   * the harness never started → `pending`, started but the turn was cut short → `unknown`.
   */
  private async releaseLeaderSteering(
    ctx: Stage2HostContext,
    notes: readonly Stage2CollabClaimedSteering[],
    status: 'acked' | 'pending' | 'unknown',
    reason: string,
  ): Promise<void> {
    const port = ctx.collaborationV2;
    if (notes.length === 0 || port?.releaseSteering === undefined) return;
    await port
      .releaseSteering({
        deliveryIds: notes.map((note) => note.deliveryId),
        status,
        reason,
      })
      .catch(() => undefined);
  }

  /**
   * 阶段3: answer the questions the Leader may answer, wait on the gates only a human may
   * answer, and resume the SAME dispatch. Bounded by the park budget: a park that cannot
   * progress is settled durably instead of hanging the round.
   */
  private async drainParkedInteractions(
    ctx: Stage2HostContext,
    state: LeaderStrategyCheckpoint,
    config: LeaderSubagentConfig,
    leaderHarness: ReturnType<Stage2HostContext['harnesses']['resolveForRole']>,
    leaderStaticBrief: string,
    status: WaveStatus,
  ): Promise<{ interrupted: boolean }> {
    const port = ctx.collaborationV2;
    if (port === undefined) return { interrupted: false };

    for (let pass = 0; pass < MAX_DRAIN_PASSES; pass += 1) {
      if ((state.parked?.length ?? 0) === 0) break;
      if (this.isInterrupted(ctx)) return { interrupted: true };
      let progressed = false;

      const leaderRecords = (state.parked ?? []).filter((record) => record.target === 'leader');
      if (leaderRecords.length > 0) {
        const { claims, resumeOnly } = await this.claimOpenQuestions(ctx, state, leaderRecords, status);
        let turn: LeaderQuestionAnswerTurn | undefined;
        if (claims.length > 0) {
          const authored = await this.authorLeaderAnswers(
            ctx,
            state,
            leaderHarness,
            leaderStaticBrief,
            claims,
          );
          if (authored === 'interrupted') {
            await this.releaseQuestionClaims(
              ctx,
              claims,
              'unknown',
              'Leader answer turn was interrupted',
            );
            return { interrupted: true };
          }
          turn = authored;
        }
        const resumable = await this.deliverLeaderAnswers(ctx, state, claims, turn, status);
        for (const record of [...resumable, ...resumeOnly]) {
          const outcome = await this.resumeParkedDispatch(ctx, state, config, record, status);
          if (outcome === 'interrupted') return { interrupted: true };
          progressed = progressed || outcome === 'advanced';
        }
      }

      for (const record of [...(state.parked ?? [])].filter((entry) => entry.target === 'human')) {
        const outcome = await this.settleHumanGateRecord(ctx, state, config, record, status);
        if (outcome === 'interrupted') return { interrupted: true };
        progressed = progressed || outcome === 'advanced';
      }

      if (!progressed) break;
    }

    return { interrupted: this.isInterrupted(ctx) };
  }

  /**
   * Take ownership of the open Leader-target questions of these parks (a claim is required
   * before answering) and find the parks that already have a durable answer queued.
   */
  private async claimOpenQuestions(
    ctx: Stage2HostContext,
    state: LeaderStrategyCheckpoint,
    records: readonly ParkedInteractionRecord[],
    status: WaveStatus,
  ): Promise<{ claims: ParkedQuestionClaim[]; resumeOnly: ParkedInteractionRecord[] }> {
    const port = ctx.collaborationV2;
    const claims: ParkedQuestionClaim[] = [];
    const resumeOnly: ParkedInteractionRecord[] = [];
    if (
      port?.readPendingInteractions === undefined ||
      port.claimInteraction === undefined
    ) {
      status.degraded.push(
        'parked questions cannot be answered: this mailbox has no claim/answer capability',
      );
      return { claims, resumeOnly };
    }
    for (const record of records) {
      let open: Stage2CollabInteractionEntry[];
      try {
        open = await port.readPendingInteractions({
          kinds: ['question'],
          role: 'leader',
          dispatchId: record.dispatchId,
        });
      } catch (err) {
        status.degraded.push(
          `open questions of ${record.dispatchId} could not be read: ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }
      const entry =
        open.find((item) => item.kind === 'question' && item.messageId === record.questionMessageId) ??
        open.find((item) => item.kind === 'question');
      const deliveryId = entry?.deliveryId;
      const messageId = entry?.messageId ?? record.questionMessageId;
      if (entry !== undefined && deliveryId !== undefined) {
        try {
          const claimed = await port.claimInteraction({
            kind: 'question',
            deliveryId,
            dispatchId: record.dispatchId,
            reason: 'stage2.leader_answer',
          });
          if (claimed.claimed) {
            claims.push({
              record,
              deliveryId: claimed.deliveryId ?? deliveryId,
              questionMessageId: messageId,
              line: this.questionLine(record, entry),
            });
            continue;
          }
        } catch (err) {
          status.degraded.push(
            `claiming question ${messageId} failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          continue;
        }
      }
      if (await this.hasQueuedAnswer(ctx, record)) {
        // Answered elsewhere (human Inbox): only the resume is missing.
        resumeOnly.push(record);
      }
    }
    void state;
    return { claims, resumeOnly };
  }

  /** One structured Leader turn answering every claimed question of this wave. */
  private async authorLeaderAnswers(
    ctx: Stage2HostContext,
    state: LeaderStrategyCheckpoint,
    leaderHarness: ReturnType<Stage2HostContext['harnesses']['resolveForRole']>,
    leaderStaticBrief: string,
    claims: readonly ParkedQuestionClaim[],
  ): Promise<LeaderQuestionAnswerTurn | 'interrupted' | undefined> {
    const branch =
      state.branchPool.find((entry) => entry.branchId === claims[0]?.record.branchId) ??
      state.branchPool.find((entry) => entry.status === 'open') ??
      state.branchPool[0];
    if (branch === undefined || branch.worktreePath.length === 0) return undefined;

    const gates = await this.pendingGateLines(ctx);
    const perTurnPrompt = buildLeaderAnswerPrompt({
      round: state.currentRound,
      questions: claims.map((claim) => claim.line),
      ...(gates.length > 0 ? { gates } : {}),
      budget: ctx.budget.getSnapshot(),
      ...(state.globalBest !== undefined ? { globalBest: state.globalBest } : {}),
    });

    let capturedSession: AgentSessionHandle | undefined;
    const { execResult } = await runHarnessTurn(
      leaderHarness,
      {
        dispatchId: `leader-answer-${ctx.taskId}-r${ctx.stageRevision}-${state.currentRound}-${claims
          .map((claim) => claim.record.dispatchId)
          .join('+')}`.slice(0, 160),
        role: 'stage2_leader',
        workingDirectory: branch.worktreePath,
        readOnlyPaths: [ctx.frozenDirReadOnlyPath],
        permissionMode: 'workspace_write',
        resumeSessionId: state.leaderProviderSessionId,
        staticBriefMarkdown: leaderStaticBrief,
        perTurnPrompt,
        outputSchema: LeaderQuestionAnswerTurnSchema,
        abortSignal: ctx.abortSignal,
      },
      {
        onSessionStarted: (session) => {
          capturedSession = session;
          this.registerLeaderSession(session);
        },
        onSessionEnded: () => {
          if (capturedSession !== undefined) this.unregisterSession(capturedSession);
        },
        isAborted: () => this.aborted,
      },
    );

    if (execResult.providerSessionId && !execResult.resumeRejected) {
      state.leaderProviderSessionId = execResult.providerSessionId;
    } else if (execResult.resumeRejected) {
      state.leaderProviderSessionId = undefined;
    }
    if (execResult.status === 'interrupted' || this.isInterrupted(ctx)) return 'interrupted';

    const parsed = LeaderQuestionAnswerTurnSchema.safeParse(execResult.structuredOutput);
    if (parsed.success) return parsed.data;
    return parseLeaderAnswerTurnText(execResult.outputText ?? '');
  }

  /**
   * Deliver what the Leader answered, release what it did not (never silently drop a
   * question) and terminate what it explicitly aborted.
   */
  private async deliverLeaderAnswers(
    ctx: Stage2HostContext,
    state: LeaderStrategyCheckpoint,
    claims: readonly ParkedQuestionClaim[],
    turn: LeaderQuestionAnswerTurn | undefined,
    status: WaveStatus,
  ): Promise<ParkedInteractionRecord[]> {
    const port = ctx.collaborationV2;
    const resumable: ParkedInteractionRecord[] = [];
    if (port?.deliverAnswerToDispatch === undefined) {
      await this.releaseQuestionClaims(
        ctx,
        claims,
        'pending',
        'mailbox cannot deliver answers; the question stays open',
      );
      return resumable;
    }
    for (const claim of claims) {
      const answer =
        turn?.answers.find((entry) => entry.questionMessageId === claim.questionMessageId) ??
        (claims.length === 1 ? turn?.answers[0] : undefined);
      if (answer === undefined) {
        if (turn?.decision === 'abort_dispatch') {
          await this.releaseQuestionClaims(
            ctx,
            [claim],
            'cancelled',
            'Leader aborted the parked dispatch',
          );
          await this.closeParkedDispatch(
            ctx,
            state,
            claim.record,
            'cancelled',
            'Leader declined to answer the parked question',
            status,
          );
          continue;
        }
        await this.releaseQuestionClaims(
          ctx,
          [claim],
          'pending',
          'Leader gave no answer for this question',
        );
        continue;
      }
      try {
        await port.deliverAnswerToDispatch({
          questionMessageId: claim.questionMessageId,
          dispatchId: claim.record.dispatchId,
          answer: answer.answer,
          answeredBy: 'leader',
          metadata: { round: claim.record.round, continuation: claim.record.continuation },
        });
        await this.releaseQuestionClaims(
          ctx,
          [claim],
          'acked',
          'Leader answer was delivered durably',
        );
        resumable.push(claim.record);
      } catch (err) {
        // Answering is all-or-nothing: the claim goes back so it can be retried.
        await this.releaseQuestionClaims(ctx, [claim], 'pending', 'answer delivery failed');
        status.degraded.push(
          `answer for ${claim.record.dispatchId} could not be delivered: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return resumable;
  }

  private async releaseQuestionClaims(
    ctx: Stage2HostContext,
    claims: readonly ParkedQuestionClaim[],
    status: 'acked' | 'pending' | 'unknown' | 'cancelled',
    reason: string,
  ): Promise<void> {
    const port = ctx.collaborationV2;
    if (port?.releaseInteraction === undefined || claims.length === 0) return;
    for (const claim of claims) {
      await port
        .releaseInteraction({ deliveryId: claim.deliveryId, status, reason })
        .catch(() => undefined);
    }
  }

  /**
   * Resume the parked attempt: rebuild the slot from the durable wave (never a fresh
   * dispatch), re-run the Student on it with the next continuation and settle the result
   * through the normal wave path (which may park it again, bounded by the park budget).
   */
  private async resumeParkedDispatch(
    ctx: Stage2HostContext,
    state: LeaderStrategyCheckpoint,
    config: LeaderSubagentConfig,
    record: ParkedInteractionRecord,
    status: WaveStatus,
  ): Promise<'advanced' | 'idle' | 'interrupted'> {
    const port = ctx.collaborationV2;
    if (port === undefined) return 'idle';

    const resumesSpent = Math.max(0, record.continuation - 1);
    if (resumesSpent >= MAX_QUESTION_RESUMES || record.continuation >= MAX_CONTINUATION) {
      await this.closeParkedDispatch(
        ctx,
        state,
        record,
        'unknown',
        `park budget exhausted after ${resumesSpent} resume(s)`,
        status,
      );
      return 'advanced';
    }

    let slot: Stage2CollabPlannedSlot | undefined;
    try {
      const wave = await port.collectWave({ stepId: record.stepId });
      slot = wave.slots.find((entry) => entry.dispatchId === record.dispatchId);
    } catch (err) {
      status.degraded.push(
        `parked wave ${record.stepId} could not be re-read: ${err instanceof Error ? err.message : String(err)}`,
      );
      return 'idle';
    }

    if (slot === undefined || slot.settled) {
      this.dropParkedRecord(state, record.dispatchId);
      status.closed.push(
        `${record.branchId} dispatch ${record.dispatchId} is ${slot?.state ?? 'missing'} in the mailbox; nothing was re-run`,
      );
      return 'advanced';
    }

    const branch = state.branchPool.find(
      (entry) => entry.branchId === (slot?.branchId ?? record.branchId),
    );
    if (branch === undefined || branch.worktreePath.length === 0) {
      await this.closeParkedDispatch(
        ctx,
        state,
        record,
        'unknown',
        'parked branch workspace is gone',
        status,
      );
      return 'advanced';
    }

    const dispatchArtifact = slot.artifacts.find((artifact) => artifact.kind === 'leader_dispatch');
    const briefParse = TaskBriefSchema.safeParse({
      ...slot.brief,
      ...(dispatchArtifact !== undefined ? { leaderArtifactPath: dispatchArtifact.path } : {}),
    });
    if (!briefParse.success) {
      await this.closeParkedDispatch(
        ctx,
        state,
        record,
        'unknown',
        'the persisted dispatch brief is unreadable',
        status,
      );
      return 'advanced';
    }
    const brief = briefParse.data;
    this.dropParkedRecord(state, record.dispatchId);

    const item: WaveEntry = {
      branch,
      brief,
      roundNum: record.round,
      document: '',
      stepId: record.stepId,
      dispatch: {
        action: 'dispatch_inner',
        reason: `Resumed parked dispatch (question ${record.questionMessageId})`,
        guardApplied: false,
        guardNotes: [],
      },
      slot,
    };

    let capturedSession: AgentSessionHandle | undefined;
    let settled: PromiseSettledResult<RunSubagentBriefResult>;
    try {
      const value = await runSubagentBrief(ctx, brief, config, {
        round: record.round,
        branchWorkspace: {
          branchId: branch.branchId,
          worktreePath: branch.worktreePath,
          baseCandidateRef: branch.baseCandidateRef,
          headCandidateRef: branch.bestCandidate?.candidateRef,
          createdAt: new Date().toISOString(),
        },
        bestCandidateOnBranch: branch.bestCandidate,
        firstLatencyOnBranchUs: branch.firstLatencyUs,
        pendingSteering: [],
        continuation: record.continuation + 1,
        ...(record.providerSessionId !== undefined
          ? { resumeSessionId: record.providerSessionId }
          : {}),
        deadEndDirections: state.deadEndDirections,
        antiPatterns: [],
        crossoverHints: [],
        rungStats: state.rungStats,
        recentHistory: state.history,
        lastFeedback: state.lastFeedback,
        reworkDiagnostic:
          ctx.reworkDiagnostic && !state.reworkResolvedInRevision ? ctx.reworkDiagnostic : undefined,
        canOuterRefactor: false,
        onSessionStarted: (session) => {
          capturedSession = session;
          this.registerBranchSession(branch.branchId, session);
        },
        onSessionEnded: () => {
          if (capturedSession !== undefined) this.unregisterSession(capturedSession);
        },
        isAborted: () => this.aborted,
        dispatch: slot,
        stepId: record.stepId,
      });
      settled = { status: 'fulfilled', value };
    } catch (err) {
      settled = { status: 'rejected', reason: err instanceof Error ? err.message : String(err) };
    }
    if (this.isInterrupted(ctx)) return 'interrupted';

    await this.settleWaveEntry(
      ctx,
      state,
      config,
      item,
      settled,
      undefined,
      status,
    );
    await this.saveCheckpoint(ctx, state);
    return 'advanced';
  }

  /**
   * One parked `waiting_gate` dispatch: announce it, use the legacy human wait, then always
   * resolve the durable gate (abort additionally closes the dispatch). The Leader never
   * answers a human-targeted question itself.
   */
  private async settleHumanGateRecord(
    ctx: Stage2HostContext,
    state: LeaderStrategyCheckpoint,
    config: LeaderSubagentConfig,
    record: ParkedInteractionRecord,
    status: WaveStatus,
  ): Promise<'advanced' | 'idle' | 'interrupted'> {
    const port = ctx.collaborationV2;
    if (port?.readHumanGates === undefined) {
      status.degraded.push(
        `${record.dispatchId} waits on a human gate this mailbox cannot read`,
      );
      return 'idle';
    }
    let gates: Stage2CollabHumanGateEntry[];
    try {
      gates = await port.readHumanGates({ dispatchId: record.dispatchId });
    } catch (err) {
      status.degraded.push(
        `human gate of ${record.dispatchId} could not be read: ${err instanceof Error ? err.message : String(err)}`,
      );
      return 'idle';
    }
    const gate =
      gates.find((entry) => entry.gateId === record.gateId) ??
      gates.find((entry) => entry.status === 'pending') ??
      gates[0];

    if (gate === undefined) {
      if (await this.hasQueuedAnswer(ctx, record)) {
        return await this.resumeParkedDispatch(ctx, state, config, record, status);
      }
      await this.closeParkedDispatch(
        ctx,
        state,
        record,
        'unknown',
        'the parked human gate is no longer readable',
        status,
      );
      return 'advanced';
    }
    if (gate.status !== 'pending') {
      // Resolved while the strategy was gone (offline Inbox): honor the durable verdict —
      // an abort/cancel terminates the parked dispatch instead of resuming it.
      if (gate.decision === 'abort' || gate.status === 'cancelled') {
        await this.closeParkedDispatch(
          ctx,
          state,
          record,
          'cancelled',
          gate.decision === 'abort'
            ? `human aborted gate ${gate.gateId}`
            : `human gate ${gate.gateId} was cancelled`,
          status,
        );
        return 'advanced';
      }
      if (gate.status === 'expired') {
        await this.closeParkedDispatch(
          ctx,
          state,
          record,
          'unknown',
          `human gate ${gate.gateId} expired while parked`,
          status,
        );
        return 'advanced';
      }
      return await this.resumeParkedDispatch(ctx, state, config, record, status);
    }

    const reason = record.question ?? 'Student is blocked and needs a human decision.';
    const suggestedActions =
      gate.options.length > 0 ? gate.options : ['Provide the missing decision', 'Abort this dispatch'];
    if (!this.announcedGates.has(gate.gateId)) {
      this.announcedGates.add(gate.gateId);
      await ctx.state.emitEvent({
        kind: 'human.assistance_requested',
        requestId: gate.gateId,
        reason,
        suggestedActions,
      });
    }

    let response;
    try {
      response = await ctx.state.requestHumanAssistance({
        requestId: gate.gateId,
        branchId: record.branchId,
        reason,
        suggestedActions,
        contextSummary: state.lastFeedback,
      });
    } catch (err) {
      status.degraded.push(
        `human wait for gate ${gate.gateId} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return 'idle';
    }

    const receipt = await this.resolveHumanGateDurable(ctx, state, gate.gateId, response.decision, {
      ...(response.instruction !== undefined ? { instruction: response.instruction } : {}),
      ...(response.selectedAction !== undefined ? { selectedAction: response.selectedAction } : {}),
    });
    if (receipt === undefined) return 'idle';

    if (normalizeGateDecision(receipt.decision, response.decision) === 'abort') {
      await this.closeParkedDispatch(
        ctx,
        state,
        record,
        'cancelled',
        `human aborted gate ${gate.gateId}`,
        status,
      );
      return 'advanced';
    }
    // `override_instruction` steering is posted by the mailbox while resolving the gate,
    // so the strategy must not inject the same instruction a second time.
    return await this.resumeParkedDispatch(ctx, state, config, record, status);
  }

  /** Open (or replay) a durable human gate; a mailbox failure is surfaced, never swallowed. */
  private async openHumanGate(
    ctx: Stage2HostContext,
    state: LeaderStrategyCheckpoint,
    input: {
      assistanceRequestId: string;
      reason: string;
      suggestedActions: string[];
      branchId?: string;
      dispatchId?: string;
      sourceMessageId?: string;
      contextSummary?: string;
    },
  ): Promise<Stage2CollabHumanGateEntry | undefined> {
    const port = ctx.collaborationV2;
    if (port?.createHumanGate === undefined) return undefined;
    try {
      return await port.createHumanGate(input);
    } catch (err) {
      this.noteMailboxDegrade(
        state,
        `human gate ${input.assistanceRequestId} could not be opened: ${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    }
  }

  /**
   * Resolve a durable gate with the strategy's own idempotency key. Returns the durable
   * receipt (the winner's decision wins on replay) or undefined when the mailbox could not
   * settle it — the caller then stops instead of acting on a phantom answer.
   */
  private async resolveHumanGateDurable(
    ctx: Stage2HostContext,
    state: LeaderStrategyCheckpoint,
    gateId: string,
    decision: 'resume' | 'abort' | 'override_instruction',
    extras: { instruction?: string; selectedAction?: string },
  ): Promise<Stage2CollabResolveGateReceipt | undefined> {
    const port = ctx.collaborationV2;
    if (port?.resolveHumanGate === undefined) {
      return {
        gateId,
        decision,
        responder: 'human',
        version: 0,
        status: 'resolved',
        won: true,
        resumed: false,
        replayed: false,
      };
    }
    try {
      return await port.resolveHumanGate({
        gateId,
        decision,
        responder: 'human',
        ...(extras.instruction !== undefined ? { instruction: extras.instruction } : {}),
        ...(extras.selectedAction !== undefined ? { selectedAction: extras.selectedAction } : {}),
        requestId: `stage2|resolve_gate|${gateId}|${decision}`,
      });
    } catch (err) {
      this.noteMailboxDegrade(
        state,
        `human gate ${gateId} could not be resolved: ${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    }
  }

  /** Terminate a parked dispatch without ever re-dispatching it. */
  private async closeParkedDispatch(
    ctx: Stage2HostContext,
    state: LeaderStrategyCheckpoint,
    record: ParkedInteractionRecord,
    outcome: 'cancelled' | 'failed' | 'unknown',
    reason: string,
    status: WaveStatus,
  ): Promise<void> {
    // A closed park consumed a Student attempt and a Leader turn without settling a candidate;
    // charging it to the round budget is what stops a park -> abort -> re-dispatch cycle from
    // running forever inside one revision.
    state.roundsInRevision += 1;
    this.dropParkedRecord(state, record.dispatchId);
    const port = ctx.collaborationV2;
    if (port?.closeParkedDispatch === undefined) {
      status.degraded.push(
        `parked dispatch ${record.dispatchId} has no durable close capability: ${reason}`,
      );
      return;
    }
    try {
      const receipt = await port.closeParkedDispatch({
        dispatchId: record.dispatchId,
        outcome,
        reason,
      });
      if (!receipt.committed) {
        status.degraded.push(
          `closing parked dispatch ${record.dispatchId} failed: ${receipt.error ?? outcome}`,
        );
      } else {
        status.closed.push(
          `${record.branchId} dispatch ${record.dispatchId} settled as ${outcome} (${reason})`,
        );
      }
    } catch (err) {
      status.degraded.push(
        `closing parked dispatch ${record.dispatchId} threw: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** True when a durable answer is already queued for this parked dispatch (read-only). */
  private async hasQueuedAnswer(
    ctx: Stage2HostContext,
    record: ParkedInteractionRecord,
  ): Promise<boolean> {
    const port = ctx.collaborationV2;
    if (port?.readPendingInteractions === undefined) return false;
    try {
      const replies = await port.readPendingInteractions({
        kinds: ['reply'],
        role: 'student',
        branchId: record.branchId,
        dispatchId: record.dispatchId,
      });
      return (replies ?? []).some((entry) => entry.kind === 'reply' && entry.state === 'pending');
    } catch {
      return false;
    }
  }

  /** Unanswered Student questions as Leader context (reads never consume anything). */
  private async openQuestionLines(
    ctx: Stage2HostContext,
    state: LeaderStrategyCheckpoint,
  ): Promise<LeaderQuestionContextLine[]> {
    const port = ctx.collaborationV2;
    if (port?.readPendingInteractions === undefined) return [];
    let entries: Stage2CollabInteractionEntry[];
    try {
      entries = await port.readPendingInteractions({ kinds: ['question'], role: 'leader' });
    } catch {
      return [];
    }
    return entries
      .filter((entry) => entry.kind === 'question' && entry.messageId !== undefined)
      .slice(0, 6)
      .map((entry) => {
        const record = (state.parked ?? []).find(
          (item) => item.questionMessageId === entry.messageId,
        );
        return this.questionLine(
          record ?? {
            stepId: '',
            round: state.currentRound,
            branchId: entry.branchId ?? '',
            dispatchId: entry.dispatchId ?? '',
            questionMessageId: entry.messageId ?? '',
            target: 'leader',
            continuation: 1,
          },
          entry,
        );
      });
  }

  /** Pending human gates as Leader context (the Leader must not answer them). */
  private async pendingGateLines(ctx: Stage2HostContext): Promise<LeaderGateContextLine[]> {
    const port = ctx.collaborationV2;
    if (port?.readPendingInteractions === undefined) return [];
    let entries: Stage2CollabInteractionEntry[];
    try {
      entries = await port.readPendingInteractions({ kinds: ['gate'] });
    } catch {
      return [];
    }
    return entries
      .filter((entry) => entry.kind === 'gate' && (entry.gateId ?? '') !== '')
      .slice(0, 6)
      .map((entry) => ({
        gateId: entry.gateId ?? '',
        ...(entry.branchId !== undefined ? { branchId: entry.branchId } : {}),
        ...(entry.dispatchId !== undefined ? { dispatchId: entry.dispatchId } : {}),
        reason: entry.body.slice(0, 600),
        status: entry.gate?.status,
        ...(entry.gate !== undefined && entry.gate.options.length > 0
          ? { options: entry.gate.options }
          : {}),
      }));
  }

  private questionLine(
    record: ParkedInteractionRecord,
    entry?: Stage2CollabInteractionEntry,
  ): LeaderQuestionContextLine {
    const question = entry?.question;
    const body = entry?.body ?? '';
    return {
      questionMessageId: record.questionMessageId,
      branchId: record.branchId,
      dispatchId: record.dispatchId,
      target: 'leader',
      question: (question?.question ?? record.question ?? body).slice(0, 1500),
      ...(question?.context !== undefined
        ? { context: question.context.slice(0, 1200) }
        : question === undefined && body.length > 0
          ? { context: body.slice(0, 1200) }
          : {}),
      ...(question?.options !== undefined ? { options: question.options } : {}),
      ...(question?.suggestedNextStep !== undefined
        ? { suggestedNextStep: question.suggestedNextStep }
        : {}),
      continuation: record.continuation,
    };
  }

  private noteMailboxDegrade(state: LeaderStrategyCheckpoint, message: string): void {
    state.lastFeedback = [state.lastFeedback, `Collaboration mailbox degraded: ${message}`]
      .filter((line) => line !== undefined && line.length > 0)
      .join(' | ')
      .slice(0, 900);
  }

  /** Read the Student reports back from the durable mailbox for the next Leader turn. */
  private async leaderStudentReports(
    ctx: Stage2HostContext,
    state: LeaderStrategyCheckpoint,
  ): Promise<readonly LeaderStudentReportLine[] | undefined> {
    const port = ctx.collaborationV2;
    if (port === undefined) return undefined;
    let entries: Stage2CollabReportEntry[];
    try {
      entries = await port.readReports();
    } catch {
      return undefined;
    }
    const roundByBranch = new Map(
      state.history.map((entry) => [entry.branchId, entry.round] as const),
    );
    return entries.slice(-5).map((entry) => {
      const structured = entry.report;
      const summary = entry.summary;
      return {
        round: roundByBranch.get(entry.slot),
        branchId: entry.slot,
        parseStatus: summary?.parseStatus ?? (structured !== undefined ? 'structured' : 'text_fallback'),
        status: summary?.status ?? structured?.status,
        leaderReport:
          summary?.leaderReport ??
          structured?.leaderReport ??
          entry.textReport ??
          entry.messageId,
        changeSummary: summary?.changeSummary ?? structured?.changeSummary ?? '',
        filesChanged: summary?.filesChanged ?? structured?.filesChanged ?? [],
        openIssues: summary?.openIssues ?? structured?.openIssues ?? [],
        ...(summary?.nextStep !== undefined ? { nextStep: summary.nextStep } : {}),
        ...(entry.artifacts[0] !== undefined
          ? { artifactId: entry.artifacts[0]!.artifactId, artifactPath: entry.artifacts[0]!.path }
          : {}),
        messageId: entry.messageId,
        dispatchId: entry.dispatchId,
        attemptNo: entry.attemptNo,
      };
    });
  }

  private async invokeLeaderDecision(
    ctx: Stage2HostContext,
    leaderHarness: ReturnType<Stage2HostContext['harnesses']['resolveForRole']>,
    leaderStaticBrief: string,
    state: LeaderStrategyCheckpoint,
    activeBranch: BranchPoolEntry,
    stagnation: ReturnType<typeof analyzeStagnation>,
    refactorCases: readonly RagRefactorCase[],
    antiPatterns: readonly RagSnippet[],
    crossoverHints: readonly string[],
    steeringBatch: readonly HumanSteeringMessage[],
    round: number,
    config: LeaderSubagentConfig,
    durable: {
      durableSteering: readonly Stage2CollabClaimedSteering[];
      openQuestions: readonly LeaderQuestionContextLine[];
      openGates: readonly LeaderGateContextLine[];
    } = { durableSteering: [], openQuestions: [], openGates: [] },
  ): Promise<
    | { interrupted: true; harnessStarted?: boolean; fatalFailure?: never; decision?: never }
    | {
        interrupted: false;
        harnessStarted?: boolean;
        fatalFailure: { errorCode: string; retryable: boolean; message: string };
        decision?: never;
      }
    | { interrupted: false; harnessStarted?: boolean; fatalFailure?: never; decision: LeaderDecision }
  > {
    const dispatchId = `leader-${ctx.taskId}-r${ctx.stageRevision}-${round}`;
    const recentHistory = state.history.slice(-Math.max(config.stagnationWindowW + 2, 5));
    // With the durable mailbox the Leader reads Student reports back from the store
    // instead of relying only on the checkpoint copy.
    const directReports = await this.leaderStudentReports(ctx, state);
    const perTurnPrompt = buildLeaderDecisionPrompt({
      round,
      budget: ctx.budget.getSnapshot(),
      activeBranchId: state.activeBranchId,
      activeBranchBest: activeBranch.bestCandidate,
      globalBest: state.globalBest,
      branchesCount: state.branchPool.length,
      maxBranchesK: config.maxBranchesK,
      enableOuterLoop: config.enableOuterLoop,
      stagnation,
      recentHistory,
      allHistory: state.history,
      ...(directReports !== undefined && directReports.length > 0 ? { directReports } : {}),
      contract: ctx.frozenContract,
      refactorCases,
      branchPool: state.branchPool,
      crossoverHints,
      antiPatterns,
      rungStats: state.rungStats,
      triageHistory: state.triageHistory,
      reworkDiagnostic:
        ctx.reworkDiagnostic && !state.reworkResolvedInRevision
          ? ctx.reworkDiagnostic
          : undefined,
      pendingSteering: steeringBatch,
      ...(durable.durableSteering.length > 0 ? { durableSteering: durable.durableSteering } : {}),
      ...(durable.openQuestions.length > 0 ? { openQuestions: durable.openQuestions } : {}),
      ...(durable.openGates.length > 0 ? { openGates: durable.openGates } : {}),
    });

    const canResume =
      leaderHarness.getCapabilities().supportsSessionResume &&
      Boolean(state.leaderProviderSessionId);

    let capturedSession: AgentSessionHandle | undefined;
    const turnResult = await runHarnessTurn(
      leaderHarness,
      {
        dispatchId,
        role: 'stage2_leader',
        workingDirectory: activeBranch.worktreePath,
        readOnlyPaths: [ctx.frozenDirReadOnlyPath],
        permissionMode: 'workspace_write',
        resumeSessionId: canResume ? state.leaderProviderSessionId : undefined,
        staticBriefMarkdown: leaderStaticBrief,
        perTurnPrompt,
        outputSchema: LeaderDecisionSchema,
        abortSignal: ctx.abortSignal,
      },
      {
        onSessionStarted: (s) => {
          capturedSession = s;
          this.registerLeaderSession(s);
        },
        onSessionEnded: () => {
          if (capturedSession) {
            this.unregisterSession(capturedSession);
          }
        },
        isAborted: () => this.aborted,
      },
    );

    const { execResult } = turnResult;
    if (execResult.providerSessionId && !execResult.resumeRejected) {
      state.leaderProviderSessionId = execResult.providerSessionId;
    } else if (execResult.resumeRejected) {
      state.leaderProviderSessionId = undefined;
    }

    if (execResult.status === 'interrupted' || this.isInterrupted(ctx)) {
      // Provable injection state for the claimed steering: the harness only starts after the
      // prompt (with its steering section) was handed over.
      return { interrupted: true, harnessStarted: capturedSession !== undefined };
    }

    if (execResult.status === 'failed' || execResult.status === 'timeout') {
      if (execResult.errorCode === 'AUTH_FAILED' || execResult.errorCode === 'PERMISSION_DENIED') {
        return {
          interrupted: false,
          fatalFailure: {
            errorCode: execResult.errorCode,
            retryable: false,
            message: execResult.errorMessage ?? 'Leader harness failed fatally',
          },
        };
      }
      if (execResult.status === 'failed' && execResult.errorCode === 'SCHEMA_VALIDATION_FAILED') {
        const salvaged = parseLeaderDecisionOutput(undefined, execResult.outputText);
        if (salvaged) {
          return { interrupted: false, decision: salvaged };
        }
      }
      return {
        interrupted: false,
        decision: this.fallbackDecision(ctx, state, stagnation, `Leader turn ${execResult.status}`),
      };
    }

    const parsed = parseLeaderDecisionOutput(execResult.structuredOutput, execResult.outputText);
    if (!parsed) {
      return {
        interrupted: false,
        decision: this.fallbackDecision(
          ctx,
          state,
          stagnation,
          'Leader output did not match LeaderDecisionSchema; applying deterministic fallback.',
        ),
      };
    }

    return { interrupted: false, decision: parsed };
  }

  private fallbackDecision(
    ctx: Stage2HostContext,
    state: LeaderStrategyCheckpoint,
    stagnation: ReturnType<typeof analyzeStagnation>,
    reason: string,
  ): LeaderDecision {
    if (ctx.reworkDiagnostic && !state.reworkResolvedInRevision) {
      return {
        action: 'dispatch_inner',
        reason,
        taskBrief: {
          loopKind: 'rework_fix',
          objective: `Fix Stage 3 rejection (${ctx.reworkDiagnostic.failedGates.join(', ')})`,
          ragSnippets: [],
          constraints: [
            `Address all Stage 3 findings for ${ctx.reworkDiagnostic.candidateRef}`,
          ],
        },
      };
    }

    if (stagnation.isStagnant) {
      return {
        action: 'trigger_outer_refactor',
        newBranchName: `arch-${state.nextBranchIndex}`,
        reason: `${reason} (stagnation detected across ${stagnation.stagnationRounds} rounds)`,
        taskBrief: {
          loopKind: 'outer_refactor',
          objective: `Refactor ${ctx.frozenContract.operatorName} architecture for bottleneck ${stagnation.lastBottleneck ?? 'balanced'}`,
          ragSnippets: [],
          constraints: ['Address primary hardware bottleneck cleanly'],
        },
      };
    }

    return {
      action: 'dispatch_inner',
      reason,
      taskBrief: {
        loopKind: state.globalBest ? 'inner_tuning' : 'initial_impl',
        objective: state.globalBest
          ? `Perform single-focus inner tuning on ${state.activeBranchId}`
          : `Implement initial ${ctx.frozenContract.operatorName} kernel on ${state.activeBranchId}`,
        ragSnippets: [],
        constraints: ['Ensure double-golden accuracy and msSanitizer zero error'],
      },
    };
  }
}
