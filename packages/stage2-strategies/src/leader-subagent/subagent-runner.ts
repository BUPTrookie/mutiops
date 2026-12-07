import {
  RunSummarySchema,
  type CandidateMetrics,
  type FailureClass,
  type FidelityRung,
  type FidelityRungStats,
  type RagSnippet,
  type RejectionDiagnostic,
  type RunSummary,
  type RunSummaryAntiPattern,
  type TaskBrief,
  type TriageAction,
} from '@multiops/contracts';
import {
  isInjectableHttpMcpUrl,
  type AgentSessionHandle,
  type BuildResult,
  type BranchWorkspaceHandle,
  type CandidateSnapshot,
  type HumanSteeringMessage,
  type Stage2HostContext,
} from '@multiops/stage2-spi';
import { detectConstantOutputError, extractPackageProgress } from '../forge-ascend/dag.js';
import {
  PackageProgressSchema,
  type DeadEndDirection,
  type PackageProgress,
} from '../forge-ascend/types.js';
import {
  buildCandidateMetrics,
  runHarnessTurn,
  summarizeBuildFailure,
  summarizeVerifyFailure,
  type StoredCandidateRecord,
} from '../shared/host-helpers.js';
import { createEmptyRungStats, runMultiFidelityEvaluation } from '../shared/multi-fidelity.js';
import {
  buildFailureAntiPattern,
  classifyFailure,
  decideTriageAction,
  formatTriageFeedback,
  isToolFailure,
} from '../shared/triage.js';
import type { LeaderSubagentConfig } from './config.js';
import type { RoundHistoryEntry } from './leader-policy.js';
import {
  buildSubagentStaticBrief,
  buildSubagentTurnPrompt,
  historyToAscendTrace,
} from './prompts.js';
import { recordKernelAntiPattern } from './rag-context-builder.js';

export interface RunSubagentBriefOptions {
  round: number;
  branchWorkspace: BranchWorkspaceHandle;
  bestCandidateOnBranch?: StoredCandidateRecord;
  firstLatencyOnBranchUs?: number;
  pendingSteering: readonly HumanSteeringMessage[];
  reworkDiagnostic?: Readonly<RejectionDiagnostic>;
  lastFeedback?: string;
  triageFeedback?: string;
  resumeSessionId?: string;
  consecutiveDebugRetries?: number;
  canOuterRefactor?: boolean;
  deadEndDirections?: readonly DeadEndDirection[];
  antiPatterns?: readonly RagSnippet[];
  crossoverHints?: readonly string[];
  workspaceFiles?: readonly string[];
  rungStats?: FidelityRungStats;
  recentHistory?: readonly RoundHistoryEntry[];
  onSessionStarted?: (session: AgentSessionHandle) => void;
  onSessionEnded?: () => void;
  isAborted?: () => boolean;
}

export interface RunSubagentBriefResult {
  summary: RunSummary;
  promotedSnapshot?: CandidateSnapshot;
  metrics?: CandidateMetrics;
  /** Raw profile latency/eligibility for wave-ordered baseline fixing. */
  profileLatencyUs?: number;
  profileValid?: boolean;
  interrupted: boolean;
  providerSessionId?: string;
  resumeRejected?: boolean;
  failureClass?: FailureClass;
  triageAction?: TriageAction;
  triageFeedback?: string;
  achievedRung?: FidelityRung;
  deadEndRecorded?: DeadEndDirection;
  fatalFailure?: {
    errorCode: string;
    retryable: boolean;
    message: string;
  };
}

function extractConciseChangeSummary(
  structuredOutput: unknown,
  outputText: string,
  fallbackObjective: string,
): string {
  if (structuredOutput && typeof structuredOutput === 'object') {
    const rec = structuredOutput as Record<string, unknown>;
    if (typeof rec.changeSummary === 'string' && rec.changeSummary.trim().length > 0) {
      return rec.changeSummary.trim().slice(0, 280);
    }
    if (typeof rec.summary === 'string' && rec.summary.trim().length > 0) {
      return rec.summary.trim().slice(0, 280);
    }
  }
  const trimmed = outputText.trim();
  if (trimmed.length > 0) {
    return trimmed.slice(0, 280);
  }
  return fallbackObjective.slice(0, 280);
}

function resolvePackageProgress(
  structuredOutput: unknown,
  outputText: string,
): PackageProgress | undefined {
  if (structuredOutput && typeof structuredOutput === 'object') {
    const parsed = PackageProgressSchema.safeParse(
      (structuredOutput as Record<string, unknown>).packageProgress,
    );
    if (parsed.success && parsed.data.k <= parsed.data.n) {
      return parsed.data;
    }
  }
  return extractPackageProgress(outputText);
}

/**
 * Hybrid-mode Subagent execution runner:
 * 1. Issues a branch-scoped MCP relay (revoked deterministically in `finally`).
 * 2. Executes the `stage2_subagent` harness inside the isolated branch worktree
 *    (supporting DRDebug `resumeSessionId` + `triageFeedback`, dead-ends, anti-patterns, and crossover hints).
 * 3. Runs KernelBrain multi-fidelity evaluation (`rung0_compile` -> `rung1_smoke` -> `rung2_full_verify` -> `rung3_profile`)
 *    when `enableMultiFidelity !== false`, or single-fidelity when `false`.
 * 4. Runs DRDebug failure classification & triage (`debug_resume` preserves worktree edits; exhausted retries
 *    rollback, record dead-end, and persist anti-patterns for all failure classes including `compile_error`).
 */
function toolErrorSummary(params: {
  brief: TaskBrief;
  dispatchId: string;
  phase: 'build' | 'verify' | 'profile';
  reason: string;
  achievedRung?: FidelityRung;
  evalsConsumed: number;
  rawLogRef: string;
}): RunSummary {
  return RunSummarySchema.parse({
    briefId: params.brief.briefId,
    dispatchId: params.dispatchId,
    branchId: params.brief.branchId,
    outcome: 'tool_error',
    changeSummary: `Host tool failure during ${params.phase}: ${params.reason}. Current candidate edits are preserved and host evaluation is pending.`,
    toolFailure: { phase: params.phase, reason: params.reason },
    ...(params.achievedRung !== undefined ? { achievedRung: params.achievedRung } : {}),
    evalsConsumed: params.evalsConsumed,
    rawLogRef: params.rawLogRef,
  });
}

export async function runSubagentBrief(
  ctx: Stage2HostContext,
  brief: TaskBrief,
  config: LeaderSubagentConfig,
  options: RunSubagentBriefOptions,
): Promise<RunSubagentBriefResult> {
  const dispatchId = `disp-${ctx.taskId}-r${ctx.stageRevision}-${options.round}-${brief.branchId}`;
  const subagentHarness = ctx.harnesses.resolveForRole('stage2_subagent');
  const rungStats = options.rungStats ?? createEmptyRungStats();
  const consecutiveRetries = options.consecutiveDebugRetries ?? 0;
  const maxDebugRetries = config.maxDebugRetries ?? 2;

  const mcpRelay = await ctx.toolchain.issueBranchMcpRelay(brief.branchId, {
    maxEvalQuota: brief.maxLocalEvalBudget,
    allowRag: config.enableRag && ctx.rag.enabled,
  });
  const hasInjectableMcp = isInjectableHttpMcpUrl(mcpRelay.url);

  const priorTrace = options.recentHistory ? historyToAscendTrace(options.recentHistory) : [];
  const priorConstantOutputFlag = detectConstantOutputError(priorTrace, 3);
  const supportsResume = subagentHarness.getCapabilities().supportsSessionResume;
  const resumeSessionId =
    supportsResume && options.resumeSessionId ? options.resumeSessionId : undefined;

  let turnResult;
  try {
    turnResult = await runHarnessTurn(
      subagentHarness,
      {
        dispatchId,
        role: 'stage2_subagent',
        workingDirectory: options.branchWorkspace.worktreePath,
        readOnlyPaths: [ctx.frozenDirReadOnlyPath],
        permissionMode: 'workspace_write',
        resumeSessionId,
        staticBriefMarkdown: buildSubagentStaticBrief(ctx, brief),
        perTurnPrompt: buildSubagentTurnPrompt(brief, {
          round: options.round,
          worktreePath: options.branchWorkspace.worktreePath,
          operatorName: ctx.frozenContract.operatorName,
          workspaceFiles: options.workspaceFiles,
          reworkDiagnostic: options.reworkDiagnostic,
          pendingSteering: options.pendingSteering,
          lastFeedback: options.lastFeedback,
          triageFeedback: options.triageFeedback,
          deadEndDirections: options.deadEndDirections,
          antiPatterns: options.antiPatterns,
          crossoverHints: options.crossoverHints,
          constantOutputWarning: priorConstantOutputFlag,
          hasInjectableMcp,
        }),
        mcpEndpoints: [mcpRelay],
        timeoutMs: config.subagentTimeoutMs,
        abortSignal: ctx.abortSignal,
      },
      {
        onSessionStarted: options.onSessionStarted,
        onSessionEnded: options.onSessionEnded,
        isAborted: options.isAborted,
      },
    );
  } finally {
    await mcpRelay.revoke();
  }

  const { execResult, events } = turnResult;
  // Only charged verify/profile operations count as evals; build/rag/log tools do not.
  const mcpEvalsConsumed = mcpRelay.evalsConsumed ?? 0;
  const sessionStartedId = events.find((e) => e.type === 'session.started')?.providerSessionId;
  const rawSessionId = execResult.providerSessionId ?? sessionStartedId;
  const activeSessionId = execResult.resumeRejected ? undefined : rawSessionId;

  const packageProgress = resolvePackageProgress(execResult.structuredOutput, execResult.outputText);
  const changeSummary = extractConciseChangeSummary(
    execResult.structuredOutput,
    execResult.outputText,
    brief.objective,
  );

  if (execResult.status === 'interrupted' || options.isAborted?.() || ctx.abortSignal.aborted) {
    const summary = RunSummarySchema.parse({
      briefId: brief.briefId,
      dispatchId,
      branchId: brief.branchId,
      outcome: 'budget_reached',
      changeSummary: `Interrupted during round ${options.round}: ${changeSummary}`,
      evalsConsumed: mcpEvalsConsumed,
      rawLogRef: `stage2/dispatches/${dispatchId}.log`,
    });
    return {
      summary,
      interrupted: true,
      providerSessionId: activeSessionId,
      resumeRejected: execResult.resumeRejected,
    };
  }

  if (execResult.status === 'failed' || execResult.status === 'timeout') {
    if (execResult.errorCode === 'AUTH_FAILED' || execResult.errorCode === 'PERMISSION_DENIED') {
      return {
        summary: RunSummarySchema.parse({
          briefId: brief.briefId,
          dispatchId,
          branchId: brief.branchId,
          outcome: 'build_failed',
          changeSummary: execResult.errorMessage ?? 'Subagent fatal failure',
          evalsConsumed: mcpEvalsConsumed,
          rawLogRef: `stage2/dispatches/${dispatchId}.log`,
        }),
        interrupted: false,
        fatalFailure: {
          errorCode: execResult.errorCode,
          retryable: false,
          message: execResult.errorMessage ?? 'Subagent fatal execution failure',
        },
      };
    }

    const failureClass: FailureClass =
      classifyFailure({
        subagentStatus: execResult.status,
        errorCode: execResult.errorCode,
      }) ?? 'compile_error';
    const triageAction = decideTriageAction({
      failureClass,
      consecutiveDebugRetries: consecutiveRetries,
      maxDebugRetries,
      enableFailureTriage: config.enableFailureTriage,
      hasResumeSession: Boolean(activeSessionId) && supportsResume,
      canOuterRefactor: options.canOuterRefactor,
    });

    if (options.bestCandidateOnBranch) {
      await ctx.workspace.rollbackBranch(
        brief.branchId,
        options.bestCandidateOnBranch.candidateRef,
      );
      await ctx.state.emitEvent({
        kind: 'branch.rolled_back',
        branchId: brief.branchId,
        toCandidateRef: options.bestCandidateOnBranch.candidateRef,
        reason: `Subagent ${execResult.status}: ${execResult.errorMessage ?? execResult.errorCode ?? 'error'}`,
      });
    }

    const antiPatternDraft = buildFailureAntiPattern({
      taskId: ctx.taskId,
      branchId: brief.branchId,
      operatorCategory: ctx.frozenContract.operatorCategory,
      failureClass,
      attemptedChange: changeSummary,
      tags: [brief.loopKind, `subagent_${execResult.status}`],
    });
    await recordKernelAntiPattern(ctx, config, antiPatternDraft);

    const deadEndRecorded: DeadEndDirection = {
      locus: brief.branchId,
      direction: changeSummary,
      reason: `Subagent ${execResult.status}: ${execResult.errorMessage ?? execResult.errorCode ?? 'error'}`,
      round: options.round,
    };

    const summary = RunSummarySchema.parse({
      briefId: brief.briefId,
      dispatchId,
      branchId: brief.branchId,
      outcome: 'build_failed',
      changeSummary: `Subagent ${execResult.status}: ${execResult.errorMessage ?? changeSummary}`,
      failureClass,
      triageAction,
      evalsConsumed: mcpEvalsConsumed,
      rawLogRef: `stage2/dispatches/${dispatchId}.log`,
    });
    await ctx.state.emitEvent({
      kind: 'dispatch.completed',
      dispatchId,
      branchId: brief.branchId,
      summary,
    });
    return {
      summary,
      interrupted: false,
      failureClass,
      triageAction,
      deadEndRecorded,
    };
  }

  // KernelBrain multi-fidelity evaluation funnel (or single-fidelity ablation when disabled)
  const evalResult = await runMultiFidelityEvaluation(ctx, brief.branchId, {
    enableMultiFidelity: config.enableMultiFidelity !== false,
    rungStats,
  });
  let totalEvalsConsumed = mcpEvalsConsumed + evalResult.evalsConsumed;

  if (evalResult.stage === 'build_failed') {
    const buildRes = evalResult.buildRes;
    if (isToolFailure(buildRes)) {
      const summary = toolErrorSummary({
        brief,
        dispatchId,
        phase: 'build',
        reason: buildRes.toolFailure?.reason ?? 'host build tooling failure',
        achievedRung: evalResult.achievedRung,
        evalsConsumed: totalEvalsConsumed,
        rawLogRef: buildRes.rawLogRef,
      });
      await ctx.state.emitEvent({
        kind: 'dispatch.completed',
        dispatchId,
        branchId: brief.branchId,
        summary,
      });
      return { summary, interrupted: false, achievedRung: evalResult.achievedRung };
    }
    const buildSummary = summarizeBuildFailure(buildRes);
    const failureClass = classifyFailure({ build: buildRes }) ?? 'compile_error';
    const triageAction = decideTriageAction({
      failureClass,
      consecutiveDebugRetries: consecutiveRetries,
      maxDebugRetries,
      enableFailureTriage: config.enableFailureTriage,
      hasResumeSession: Boolean(activeSessionId) && supportsResume,
      canOuterRefactor: options.canOuterRefactor,
    });

    if (triageAction === 'debug_resume') {
      const triageFeedback = formatTriageFeedback({
        failureClass,
        build: buildRes,
        consecutiveDebugRetries: consecutiveRetries + 1,
        maxDebugRetries,
      });

      const summary = RunSummarySchema.parse({
        briefId: brief.briefId,
        dispatchId,
        branchId: brief.branchId,
        outcome: 'build_failed',
        changeSummary: `${changeSummary} (DRDebug ${failureClass} #${consecutiveRetries + 1}/${maxDebugRetries}: ${buildSummary})`,
        failureClass,
        triageAction,
        achievedRung: evalResult.achievedRung,
        evalsConsumed: totalEvalsConsumed,
        rawLogRef: buildRes.rawLogRef,
      });
      await ctx.state.emitEvent({
        kind: 'dispatch.completed',
        dispatchId,
        branchId: brief.branchId,
        summary,
      });
      return {
        summary,
        interrupted: false,
        providerSessionId: activeSessionId,
        resumeRejected: execResult.resumeRejected,
        failureClass,
        triageAction,
        triageFeedback,
        achievedRung: evalResult.achievedRung,
      };
    }

    if (options.bestCandidateOnBranch) {
      await ctx.workspace.rollbackBranch(
        brief.branchId,
        options.bestCandidateOnBranch.candidateRef,
      );
      await ctx.state.emitEvent({
        kind: 'branch.rolled_back',
        branchId: brief.branchId,
        toCandidateRef: options.bestCandidateOnBranch.candidateRef,
        reason: `Host build failed: ${buildSummary}`,
      });
    }

    const antiPatternDraft = buildFailureAntiPattern({
      taskId: ctx.taskId,
      branchId: brief.branchId,
      operatorCategory: ctx.frozenContract.operatorCategory,
      failureClass,
      attemptedChange: changeSummary,
      build: buildRes,
      tags: [brief.loopKind, 'build_failed'],
    });
    await recordKernelAntiPattern(ctx, config, antiPatternDraft);

    const deadEndRecorded: DeadEndDirection = {
      locus: brief.branchId,
      direction: changeSummary,
      reason: `Build failed (${failureClass}): ${buildSummary}`,
      round: options.round,
    };

    const summary = RunSummarySchema.parse({
      briefId: brief.briefId,
      dispatchId,
      branchId: brief.branchId,
      outcome: 'build_failed',
      changeSummary: `${changeSummary} (Build failed: ${buildSummary})`,
      antiPatternLearned: {
        symptom: antiPatternDraft.symptom,
        attemptedChange: antiPatternDraft.attemptedChange,
        rootCause: antiPatternDraft.rootCause,
        failureClass,
        remediation: antiPatternDraft.remediation,
      },
      failureClass,
      triageAction,
      achievedRung: evalResult.achievedRung,
      evalsConsumed: totalEvalsConsumed,
      rawLogRef: buildRes.rawLogRef,
    });
    await ctx.state.emitEvent({
      kind: 'dispatch.completed',
      dispatchId,
      branchId: brief.branchId,
      summary,
    });
    return {
      summary,
      interrupted: false,
      failureClass,
      triageAction,
      achievedRung: evalResult.achievedRung,
      deadEndRecorded,
    };
  }

  if (evalResult.stage === 'budget_before_verify') {
    const summary = RunSummarySchema.parse({
      briefId: brief.briefId,
      dispatchId,
      branchId: brief.branchId,
      outcome: 'budget_reached',
      changeSummary: `Budget reached before verify on ${brief.branchId}: ${changeSummary}`,
      achievedRung: evalResult.achievedRung,
      evalsConsumed: totalEvalsConsumed,
      rawLogRef: evalResult.buildRes.rawLogRef,
    });
    await ctx.state.emitEvent({
      kind: 'dispatch.completed',
      dispatchId,
      branchId: brief.branchId,
      summary,
    });
    return { summary, interrupted: false, achievedRung: evalResult.achievedRung };
  }

  if (evalResult.stage === 'verify_failed') {
    const { buildRes, verifyRes, achievedRung } = evalResult;
    if (isToolFailure(verifyRes)) {
      const summary = toolErrorSummary({
        brief,
        dispatchId,
        phase: 'verify',
        reason: verifyRes.toolFailure?.reason ?? 'host verification tooling failure',
        achievedRung,
        evalsConsumed: totalEvalsConsumed,
        rawLogRef: verifyRes.rawLogRef,
      });
      await ctx.state.emitEvent({
        kind: 'dispatch.completed',
        dispatchId,
        branchId: brief.branchId,
        summary,
      });
      return { summary, interrupted: false, achievedRung };
    }
    const compileFailure =
      verifyRes.failureSource !== 'tool' &&
      (verifyRes.failurePhase === 'compile' || verifyRes.failurePhase === 'build') &&
      (verifyRes.compileDiagnostics?.length ?? 0) > 0;
    const compileBuild: BuildResult | undefined = compileFailure
      ? {
          ok: false,
          durationMs: verifyRes.durationMs,
          exitCode: verifyRes.failureExitCode ?? 1,
          diagnostics: verifyRes.compileDiagnostics ?? [],
          rawLogRef: verifyRes.rawLogRef,
          failureSource: 'candidate',
        }
      : undefined;
    const buildForTriage = compileBuild ?? buildRes;
    const verifyForTriage = compileBuild !== undefined ? undefined : verifyRes;
    const failure = compileBuild
      ? {
          symptom: summarizeBuildFailure(compileBuild),
          rootCause: 'Trusted runner candidate compilation failed',
        }
      : summarizeVerifyFailure(verifyRes);
    const failureClass =
      classifyFailure({ build: buildForTriage, verify: verifyForTriage }) ??
      (compileFailure ? 'compile_error' : 'systematic_accuracy');
    const triageAction = decideTriageAction({
      failureClass,
      consecutiveDebugRetries: consecutiveRetries,
      maxDebugRetries,
      enableFailureTriage: config.enableFailureTriage,
      hasResumeSession: Boolean(activeSessionId) && supportsResume,
      canOuterRefactor: options.canOuterRefactor,
    });

    if (triageAction === 'debug_resume') {
      const triageFeedback = formatTriageFeedback({
        failureClass,
        build: buildForTriage,
        ...(verifyForTriage !== undefined ? { verify: verifyForTriage } : {}),
        consecutiveDebugRetries: consecutiveRetries + 1,
        maxDebugRetries,
      });

      const summary = RunSummarySchema.parse({
        briefId: brief.briefId,
        dispatchId,
        branchId: brief.branchId,
        outcome: compileFailure ? 'build_failed' : 'reverted_accuracy_fail',
        changeSummary: compileFailure
          ? `${changeSummary} (Build failed: ${failure.symptom}; DRDebug ${failureClass} #${consecutiveRetries + 1}/${maxDebugRetries})`
          : `${changeSummary} (DRDebug ${failureClass} #${consecutiveRetries + 1}/${maxDebugRetries} at ${achievedRung})`,
        ...(!compileFailure
          ? {
              metrics: {
                accuracyPassed: verifyRes.accuracy.passed,
                sanitizerZeroError: verifyRes.sanitizer.zeroError,
              },
            }
          : {}),
        failureClass,
        triageAction,
        achievedRung,
        evalsConsumed: totalEvalsConsumed,
        rawLogRef: verifyRes.rawLogRef,
      });
      await ctx.state.emitEvent({
        kind: 'dispatch.completed',
        dispatchId,
        branchId: brief.branchId,
        summary,
      });
      return {
        summary,
        interrupted: false,
        providerSessionId: activeSessionId,
        resumeRejected: execResult.resumeRejected,
        failureClass,
        triageAction,
        triageFeedback,
        achievedRung,
      };
    }

    if (options.bestCandidateOnBranch) {
      await ctx.workspace.rollbackBranch(
        brief.branchId,
        options.bestCandidateOnBranch.candidateRef,
      );
      await ctx.state.emitEvent({
        kind: 'branch.rolled_back',
        branchId: brief.branchId,
        toCandidateRef: options.bestCandidateOnBranch.candidateRef,
        reason: failure.symptom,
      });
    }

    const currentFingerprint = compileFailure
      ? `build_failed:${failure.symptom}`
      : `reverted_accuracy_fail:${failure.symptom}`;
    const constantOutputTriggered = !compileFailure && detectConstantOutputError(
      [
        ...priorTrace,
        {
          round: options.round,
          branchId: brief.branchId,
          decisionIds: [brief.loopKind],
          verdict: 'REVERT',
          failureSignature: 'reverted_accuracy_fail',
          errorFingerprint: currentFingerprint,
        },
      ],
      3,
    );

    const antiPatternDraft = buildFailureAntiPattern({
      taskId: ctx.taskId,
      branchId: brief.branchId,
      operatorCategory: ctx.frozenContract.operatorCategory,
      failureClass,
      attemptedChange: changeSummary,
      build: buildForTriage,
      ...(verifyForTriage !== undefined ? { verify: verifyForTriage } : {}),
      tags: compileFailure
        ? [brief.loopKind, 'compile_failed']
        : constantOutputTriggered
          ? [brief.loopKind, 'accuracy_or_sanitizer_fail', 'constant_output_flag']
          : [brief.loopKind, 'accuracy_or_sanitizer_fail'],
    });
    if (constantOutputTriggered) {
      antiPatternDraft.rootCause = `constant_output_flag (3 consecutive identical errors): ${antiPatternDraft.rootCause}`;
    }

    const antiPattern: RunSummaryAntiPattern = {
      symptom: antiPatternDraft.symptom,
      attemptedChange: antiPatternDraft.attemptedChange,
      rootCause: antiPatternDraft.rootCause,
      failureClass,
      remediation: antiPatternDraft.remediation,
    };

    await recordKernelAntiPattern(ctx, config, antiPatternDraft);

    const finalChangeSummary = compileFailure
      ? `${changeSummary} (Build failed: ${failure.symptom})`
      : constantOutputTriggered
        ? `${changeSummary} [constant_output_flag]`
        : changeSummary;

    const deadEndRecorded: DeadEndDirection = {
      locus: brief.branchId,
      direction: changeSummary,
      reason: failure.symptom,
      round: options.round,
    };

    const summary = RunSummarySchema.parse({
      briefId: brief.briefId,
      dispatchId,
      branchId: brief.branchId,
      outcome: compileFailure ? 'build_failed' : 'reverted_accuracy_fail',
      changeSummary: finalChangeSummary,
      ...(!compileFailure
        ? {
            metrics: {
              accuracyPassed: verifyRes.accuracy.passed,
              sanitizerZeroError: verifyRes.sanitizer.zeroError,
            },
          }
        : {}),
      antiPatternLearned: antiPattern,
      failureClass,
      triageAction,
      achievedRung,
      evalsConsumed: totalEvalsConsumed,
      rawLogRef: verifyRes.rawLogRef,
    });

    await ctx.state.emitEvent({
      kind: 'dispatch.completed',
      dispatchId,
      branchId: brief.branchId,
      summary,
    });

    return {
      summary,
      interrupted: false,
      failureClass,
      triageAction,
      achievedRung,
      deadEndRecorded,
    };
  }

  if (evalResult.stage === 'budget_before_profile') {
    const { verifyRes, achievedRung } = evalResult;
    let snapshot: CandidateSnapshot | undefined;
    const fallbackMetrics: CandidateMetrics = {
      accuracyPassed: true,
      sanitizerZeroError: true,
    };
    if (!options.bestCandidateOnBranch || brief.loopKind === 'rework_fix') {
      snapshot = await ctx.workspace.commitCandidate(brief.branchId, {
        summary: changeSummary,
        metrics: fallbackMetrics,
        tags: [brief.loopKind, 'unprofiled'],
      });
      await ctx.state.emitEvent({
        kind: 'candidate.committed',
        branchId: snapshot.branchId,
        candidateId: snapshot.candidateId,
        candidateRef: snapshot.candidateRef,
        metrics: fallbackMetrics,
      });
    }

    const summary = RunSummarySchema.parse({
      briefId: brief.briefId,
      dispatchId,
      branchId: brief.branchId,
      outcome: 'budget_reached',
      candidateRef: snapshot?.candidateRef,
      changeSummary,
      metrics: fallbackMetrics,
      achievedRung,
      evalsConsumed: totalEvalsConsumed,
      rawLogRef: verifyRes.rawLogRef,
    });
    await ctx.state.emitEvent({
      kind: 'dispatch.completed',
      dispatchId,
      branchId: brief.branchId,
      summary,
    });
    return {
      summary,
      promotedSnapshot: snapshot,
      metrics: fallbackMetrics,
      interrupted: false,
      providerSessionId: activeSessionId,
      achievedRung,
    };
  }

  if (evalResult.stage !== 'completed') {
    throw new Error(`Unexpected multi-fidelity stage: ${evalResult.stage}`);
  }

  const { buildRes, verifyRes, profileRes, achievedRung } = evalResult;

  if (isToolFailure(profileRes)) {
    const summary = toolErrorSummary({
      brief,
      dispatchId,
      phase: 'profile',
      reason: profileRes.toolFailure?.reason ?? 'host profiling tooling failure',
      achievedRung,
      evalsConsumed: totalEvalsConsumed,
      rawLogRef: profileRes.rawLogRef,
    });
    await ctx.state.emitEvent({
      kind: 'dispatch.completed',
      dispatchId,
      branchId: brief.branchId,
      summary,
    });
    return { summary, interrupted: false, achievedRung };
  }

  if (!profileRes.ok) {
    const failureClass: FailureClass | undefined =
      profileRes.failurePhase === 'compile' || profileRes.failurePhase === 'build'
        ? 'compile_error'
        : undefined;
    const reason =
      profileRes.toolFailure?.reason ??
      profileRes.rawLogRef ??
      'host profiling failed; candidate not sampled';
    const summary = RunSummarySchema.parse({
      briefId: brief.briefId,
      dispatchId,
      branchId: brief.branchId,
      outcome: 'reverted_accuracy_fail',
      changeSummary: `Profile failed${profileRes.failurePhase ? ` (${profileRes.failurePhase})` : ''}: ${reason}. Candidate edits are preserved; no sampling or promotion was performed.`,
      ...(failureClass !== undefined ? { failureClass } : {}),
      achievedRung,
      evalsConsumed: totalEvalsConsumed,
      rawLogRef: profileRes.rawLogRef,
    });
    await ctx.state.emitEvent({
      kind: 'dispatch.completed',
      dispatchId,
      branchId: brief.branchId,
      summary,
    });
    return { summary, interrupted: false, failureClass, achievedRung };
  }

  await ctx.state.emitEvent({
    kind: 'profiling.collected',
    branchId: brief.branchId,
    summary: profileRes.bottleneck,
    roofline: profileRes.roofline,
  });

  const firstLat = options.firstLatencyOnBranchUs ?? profileRes.medianLatencyUs;
  const metrics = buildCandidateMetrics(verifyRes, profileRes, firstLat);
  // Ratios are intentionally deferred until the wave merge fixes the denominator.
  delete metrics.speedupVsBase;
  delete metrics.gainVsFirst;
  const prevBestUs = options.bestCandidateOnBranch?.metrics.medianLatencyUs;
  const shouldPromote =
    !options.bestCandidateOnBranch ||
    prevBestUs === undefined ||
    brief.loopKind === 'rework_fix' ||
    profileRes.medianLatencyUs < prevBestUs;

  if (shouldPromote) {
    const snapshot = await ctx.workspace.commitCandidate(brief.branchId, {
      summary: changeSummary,
      metrics,
      tags: [brief.loopKind],
    });

    await ctx.state.emitEvent({
      kind: 'candidate.committed',
      branchId: snapshot.branchId,
      candidateId: snapshot.candidateId,
      candidateRef: snapshot.candidateRef,
      metrics,
    });

    const summary = RunSummarySchema.parse({
      briefId: brief.briefId,
      dispatchId,
      branchId: brief.branchId,
      outcome: 'promoted',
      candidateRef: snapshot.candidateRef,
      changeSummary,
      metrics: {
        accuracyPassed: metrics.accuracyPassed,
        sanitizerZeroError: metrics.sanitizerZeroError,
        medianLatencyUs: metrics.medianLatencyUs,
        speedupVsBase: metrics.speedupVsBase,
        gainVsFirst: metrics.gainVsFirst,
        etaHw: metrics.etaHw,
      },
      profilingFeatures: profileRes.bottleneck,
      achievedRung,
      evalsConsumed: totalEvalsConsumed,
      rawLogRef: profileRes.rawLogRef,
    });

    await ctx.state.emitEvent({
      kind: 'dispatch.completed',
      dispatchId,
      branchId: brief.branchId,
      summary,
    });

    return {
      summary,
      promotedSnapshot: snapshot,
      metrics,
      profileLatencyUs: profileRes.medianLatencyUs,
      profileValid:
        profileRes.ok &&
        profileRes.toolFailure === undefined &&
        Number.isFinite(profileRes.medianLatencyUs) &&
        profileRes.medianLatencyUs > 0,
      interrupted: false,
      providerSessionId: activeSessionId,
      resumeRejected: execResult.resumeRejected,
      achievedRung,
    };
  }

  // Companion package intermediate step (part k of n with k < n): exempt from latency-regression rollback.
  if (packageProgress && packageProgress.k < packageProgress.n && options.bestCandidateOnBranch) {
    const exemptSummaryText = `[companion exemption part ${packageProgress.k} of ${packageProgress.n}] ${changeSummary}`;
    const intermediateSnap = await ctx.workspace.commitCandidate(brief.branchId, {
      summary: exemptSummaryText,
      metrics,
      tags: [brief.loopKind, 'companion-intermediate'],
    });

    await ctx.state.emitEvent({
      kind: 'candidate.committed',
      branchId: intermediateSnap.branchId,
      candidateId: intermediateSnap.candidateId,
      candidateRef: intermediateSnap.candidateRef,
      metrics,
    });

    const summary = RunSummarySchema.parse({
      briefId: brief.briefId,
      dispatchId,
      branchId: brief.branchId,
      outcome: 'promoted',
      candidateRef: intermediateSnap.candidateRef,
      changeSummary: exemptSummaryText,
      metrics: {
        accuracyPassed: metrics.accuracyPassed,
        sanitizerZeroError: metrics.sanitizerZeroError,
        medianLatencyUs: metrics.medianLatencyUs,
        speedupVsBase: metrics.speedupVsBase,
        gainVsFirst: metrics.gainVsFirst,
        etaHw: metrics.etaHw,
      },
      profilingFeatures: profileRes.bottleneck,
      achievedRung,
      evalsConsumed: totalEvalsConsumed,
      rawLogRef: profileRes.rawLogRef,
    });

    await ctx.state.emitEvent({
      kind: 'dispatch.completed',
      dispatchId,
      branchId: brief.branchId,
      summary,
    });

    return {
      summary,
      metrics,
      profileLatencyUs: profileRes.medianLatencyUs,
      profileValid:
        profileRes.ok &&
        profileRes.toolFailure === undefined &&
        Number.isFinite(profileRes.medianLatencyUs) &&
        profileRes.medianLatencyUs > 0,
      interrupted: false,
      providerSessionId: activeSessionId,
      resumeRejected: execResult.resumeRejected,
      achievedRung,
    };
  }

  // Performance regression or no improvement over branch best: rollback and record anti-pattern.
  const failureClass: FailureClass =
    classifyFailure({
      build: buildRes,
      verify: verifyRes,
      profile: profileRes,
      previousBestUs: prevBestUs,
    }) ?? 'perf_regression';
  const triageAction = decideTriageAction({
    failureClass,
    consecutiveDebugRetries: consecutiveRetries,
    maxDebugRetries,
    enableFailureTriage: config.enableFailureTriage,
    hasResumeSession: Boolean(activeSessionId) && supportsResume,
    canOuterRefactor: options.canOuterRefactor,
  });

  const rollbackReason = `Performance regression on ${brief.branchId}: ${profileRes.medianLatencyUs}us vs best ${prevBestUs}us (bottleneck=${profileRes.bottleneck.primaryBottleneck})`;
  await ctx.workspace.rollbackBranch(brief.branchId, options.bestCandidateOnBranch!.candidateRef);
  await ctx.state.emitEvent({
    kind: 'branch.rolled_back',
    branchId: brief.branchId,
    toCandidateRef: options.bestCandidateOnBranch!.candidateRef,
    reason: rollbackReason,
  });

  const antiPatternDraft = buildFailureAntiPattern({
    taskId: ctx.taskId,
    branchId: brief.branchId,
    operatorCategory: ctx.frozenContract.operatorCategory,
    bottleneckType: profileRes.bottleneck.primaryBottleneck,
    failureClass,
    attemptedChange: changeSummary,
    build: buildRes,
    verify: verifyRes,
    profile: profileRes,
    previousBestUs: prevBestUs,
    tags: [brief.loopKind, profileRes.bottleneck.primaryBottleneck, 'perf_regression'],
  });
  antiPatternDraft.symptom = rollbackReason;

  const antiPattern: RunSummaryAntiPattern = {
    symptom: rollbackReason,
    attemptedChange: changeSummary,
    rootCause: antiPatternDraft.rootCause,
    failureClass,
    remediation: antiPatternDraft.remediation,
  };

  await recordKernelAntiPattern(ctx, config, antiPatternDraft);

  const deadEndRecorded: DeadEndDirection = {
    locus: brief.branchId,
    direction: changeSummary,
    reason: rollbackReason,
    round: options.round,
  };

  const summary = RunSummarySchema.parse({
    briefId: brief.briefId,
    dispatchId,
    branchId: brief.branchId,
    outcome: 'reverted_perf_regression',
    changeSummary,
    metrics: {
      accuracyPassed: metrics.accuracyPassed,
      sanitizerZeroError: metrics.sanitizerZeroError,
      medianLatencyUs: metrics.medianLatencyUs,
      speedupVsBase: metrics.speedupVsBase,
      gainVsFirst: metrics.gainVsFirst,
      etaHw: metrics.etaHw,
    },
    profilingFeatures: profileRes.bottleneck,
    antiPatternLearned: antiPattern,
    failureClass,
    triageAction,
    achievedRung,
    evalsConsumed: totalEvalsConsumed,
    rawLogRef: profileRes.rawLogRef,
  });

  await ctx.state.emitEvent({
    kind: 'dispatch.completed',
    dispatchId,
    branchId: brief.branchId,
    summary,
  });

  return {
    summary,
    metrics,
    interrupted: false,
    failureClass,
    triageAction,
    achievedRung,
    deadEndRecorded,
  };
}
