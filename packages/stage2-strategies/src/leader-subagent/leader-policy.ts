import {
  ArchitecturePlanSchema,
  RagKnowledgeSnippetSchema,
  RefactorExperienceDraftSchema,
  RunSummarySchema,
  TaskBriefLoopKindSchema,
  TaskBriefSchema,
  type FailureClass,
  type PrimaryBottleneck,
  type RefactorExperienceDraft,
  type RunSummary,
  type TaskBrief,
  type TaskBriefLoopKind,
} from '@multiops/contracts';
import type { Stage2HostContext } from '@multiops/stage2-spi';
import { z } from 'zod';
import { extractPackageProgress } from '../forge-ascend/dag.js';
import type { StoredCandidateRecord } from '../shared/host-helpers.js';
import type { LeaderSubagentConfig } from './config.js';

const nullableOptStr = z
  .string()
  .min(1)
  .nullish()
  .transform((v) => v ?? undefined);

/**
 * Leader-authored TaskBrief proposal. Host fills omitted identifiers/budgets before dispatch.
 */
export const LeaderTaskBriefProposalSchema = z.object({
  briefId: nullableOptStr,
  branchId: nullableOptStr,
  baseCandidateRef: nullableOptStr,
  loopKind: TaskBriefLoopKindSchema.nullish().transform((v) => v ?? 'inner_tuning'),
  objective: z.string().min(1),
  architecturePlan: ArchitecturePlanSchema.nullish().transform((v) => v ?? undefined),
  ragSnippets: z
    .array(RagKnowledgeSnippetSchema)
    .nullish()
    .transform((v) => v ?? []),
  constraints: z
    .array(z.string())
    .nullish()
    .transform((v) => v ?? []),
  maxLocalEvalBudget: z
    .number()
    .int()
    .positive()
    .nullish()
    .transform((v) => v ?? undefined),
});

export type LeaderTaskBriefProposal = z.infer<typeof LeaderTaskBriefProposalSchema>;

/**
 * Structured decision schema returned by the Stage 2 Leader harness.
 */
export const LeaderDecisionSchema = z.object({
  action: z.enum(['dispatch_inner', 'trigger_outer_refactor', 'converge', 'request_human']),
  taskBrief: LeaderTaskBriefProposalSchema.nullish().transform((v) => v ?? undefined),
  newBranchName: nullableOptStr,
  reason: z.string().min(1),
  experienceDraft: RefactorExperienceDraftSchema.nullish().transform((v) => v ?? undefined),
  suggestedActions: z
    .array(z.string())
    .nullish()
    .transform((v) => v ?? undefined),
});

export type LeaderDecision = z.infer<typeof LeaderDecisionSchema>;

/**
 * Distilled round history entry tracked by the dual-loop strategy.
 */
export const RoundHistoryEntrySchema = z.object({
  round: z.number().int().positive(),
  branchId: z.string().min(1),
  loopKind: TaskBriefLoopKindSchema,
  summary: RunSummarySchema,
});

export type RoundHistoryEntry = z.infer<typeof RoundHistoryEntrySchema>;

export type BranchPoolStatus = 'open' | 'stagnated' | 'pruned';

/**
 * K-Search Open/Closed branch pool state tracked per exploration branch.
 */
export interface BranchPoolEntry {
  branchId: string;
  status: BranchPoolStatus;
  attempts: number;
  stagnationCount: number;
  bestLatencyUs?: number;
  bestCandidateRef?: string;
  bottleneck?: PrimaryBottleneck;
  mechanismSummary?: string;
  lastSessionId?: string;
  consecutiveDebugRetries: number;
  priorityScore: number;
  worktreePath: string;
  baseCandidateRef?: string;
  projectInitialized: boolean;
  bestCandidate?: StoredCandidateRecord;
  firstLatencyUs?: number;
  triageFeedback?: string;
  pendingDebugResume?: boolean;
  lastFailureClass?: FailureClass;
  workspaceFiles?: string[];
}

/**
 * Compute K-Search UCB priority score combining relative latency exploitation,
 * UCB exploration bonus, and stagnation penalty.
 */
export function computeBranchPriority(
  branch: Pick<BranchPoolEntry, 'status' | 'attempts' | 'stagnationCount' | 'bestLatencyUs'>,
  globalBestUs: number | undefined,
  totalRounds: number,
): number {
  if (branch.status === 'pruned') {
    return Number.NEGATIVE_INFINITY;
  }

  let exploit = 0.5;
  if (branch.bestLatencyUs !== undefined && branch.bestLatencyUs > 0) {
    exploit =
      globalBestUs !== undefined && globalBestUs > 0
        ? Math.min(1.5, globalBestUs / branch.bestLatencyUs)
        : 1.0;
  }

  const effectiveRounds = Math.max(1, totalRounds);
  const exploration = 0.6 * Math.sqrt(Math.log(effectiveRounds + 1) / (branch.attempts + 1));
  const statusPenalty = branch.status === 'stagnated' ? 0.5 : 0;
  const stagnationPenalty = 0.25 * branch.stagnationCount + statusPenalty;

  return Number((exploit + exploration - stagnationPenalty).toFixed(6));
}

/**
 * Deterministic stagnation diagnostic computed over the active branch history.
 */
export interface StagnationAnalysis {
  branchId: string;
  roundsOnBranch: number;
  stagnationRounds: number;
  windowW: number;
  minGainThreshold: number;
  isStagnant: boolean;
  recentRelativeGain: number;
  bestLatencyOnBranchUs?: number;
  lastBottleneck?: PrimaryBottleneck;
}

/**
 * Minimal state slice required by deterministic Leader policy guardrails.
 */
export interface LeaderPolicyState {
  stageRevision: number;
  currentRound: number;
  roundsInRevision: number;
  activeBranchId: string;
  nextBranchIndex: number;
  existingBranchIds: readonly string[];
  branchesCount: number;
  activeBranchBest?: StoredCandidateRecord;
  globalBest?: StoredCandidateRecord;
  initialBottleneck?: PrimaryBottleneck;
  reworkResolvedInRevision: boolean;
  history: readonly RoundHistoryEntry[];
}

export interface GuardedLeaderDecision {
  action: LeaderDecision['action'];
  taskBrief?: TaskBrief;
  newBranchName?: string;
  reason: string;
  experienceDraft?: RefactorExperienceDraft;
  suggestedActions?: string[];
  guardApplied: boolean;
  guardNotes: string[];
}

/**
 * Deterministically analyze performance gain stagnation over the trailing `windowW` rounds
 * on the target branch (defaults to the most recent branch in `history`).
 */
export function analyzeStagnation(
  history: readonly RoundHistoryEntry[],
  windowW: number,
  minGainThreshold: number,
  branchId?: string,
): StagnationAnalysis {
  const targetBranchId = branchId ?? history[history.length - 1]?.branchId ?? 'arch-0';
  const branchEntries = history.filter((entry) => entry.branchId === targetBranchId);

  let bestLatencyOnBranchUs: number | undefined;
  let consecutiveStagnant = 0;
  let recentRelativeGain = 0;
  let lastBottleneck: PrimaryBottleneck | undefined;

  for (const entry of branchEntries) {
    if (entry.summary.profilingFeatures) {
      lastBottleneck = entry.summary.profilingFeatures.primaryBottleneck;
    }

    const pkg = extractPackageProgress(entry.summary.changeSummary);
    if (
      entry.summary.changeSummary.includes('[companion exemption') ||
      entry.summary.triageAction === 'debug_resume' ||
      (pkg !== undefined && pkg.k < pkg.n && entry.summary.outcome === 'promoted')
    ) {
      continue;
    }

    const lat = entry.summary.metrics?.medianLatencyUs;
    if (entry.summary.outcome === 'promoted' && lat !== undefined && lat > 0) {
      if (bestLatencyOnBranchUs === undefined) {
        bestLatencyOnBranchUs = lat;
        consecutiveStagnant = 0;
        recentRelativeGain = 1;
      } else {
        const relGain = (bestLatencyOnBranchUs - lat) / bestLatencyOnBranchUs;
        recentRelativeGain = Math.max(0, relGain);
        if (lat < bestLatencyOnBranchUs) {
          bestLatencyOnBranchUs = lat;
        }
        if (relGain >= minGainThreshold) {
          consecutiveStagnant = 0;
        } else {
          consecutiveStagnant += 1;
        }
      }
    } else {
      consecutiveStagnant += 1;
      recentRelativeGain = 0;
    }
  }

  return {
    branchId: targetBranchId,
    roundsOnBranch: branchEntries.length,
    stagnationRounds: consecutiveStagnant,
    windowW,
    minGainThreshold,
    isStagnant: consecutiveStagnant >= windowW,
    recentRelativeGain,
    bestLatencyOnBranchUs,
    lastBottleneck,
  };
}

function materializeTaskBrief(
  proposal: LeaderTaskBriefProposal | undefined,
  defaults: {
    briefId: string;
    branchId: string;
    baseCandidateRef?: string;
    loopKind: TaskBriefLoopKind;
    objective: string;
    maxLocalEvalBudget: number;
  },
): TaskBrief {
  return TaskBriefSchema.parse({
    briefId: proposal?.briefId ?? defaults.briefId,
    branchId: defaults.branchId,
    baseCandidateRef: proposal?.baseCandidateRef ?? defaults.baseCandidateRef,
    loopKind: proposal?.loopKind ?? defaults.loopKind,
    objective: proposal?.objective ?? defaults.objective,
    architecturePlan: proposal?.architecturePlan,
    ragSnippets: proposal?.ragSnippets ?? [],
    constraints: proposal?.constraints ?? [
      'Preserve frozen mathematical semantics and pass double-golden + msSanitizer.',
      'Do not modify files under the read-only frozen directory.',
    ],
    maxLocalEvalBudget: proposal?.maxLocalEvalBudget ?? defaults.maxLocalEvalBudget,
  });
}

/**
 * Deterministic guardrail validating and clamping Leader decisions against ablation flags
 * (`enableOuterLoop`), branch ceilings (`maxBranchesK`), rework invariants, and budgets.
 */
export function guardLeaderDecision(
  decision: LeaderDecision,
  ctx: Stage2HostContext,
  state: LeaderPolicyState,
  config: LeaderSubagentConfig,
): GuardedLeaderDecision {
  const guardNotes: string[] = [];
  let action = decision.action;
  let proposal = decision.taskBrief ? { ...decision.taskBrief } : undefined;
  let newBranchName = decision.newBranchName;

  const budgetSnap = ctx.budget.getSnapshot();
  const effectiveMaxBranches = Math.min(config.maxBranchesK, budgetSnap.maxBranchesK);
  const canCreateBranch =
    config.enableOuterLoop &&
    state.branchesCount < effectiveMaxBranches &&
    budgetSnap.remainingBranchesK > 0;

  const nextRound = state.currentRound + 1;
  const briefId = `brief-${ctx.taskId}-r${ctx.stageRevision}-${nextRound}`;

  // 1. Rework invariant: unresolved Stage 3 rejection must be addressed before convergence.
  if (ctx.reworkDiagnostic && !state.reworkResolvedInRevision) {
    if (action === 'converge') {
      action = 'dispatch_inner';
      guardNotes.push('Blocked converge because Stage 3 reworkDiagnostic is unresolved.');
    }
    if (action === 'trigger_outer_refactor' && !canCreateBranch) {
      action = 'dispatch_inner';
      guardNotes.push('Downgraded rework outer refactor to dispatch_inner due to branch ceiling.');
    }
    if (action === 'dispatch_inner') {
      const diagSummary = `Fix Stage 3 rejection (${ctx.reworkDiagnostic.failedGates.join(', ')}) for ${ctx.reworkDiagnostic.candidateRef}`;
      proposal = {
        ...proposal,
        loopKind: 'rework_fix',
        objective: proposal?.objective ?? diagSummary,
        ragSnippets: proposal?.ragSnippets ?? [],
        constraints: proposal?.constraints ?? [
          `Resolve all failed Stage 3 gates: ${ctx.reworkDiagnostic.failedGates.join(', ')}`,
        ],
      };
      guardNotes.push('Enforced loopKind=rework_fix for unresolved Stage 3 rejection.');
    }
  }

  // 2. Outer-loop ablation switch & branch ceiling K_max guardrail.
  if (action === 'trigger_outer_refactor' && !canCreateBranch) {
    const reasonLabel = !config.enableOuterLoop
      ? 'enableOuterLoop=false'
      : `branch limit reached (${state.branchesCount}/${effectiveMaxBranches})`;
    guardNotes.push(`Blocked trigger_outer_refactor (${reasonLabel}).`);
    newBranchName = undefined;

    const roundsExhausted = state.roundsInRevision >= config.maxTotalRounds;
    const lowEvalBudget = !ctx.budget.hasEvalBudget(2);
    if (state.globalBest && (roundsExhausted || lowEvalBudget)) {
      action = 'converge';
      guardNotes.push('Fell back to converge with existing globalBest candidate.');
    } else {
      action = 'dispatch_inner';
      proposal = {
        ...proposal,
        loopKind: state.branchesCount === 0 ? 'initial_impl' : 'inner_tuning',
        objective:
          proposal?.objective ??
          `Continue single-branch inner tuning on ${state.activeBranchId} (${reasonLabel}).`,
        ragSnippets: proposal?.ragSnippets ?? [],
        constraints: proposal?.constraints ?? [],
      };
      guardNotes.push('Downgraded outer refactor to inner_tuning on active branch.');
    }
  }

  // 3. Cannot converge without at least one verified candidate.
  if (action === 'converge' && !state.globalBest) {
    action = 'dispatch_inner';
    guardNotes.push('Blocked converge without any verified candidate; forcing dispatch_inner.');
    proposal = {
      ...proposal,
      loopKind: state.branchesCount === 0 ? 'initial_impl' : 'inner_tuning',
      objective:
        proposal?.objective ??
        `Implement and verify initial working ${ctx.frozenContract.operatorName} kernel.`,
      ragSnippets: proposal?.ragSnippets ?? [],
      constraints: proposal?.constraints ?? [],
    };
  }

  // 4. Materialize branch and TaskBrief cleanly.
  if (action === 'trigger_outer_refactor') {
    let candidateBranchName =
      newBranchName && !state.existingBranchIds.includes(newBranchName)
        ? newBranchName
        : `arch-${state.nextBranchIndex}`;
    while (state.existingBranchIds.includes(candidateBranchName)) {
      candidateBranchName = `${candidateBranchName}-x`;
    }

    const taskBrief = materializeTaskBrief(proposal, {
      briefId,
      branchId: candidateBranchName,
      baseCandidateRef: state.globalBest?.candidateRef,
      loopKind: proposal?.loopKind === 'rework_fix' ? 'rework_fix' : 'outer_refactor',
      objective:
        proposal?.objective ??
        `Execute outer-loop architectural refactor on ${candidateBranchName}: ${decision.reason}`,
      maxLocalEvalBudget: config.localEvalQuotaPerRound,
    });

    return {
      action,
      taskBrief,
      newBranchName: candidateBranchName,
      reason: decision.reason,
      guardApplied: guardNotes.length > 0,
      guardNotes,
    };
  }

  if (action === 'dispatch_inner') {
    const defaultLoopKind: TaskBriefLoopKind =
      ctx.reworkDiagnostic && !state.reworkResolvedInRevision
        ? 'rework_fix'
        : state.activeBranchBest
          ? 'inner_tuning'
          : 'initial_impl';

    const taskBrief = materializeTaskBrief(
      proposal
        ? {
            ...proposal,
            loopKind:
              ctx.reworkDiagnostic && !state.reworkResolvedInRevision
                ? 'rework_fix'
                : proposal.loopKind,
          }
        : undefined,
      {
        briefId,
        branchId: state.activeBranchId,
        baseCandidateRef: state.activeBranchBest?.candidateRef ?? state.globalBest?.candidateRef,
        loopKind: defaultLoopKind,
        objective:
          proposal?.objective ??
          (defaultLoopKind === 'initial_impl'
            ? `Implement initial ${ctx.frozenContract.operatorName} kernel on ${state.activeBranchId}.`
            : `Perform targeted inner-loop tuning on ${state.activeBranchId}: ${decision.reason}`),
        maxLocalEvalBudget: config.localEvalQuotaPerRound,
      },
    );

    return {
      action,
      taskBrief,
      reason: decision.reason,
      guardApplied: guardNotes.length > 0,
      guardNotes,
    };
  }

  if (action === 'converge') {
    const experienceDraft = synthesizeExperienceDraft(ctx, state, decision);
    return {
      action,
      reason: decision.reason,
      experienceDraft,
      guardApplied: guardNotes.length > 0,
      guardNotes,
    };
  }

  return {
    action: 'request_human',
    reason: decision.reason,
    suggestedActions: decision.suggestedActions ?? ['Provide architectural hint', 'Abort task'],
    guardApplied: guardNotes.length > 0,
    guardNotes,
  };
}

/**
 * Synthesize or validate a RefactorExperienceDraft for downstream Stage 3 RAG write-back.
 */
export function synthesizeExperienceDraft(
  ctx: Stage2HostContext,
  state: Pick<LeaderPolicyState, 'globalBest' | 'initialBottleneck' | 'history'>,
  decision?: Pick<LeaderDecision, 'experienceDraft' | 'reason'>,
): RefactorExperienceDraft | undefined {
  if (decision?.experienceDraft) {
    return RefactorExperienceDraftSchema.parse(decision.experienceDraft);
  }
  const best = state.globalBest;
  if (!best) {
    return undefined;
  }

  const inputSummary = ctx.frozenContract.inputs
    .map((inp) => `${inp.name}:${JSON.stringify(inp.targetShapes[0] ?? [])} ${inp.dtype}`)
    .join(', ');

  const firstEta = state.history.find((h) => h.summary.metrics?.etaHw !== undefined)?.summary.metrics
    ?.etaHw;

  return RefactorExperienceDraftSchema.parse({
    taskId: ctx.taskId,
    operatorName: ctx.frozenContract.operatorName,
    operatorCategory: ctx.frozenContract.operatorCategory ?? 'general',
    inputShapeSummary: inputSummary || 'unknown',
    initialBottleneck:
      state.initialBottleneck ?? best.metrics.profiling?.primaryBottleneck ?? 'balanced',
    refactorAction: decision?.reason || best.summary || 'Dual-loop Ascend C optimization',
    architectureSummary: best.summary || `Best candidate on branch ${best.branchId}`,
    etaHwBefore: firstEta,
    etaHwAfter: best.metrics.etaHw,
    gainOpt: best.metrics.gainVsFirst,
    speedupVsBase: best.metrics.speedupVsBase,
    tags: [best.branchId, ctx.frozenContract.theoreticalCost.dominantUnit],
  });
}
