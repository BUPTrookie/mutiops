import type {
  BudgetSnapshot,
  CandidateMetrics,
  FidelityRungStats,
  FrozenSpecContract,
  RagKnowledgeSnippet,
  RagRefactorCase,
  RagSnippet,
  RejectionDiagnostic,
  TaskBrief,
} from '@multiops/contracts';
import type {
  HumanSteeringMessage,
  Stage2HostContext,
  Stage2PublicTriageEntry,
} from '@multiops/stage2-spi';
import { detectConstantOutputError, extractPackageProgress } from '../forge-ascend/dag.js';
import {
  renderMsprofTraceTable,
  renderReflectSummary,
  renderRooflineAnalysis,
} from '../forge-ascend/diagnostics.js';
import type { AscendRoundTraceEntry, DeadEndDirection } from '../forge-ascend/types.js';
import {
  formatFrozenContractMarkdown,
  formatRagSnippets,
  formatRejectionDiagnostic,
  formatSteeringMessages,
  type StoredCandidateRecord,
} from '../shared/host-helpers.js';
import {
  formatAntiPatternsForSubagent,
  formatDeadEndsForSubagent,
} from '../shared/triage.js';
import type { LeaderSubagentConfig } from './config.js';
import type { BranchPoolEntry, RoundHistoryEntry, StagnationAnalysis } from './leader-policy.js';

export interface LeaderDecisionPromptInput {
  round: number;
  budget: BudgetSnapshot;
  activeBranchId: string;
  activeBranchBest?: StoredCandidateRecord;
  globalBest?: StoredCandidateRecord;
  branchesCount: number;
  maxBranchesK: number;
  enableOuterLoop: boolean;
  stagnation: StagnationAnalysis;
  recentHistory: readonly RoundHistoryEntry[];
  allHistory?: readonly RoundHistoryEntry[];
  contract?: Readonly<FrozenSpecContract>;
  constantOutputFlag?: boolean;
  refactorCases: readonly RagRefactorCase[];
  reworkDiagnostic?: Readonly<RejectionDiagnostic>;
  pendingSteering: readonly HumanSteeringMessage[];
  branchPool?: readonly BranchPoolEntry[];
  crossoverHints?: readonly string[];
  antiPatterns?: readonly RagSnippet[];
  rungStats?: FidelityRungStats;
  triageHistory?: readonly Stage2PublicTriageEntry[];
}

/**
 * Convert `leader-subagent` round history into objective `AscendRoundTraceEntry` records
 * so `renderMsprofTraceTable` and `detectConstantOutputError` can be reused uniformly.
 */
export function historyToAscendTrace(
  history: readonly RoundHistoryEntry[],
): AscendRoundTraceEntry[] {
  return history.map((h) => {
    const pkg = extractPackageProgress(h.summary.changeSummary);
    const isIntermediateExemption =
      h.summary.changeSummary.includes('[companion exemption') ||
      (pkg !== undefined && pkg.k < pkg.n && h.summary.outcome === 'promoted');

    const verdict: AscendRoundTraceEntry['verdict'] =
      isIntermediateExemption || h.summary.outcome === 'tool_error'
        ? 'NEUTRAL'
        : h.summary.outcome === 'promoted'
          ? 'KEEP'
          : 'REVERT';

    const metrics: CandidateMetrics | undefined =
      h.summary.metrics || h.summary.profilingFeatures
        ? {
            accuracyPassed: h.summary.metrics?.accuracyPassed ?? false,
            sanitizerZeroError: h.summary.metrics?.sanitizerZeroError ?? false,
            medianLatencyUs:
              h.summary.metrics?.medianLatencyUs ?? h.summary.profilingFeatures?.medianLatencyUs,
            speedupVsBase: h.summary.metrics?.speedupVsBase,
            gainVsFirst: h.summary.metrics?.gainVsFirst,
            etaHw: h.summary.metrics?.etaHw,
            profiling: h.summary.profilingFeatures,
          }
        : undefined;

    const failureSignature = verdict === 'REVERT' ? h.summary.outcome : undefined;
    const errorFingerprint =
      verdict === 'REVERT'
        ? h.summary.antiPatternLearned
          ? `${h.summary.outcome}:${h.summary.antiPatternLearned.symptom}`
          : h.summary.outcome
        : undefined;

    return {
      round: h.round,
      branchId: h.branchId,
      decisionIds: [h.loopKind],
      packageProgress: pkg,
      verdict,
      candidateRef: h.summary.candidateRef,
      metrics,
      failureSignature,
      errorFingerprint,
      summary: h.summary.changeSummary,
    };
  });
}

/**
 * Extract compact `[dead end]` records from reverted/failed history entries.
 */
export function extractDeadEndsFromHistory(
  history: readonly RoundHistoryEntry[],
): DeadEndDirection[] {
  const deadEnds: DeadEndDirection[] = [];
  for (const h of history) {
    if (h.summary.outcome === 'promoted' || h.summary.outcome === 'budget_reached') {
      continue;
    }
    if (h.summary.antiPatternLearned) {
      deadEnds.push({
        locus: h.branchId,
        direction: h.summary.antiPatternLearned.attemptedChange,
        reason: h.summary.antiPatternLearned.symptom,
        round: h.round,
      });
    } else {
      deadEnds.push({
        locus: h.branchId,
        direction: h.summary.changeSummary,
        reason: h.summary.outcome,
        round: h.round,
      });
    }
  }
  return deadEnds;
}

/**
 * Construct the immutable Leader system/static brief kept constant across rounds
 * for maximum provider prompt-cache hit rates.
 */
export function buildLeaderStaticBrief(
  ctx: Stage2HostContext,
  staticSpecs: readonly RagKnowledgeSnippet[],
  config: LeaderSubagentConfig,
): string {
  return [
    `# Stage 2 Leader Agent Brief (Dual-Loop Architecture Controller)`,
    `You coordinate Ascend C operator generation across two granularities without editing code directly:`,
    `1. Inner Loop (dispatch_inner): Single-focus local tuning on the active branch (tiling, vectorization, sync).`,
    `2. Outer Loop (trigger_outer_refactor): When local tuning stagnates for W=${config.stagnationWindowW} rounds (gain < ${(config.minGainThreshold * 100).toFixed(1)}%), fork a new architecture branch (max K=${config.maxBranchesK}) addressing the primary msprof bottleneck.`,
    `3. Converge (converge): Once delivery target is met or performance has converged with a verified candidate, emit converge + experienceDraft.`,
    `4. Request Human (request_human): Only when fundamentally blocked by spec ambiguity or unrecoverable toolchain constraints.`,
    formatFrozenContractMarkdown(ctx.frozenContract, ctx.frozenDirReadOnlyPath),
    `## Strategy Configuration`,
    `- enableOuterLoop: ${config.enableOuterLoop}`,
    `- enableRag: ${config.enableRag}`,
    `- stagnationWindowW: ${config.stagnationWindowW}`,
    `- minGainThreshold: ${config.minGainThreshold}`,
    `- maxBranchesK: ${config.maxBranchesK}`,
    `- localEvalQuotaPerRound: ${config.localEvalQuotaPerRound}`,
    `## msprof Attribution Priority\nDiagnose bottlenecks strictly in priority order: (1) check accuracyPassed & sanitizerZeroError first, then scalarRatio (scalar address/loop overhead); (2) next inspect mteRatio & memoryAmplification (GM-UB DMA traffic), bubbleRatio (pipeline overlap/sync stalls), and Roofline hardware efficiency etaHw.`,
    `## Static CANN Specifications\n${formatRagSnippets(staticSpecs)}`,
    `## Output Contract\nReturn ONLY a single JSON object (no surrounding commentary, optionally inside a \`\`\`json code fence) matching LeaderDecisionSchema: { action, taskBrief?, newBranchName?, reason, experienceDraft?, suggestedActions? }.`,
  ].join('\n\n');
}

/**
 * Construct the dynamic per-round Leader decision prompt containing distilled
 * metrics, stagnation diagnostics, recent RunSummaries, and optional RAG refactor cases.
 */
export function buildLeaderDecisionPrompt(input: LeaderDecisionPromptInput): string {
  const sections: string[] = [
    `# Leader Decision Turn (Round ${input.round})`,
    `## Budget & Branch Status\n- Evals Used: ${input.budget.usedEvals}/${input.budget.totalEvals} (remaining=${input.budget.remainingEvals})\n- Branches Created: ${input.branchesCount}/${input.maxBranchesK}\n- Outer Loop Enabled: ${input.enableOuterLoop}\n- Active Branch: ${input.activeBranchId}`,
  ];

  if (input.globalBest) {
    sections.push(
      `## Global Best Candidate\n- Branch: ${input.globalBest.branchId}\n- Ref: ${input.globalBest.candidateRef}\n- Metrics: ${JSON.stringify(input.globalBest.metrics)}`,
    );
  }

  if (input.activeBranchBest && input.activeBranchBest.candidateRef !== input.globalBest?.candidateRef) {
    sections.push(
      `## Active Branch Best (${input.activeBranchId})\n- Ref: ${input.activeBranchBest.candidateRef}\n- Metrics: ${JSON.stringify(input.activeBranchBest.metrics)}`,
    );
  }

  sections.push(
    `## Stagnation Analysis\n- Branch: ${input.stagnation.branchId}\n- Rounds on Branch: ${input.stagnation.roundsOnBranch}\n- Trailing Stagnant Rounds: ${input.stagnation.stagnationRounds}/${input.stagnation.windowW}\n- Is Stagnant: ${input.stagnation.isStagnant}\n- Last Relative Gain: ${(input.stagnation.recentRelativeGain * 100).toFixed(2)}%\n- Last Bottleneck: ${input.stagnation.lastBottleneck ?? 'unknown'}`,
  );

  if (input.reworkDiagnostic) {
    sections.push(formatRejectionDiagnostic(input.reworkDiagnostic));
  }

  if (input.recentHistory.length > 0) {
    const lines = input.recentHistory.map((h) => {
      const m = h.summary.metrics;
      const latText = m?.medianLatencyUs !== undefined ? `${m.medianLatencyUs}us` : 'n/a';
      const etaText = m?.etaHw !== undefined ? `eta=${m.etaHw.toFixed(3)}` : 'eta=n/a';
      const bn = h.summary.profilingFeatures?.primaryBottleneck ?? 'n/a';
      return `- R${h.round} [${h.branchId}/${h.loopKind}] outcome=${h.summary.outcome}, lat=${latText}, ${etaText}, bottleneck=${bn}, summary=${h.summary.changeSummary}`;
    });
    sections.push(`## Recent Distilled RunSummaries\n${lines.join('\n')}`);
  }

  const fullHistory = input.allHistory ?? input.recentHistory;
  const traceEntries = historyToAscendTrace(fullHistory);
  if (traceEntries.length > 0) {
    sections.push(`## Objective msprof Trace Table\n${renderMsprofTraceTable(traceEntries)}`);
  }

  if (input.contract) {
    sections.push(
      renderRooflineAnalysis(
        input.contract,
        input.globalBest?.metrics ?? input.activeBranchBest?.metrics,
      ),
    );
  }

  const deadEnds = extractDeadEndsFromHistory(fullHistory);
  if (deadEnds.length > 0) {
    sections.push(renderReflectSummary(deadEnds, 0));
  }

  const constantOutputFlag = input.constantOutputFlag ?? detectConstantOutputError(traceEntries, 3);
  if (constantOutputFlag) {
    sections.push(
      `## ALERT: constant_output_flag\n3 consecutive REVERT rounds produced the exact same error fingerprint. Change kernel data layout/indexing or trigger outer_refactor instead of repeating the same edit.`,
    );
  }

  if (input.refactorCases.length > 0) {
    const caseLines = input.refactorCases.map(
      (c, i) =>
        `${i + 1}. [${c.id}] ${c.title} (${c.bottleneckType}): ${c.refactorAction} | ${c.content}`,
    );
    sections.push(`## Retrieved Outer-Loop Refactor Cases\n${caseLines.join('\n')}`);
  }

  if (input.branchPool && input.branchPool.length > 0) {
    const poolLines = input.branchPool.map(
      (b) =>
        `- ${b.branchId}: status=${b.status}, priority=${b.priorityScore.toFixed(3)}, attempts=${b.attempts}, stag=${b.stagnationCount}, best=${b.bestLatencyUs !== undefined ? `${b.bestLatencyUs}us` : 'n/a'}, bottleneck=${b.bottleneck ?? 'unknown'}${b.mechanismSummary ? `, mechanism=${b.mechanismSummary}` : ''}`,
    );
    sections.push(`## K-Search Branch Pool\n${poolLines.join('\n')}`);
  }

  if (input.crossoverHints && input.crossoverHints.length > 0) {
    sections.push(
      `## Cross-Branch Best Mechanisms (ASCENDEVOLVE Crossover)\n${input.crossoverHints.map((h) => `- ${h}`).join('\n')}`,
    );
  }

  const antiPatternBlock = formatAntiPatternsForSubagent(input.antiPatterns);
  if (antiPatternBlock) {
    sections.push(antiPatternBlock);
  }

  if (input.rungStats) {
    const rs = input.rungStats;
    sections.push(
      `## Multi-Fidelity Evaluation Funnel\n- Rung0 Attempted/Passed: ${rs.rung0Attempted}/${rs.rung0Passed} | Rung1 Smoke Passed: ${rs.rung1Passed} | Rung2 Full Passed: ${rs.rung2Passed} | Rung3 Profiled: ${rs.rung3Passed} | Early Pruned: ${rs.earlyPrunedCount}`,
    );
  }

  if (input.triageHistory && input.triageHistory.length > 0) {
    const recentTriage = input.triageHistory
      .slice(-5)
      .map((t) => `- R${t.round} [${t.branchId}] ${t.failureClass} -> ${t.action}: ${t.summary}`);
    sections.push(`## Recent DRDebug Triage History\n${recentTriage.join('\n')}`);
  }

  if (input.pendingSteering.length > 0) {
    sections.push(`## Human Live Steering\n${formatSteeringMessages(input.pendingSteering)}`);
  }

  return sections.join('\n\n');
}

/**
 * Construct the immutable Subagent static brief (TaskBrief rules, frozen contract, RAG snippets)
 * kept prefix-stable for prompt caching.
 */
export function buildSubagentStaticBrief(
  ctx: Stage2HostContext,
  brief: TaskBrief,
): string {
  const sections = [
    `# Stage 2 Subagent Execution Brief`,
    `You are executing an isolated Ascend C engineering task on branch \`${brief.branchId}\`.`,
    `Do NOT run web searches or browse external documentation; rely strictly on the local worktree files, Ascend C CANN headers, and the provided RAG snippets.`,
    `When scoped MCP tools are exposed, use them sparingly; the host remains the authoritative evaluator and runs the full build, accuracy/msSanitizer verify, and msprof benchmark after you return.`,
    `If splitting a coupled refactor across multiple turns, declare \`part k of n\` explicitly (intermediate steps \`k < n\` are exempt from latency-regression rollback, while accuracy and msSanitizer failures still hard-rollback).`,
    `Never modify files in the read-only frozen directory (${ctx.frozenDirReadOnlyPath}).`,
    formatFrozenContractMarkdown(ctx.frozenContract, ctx.frozenDirReadOnlyPath),
    `## Constraints\n${brief.constraints.map((c) => `- ${c}`).join('\n')}`,
  ];

  if (brief.ragSnippets.length > 0) {
    sections.push(`## Relevant Knowledge Snippets\n${formatRagSnippets(brief.ragSnippets)}`);
  }

  return sections.join('\n\n');
}

function toSnakeCaseOp(name: string): string {
  const sanitized = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
  return sanitized.length > 0 ? sanitized : 'custom_op';
}

/**
 * Construct the dynamic per-turn prompt delivered to the isolated Subagent.
 */
export function buildSubagentTurnPrompt(
  brief: TaskBrief,
  options: {
    round: number;
    worktreePath?: string;
    operatorName?: string;
    workspaceFiles?: readonly string[];
    reworkDiagnostic?: Readonly<RejectionDiagnostic>;
    pendingSteering: readonly HumanSteeringMessage[];
    lastFeedback?: string;
    triageFeedback?: string;
    deadEndDirections?: readonly DeadEndDirection[];
    antiPatterns?: readonly RagSnippet[];
    crossoverHints?: readonly string[];
    constantOutputWarning?: boolean;
    hasInjectableMcp?: boolean;
  },
): string {
  const snakeOp = options.operatorName ? toSnakeCaseOp(options.operatorName) : undefined;
  const filesHint =
    options.workspaceFiles && options.workspaceFiles.length > 0
      ? `- Workspace Files: ${options.workspaceFiles.map((f) => `\`${f}\``).join(', ')}`
      : snakeOp
        ? `- Primary Kernel Files: \`op_kernel/${snakeOp}_kernel.cpp\` (tiling header: \`op_host/${snakeOp}_tiling.h\`, bench harness: \`op_host/bench_main.cpp\`)`
        : undefined;

  const sections = [
    `# TaskBrief ${brief.briefId} (Round ${options.round})`,
    `- Branch: ${brief.branchId}`,
    ...(options.worktreePath ? [`- Worktree Path (cwd): ${options.worktreePath}`] : []),
    ...(filesHint ? [filesHint] : []),
    `- Loop Kind: ${brief.loopKind}`,
    `- Base Candidate Ref: ${brief.baseCandidateRef ?? 'none (fresh branch)'}`,
    `- Objective: ${brief.objective}`,
    ...(options.hasInjectableMcp === false
      ? []
      : [`- Local MCP Eval Budget: ${brief.maxLocalEvalBudget}`]),
  ];

  if (brief.architecturePlan) {
    sections.push(
      `## Architecture Plan\n- Tiling: ${brief.architecturePlan.tilingStrategy}\n- UB Layout & Reuse: ${brief.architecturePlan.ubLayoutAndReuse}\n- Pipeline: ${brief.architecturePlan.pipelineStages}\n- Sync: ${brief.architecturePlan.syncStrategy}\n- Compute: ${brief.architecturePlan.computeInstructions}`,
    );
  }

  if (options.reworkDiagnostic && brief.loopKind === 'rework_fix') {
    sections.push(formatRejectionDiagnostic(options.reworkDiagnostic));
  }

  if (options.triageFeedback) {
    sections.push(`## DRDebug Failure Triage & Repair Target\n${options.triageFeedback}`);
  }

  if (options.lastFeedback) {
    sections.push(`## Previous Round Context\n${options.lastFeedback}`);
  }

  if (options.crossoverHints && options.crossoverHints.length > 0) {
    sections.push(
      `## Cross-Branch Best Mechanisms (ASCENDEVOLVE Crossover)\n${options.crossoverHints.map((h) => `- ${h}`).join('\n')}`,
    );
  }

  const deadEndBlock = formatDeadEndsForSubagent(options.deadEndDirections, 8);
  if (deadEndBlock) {
    sections.push(deadEndBlock);
  }

  const antiPatternBlock = formatAntiPatternsForSubagent(options.antiPatterns);
  if (antiPatternBlock) {
    sections.push(antiPatternBlock);
  }

  if (options.constantOutputWarning) {
    sections.push(
      `## ALERT: constant_output_flag\nThe last 3 REVERT rounds produced the exact same error fingerprint. Inspect data layout, tiling bounds, and output writes instead of repeating the same edit.`,
    );
  }

  if (options.pendingSteering.length > 0) {
    sections.push(`## Human Live Steering\n${formatSteeringMessages(options.pendingSteering)}`);
  }

  if (options.hasInjectableMcp === false) {
    sections.push(
      `## Deliverable\nEdit the Ascend C kernel source inside your branch worktree (${options.worktreePath ?? 'current working directory'}) while preserving the frozen contract, then return a concise summary of changes. The host will run the authoritative A5 remote build, double-golden accuracy, msSanitizer and device timing immediately after your turn. Skip local CANN/MCP probing and additional simulation scripts. Never modify \`frozen/\` or \`python/verify_double_golden.py\` and never hardcode test shapes.`,
    );
  } else {
    sections.push(
      `## Deliverable\nEdit the Ascend C kernel files cleanly inside your branch worktree (${options.worktreePath ?? 'current working directory'}), optionally run ONE fast \`ascend_build({ clean: false })\` sanity check via MCP (consumes 0 eval budget; never pass \`clean: true\`, do NOT run web searches, and do NOT burn multiple slow MCP rounds—the host automatically runs authoritative \`build -> verifyAccuracyAndMemory -> benchmarkAndProfile\` immediately after your turn returns), and return a concise summary of changes made. Never modify \`frozen/\` or \`python/verify_double_golden.py\` and never hardcode test shapes.`,
    );
  }

  return sections.join('\n\n');
}
