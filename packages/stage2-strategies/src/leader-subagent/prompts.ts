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
  Stage2CollabClaimedMessage,
  Stage2CollabClaimedSteering,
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

/**
 * One Student report as read back from the durable mailbox (阶段2 v2). Rendered
 * verbatim instead of the checkpoint-derived history when the host provides it.
 */
export interface LeaderStudentReportLine {
  round?: number;
  branchId: string;
  parseStatus: string;
  status?: string;
  leaderReport: string;
  changeSummary: string;
  filesChanged: readonly string[];
  openIssues: readonly string[];
  nextStep?: string;
  artifactPath?: string;
  artifactId?: string;
  messageId?: string;
  dispatchId?: string;
  attemptNo?: number;
}

export interface LeaderDecisionPromptInput {  round: number;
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
  directReports?: readonly LeaderStudentReportLine[];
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
  /** Unanswered Student questions parked on the durable mailbox (阶段3). */
  openQuestions?: readonly LeaderQuestionContextLine[];
  /** Pending `human_assistance` gates the Leader must not answer itself (阶段3). */
  openGates?: readonly LeaderGateContextLine[];
  /** Persistent human steering claimed for the Leader this round (阶段3). */
  durableSteering?: readonly Stage2CollabClaimedSteering[];
}

/** One parked Student question summarized for Leader context (never raw evidence). */
export interface LeaderQuestionContextLine {
  questionMessageId: string;
  branchId: string;
  dispatchId?: string;
  target: 'leader' | 'human';
  state?: string;
  question: string;
  context?: string;
  options?: readonly string[];
  suggestedNextStep?: string;
  /** Short digest of the partial report the Student produced before blocking. */
  partialReport?: string;
  continuation?: number;
  gateId?: string;
}

/** One pending human gate as the Leader sees it (read-only: only a human resolves it). */
export interface LeaderGateContextLine {
  gateId: string;
  branchId?: string;
  dispatchId?: string;
  reason: string;
  options?: readonly string[];
  decision?: string;
  status?: string;
}

function questionLines(questions: readonly LeaderQuestionContextLine[]): string {
  return questions
    .map((entry) =>
      [
        `### Question \`${entry.questionMessageId}\` (${entry.branchId}${
          entry.dispatchId !== undefined ? `, dispatch \`${entry.dispatchId}\`` : ''
        })${entry.continuation !== undefined ? `, continuation ${entry.continuation}` : ''}`,
        `- Target: ${entry.target}${entry.state !== undefined ? ` (dispatch ${entry.state})` : ''}`,
        `- Ask: ${entry.question}`,
        ...(entry.context !== undefined ? [`- Why blocked: ${entry.context}`] : []),
        ...(entry.options !== undefined && entry.options.length > 0
          ? [`- Options: ${entry.options.join(' | ')}`]
          : []),
        ...(entry.suggestedNextStep !== undefined
          ? [`- Student's suggested next step: ${entry.suggestedNextStep}`]
          : []),
        ...(entry.partialReport !== undefined ? [`- Partial report: ${entry.partialReport}`] : []),
        ...(entry.gateId !== undefined ? [`- Human gate: \`${entry.gateId}\``] : []),
      ].join('\n'),
    )
    .join('\n\n');
}

/**
 * Build the dedicated "answer this Student question" Leader turn. It is a separate contract
 * from the normal round decision: the Leader must decide from the parked evidence in front of
 * it (never from memory) and may end the dispatch instead of answering.
 */
export function buildLeaderAnswerPrompt(input: {
  round: number;
  questions: readonly LeaderQuestionContextLine[];
  gates?: readonly LeaderGateContextLine[];
  budget: BudgetSnapshot;
  globalBest?: StoredCandidateRecord;
}): string {
  const sections = [
    `# Leader Answer Turn (Round ${input.round})`,
    `A Student parked its dispatch instead of finishing, because it needs a decision only you (or a human) can make. Answer each question below from the evidence shown here — the partial report and the dispatch context are the authoritative record, and the Student will resume the SAME branch attempt with your answer.`,
    `- Evals Used: ${input.budget.usedEvals}`,
    ...(input.globalBest
      ? [`- Global Best: branch ${input.globalBest.branchId}, ref ${input.globalBest.candidateRef}, metrics ${JSON.stringify(input.globalBest.metrics)}`]
      : []),
    `## Parked Questions Awaiting Your Answer\n${questionLines(input.questions)}`,
  ];

  if (input.gates && input.gates.length > 0) {
    sections.push(
      `## Human Gates You Must NOT Answer\nThese escalations are waiting for a human; never fabricate a human decision.\n${input.gates
        .map(
          (gate) =>
            `- \`${gate.gateId}\` (${gate.branchId ?? 'unbound branch'}${
              gate.dispatchId !== undefined ? `, dispatch \`${gate.dispatchId}\`` : ''
            }): ${gate.reason}${gate.options && gate.options.length > 0 ? ` | options: ${gate.options.join(' | ')}` : ''}`,
        )
        .join('\n')}`,
    );
  }

  sections.push(
    `## Output Contract\nReturn ONLY a single JSON object (optionally inside a \`\`\`json code fence) shaped:\n{"decision": "answer" | "abort_dispatch", "answers": [{"questionMessageId": "<one of the ids above>", "answer": "<concrete instruction the Student can execute now>"}], "reason": "<why>", "newBranchName": null}\nEvery \`answers[].questionMessageId\` MUST be one of the ids listed above. Use \`abort_dispatch\` (with an empty \`answers\` array) when the parked work should be terminated instead of resumed; explain the terminal decision in \`reason\`. Do not change or extend the schema, and do not include the normal LeaderDecision taskBrief fields on this turn.`,
  );

  return sections.join('\n\n');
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
    `You are the Stage 2 Leader. You own bottleneck diagnosis, architecture design, task dispatch, and convergence decisions. You may author dispatch messages and full design/architecture documents; you must NOT implement or edit kernel candidate source yourself. Implementation happens in isolated Student sessions on their branch worktrees. Respect this role boundary: design and delegate, do not do Student's coding work.`,
    `## Direct Communication with Student`,
    `- You dispatch directly to Student through \`messageToSubagent\` (concise task message) and \`designDocument\` (detailed design/architecture plan with tiling, UB layout, pipeline, sync, and concrete targets), plus \`taskBrief.objective\`, \`taskBrief.architecturePlan\`, \`taskBrief.constraints\`, and optional \`taskBrief.leaderMessage\` / \`taskBrief.designDocument\` overrides.`,
    `- The host persists your dispatch as a durable \`leader_dispatch\` artifact, posts it to the Leader->Student mailbox, and passes your message/design verbatim to Student.`,
    `- Student replies with a concise direct \`leaderReport\` and stores full details (files changed, design decisions, verification notes, open issues, next step) in a structured \`student_report\` artifact. Direct reports appear below under "Direct Reports from Student" with the artifact path.`,
    `You coordinate Ascend C operator generation across two granularities without editing code directly:`,
    `1. Inner Loop (dispatch_inner): Single-focus local tuning on the active branch (tiling, vectorization, sync).`,
    `2. Outer Loop (trigger_outer_refactor): When local tuning stagnates for W=${config.stagnationWindowW} rounds (gain < ${(config.minGainThreshold * 100).toFixed(1)}%), fork a new architecture branch (max K=${config.maxBranchesK}) addressing the primary msprof bottleneck.`,
    `3. Converge (converge): Once delivery target is met or performance has converged with a verified candidate, emit converge + experienceDraft.`,
    `4. Request Human (request_human): Only when fundamentally blocked by spec ambiguity or unrecoverable toolchain constraints.`,
    `5. Report Coordinator (report_coordinator): Immediately escalate to the Coordinator/operator when progress is blocked by a frozen specification or test-manifest defect (e.g. missing/wrong outputShapes, bad shapes or cases), a platform/harness/toolchain defect, or repeated systemic verification failures that Student work cannot fix. Include \`reason\` (concise headline), \`feedbackCategory\` (one of spec_contract | test_manifest | toolchain | environment | harness | verification | strategy_blocked | other), \`feedbackDetails\` (concrete evidence and what must change), and \`suggestedActions\`. Do NOT silently stop or spin retries when blocked this way.`,
    formatFrozenContractMarkdown(ctx.frozenContract, ctx.frozenDirReadOnlyPath),
    `## Strategy Configuration`,
    `- enableOuterLoop: ${config.enableOuterLoop}`,
    `- enableRag: ${config.enableRag}`,
    `- stagnationWindowW: ${config.stagnationWindowW}`,
    `- minGainThreshold: ${config.minGainThreshold}`,
    `- maxBranchesK: ${config.maxBranchesK}`,
    `## msprof Attribution Priority\nDiagnose bottlenecks strictly in priority order: (1) check accuracyPassed & sanitizerZeroError first, then scalarRatio (scalar address/loop overhead); (2) next inspect mteRatio & memoryAmplification (GM-UB DMA traffic), bubbleRatio (pipeline overlap/sync stalls), and Roofline hardware efficiency etaHw.`,
    `## MFU / MBU Roofline Ceiling & Per-Round Comparison\nStage 2 Round 1 (before planning the initial implementation): compute the operator's theoretical FLOPs, minimum GM read+write Bytes, arithmetic intensity AI = FLOPs / Bytes, the Compute/Memory ridge point, and the MFU / MBU Roofline theoretical lower bound \`t_floor_us\` (t_compute_floor vs t_mem_floor) from the target chip peak OPS and HBM peak bandwidth, and state this performance ceiling explicitly in your Round 1 \`reason\` / \`designDocument\`. On every subsequent round when reviewing profiling / \`msprof\` results, quantitatively compare the measured latency, Cube/Vector/MTE ratios, and \`etaHw\` against this MFU / MBU Roofline ceiling: report the achieved MFU% and MBU% plus the remaining headroom to \`t_floor_us\`, then choose \`dispatch_inner\`, \`trigger_outer_refactor\`, or \`converge\` (when close to the physical ceiling or target met).`,
    `## Static CANN Specifications\n${formatRagSnippets(staticSpecs)}`,
    `## Output Contract\nReturn ONLY a single JSON object (no surrounding commentary, optionally inside a \`\`\`json code fence) matching LeaderDecisionSchema. taskBrief MUST be a JSON object, NEVER a string. experienceDraft.initialBottleneck MUST be EXACTLY one of "compute_cube", "compute_vector", "memory_gm_ub", "pipeline_bubble", "sync_overhead", "balanced" with no extra prose; all other experienceDraft fields are plain strings. Shape:\n{ "action": "dispatch_inner | trigger_outer_refactor | converge | request_human | report_coordinator", "taskBrief": { "loopKind": "initial_impl | inner_tuning | outer_refactor | rework_fix", "objective": "<what the inner loop must achieve>", "leaderMessage": "<concise direct dispatch message to Student>", "designDocument": "<detailed architecture/implementation plan for Student; required when changing design or dispatching outer refactor>", "ragSnippets": [], "constraints": ["..."] }, "messageToSubagent": "<concise direct message to Student; includes concrete change targets>", "designDocument": "<full design document; may instead be placed in taskBrief.designDocument>", "newBranchName": "<only when action=trigger_outer_refactor>", "reason": "<evidence-based rationale>", "feedbackCategory": "<only when action=report_coordinator: spec_contract | test_manifest | toolchain | environment | harness | verification | strategy_blocked | other>", "feedbackDetails": "<only when action=report_coordinator: concrete evidence and requested change>", "experienceDraft": { "taskId": "...", "operatorName": "...", "operatorCategory": "...", "inputShapeSummary": "...", "initialBottleneck": "memory_gm_ub", "refactorAction": "...", "architectureSummary": "..." }, "suggestedActions": ["..."] }`,
  ].join('\n\n');
}

/**
 * Construct the dynamic per-round Leader decision prompt containing distilled
 * metrics, stagnation diagnostics, recent RunSummaries, and optional RAG refactor cases.
 */
export function buildLeaderDecisionPrompt(input: LeaderDecisionPromptInput): string {
  const sections: string[] = [
    `# Leader Decision Turn (Round ${input.round})`,
    `## Usage & Branch Status\n- Evals Used: ${input.budget.usedEvals}\n- Branches Created: ${input.branchesCount}/${input.maxBranchesK}\n- Outer Loop Enabled: ${input.enableOuterLoop}\n- Active Branch: ${input.activeBranchId}`,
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

  const mailboxReports = (input.directReports ?? [])
    .slice(-5)
    .map((r) => ({
      key: `${r.branchId}|${r.round ?? ''}`,
      text: [
        `### Round ${r.round ?? '-'} (${r.branchId}) — Student Report`,
        `- Parse Status: ${r.parseStatus}`,
        `- Status: ${r.status ?? 'unspecified'}`,
        `- Direct Leader Report: ${r.leaderReport}`,
        `- Change Summary: ${r.changeSummary}`,
        `- Files Changed: ${r.filesChanged.length > 0 ? r.filesChanged.join(', ') : 'none reported'}`,
        `- Open Issues: ${r.openIssues.length > 0 ? r.openIssues.join('; ') : 'none'}`,
        ...(r.nextStep ? [`- Next Step Suggested: ${r.nextStep}`] : []),
        ...(r.artifactPath ? [`- Structured Report Artifact: ${r.artifactPath}`] : []),
        ...(r.artifactId ? [`- Artifact ID: ${r.artifactId}`] : []),
        ...(r.dispatchId
          ? [
              `- Mailbox: dispatch \`${r.dispatchId}\`${r.attemptNo !== undefined ? ` attempt ${r.attemptNo}` : ''}${r.messageId ? `, report message \`${r.messageId}\`` : ''}`,
            ]
          : []),
      ].join('\n'),
    }));

  const fallbackReports = input.recentHistory
    .filter((h) => h.studentReport !== undefined)
    .slice(-5)
    .map((h) => ({
      key: `${h.branchId}|${h.round}`,
      text: [
        `### Round ${h.round} (${h.branchId}) — Student Report`,
        `- Parse Status: ${h.studentReport!.parseStatus}`,
        `- Status: ${h.studentReport!.status ?? 'unspecified'}`,
        `- Direct Leader Report: ${h.studentReport!.leaderReport}`,
        `- Change Summary: ${h.studentReport!.changeSummary}`,
        `- Files Changed: ${
          h.studentReport!.filesChanged.length > 0 ? h.studentReport!.filesChanged.join(', ') : 'none reported'
        }`,
        `- Open Issues: ${
          h.studentReport!.openIssues.length > 0 ? h.studentReport!.openIssues.join('; ') : 'none'
        }`,
        ...(h.studentReport!.nextStep ? [`- Next Step Suggested: ${h.studentReport!.nextStep}`] : []),
        ...(h.studentReport!.artifactPath
          ? [`- Structured Report Artifact: ${h.studentReport!.artifactPath}`]
          : []),
        ...(h.studentReport!.artifactId ? [`- Artifact ID: ${h.studentReport!.artifactId}`] : []),
      ].join('\n'),
    }));

  // With the durable mailbox the persisted reports are authoritative; the checkpoint copy
  // stays as the v1 fallback and only fills rounds the mailbox does not already cover.
  const coveredRounds = new Set(mailboxReports.map((report) => report.key));
  const directReports = [
    ...mailboxReports,
    ...fallbackReports.filter((report) => !coveredRounds.has(report.key)),
  ]
    .slice(-5)
    .map((report) => report.text);
  if (directReports.length > 0) {
    sections.push(`## Direct Reports from Student\n${directReports.join('\n\n')}`);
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

  if (input.openQuestions && input.openQuestions.length > 0) {
    sections.push(
      `## Open Student Questions (durable mailbox)\nThese dispatches are parked and their worktrees are idle until answered:\n${questionLines(input.openQuestions)}`,
    );
  }

  if (input.openGates && input.openGates.length > 0) {
    sections.push(
      `## Pending Human Gates\nOnly a human may resolve these; plan around them instead of answering them yourself.\n${input.openGates
        .map(
          (gate) =>
            `- \`${gate.gateId}\`${gate.branchId !== undefined ? ` (${gate.branchId})` : ''}: ${gate.reason}${
              gate.options && gate.options.length > 0 ? ` | options: ${gate.options.join(' | ')}` : ''
            }`,
        )
        .join('\n')}`,
    );
  }

  const durableSteeringBlock =
    input.durableSteering && input.durableSteering.length > 0
      ? input.durableSteering
          .map(
            (entry) =>
              `- [\`${entry.messageId}\`] ${entry.instruction}` +
              (entry.branchId !== undefined ? ` (branch \`${entry.branchId}\`)` : '') +
              (entry.gateId !== undefined ? ` (gate \`${entry.gateId}\`)` : ''),
          )
          .join('\n')
      : undefined;
  if (durableSteeringBlock !== undefined) {
    sections.push(
      `## Persistent Steering (durable mailbox)\n${durableSteeringBlock}`,
    );
  }

  if (input.pendingSteering.length > 0) {
    sections.push(`## Human Live Steering\n${formatSteeringMessages(input.pendingSteering)}`);
  }

  sections.push(
    input.round === 1
      ? `## MFU / MBU Roofline Ceiling (Round 1 Mandatory)\nBefore planning the initial implementation, compute the operator's theoretical FLOPs, minimum GM read+write Bytes, arithmetic intensity AI, Compute-bound vs Memory-bound regime, and the MFU / MBU Roofline theoretical lower bound \`t_floor_us\` from the target chip peak OPS and HBM peak bandwidth; state this ceiling (with MFU% / MBU% definitions) in your \`reason\` and \`designDocument\`.`
      : `## MFU / MBU Roofline Comparison (Mandatory)\nWhen analyzing the profiling / \`msprof\` results above, compare them against the MFU / MBU Roofline ceiling: report the achieved MFU% and MBU%, the remaining gap to \`t_floor_us\`, and use that headroom to decide \`dispatch_inner\`, \`trigger_outer_refactor\`, or \`converge\`.`,
  );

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
    `You are the Stage 2 Student (implementation engineer) working on branch \`${brief.branchId}\`. The Stage 2 Leader diagnoses bottlenecks, defines the architecture/design, and dispatches your TaskBrief. Your job is to implement the assigned changes inside the branch worktree, verify them, and report back directly to the Leader with structured evidence.`,
    `## Mandatory Reporting Protocol`,
    `- At the end of every turn you MUST return a single JSON object (no surrounding prose, optionally inside a \`\`\`json code fence) shaped as:`,
    `  {"status": "<completed | partial | blocked | failed>", "changeSummary": "<concise factual summary of changes and verification>", "leaderReport": "<concise direct report to Leader: what you did, what happened, blockers, and recommended next action; keep details out of this field>", "filesChanged": ["relative/path"], "designDecisions": ["..."], "verificationNotes": "<build/test/profile observations>", "openIssues": ["..."], "nextStep": "<recommended next action for Leader>"}`,
    `- \`leaderReport\` is delivered verbatim to the Leader as your direct report; full details belong in the structured artifact fields. The host persists the complete structured report (plus raw output and metadata) as a \`student_report\` artifact and posts it to the Student->Leader mailbox.`,
    `## Asking Instead of Guessing (resumable question)`,
    `- When a blocker genuinely needs a decision you are not allowed to make (spec ambiguity, contradictory constraint, missing credential/shape, an architectural choice the Leader owns), return \`"needsInput": true\` plus a \`question\` object instead of inventing an answer:`,
    `  {"status": "blocked", "needsInput": true, "question": {"question": "<one concrete ask, answerable in a sentence>", "target": "leader | human", "options": ["<optional suggestions>"], "context": "<why you are blocked>", "suggestedNextStep": "<what you would do if unanswered>"}}`,
    `- \`target: "leader"\` is answered by the Leader; \`target: "human"\` is an escalation that only a human can resolve. Leave \`target\` out (or use \`"leader"\`) unless a human is strictly required.`,
    `- If you find a frozen specification / test-manifest / output-shape mismatch, a platform or harness defect, or a missing toolchain that your code changes cannot fix, state it clearly and concisely in \`leaderReport\` and \`openIssues\` with concrete evidence so the Leader can escalate it to the Coordinator via report_coordinator. Do not fake success or endlessly retry a spec mismatch.`,
    `- The host parks your dispatch on that question: your worktree and session stay exactly as they are, and the same attempt resumes once the answer is delivered to you. Keep everything else you already produced in the same report (\`changeSummary\`, \`filesChanged\`, \`verificationNotes\`) — the partial report is persisted and is the only record of your work.`,
    `- Do NOT use a question as a status update or as a substitute for reporting: without \`needsInput\` (or \`status: "needs_input"\`) a \`question\` field is treated as advice, and the turn is settled normally.`,
    `- Report truthfully even on partial progress, build failure, or blockers; do not claim verification you did not perform.`,
    `Do NOT run web searches or browse external documentation; rely strictly on the local worktree files, Ascend C CANN headers, and the provided RAG snippets.`,
    `When scoped MCP tools are exposed, use them sparingly; the host remains the authoritative evaluator and runs the full build, accuracy/msSanitizer verify, and msprof benchmark after you return. MCP tools are best-effort: if unavailable or a tool call fails, continue with local files and report the failure explicitly in the final JSON report.`,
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
 * Mailbox identity of the dispatch a Student turn answers to (阶段2 v2 collaboration).
 * Rendered so the Student can quote the ids back and so replayed turns are traceable.
 */
export interface SubagentDispatchRef {
  dispatchId: string;
  attemptNo: number;
  messageId?: string;
  deliveryId?: string;
  stepId?: string;
}

/**
 * Render the durable answers a resumed Student turn must obey. Answers arrive only through
 * the mailbox claim, so they never appear in the legacy `pendingSteering` queue.
 */
function renderClaimedAnswers(
  inbound: readonly Stage2CollabClaimedMessage[],
): string | undefined {
  const answers = inbound.filter((entry) => entry.kind === 'reply');
  if (answers.length === 0) return undefined;
  return answers
    .map((entry) =>
      [
        `### Answer${
          entry.answer?.questionMessageId !== undefined
            ? ` to question \`${entry.answer.questionMessageId}\``
            : ''
        } (from \`${entry.fromRole}\`, message \`${entry.messageId}\`)`,
        entry.body,
        entry.answer?.decision !== undefined ? `- Decision: ${entry.answer.decision}` : '',
      ]
        .filter((line) => line.length > 0)
        .join('\n'),
    )
    .join('\n\n');
}

/** Persistent steering addressed to exactly this branch/dispatch (durable mailbox). */
function renderClaimedSteering(
  inbound: readonly Stage2CollabClaimedMessage[],
  claimed: readonly Stage2CollabClaimedSteering[],
): string | undefined {
  const lines = [
    ...inbound
      .filter((entry) => entry.kind === 'steering')
      .map(
        (entry) =>
          `- [\`${entry.messageId}\`] ${entry.body}` +
          (entry.steering?.gateId !== undefined ? ` (gate \`${entry.steering.gateId}\`)` : ''),
      ),
    ...claimed.map(
      (entry) =>
        `- [\`${entry.messageId}\`] ${entry.instruction}` +
        (entry.gateId !== undefined ? ` (gate \`${entry.gateId}\`)` : ''),
    ),
  ];
  return lines.length > 0 ? lines.join('\n') : undefined;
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
    dispatchRef?: SubagentDispatchRef;
    /**
     * Durable mailbox messages this turn claimed (Leader/human answers to an earlier
     * question, plus steering bundled into the claim). Rendered as their own sections so a
     * resumed attempt reads the answer verbatim instead of guessing.
     */
    claimedInbound?: readonly Stage2CollabClaimedMessage[];
    /** Persistent steering claimed explicitly for this branch/dispatch. */
    durableSteering?: readonly Stage2CollabClaimedSteering[];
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
  ];

  const dispatchRef = options.dispatchRef;
  const mailboxLines =
    dispatchRef === undefined
      ? []
      : [
          '',
          '## Mailbox Identity (durable dispatch)',
          `- Dispatch: \`${dispatchRef.dispatchId}\` (attempt ${dispatchRef.attemptNo})`,
          ...(dispatchRef.messageId ? [`- Dispatch Message: \`${dispatchRef.messageId}\``] : []),
          ...(dispatchRef.deliveryId ? [`- Delivery: \`${dispatchRef.deliveryId}\``] : []),
          ...(dispatchRef.stepId ? [`- Policy Step: \`${dispatchRef.stepId}\``] : []),
          `- The sections below are read back from that persisted dispatch message; report against them verbatim.`,
        ];

  if (brief.leaderMessage) {
    sections.push(
      `## Direct Dispatch from Leader\n${brief.leaderMessage}${mailboxLines.join('\n')}`,
    );
  }

  if (brief.designDocument) {
    sections.push(
      `## Leader Design Document\n${brief.designDocument}${brief.leaderArtifactPath ? `\n\n- Persisted Dispatch Artifact: ${brief.leaderArtifactPath}` : ''}`,
    );
  } else if (brief.leaderArtifactPath) {
    sections.push(`## Persisted Leader Dispatch Artifact\n${brief.leaderArtifactPath}`);
  }

  if (brief.architecturePlan) {
    sections.push(
      `## Architecture Plan\n- Tiling: ${brief.architecturePlan.tilingStrategy}\n- UB Layout & Reuse: ${brief.architecturePlan.ubLayoutAndReuse}\n- Pipeline: ${brief.architecturePlan.pipelineStages}\n- Sync: ${brief.architecturePlan.syncStrategy}\n- Compute: ${brief.architecturePlan.computeInstructions}`,
    );
  }

  const inbound = options.claimedInbound ?? [];
  const answersBlock = renderClaimedAnswers(inbound);
  if (answersBlock !== undefined) {
    sections.push(
      `## Direct Leader/Human Answers\nThese durable answers resolved your previous question and apply to this turn verbatim. Continue the SAME branch work; do not re-ask the answered question.\n${answersBlock}`,
    );
  }

  const steeringBlock = renderClaimedSteering(inbound, options.durableSteering ?? []);
  if (steeringBlock !== undefined) {
    sections.push(
      `## Persistent Steering (durable mailbox)\nHuman instructions that stay in force for this dispatch:\n${steeringBlock}`,
    );
  }

  if (options.hasInjectableMcp === false) {
    sections.push(
      `## MCP & Information Availability\nNo scoped MCP relay is available for this turn (harness unsupported or relay unavailable). Do not attempt MCP calls; work from the worktree, CANN headers, frozen contract, and provided RAG/context sections. The host will run authoritative build, double-golden accuracy, msSanitizer, and profiling after your turn and provide structured results plus rawLogRef in the next round.`,
    );
  } else {
    sections.push(
      `## MCP & Information Availability\nA scoped, branch-restricted MCP relay is exposed for this turn with: \`ascend_build\` (compile-only; returns structured diagnostics + absolute rawLogRef), \`ascend_verify\` (double-golden accuracy + msSanitizer; structured findings + rawLogRef), \`ascend_profile\` (benchmark + msprof bottleneck/roofline; structured metrics + absolute rawLogRef), and optionally \`ascend_rag_query\` (static specs, refactor cases, anti-patterns). The relay is invalidated after your turn; it is not a chat channel to the Leader. Tool outputs are structured and include absolute rawLogRef paths you can inspect from the worktree if needed. The host still runs the authoritative evaluation after you return.`,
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
      `## Deliverable\nEdit the Ascend C kernel source inside your branch worktree (${options.worktreePath ?? 'current working directory'}) while preserving the frozen contract, then return ONLY the structured JSON report described in the Reporting Protocol (concise \`leaderReport\` for Leader; full details in structured fields). The host will run the authoritative A5 remote build, double-golden accuracy, msSanitizer and device timing immediately after your turn. Skip local CANN/MCP probing and additional simulation scripts. Never modify \`frozen/\` or \`python/verify_double_golden.py\` and never hardcode test shapes.`,
    );
  } else {
    sections.push(
      `## Deliverable\nEdit the Ascend C kernel files cleanly inside your branch worktree (${options.worktreePath ?? 'current working directory'}), optionally run ONE fast \`ascend_build({ clean: false })\` compile-only sanity check via MCP (never pass \`clean: true\`, do NOT run web searches, and do NOT burn multiple slow MCP rounds—the host automatically runs authoritative \`build -> verifyAccuracyAndMemory -> benchmarkAndProfile\` immediately after your turn returns), and return ONLY the structured JSON report described in the Reporting Protocol (concise \`leaderReport\` for Leader; full details in structured fields). Never modify \`frozen/\` or \`python/verify_double_golden.py\` and never hardcode test shapes.`,
    );
  }

  return sections.join('\n\n');
}
