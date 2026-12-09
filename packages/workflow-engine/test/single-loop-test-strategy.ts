import type { RagKnowledgeSnippet } from '@multiops/contracts';
import type {
  AbortReason,
  AgentSessionHandle,
  HumanSteeringMessage,
  Stage2HostContext,
  Stage2Outcome,
  Stage2StrategyCapabilities,
  Stage2StrategyPlugin,
} from '@multiops/stage2-spi';
import { isInjectableHttpMcpUrl } from '@multiops/stage2-spi';
import {
  buildCandidateMetrics,
  ensureBranchExists,
  formatFrozenContractMarkdown,
  formatRagSnippets,
  formatRejectionDiagnostic,
  formatSteeringMessages,
  isExplicitTargetMet,
  runHarnessTurn,
  summarizeBuildFailure,
  summarizeVerifyFailure,
  type StoredCandidateRecord,
} from '@multiops/stage2-strategies';
import { z } from 'zod';

/**
 * Test-only single-harness loop. The production single-loop baseline strategy was
 * removed; workflow infrastructure tests still need a simple strategy that does not
 * require a stage2_leader binding and exercises one subagent + host evaluation loop.
 */
const SingleLoopTestConfigSchema = z.object({
  maxRounds: z.number().int().positive().default(5),
  localEvalQuotaPerRound: z.number().int().positive().default(4),
  enableRag: z.boolean().default(true),
  subagentTimeoutMs: z.number().int().positive().default(300_000),
});

type SingleLoopTestConfig = z.infer<typeof SingleLoopTestConfigSchema>;

interface SingleLoopTestCheckpoint {
  stageRevision: number;
  branchId: string;
  projectInitialized: boolean;
  completedRounds: number;
  roundsInRevision: number;
  staticSpecsQueried: boolean;
  staticSpecs: RagKnowledgeSnippet[];
  bestCandidate?: StoredCandidateRecord;
  firstLatencyUs?: number;
  reworkResolvedInRevision: boolean;
  lastFeedback?: string;
  providerSessionId?: string;
}

interface ToolFailureLike {
  failureSource?: 'candidate' | 'tool';
  toolFailure?: { reason: string };
}

function isToolFailure(result?: ToolFailureLike): boolean {
  return result?.failureSource === 'tool' || result?.toolFailure !== undefined;
}

const BRANCH_ID = 'arch-0';

export class SingleLoopTestStrategy
  implements Stage2StrategyPlugin<SingleLoopTestConfig>
{
  readonly id = 'single-loop-test';
  readonly displayName = 'Single-loop workflow test strategy';
  readonly version = '0.1.0';
  readonly configSchema = SingleLoopTestConfigSchema;
  readonly optionKeys = [
    'maxRounds',
    'localEvalQuotaPerRound',
    'enableRag',
    'subagentTimeoutMs',
    'enableOuterLoop',
    'enableFailureTriage',
    'enableCrossBranchCrossover',
  ];
  readonly capabilities: Stage2StrategyCapabilities = {
    supportsReworkResume: true,
    supportsMultiBranch: false,
    supportsLiveSteering: true,
    supportsCheckpointResume: true,
    supportsRagToggle: true,
    supportsOuterLoopToggle: false,
    supportsParallelExecution: false,
    supportsMultiFidelity: false,
  };

  private readonly pendingSteering: HumanSteeringMessage[] = [];
  private activeSession: AgentSessionHandle | undefined;
  private aborted = false;
  private abortReason: AbortReason | undefined;

  async onHumanSteering(message: HumanSteeringMessage): Promise<void> {
    if (this.activeSession?.steer) {
      try {
        await this.activeSession.steer(formatSteeringMessages([message]));
        return;
      } catch {
        // Queue for the next subagent turn.
      }
    }
    this.pendingSteering.push(message);
  }

  async onAbort(reason: AbortReason): Promise<void> {
    this.aborted = true;
    this.abortReason = reason;
    if (this.activeSession) {
      await this.activeSession.abort(reason.message).catch(() => undefined);
    }
  }

  createInstance(): SingleLoopTestStrategy {
    return new SingleLoopTestStrategy();
  }

  async execute(
    ctx: Stage2HostContext,
    rawConfig: SingleLoopTestConfig,
  ): Promise<Stage2Outcome> {
    const config = SingleLoopTestConfigSchema.parse(rawConfig ?? {});
    this.aborted = false;
    this.abortReason = undefined;

    const loaded = await ctx.state.loadStrategyCheckpoint<SingleLoopTestCheckpoint>();
    const state = this.initializeState(ctx, loaded);
    if (this.isInterrupted(ctx)) {
      await ctx.state.saveStrategyCheckpoint(state);
      return { kind: 'interrupted', checkpointSaved: true };
    }

    const { branch } = await ensureBranchExists(ctx, state.branchId);
    if (!state.projectInitialized) {
      const initRes = await ctx.toolchain.initOperatorProject(state.branchId);
      if (!initRes.ok) {
        return {
          kind: 'failed',
          errorCode: 'TOOLCHAIN_BUILD_ERROR',
          retryable: true,
          message:
            initRes.message ??
            `Failed to initialize operator project on ${state.branchId}`,
        };
      }
      state.projectInitialized = true;
      await ctx.state.saveStrategyCheckpoint(state);
    }

    if (!state.staticSpecsQueried && config.enableRag && ctx.rag.enabled) {
      state.staticSpecs = await ctx.rag.queryStaticSpecs({
        queryText: `${ctx.frozenContract.operatorName} ${ctx.frozenContract.mathSpec} Ascend C UB alignment`,
        operatorCategory: ctx.frozenContract.operatorCategory,
        dtypes: ctx.frozenContract.inputs.map((input) => input.dtype),
        topK: 5,
      });
      state.staticSpecsQueried = true;
      await ctx.state.emitEvent({
        kind: 'rag.hit',
        queryKind: 'static_specs',
        hitCount: state.staticSpecs.length,
        snippetIds: state.staticSpecs.map((snippet) => snippet.id),
      });
      await ctx.state.saveStrategyCheckpoint(state);
    }

    const staticBriefMarkdown = this.buildStaticBrief(ctx, state.staticSpecs);
    const subagentHarness = ctx.harnesses.resolveForRole('stage2_subagent');

    while (state.roundsInRevision < config.maxRounds) {
      if (this.isInterrupted(ctx)) {
        await ctx.state.saveStrategyCheckpoint(state);
        return { kind: 'interrupted', checkpointSaved: true };
      }

      const budgetSnap = ctx.budget.getSnapshot();
      if (budgetSnap.exhausted || !ctx.budget.hasEvalBudget(2)) {
        await ctx.state.saveStrategyCheckpoint(state);
        return {
          kind: 'budget_exhausted',
          bestCandidateRef: state.bestCandidate?.candidateRef,
          candidateId: state.bestCandidate?.candidateId,
          branchId: state.bestCandidate?.branchId,
          metrics: state.bestCandidate?.metrics,
          summary: `Evaluation budget exhausted at round ${state.completedRounds} (remainingEvals=${budgetSnap.remainingEvals}).`,
        };
      }

      const nextRound = state.completedRounds + 1;
      const dispatchId = `disp-${ctx.taskId}-r${ctx.stageRevision}-${nextRound}`;
      const steeringBatch = this.pendingSteering.splice(
        0,
        this.pendingSteering.length,
      );
      const mcpRelay = await ctx.toolchain.issueBranchMcpRelay(state.branchId, {
        maxEvalQuota: config.localEvalQuotaPerRound,
        allowRag: config.enableRag && ctx.rag.enabled,
      });
      const perTurnPrompt = this.buildTurnPrompt(
        ctx,
        state,
        nextRound,
        steeringBatch,
        isInjectableHttpMcpUrl(mcpRelay.url),
      );

      let execResult;
      try {
        const canResume =
          subagentHarness.getCapabilities().supportsSessionResume &&
          Boolean(state.providerSessionId);
        const turnResult = await runHarnessTurn(
          subagentHarness,
          {
            dispatchId,
            role: 'stage2_subagent',
            workingDirectory: branch.worktreePath,
            readOnlyPaths: [ctx.frozenDirReadOnlyPath],
            permissionMode: 'workspace_write',
            resumeSessionId: canResume ? state.providerSessionId : undefined,
            staticBriefMarkdown,
            perTurnPrompt,
            mcpEndpoints: [mcpRelay],
            timeoutMs: config.subagentTimeoutMs,
            abortSignal: ctx.abortSignal,
          },
          {
            onSessionStarted: (session) => {
              this.activeSession = session;
            },
            onSessionEnded: () => {
              this.activeSession = undefined;
            },
            isAborted: () => this.aborted,
          },
        );
        execResult = turnResult.execResult;
      } finally {
        await mcpRelay.revoke();
      }

      if (execResult.providerSessionId && !execResult.resumeRejected) {
        state.providerSessionId = execResult.providerSessionId;
      } else if (execResult.resumeRejected) {
        state.providerSessionId = undefined;
      }

      if (execResult.status === 'interrupted' || this.isInterrupted(ctx)) {
        await ctx.state.saveStrategyCheckpoint(state);
        return { kind: 'interrupted', checkpointSaved: true };
      }

      if (execResult.status === 'failed' || execResult.status === 'timeout') {
        if (
          execResult.errorCode === 'AUTH_FAILED' ||
          execResult.errorCode === 'PERMISSION_DENIED'
        ) {
          await ctx.state.saveStrategyCheckpoint(state);
          return {
            kind: 'failed',
            errorCode: execResult.errorCode,
            retryable: false,
            message:
              execResult.errorMessage ?? 'Subagent execution failed fatally',
          };
        }
        state.lastFeedback = `Previous subagent turn (${execResult.status}): ${execResult.errorMessage ?? execResult.errorCode ?? 'unknown error'}`;
        state.completedRounds = nextRound;
        state.roundsInRevision += 1;
        await ctx.state.saveStrategyCheckpoint(state);
        continue;
      }

      const buildRes = await ctx.toolchain.build(state.branchId);
      if (!buildRes.ok) {
        if (isToolFailure(buildRes)) {
          state.lastFeedback = `Host build tool failure: ${buildRes.toolFailure?.reason ?? 'build infrastructure unavailable'}.`;
          state.completedRounds = nextRound;
          state.roundsInRevision += 1;
          await ctx.state.saveStrategyCheckpoint(state);
          return {
            kind: 'failed',
            errorCode: 'TOOLCHAIN_TOOL_ERROR',
            retryable: true,
            message: state.lastFeedback,
          };
        }
        state.lastFeedback = `Build failed: ${summarizeBuildFailure(buildRes)}`;
        if (state.bestCandidate) {
          await ctx.workspace.rollbackBranch(
            state.branchId,
            state.bestCandidate.candidateRef,
          );
          await ctx.state.emitEvent({
            kind: 'branch.rolled_back',
            branchId: state.branchId,
            toCandidateRef: state.bestCandidate.candidateRef,
            reason: state.lastFeedback,
          });
        }
        state.completedRounds = nextRound;
        state.roundsInRevision += 1;
        await ctx.state.saveStrategyCheckpoint(state);
        continue;
      }

      if (!ctx.budget.hasEvalBudget(1)) {
        await ctx.state.saveStrategyCheckpoint(state);
        return {
          kind: 'budget_exhausted',
          bestCandidateRef: state.bestCandidate?.candidateRef,
          candidateId: state.bestCandidate?.candidateId,
          branchId: state.bestCandidate?.branchId,
          metrics: state.bestCandidate?.metrics,
          summary: `Evaluation budget exhausted before accuracy verification in round ${nextRound}.`,
        };
      }

      const verifyRes = await ctx.toolchain.verifyAccuracyAndMemory(state.branchId);
      if (
        !verifyRes.ok ||
        !verifyRes.accuracy.passed ||
        !verifyRes.sanitizer.zeroError
      ) {
        if (isToolFailure(verifyRes)) {
          state.lastFeedback = `Host verification tool failure: ${verifyRes.toolFailure?.reason ?? 'verification infrastructure unavailable'}.`;
          state.completedRounds = nextRound;
          state.roundsInRevision += 1;
          await ctx.state.saveStrategyCheckpoint(state);
          return {
            kind: 'failed',
            errorCode: 'TOOLCHAIN_TOOL_ERROR',
            retryable: true,
            message: state.lastFeedback,
          };
        }
        const failure = summarizeVerifyFailure(verifyRes);
        state.lastFeedback = `Verification failed: ${failure.symptom}. ${failure.rootCause}`;
        if (state.bestCandidate) {
          await ctx.workspace.rollbackBranch(
            state.branchId,
            state.bestCandidate.candidateRef,
          );
          await ctx.state.emitEvent({
            kind: 'branch.rolled_back',
            branchId: state.branchId,
            toCandidateRef: state.bestCandidate.candidateRef,
            reason: failure.symptom,
          });
        }
        state.completedRounds = nextRound;
        state.roundsInRevision += 1;
        await ctx.state.saveStrategyCheckpoint(state);
        continue;
      }

      if (!ctx.budget.hasEvalBudget(1)) {
        await ctx.state.saveStrategyCheckpoint(state);
        return {
          kind: 'budget_exhausted',
          bestCandidateRef: state.bestCandidate?.candidateRef,
          candidateId: state.bestCandidate?.candidateId,
          branchId: state.bestCandidate?.branchId,
          metrics: state.bestCandidate?.metrics,
          summary: `Evaluation budget exhausted before profiling in round ${nextRound}.`,
        };
      }

      const profileRes = await ctx.toolchain.benchmarkAndProfile(state.branchId);
      const profileValid =
        profileRes.ok &&
        profileRes.toolFailure === undefined &&
        Number.isFinite(profileRes.medianLatencyUs) &&
        profileRes.medianLatencyUs > 0;
      if (!profileValid) {
        if (isToolFailure(profileRes)) {
          state.lastFeedback = `Host profiling tool failure: ${profileRes.toolFailure?.reason ?? 'profiling infrastructure unavailable'}.`;
          state.completedRounds = nextRound;
          state.roundsInRevision += 1;
          await ctx.state.saveStrategyCheckpoint(state);
          return {
            kind: 'failed',
            errorCode: 'TOOLCHAIN_TOOL_ERROR',
            retryable: true,
            message: state.lastFeedback,
          };
        }
        state.lastFeedback = `Profiling unavailable or invalid (ok=${profileRes.ok}, median=${String(profileRes.medianLatencyUs)}).`;
        state.completedRounds = nextRound;
        state.roundsInRevision += 1;
        await ctx.state.saveStrategyCheckpoint(state);
        continue;
      }
      await ctx.state.emitEvent({
        kind: 'profiling.collected',
        branchId: state.branchId,
        summary: profileRes.bottleneck,
        roofline: profileRes.roofline,
      });

      const fixedBaseline = await ctx.toolchain.persistBaselineSample?.(
        profileRes.medianLatencyUs,
      );
      if (state.firstLatencyUs === undefined) {
        state.firstLatencyUs =
          fixedBaseline?.firstCandidateLatencyUs ?? profileRes.medianLatencyUs;
      }
      const metrics = buildCandidateMetrics(
        verifyRes,
        profileRes,
        state.firstLatencyUs,
      );
      const baselineUs =
        fixedBaseline?.baselineLatencyUs ?? state.firstLatencyUs;
      const firstUs =
        fixedBaseline?.firstCandidateLatencyUs ?? state.firstLatencyUs;
      if (baselineUs !== undefined && baselineUs > 0) {
        metrics.speedupVsBase = baselineUs / profileRes.medianLatencyUs;
        metrics.gainVsFirst =
          (firstUs ?? baselineUs) / profileRes.medianLatencyUs;
        if (metrics.roofline !== undefined) {
          metrics.roofline = {
            ...metrics.roofline,
            speedup: metrics.speedupVsBase,
            gainOpt: metrics.gainVsFirst,
          };
        }
        state.firstLatencyUs = firstUs ?? baselineUs;
      }

      const mustAcceptForRework = Boolean(
        ctx.reworkDiagnostic && !state.reworkResolvedInRevision,
      );
      const isBetter =
        !state.bestCandidate ||
        state.bestCandidate.metrics.medianLatencyUs === undefined ||
        profileRes.medianLatencyUs <=
          state.bestCandidate.metrics.medianLatencyUs;
      if (mustAcceptForRework || isBetter) {
        const summaryText =
          execResult.outputText.trim().slice(0, 240) ||
          `Round ${nextRound} candidate (${profileRes.medianLatencyUs.toFixed(2)} us)`;
        const snapshot = await ctx.workspace.commitCandidate(state.branchId, {
          summary: summaryText,
          metrics,
        });
        state.bestCandidate = {
          candidateId: snapshot.candidateId,
          branchId: snapshot.branchId,
          candidateRef: snapshot.candidateRef,
          metrics,
          summary: snapshot.summary,
        };
        state.reworkResolvedInRevision = true;
        state.lastFeedback = `Round ${nextRound} committed: medianLatencyUs=${profileRes.medianLatencyUs}.`;
        await ctx.state.emitEvent({
          kind: 'candidate.committed',
          branchId: snapshot.branchId,
          candidateId: snapshot.candidateId,
          candidateRef: snapshot.candidateRef,
          metrics,
        });
      } else if (state.bestCandidate) {
        await ctx.workspace.rollbackBranch(
          state.branchId,
          state.bestCandidate.candidateRef,
        );
        state.lastFeedback = `Round ${nextRound} regressed; rolled back.`;
        await ctx.state.emitEvent({
          kind: 'branch.rolled_back',
          branchId: state.branchId,
          toCandidateRef: state.bestCandidate.candidateRef,
          reason: state.lastFeedback,
        });
      }

      state.completedRounds = nextRound;
      state.roundsInRevision += 1;
      await ctx.state.saveStrategyCheckpoint(state);

      if (isExplicitTargetMet(ctx.frozenContract, state.bestCandidate?.metrics)) {
        return {
          kind: 'candidate_ready',
          candidateId: state.bestCandidate!.candidateId,
          branchId: state.bestCandidate!.branchId,
          candidateRef: state.bestCandidate!.candidateRef,
          metricsSummary: state.bestCandidate!.metrics,
        };
      }
    }

    if (
      ctx.frozenContract.deliveryMode.kind === 'budget_optimal' &&
      state.bestCandidate &&
      (!ctx.reworkDiagnostic || state.reworkResolvedInRevision)
    ) {
      return {
        kind: 'candidate_ready',
        candidateId: state.bestCandidate.candidateId,
        branchId: state.bestCandidate.branchId,
        candidateRef: state.bestCandidate.candidateRef,
        metricsSummary: state.bestCandidate.metrics,
      };
    }

    return {
      kind: 'budget_exhausted',
      bestCandidateRef: state.bestCandidate?.candidateRef,
      summary:
        ctx.frozenContract.deliveryMode.kind === 'explicit_target'
          ? `Reached maxRounds=${config.maxRounds} without meeting explicit delivery target.`
          : `Reached maxRounds=${config.maxRounds} without a verified passing candidate.`,
    };
  }

  private isInterrupted(ctx: Stage2HostContext): boolean {
    return this.aborted || ctx.abortSignal.aborted;
  }

  private initializeState(
    ctx: Stage2HostContext,
    loaded: SingleLoopTestCheckpoint | undefined,
  ): SingleLoopTestCheckpoint {
    if (!loaded) {
      return {
        stageRevision: ctx.stageRevision,
        branchId: BRANCH_ID,
        projectInitialized: false,
        completedRounds: 0,
        roundsInRevision: 0,
        staticSpecsQueried: false,
        staticSpecs: [],
        reworkResolvedInRevision: !ctx.reworkDiagnostic,
      };
    }
    if (loaded.stageRevision !== ctx.stageRevision) {
      return {
        ...loaded,
        stageRevision: ctx.stageRevision,
        roundsInRevision: 0,
        reworkResolvedInRevision: !ctx.reworkDiagnostic,
        lastFeedback: ctx.reworkDiagnostic
          ? `Stage 3 rejected candidate ${ctx.reworkDiagnostic.candidateRef}`
          : loaded.lastFeedback,
      };
    }
    return { ...loaded };
  }

  private buildStaticBrief(
    ctx: Stage2HostContext,
    staticSpecs: readonly RagKnowledgeSnippet[],
  ): string {
    return [
      '# Stage 2 Single-Agent Ascend C Implementation Brief',
      `You are implementing and optimizing an Ascend C NPU operator on branch \`${BRANCH_ID}\`.`,
      'The host remains the authoritative evaluator for build, accuracy, sanitizer and profiling.',
      'Do NOT modify files in the read-only frozen directory.',
      formatFrozenContractMarkdown(ctx.frozenContract, ctx.frozenDirReadOnlyPath),
      `## Static CANN Specifications\n${formatRagSnippets(staticSpecs)}`,
    ].join('\n\n');
  }

  private buildTurnPrompt(
    ctx: Stage2HostContext,
    state: SingleLoopTestCheckpoint,
    round: number,
    steeringMessages: readonly HumanSteeringMessage[],
    hasInjectableMcp: boolean,
  ): string {
    const sections = [`# Round ${round} (Stage Revision ${ctx.stageRevision})`];
    if (ctx.reworkDiagnostic && !state.reworkResolvedInRevision) {
      sections.push(formatRejectionDiagnostic(ctx.reworkDiagnostic));
    }
    if (state.bestCandidate) {
      sections.push(
        `## Current Best Candidate\n- Ref: ${state.bestCandidate.candidateRef}\n- Metrics: ${JSON.stringify(state.bestCandidate.metrics)}`,
      );
    }
    if (state.lastFeedback) {
      sections.push(`## Previous Round Feedback\n${state.lastFeedback}`);
    }
    if (steeringMessages.length > 0) {
      sections.push(
        `## Human Live Steering Directives\n${formatSteeringMessages(steeringMessages)}`,
      );
    }
    sections.push(
      hasInjectableMcp
        ? '## Evaluation Tools\nUse scoped MCP tools within your local quota when needed.'
        : '## Evaluation Ownership\nEdit the kernel source and return a concise change summary; the host evaluates authoritatively.',
    );
    if (this.abortReason) {
      sections.push(`## Prior Abort Notice\n${this.abortReason.message}`);
    }
    return sections.join('\n\n');
  }
}
