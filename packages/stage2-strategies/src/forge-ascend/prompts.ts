import type {
  BudgetSnapshot,
  RagKnowledgeSnippet,
  RagRefactorCase,
  RagSnippet,
  RejectionDiagnostic,
} from '@multiops/contracts';
import type { HumanSteeringMessage, Stage2HostContext } from '@multiops/stage2-spi';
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
import type { ForgeAscendConfig } from './config.js';
import type { AscendDecisionNode, DeadEndDirection } from './types.js';

/**
 * Construct the immutable Ascend A5 / DaVinci M0-first static brief for the Stage 2 Leader.
 * Kept prefix-stable across rounds for optimal provider prompt-cache hit rates.
 */
export function buildForgeLeaderStaticBrief(
  ctx: Stage2HostContext,
  staticSpecs: readonly RagKnowledgeSnippet[],
  config: ForgeAscendConfig,
): string {
  return [
    `# Stage 2 Forge-Ascend Leader Brief (Ascend A5 / DaVinci Dual-Layer DAG Controller)`,
    [
      `## Ascend M0 Architecture-First Contract`,
      `- **UB 32-Byte Alignment**: All GM<->UB DMA copies (` +
        '`DataCopy`' +
        ` / ` +
        '`DataCopyPad`' +
        `) and vector slices MUST satisfy 32-byte alignment and bank-conflict avoidance.`,
      `- **TQue / TBuf Capacity Ledger**: Explicitly budget every ` +
        '`TQue`' +
        ` depth and ` +
        '`TBuf`' +
        ` byte footprint against physical UB capacity (halved per buffer under ` +
        '`DoubleBuffer`' +
        `).`,
      `- **FP32 Accumulation**: Maintain FP32 intermediate accumulators for FP16/BF16 reductions, norms, and Cube matmul epilogues to satisfy double-golden ` +
        '`RMSE`' +
        ` and ` +
        '`ErrorBalance`' +
        ` gates.`,
      `- **Multi-Core BlockDim Partitioning**: Balance work across AI Cores (` +
        '`blockDim`' +
        `), handle tail blocks cleanly, and keep scalar address math minimal.`,
      `- **msprof Attribution Priority**: Diagnose bottlenecks strictly in priority order: (1) Overlap/Pipeline Bubble (` +
        '`bubbleRatio`' +
        `), (2) Scalar overhead (` +
        '`scalarRatio`' +
        `), (3) GM-UB MTE traffic & memory amplification (` +
        '`mteRatio`' +
        `, ` +
        '`memoryAmplification`' +
        `), (4) Cube/Vector execution utilization.`,
    ].join('\n'),
    [
      `## MFU / MBU Roofline Ceiling & Per-Round Comparison`,
      `- Before the first implementation (Phase 0 DAG distillation), compute the operator's theoretical FLOPs, minimum GM read+write Bytes, arithmetic intensity AI = FLOPs / Bytes, the Compute/Memory ridge point, and the MFU / MBU Roofline theoretical lower bound \`t_floor_us\` from the target chip peak OPS and HBM peak bandwidth; state this optimization ceiling explicitly.`,
      `- On every round when reviewing \`Profiling Trace\` / \`msprof\` results, quantitatively compare measured latency, Cube/Vector/MTE ratios, and \`etaHw\` against the MFU / MBU Roofline ceiling: report achieved MFU% / MBU% and the remaining headroom to \`t_floor_us\`, then choose tuning, reopen, or converge accordingly.`,
    ].join('\n'),
    [
      `## DAG Hierarchy & Outer-Loop Rules`,
      `- Structure work as a typed DAG across phases ` +
        '`M0`' +
        ` (correctness & ` +
        '`M0-gate`' +
        `) -> ` +
        '`M1`' +
        ` (pipeline/tiling) -> ` +
        '`M2`' +
        ` (vector/cube fusion) -> ` +
        '`M3`' +
        ` (tail/fine polish).`,
      `- Use ` +
        '`dependsOn`' +
        ` (` +
        '`⇐`' +
        `) for causal dependencies and ` +
        '`companions`' +
        ` (` +
        '`⊗`' +
        `) for coupled decisions executed together as a companion package.`,
      `- Outer-loop reopens (` +
        '`R1`' +
        `) are transactional, gated by ` +
        `enableOuterLoop=${config.enableOuterLoop}` +
        `, ` +
        `plateauWindowW=${config.plateauWindowW}` +
        `, ` +
        `minGainPct=${config.minGainPct}%` +
        `, and fuse ` +
        `maxFruitlessReopens=${config.maxFruitlessReopens}` +
        `.`,
    ].join('\n'),
    formatFrozenContractMarkdown(ctx.frozenContract, ctx.frozenDirReadOnlyPath),
    [
      `## Strategy Configuration`,
      `- enableOuterLoop: ${config.enableOuterLoop}`,
      `- enableRag: ${config.enableRag}`,
      `- enableM0AuditOnGreen: ${config.enableM0AuditOnGreen}`,
      `- enableCompanionPackageExemption: ${config.enableCompanionPackageExemption}`,
      `- referenceMode: ${config.referenceMode}, generationStartMode: ${config.generationStartMode}`,
      `- plateauWindowW: ${config.plateauWindowW}, minGainPct: ${config.minGainPct}%`,
      `- maxFruitlessReopens: ${config.maxFruitlessReopens}, maxBranchesK: ${config.maxBranchesK}`,
      `- pPeakOpsPerSec: ${config.pPeakOpsPerSec.toExponential(2)}, bPeakBytesPerSec: ${config.bPeakBytesPerSec.toExponential(2)}`,
    ].join('\n'),
    `## Static CANN Specifications\n${formatRagSnippets(staticSpecs)}`,
  ].join('\n\n');
}

/**
 * Prompt Leader to distill the initial `M0 -> M1..Mk` optimization decision DAG.
 */
export function buildDistillDagPrompt(
  ctx: Stage2HostContext,
  options: {
    rooflineMarkdown: string;
    archRefMarkdown?: string;
    ratioVsReference?: number;
    reworkDiagnostic?: Readonly<RejectionDiagnostic>;
    pendingSteering?: readonly HumanSteeringMessage[];
  },
): string {
  const sections = [
    `# Phase 0: Distill Initial Ascend Optimization DAG`,
    `Operator: ${ctx.frozenContract.operatorName} (${ctx.frozenContract.operatorCategory ?? 'general'})`,
    `vs Sealed Ref ratio: ${options.ratioVsReference?.toFixed(4) ?? 'n/a'}`,
    ...(options.archRefMarkdown ? [options.archRefMarkdown] : []),
    options.rooflineMarkdown,
  ];

  if (options.reworkDiagnostic) {
    sections.push(formatRejectionDiagnostic(options.reworkDiagnostic));
  }
  if (options.pendingSteering && options.pendingSteering.length > 0) {
    sections.push(`## Human Steering\n${formatSteeringMessages(options.pendingSteering)}`);
  }

  sections.push(
    [
      `## MFU / MBU Roofline Ceiling (Mandatory)`,
      `Before proposing the initial M0/M1 DAG, compute the operator's theoretical FLOPs, minimum GM read+write Bytes, arithmetic intensity AI = FLOPs / Bytes, Compute-bound vs Memory-bound classification (ridge point), and the MFU / MBU Roofline theoretical lower bound \`t_floor_us = max(t_compute_floor, t_mem_floor)\` using the target peak OPS and HBM peak bandwidth; state the MFU% / MBU% ceiling and \`t_floor_us\` in \`rationale\`.`,
    ].join('\n'),
  );

  sections.push(
    [
      `## Required JSON Output`,
      `Return ONLY a JSON object matching DistilledDagOutputSchema: { "rationale": string, "decisions": AscendDecisionNode[] }.`,
      `Include at least one M0 kernel skeleton node (e.g., "D0.1"), an explicit "M0-gate" node (phase="M0", verifyTag="accuracy", dependsOn=["D0.1"]), and M1/M2 optimization nodes depending on "M0-gate".`,
    ].join('\n'),
  );

  return sections.join('\n\n');
}

/**
 * Prompt Leader for Mandatory M0 Audit-on-Green immediately after the first verified green baseline.
 */
export function buildM0AuditPrompt(
  ctx: Stage2HostContext,
  options: {
    decisions: readonly AscendDecisionNode[];
    traceTableMarkdown: string;
    rooflineMarkdown: string;
    latestCandidateRef?: string;
    archRefMarkdown?: string;
    m0Contract?: unknown;
    ratioVsReference?: number;
  },
): string {
  const dagSummary = options.decisions
    .map(
      (d) =>
        `- ${d.id} [${d.phase}/${d.status}] action="${d.action}" purpose="${d.purpose}" deps=[${d.dependsOn.join(',')}]`,
    )
    .join('\n');

  return [
    `# Mandatory M0 Audit-on-Green (${ctx.frozenContract.operatorName})`,
    `First green candidate ref: ${options.latestCandidateRef ?? 'unknown'}`,
    `vs Sealed Ref ratio: ${options.ratioVsReference?.toFixed(4) ?? 'n/a'}`,
    ...(options.m0Contract
      ? [`## Frozen M0 Architecture Contract\n\`\`\`json\n${JSON.stringify(options.m0Contract, null, 2)}\n\`\`\``]
      : []),
    ...(options.archRefMarkdown ? [options.archRefMarkdown] : []),
    options.rooflineMarkdown,
    `## Profiling Trace\n${options.traceTableMarkdown}`,
    `## Current DAG\n${dagSummary}`,
    [
      `## Audit Task`,
      `Classify each structural finding as (a) expected_in_m0, (b) student_defect, or (c) milestone_defect in "attributions".`,
      `Any R1 reopen touching M0 requires a grounded "reopenPrice" with kind measured_evidence | kb_entry | lever_pricing and non-empty source + metricSummary.`,
      `Verify whether the green M0 implementation has structural flaws (e.g., excessive GM traffic, scalar loops, non-aligned UB buffers, insufficient double-buffering) that block downstream M1..M3 scaling.`,
      `When reviewing the Profiling Trace, compare measured latency and Cube/Vector/MTE ratios against the MFU / MBU Roofline ceiling (achieved MFU% / MBU%, gap to \`t_floor_us\`) before classifying findings or requesting an R1 reopen.`,
      `Return ONLY a JSON object matching M0AuditOutputSchema:`,
      `{ "verdict": "OK" | "G1" | "G2" | "G3" | "G4" | "G5" | "R1" | "R2" | "DEFERRED", "diagnosis": string, "reopenIds"?: string[], "reopenPrice"?: { "kind": string, "source": string, "metricSummary": string, "kbEntryId"?: string }, "attributions"?: Array<{ "axis": string, "category": "expected_in_m0" | "student_defect" | "milestone_defect", "detail": string }>, "updatedNodes"?: AscendDecisionNode[], "newNodes"?: AscendDecisionNode[], "newBranchName"?: string, "targetLocus"?: string, "directionSummary"?: string }.`,
    ].join('\n'),
  ].join('\n\n');
}

/**
 * Construct the Outer Meta-Loop diagnosis prompt combining mechanical msprof tables,
 * dead-end reflect memory, Roofline bounds, and RAG refactor cases.
 */
export function buildMetaDiagnosePrompt(
  ctx: Stage2HostContext,
  options: {
    round: number;
    activeBranchId: string;
    budget: BudgetSnapshot;
    decisions: readonly AscendDecisionNode[];
    traceTableMarkdown: string;
    reflectSummaryMarkdown: string;
    rooflineMarkdown: string;
    archRefMarkdown?: string;
    ratioVsReference?: number;
    refactorCases: readonly RagRefactorCase[];
    globalBest?: StoredCandidateRecord;
    plateauReason: string;
    constantOutputFlag: boolean;
    fruitlessReopenStreak: number;
    maxFruitlessReopens: number;
    enableOuterLoop: boolean;
    reworkDiagnostic?: Readonly<RejectionDiagnostic>;
    pendingSteering: readonly HumanSteeringMessage[];
  },
): string {
  const dagLines = options.decisions
    .map(
      (d) =>
        `- ${d.id} [${d.phase}/${d.status}] deps=[${d.dependsOn.join(',')}] comp=[${d.companions.join(',')}] action="${d.action}"`,
    )
    .join('\n');

  const sections: string[] = [
    `# Outer Meta-Loop Diagnosis (Round ${options.round}, Branch ${options.activeBranchId})`,
    `vs Sealed Ref ratio: ${options.ratioVsReference?.toFixed(4) ?? 'n/a'}`,
    ...(options.archRefMarkdown ? [options.archRefMarkdown] : []),
    [
      `## Status & Guardrails`,
      `- Trigger: ${options.plateauReason}${options.constantOutputFlag ? ' | ALERT: constant_output_flag (3 consecutive identical REVERT fingerprints)' : ''}`,
      `- Evals Used: ${options.budget.usedEvals}`,
      `- Branches Created: ${options.budget.branchesCreated}/${options.budget.maxBranchesK}`,
      `- Outer Loop Enabled: ${options.enableOuterLoop} | Fruitless Reopen Streak: ${options.fruitlessReopenStreak}/${options.maxFruitlessReopens}`,
      `- Global Best: ${options.globalBest ? `${options.globalBest.candidateRef} (${options.globalBest.metrics.medianLatencyUs ?? 'n/a'} us)` : 'none'}`,
    ].join('\n'),
    options.rooflineMarkdown,
    `## Objective msprof Trace Ledger\n${options.traceTableMarkdown}`,
    options.reflectSummaryMarkdown,
    `## Current Decision DAG\n${dagLines || '(empty)'}`,
  ];

  if (options.refactorCases.length > 0) {
    const ragLines = options.refactorCases.map(
      (c, idx) =>
        `${idx + 1}. [${c.id}] ${c.title} (${c.bottleneckType}): ${c.refactorAction} | ${c.content}`,
    );
    sections.push(`## Retrieved Outer-Loop Refactor Cases (G3)\n${ragLines.join('\n')}`);
  }

  if (options.reworkDiagnostic) {
    sections.push(formatRejectionDiagnostic(options.reworkDiagnostic));
  }

  if (options.pendingSteering.length > 0) {
    sections.push(`## Human Live Steering\n${formatSteeringMessages(options.pendingSteering)}`);
  }

  sections.push(
    [
      `## MFU / MBU Roofline Comparison (Mandatory)`,
      `When reviewing the Profiling Trace / msprof Trace Ledger, quantitatively compare measured latency, Cube/Vector/MTE ratios, and \`etaHw\` against the MFU / MBU Roofline ceiling: compute the achieved MFU% and MBU% plus the remaining gap to \`t_floor_us\`, and base your tuning (G1/G2/G4), reopen (G3/R1), or CONVERGE decision on that headroom.`,
    ].join('\n'),
  );

  sections.push(
    [
      `## Required JSON Output`,
      `Return ONLY a JSON object matching MetaDiagnoseOutputSchema:`,
      `{ "diagnosisClass": "G1" | "G2" | "G3" | "G4" | "G5" | "R1" | "CONVERGE" | "INFEASIBLE_STOP" | "REQUEST_HUMAN" | "REPORT_COORDINATOR", "reason": string, "reopenIds"?: string[], "updatedNodes"?: AscendDecisionNode[], "newNodes"?: AscendDecisionNode[], "newBranchName"?: string, "targetLocus"?: string, "directionSummary"?: string, "experienceDraft"?: RefactorExperienceDraft, "feedbackCategory"?: "spec_contract" | "test_manifest" | "toolchain" | "environment" | "harness" | "verification" | "strategy_blocked" | "other", "feedbackDetails"?: string, "suggestedActions"?: string[] }.`,
      `Diagnosis classes: G1=parameter/tiling tweak, G2=missing micro-step, G3=RAG-guided kernel pattern swap, G4=sync/bubble elimination, G5=precision/sanitizer fix, R1=architectural DAG reopen/branch fork, CONVERGE=deliver best candidate, INFEASIBLE_STOP=hardware floor exceeds target, REPORT_COORDINATOR=escalate to Coordinator/operator with concrete evidence when blocked by frozen spec/test-manifest/output-shape defects, platform/harness/toolchain defects, or repeated systemic verification failures (use feedbackCategory/feedbackDetails/suggestedActions; do not spin retries or silently stop).`,
    ].join('\n'),
  );

  return sections.join('\n\n');
}

/**
 * Construct the prefix-stable static brief for the Forge-Ascend Subagent.
 * Strictly requires objective structural change reporting, explicit placeholder tags,
 * and `part k of n` companion package declarations.
 */
export function buildForgeSubagentBrief(
  ctx: Stage2HostContext,
  options: {
    branchId: string;
    maxLocalEvalBudget: number;
    ragSnippets: readonly RagKnowledgeSnippet[];
    hasInjectableMcp?: boolean;
  },
): string {
  const sections = [
    `# Forge-Ascend Subagent Execution Brief`,
    [
      `You are executing an isolated Ascend C engineering step on branch \`${options.branchId}\`.`,
      options.hasInjectableMcp === false
        ? `When MCP tools are not injected, edit the Ascend C source and return a concise summary; the host runs build, accuracy/msSanitizer and profiling.`
        : `Use scoped MCP tools (\`ascend_build\`, \`ascend_verify\`, \`ascend_profile\`) as needed; the host records every build, verification, and profile operation.`,
      `Never modify files under \`${ctx.frozenDirReadOnlyPath}\` or \`frozen/\` and never hardcode input shapes.`,
    ].join('\n'),
    [
      `## Objective Reporting & Protocol Rules`,
      `1. **Objective Structural Changes Only**: Report only exact files edited, tiling/buffer sizes, pipeline/sync structures changed, and observed tool outputs. Do NOT invent or extrapolate latency numbers.`,
      `2. **Placeholder Protocol**: If an initial skeleton leaves an intentional stub/todo, declare \`[PLACEHOLDER: <tag>]\`. When implementing a previously deferred placeholder, explicitly declare \`[RESTORED: <tag>]\` so \`M0-gate\` can clear the ledger.`,
      `3. **Companion Package Protocol**: When implementing coupled changes across multiple turns, explicitly tag progress as \`part k of n\` (e.g., \`part 1 of 2\`, \`part 2 of 2\`). Intermediate steps (\`k < n\`) are exempt from latency-regression rollback (accuracy/msSanitizer failures still hard-rollback).`,
    ].join('\n'),
    formatFrozenContractMarkdown(ctx.frozenContract, ctx.frozenDirReadOnlyPath),
  ];

  if (options.ragSnippets.length > 0) {
    sections.push(`## Relevant CANN Specifications & Refactor Snippets\n${formatRagSnippets(options.ragSnippets)}`);
  }

  return sections.join('\n\n');
}

/**
 * Construct the dynamic per-turn Subagent prompt for the selected ready decision batch.
 */
export function buildForgeSubagentTurnPrompt(
  ctx: Stage2HostContext,
  options: {
    round: number;
    branchId: string;
    worktreePath: string;
    baseCandidateRef?: string;
    workspaceFiles?: readonly string[];
    decisionBatch: readonly AscendDecisionNode[];
    unresolvedPlaceholders: readonly string[];
    maxLocalEvalBudget: number;
    lineageGreen: boolean;
    reworkDiagnostic?: Readonly<RejectionDiagnostic>;
    pendingSteering: readonly HumanSteeringMessage[];
    lastFeedback?: string;
    triageFeedback?: string;
    refactorCases?: readonly RagRefactorCase[];
    antiPatterns?: readonly RagSnippet[];
    deadEndDirections?: readonly DeadEndDirection[];
    constantOutputWarning?: boolean;
    hasInjectableMcp?: boolean;
  },
): string {
  const batchLines = options.decisionBatch.map(
    (d) =>
      `- **${d.id}** [${d.phase}/${d.status}] (verify=${d.verifyTag}, cost=${d.cost}):\n` +
      `  - Action: ${d.action}\n` +
      `  - Purpose (msprof target): ${d.purpose}\n` +
      `  - Dependencies: [${d.dependsOn.join(', ') || 'none'}] | Companions: [${d.companions.join(', ') || 'none'}]`,
  );

  const filesDescription =
    options.workspaceFiles && options.workspaceFiles.length > 0
      ? `- Workspace Files: ${options.workspaceFiles.map((f) => `\`${f}\``).join(', ')}`
      : `- Target Files: Inspect the branch worktree (\`${options.worktreePath}\`) to locate the operator kernel, host tiling, and build files defined by the project contract.`;

  const sections = [
    `# Forge-Ascend Turn (Round ${options.round}, Branch ${options.branchId})`,
    [
      `- Worktree Path (cwd): ${options.worktreePath}`,
      filesDescription,
      `- Base Candidate Ref: ${options.baseCandidateRef ?? 'none (pre-green initialization)'}`,
      `- Lineage Green: ${options.lineageGreen}`,
    ].join('\n'),
    `## Assigned Decision Batch\n${batchLines.join('\n')}`,
  ];

  if (options.unresolvedPlaceholders.length > 0) {
    sections.push(
      `## Unresolved Placeholders Blocking M0-gate\n${options.unresolvedPlaceholders.map((p) => `- ${p}`).join('\n')}\nYou MUST complete these implementations and emit \`[RESTORED: <tag>]\` before \`M0-gate\` can pass.`,
    );
  }

  if (options.triageFeedback) {
    sections.push(`## DRDebug Failure Triage & Repair Target\n${options.triageFeedback}`);
  }

  if (options.refactorCases && options.refactorCases.length > 0) {
    const caseLines = options.refactorCases.map(
      (c, i) => `${i + 1}. [${c.id}] ${c.title} (${c.bottleneckType}): ${c.refactorAction}`,
    );
    sections.push(`## Recommended Refactor Patterns\n${caseLines.join('\n')}`);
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
      `## ALERT: constant_output_flag\nThe last 3 REVERTs produced the exact same failure fingerprint. Inspect data layout, kernel launch parameters, and output buffer writes instead of repeating the same edit.`,
    );
  }

  if (options.decisionBatch.length > 1) {
    sections.push(
      `## Companion Batch Notice\nThis batch contains ${options.decisionBatch.length} coupled companion decisions. If splitting across turns, declare \`part k of n\` explicitly.`,
    );
  }

  if (options.reworkDiagnostic) {
    sections.push(formatRejectionDiagnostic(options.reworkDiagnostic));
  }

  if (options.lastFeedback) {
    sections.push(`## Previous Round Context\n${options.lastFeedback}`);
  }

  if (options.pendingSteering.length > 0) {
    sections.push(`## Human Live Steering\n${formatSteeringMessages(options.pendingSteering)}`);
  }

  sections.push(
    [
      `## MFU / MBU Roofline Check`,
      `When reviewing \`Profiling Trace\` / \`msprof\` feedback, compare measured latency and Cube/Vector/MTE ratios against the MFU / MBU Roofline ceiling (achieved MFU% / MBU% and gap to \`t_floor_us\`); use that headroom to justify your tuning, reopen, or converge recommendation.`,
    ].join('\n'),
  );

  sections.push(
    options.hasInjectableMcp === false
      ? `## Deliverable\nImplement the assigned decision batch in \`${options.worktreePath}\`, preserving the frozen contract, and return an objective structural change summary. The host runs the authoritative A5 build, accuracy/msSanitizer and profiling after your turn; skip local CANN/MCP probes.`
      : `## Deliverable\nImplement the assigned decision batch in \`${options.worktreePath}\`, verify via scoped MCP tools if needed, and return an objective structural change summary (plus any \`[PLACEHOLDER: ...]\`, \`[RESTORED: ...]\`, or \`part k of n\` markers).`,
  );

  return sections.join('\n\n');
}
