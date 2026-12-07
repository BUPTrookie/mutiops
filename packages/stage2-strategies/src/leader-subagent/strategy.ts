import {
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
  type HumanSteeringMessage,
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
  synthesizeExperienceDraft,
  type BranchPoolEntry,
  type LeaderDecision,
  type LeaderPolicyState,
  type RoundHistoryEntry,
} from './leader-policy.js';
import { buildLeaderDecisionPrompt, buildLeaderStaticBrief } from './prompts.js';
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
}

const INITIAL_BRANCH_ID = 'arch-0';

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
    } catch {
      // Try next candidate
    }
  }
  return undefined;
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
    'localEvalQuotaPerRound','maxTotalRounds','leaderTimeoutMs','subagentTimeoutMs',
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
  private aborted = false;
  private abortReason: AbortReason | undefined;

  async onHumanSteering(message: HumanSteeringMessage): Promise<void> {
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

    // Seed initial parallel open branches when parallelBranches > 1 and budget/maxBranchesK permit.
    if (
      config.parallelBranches > 1 &&
      config.enableOuterLoop &&
      state.currentRound === 0 &&
      !ctx.reworkDiagnostic
    ) {
      const budgetSnap = ctx.budget.getSnapshot();
      const effectiveMaxBranches = Math.min(config.maxBranchesK, budgetSnap.maxBranchesK);
      const desiredInitial = Math.min(config.parallelBranches, effectiveMaxBranches);
      if (desiredInitial >= 2 && ctx.budget.hasEvalBudget(desiredInitial * 2)) {
        while (state.branchPool.length < desiredInitial && ctx.budget.getSnapshot().remainingBranchesK > 0) {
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

    while (state.roundsInRevision < config.maxTotalRounds) {
      if (this.isInterrupted(ctx)) {
        await this.saveCheckpoint(ctx, state);
        return { kind: 'interrupted', checkpointSaved: true };
      }

      const budgetSnap = ctx.budget.getSnapshot();
      if (budgetSnap.exhausted || !ctx.budget.hasEvalBudget(1)) {
        await this.saveCheckpoint(ctx, state);
        return {
          kind: 'budget_exhausted',
          bestCandidateRef: state.globalBest?.candidateRef,
          candidateId: state.globalBest?.candidateId,
          branchId: state.globalBest?.branchId,
          metrics: state.globalBest?.metrics,
          summary: `Evaluation budget exhausted after ${state.currentRound} round(s) (remainingEvals=${budgetSnap.remainingEvals}).`,
        };
      }

      // K-Search: recompute branch priorities and pick highest-scoring open branch.
      this.refreshPriorities(state);
      let openBranches = state.branchPool
        .filter((b) => b.status === 'open')
        .sort((a, b) => b.priorityScore - a.priorityScore);

      if (openBranches.length === 0) {
        // Reopen best non-pruned (or best overall) branch so execution never deadlocks.
        const fallback = [...state.branchPool].sort(
          (a, b) => (a.bestLatencyUs ?? Infinity) - (b.bestLatencyUs ?? Infinity),
        )[0];
        if (fallback) {
          fallback.status = 'open';
          fallback.stagnationCount = 0;
          this.refreshPriorities(state);
          openBranches = [fallback];
        }
      }

      state.activeBranchId = openBranches[0]?.branchId ?? state.activeBranchId;
      const activeBranch = this.requireBranchState(state, state.activeBranchId);
      const stagnation = analyzeStagnation(
        state.history,
        config.stagnationWindowW,
        config.minGainThreshold,
        state.activeBranchId,
      );

      const effectiveMaxBranches = Math.min(config.maxBranchesK, budgetSnap.maxBranchesK);
      let refactorCases: RagRefactorCase[] = state.lastRefactorCases;
      if (
        stagnation.isStagnant &&
        config.enableOuterLoop &&
        state.branchPool.length < effectiveMaxBranches &&
        budgetSnap.remainingBranchesK > 0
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
          await ctx.state.emitEvent({
            kind: 'human.assistance_requested',
            requestId,
            reason: guarded.reason,
            suggestedActions,
          });
          const response = await ctx.state.requestHumanAssistance({
            requestId,
            branchId: state.activeBranchId,
            reason: guarded.reason,
            suggestedActions,
            contextSummary: state.lastFeedback,
          });

          if (response.decision === 'abort') {
            await this.saveCheckpoint(ctx, state);
            return {
              kind: 'blocked_needs_human',
              reason: guarded.reason,
              suggestedActions,
            };
          }

          if (response.decision === 'override_instruction' && response.instruction) {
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

        primaryBrief = guarded.taskBrief!;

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
      }

      // Build wave of 1 (serial) or up to min(parallelBranches, openBranches) (parallel Promise.allSettled).
      const remainingRounds = Math.max(1, config.maxTotalRounds - state.roundsInRevision);
      const maxWave = canRunParallelAfterDecision
        ? Math.min(
            config.parallelBranches,
            remainingRounds,
            Math.max(1, ctx.budget.getSnapshot().remainingEvals),
          )
        : 1;

      const waveBranches: Array<{ branch: BranchPoolEntry; brief: TaskBrief; roundNum: number }> = [
        { branch: primaryBranch, brief: primaryBrief, roundNum: nextRound },
      ];

      if (maxWave > 1) {
        const extraOpen = state.branchPool
          .filter((b) => b.status === 'open' && b.branchId !== primaryBranch.branchId)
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
          waveBranches.push({ branch: sibReady.branchState, brief: sibBrief, roundNum: sibRound });
        }
      }

      // Execute single or parallel wave via Promise.allSettled
      const settledResults = await Promise.allSettled(
        waveBranches.map((item, idx) => {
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

          return runSubagentBrief(ctx, item.brief, config, {
            round: item.roundNum,
            branchWorkspace,
            bestCandidateOnBranch: item.branch.bestCandidate,
            firstLatencyOnBranchUs: item.branch.firstLatencyUs,
            pendingSteering: [
              ...(idx === 0 ? steeringBatch : []),
              ...this.consumeBranchSteering(item.branch.branchId),
            ],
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
              state.branchPool.length < effectiveMaxBranches &&
              ctx.budget.getSnapshot().remainingBranchesK > 0,
            deadEndDirections: state.deadEndDirections,
            antiPatterns,
            crossoverHints,
            workspaceFiles: item.branch.workspaceFiles,
            rungStats: state.rungStats,
            recentHistory: state.history,
            onSessionStarted: sessionHooks.onSessionStarted,
            onSessionEnded: sessionHooks.onSessionEnded,
            isAborted: () => this.aborted,
          });
        }),
      );

      let interruptedInWave = false;
      let fatalInWave: { errorCode: string; retryable: boolean; message: string } | undefined;
      let toolFailureInWave: string | undefined;
      let successfulInWave = false;

      // Fix the baseline in plan order over the whole wave, never by completion order.
      let waveBaseline:
        | { baselineLatencyUs: number; firstCandidateLatencyUs: number }
        | undefined;
      if (ctx.toolchain.persistBaselineSample !== undefined) {
        for (let planIdx = 0; planIdx < waveBranches.length; planIdx += 1) {
          const settledCandidate = settledResults[planIdx]!;
          if (settledCandidate.status !== 'fulfilled') {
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
        const item = waveBranches[idx]!;
        const settled = settledResults[idx]!;

        if (settled.status === 'rejected') {
          const rejectedReason = settled.reason;
          const budgetRejected =
            rejectedReason instanceof Error &&
            (rejectedReason.name === 'BudgetExhaustedError' ||
              rejectedReason.message.includes('Budget exhausted'));
          state.currentRound = Math.max(state.currentRound, item.roundNum);
          state.roundsInRevision += 1;
          item.branch.attempts += 1;
          if (budgetRejected) {
            // A single branch losing its admission must not become a timeout/DRDebug
            // failure or pollute anti-patterns; sibling branches keep their outcomes.
            continue;
          }
          item.branch.stagnationCount += 1;
          state.triageHistory.push({
            round: item.roundNum,
            branchId: item.branch.branchId,
            failureClass: 'timeout',
            action: 'revert_and_replan',
            summary: `Dispatch rejected: ${String(settled.reason)}`,
          });
          continue;
        }

        const subagentOutcome = settled.value;
        if (subagentOutcome.interrupted || this.isInterrupted(ctx)) {
          interruptedInWave = true;
          continue;
        }
        if (subagentOutcome.fatalFailure) {
          fatalInWave = subagentOutcome.fatalFailure;
          continue;
        }

        if (subagentOutcome.summary.outcome === 'tool_error') {
          toolFailureInWave ??=
            subagentOutcome.summary.toolFailure?.reason ??
            subagentOutcome.summary.changeSummary;
          this.applySubagentOutcome(
            ctx,
            state,
            item.branch,
            item.brief,
            item.roundNum,
            subagentOutcome,
            config,
          );
          continue;
        }
        successfulInWave = true;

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

      if (interruptedInWave) {
        await this.saveCheckpoint(ctx, state);
        return { kind: 'interrupted', checkpointSaved: true };
      }

      if (toolFailureInWave !== undefined && !successfulInWave && fatalInWave === undefined) {
        await this.saveCheckpoint(ctx, state);
        return {
          kind: 'failed',
          errorCode: 'TOOLCHAIN_TOOL_ERROR',
          retryable: true,
          message: `Host tool failure: ${toolFailureInWave}. Current candidates are preserved; host evaluation is pending.`,
        };
      }

      if (fatalInWave) {
        await this.saveCheckpoint(ctx, state);
        return {
          kind: 'failed',
          ...fatalInWave,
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
  ): Promise<
    | { interrupted: true; fatalFailure?: never; decision?: never }
    | {
        interrupted: false;
        fatalFailure: { errorCode: string; retryable: boolean; message: string };
        decision?: never;
      }
    | { interrupted: false; fatalFailure?: never; decision: LeaderDecision }
  > {
    const dispatchId = `leader-${ctx.taskId}-r${ctx.stageRevision}-${round}`;
    const recentHistory = state.history.slice(-Math.max(config.stagnationWindowW + 2, 5));
    const perTurnPrompt = buildLeaderDecisionPrompt({
      round,
      budget: ctx.budget.getSnapshot(),
      activeBranchId: state.activeBranchId,
      activeBranchBest: activeBranch.bestCandidate,
      globalBest: state.globalBest,
      branchesCount: state.branchPool.length,
      maxBranchesK: Math.min(config.maxBranchesK, ctx.budget.getSnapshot().maxBranchesK),
      enableOuterLoop: config.enableOuterLoop,
      stagnation,
      recentHistory,
      allHistory: state.history,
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
        permissionMode: 'read_only',
        resumeSessionId: canResume ? state.leaderProviderSessionId : undefined,
        staticBriefMarkdown: leaderStaticBrief,
        perTurnPrompt,
        outputSchema: LeaderDecisionSchema,
        timeoutMs: config.leaderTimeoutMs,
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
      return { interrupted: true };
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
