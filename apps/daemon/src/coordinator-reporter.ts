import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  CoordinatorBriefingSchema,
  type CoordinatorBriefing,
  type CoordinatorBriefingKind,
  type ProfilingBottleneckSummary,
  type RejectionDiagnostic,
  type Stage2DomainEvent,
  type TaskCheckpoint,
  type TaskLifecycleState,
  type TaskMeta,
  type WorkflowEventEnvelope,
} from '@multiops/contracts';
import { DRAFT_FILENAME, Stage1DesignDraftSchema, type Stage1DesignDraft } from '@multiops/stage1-design';
import type { AgentHarnessInstance, AgentHarnessRegistry } from '@multiops/stage2-spi';
import {
  VERIFICATION_REPORT_FILENAME,
  VerificationReportSchema,
  type VerificationReport,
} from '@multiops/stage3-verify';
import type { WorkflowEventHub } from '@multiops/workflow-engine';
import { readJsonFile, type TaskWorkspaceManager } from '@multiops/workspace-manager';
import { z } from 'zod';

/**
 * Structured output schema enforced when invoking the read-only Coordinator Agent harness.
 */
export const CoordinatorBriefingDraftSchema = z.object({
  headline: z.string().min(1),
  summaryMarkdown: z.string().min(1),
  highlights: z.array(z.string()).default([]),
  risksOrBlockers: z.array(z.string()).default([]),
  recommendedActions: z.array(z.string()).default([]),
});

export type CoordinatorBriefingDraft = z.infer<typeof CoordinatorBriefingDraftSchema>;

export interface GenerateBriefingOptions {
  kind?: CoordinatorBriefingKind;
  triggerState?: TaskLifecycleState;
  userQuestion?: string;
  triggerReason?: string;
  extraContext?: Record<string, unknown>;
  skipHarness?: boolean;
  timeoutMs?: number;
}

export interface CoordinatorReporterOptions {
  workspaceManager: TaskWorkspaceManager;
  harnessRegistry?: AgentHarnessRegistry;
  eventHub?: WorkflowEventHub;
  onBriefingGenerated?: (briefing: CoordinatorBriefing, envelope: WorkflowEventEnvelope) => void;
  harnessTimeoutMs?: number;
}

interface BudgetStopSummarySnapshot {
  summary?: string;
  bestCandidateRef?: string;
  bestCandidate?: TaskCheckpoint['bestCandidate'];
  latestRejection?: RejectionDiagnostic;
}

interface Stage2TelemetrySnapshot {
  branchesCreated: string[];
  promotedCount: number;
  revertedCount: number;
  outerLoopEvents: Array<Extract<Stage2DomainEvent, { kind: 'outer_loop.triggered' }>>;
  coordinatorFeedbackEvents: Array<Extract<Stage2DomainEvent, { kind: 'coordinator.feedback' }>>;
  latestCoordinatorFeedback?: Extract<Stage2DomainEvent, { kind: 'coordinator.feedback' }>;
  latestProfiling?: ProfilingBottleneckSummary;
  latestStage3Rejection?: RejectionDiagnostic;
  latestStage3ReportPath?: string;
  latestGatePassed?: boolean;
  latestBudgetSnapshot?: Record<string, unknown>;
}

interface CoordinatorContextSnapshot {
  taskMeta: TaskMeta;
  checkpoint: TaskCheckpoint;
  events: WorkflowEventEnvelope[];
  stage1Draft?: Stage1DesignDraft;
  deliveryReport?: VerificationReport;
  budgetStopSummary?: BudgetStopSummarySnapshot;
  telemetry: Stage2TelemetrySnapshot;
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === 'object' && err !== null && 'code' in err;
}

async function readOptionalJson<T>(
  filePath: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
): Promise<T | undefined> {
  try {
    return await readJsonFile(filePath, schema);
  } catch (err) {
    if (isErrnoException(err) && err.code === 'ENOENT') {
      return undefined;
    }
    return undefined;
  }
}

async function readOptionalRawJson<T>(filePath: string): Promise<T | undefined> {
  try {
    return await readJsonFile<T>(filePath);
  } catch (err) {
    if (isErrnoException(err) && err.code === 'ENOENT') {
      return undefined;
    }
    return undefined;
  }
}

function extractStage2Telemetry(
  events: readonly WorkflowEventEnvelope[],
  checkpoint: TaskCheckpoint,
): Stage2TelemetrySnapshot {
  const branchesCreated: string[] = [];
  let promotedCount = 0;
  let revertedCount = 0;
  const outerLoopEvents: Array<Extract<Stage2DomainEvent, { kind: 'outer_loop.triggered' }>> = [];
  const coordinatorFeedbackEvents: Array<
    Extract<Stage2DomainEvent, { kind: 'coordinator.feedback' }>
  > = [];
  let latestCoordinatorFeedback:
    | Extract<Stage2DomainEvent, { kind: 'coordinator.feedback' }>
    | undefined;
  let latestProfiling: ProfilingBottleneckSummary | undefined;
  let latestStage3Rejection: RejectionDiagnostic | undefined = checkpoint.latestRejection;
  let latestStage3ReportPath: string | undefined;
  let latestGatePassed: boolean | undefined;
  let latestBudgetSnapshot: Record<string, unknown> | undefined;

  for (const ev of events) {
    if (ev.type === 'stage2.domain' && ev.payload && typeof ev.payload === 'object') {
      const domain = ev.payload as Partial<Stage2DomainEvent>;
      if (domain.kind === 'branch.created' && typeof domain.branchId === 'string') {
        if (!branchesCreated.includes(domain.branchId)) {
          branchesCreated.push(domain.branchId);
        }
      } else if (domain.kind === 'candidate.committed') {
        promotedCount += 1;
      } else if (domain.kind === 'branch.rolled_back') {
        revertedCount += 1;
      } else if (domain.kind === 'outer_loop.triggered') {
        outerLoopEvents.push(
          ev.payload as Extract<Stage2DomainEvent, { kind: 'outer_loop.triggered' }>,
        );
      } else if (domain.kind === 'profiling.collected' && domain.summary) {
        latestProfiling = domain.summary;
      } else if (domain.kind === 'coordinator.feedback') {
        const feedback = ev.payload as Extract<
          Stage2DomainEvent,
          { kind: 'coordinator.feedback' }
        >;
        coordinatorFeedbackEvents.push(feedback);
        latestCoordinatorFeedback = feedback;
      }
    } else if (ev.type === 'stage3.gate_result' && ev.payload && typeof ev.payload === 'object') {
      const p = ev.payload as {
        passed?: boolean;
        reportPath?: string;
        rejectionDiagnostic?: RejectionDiagnostic;
      };
      if (typeof p.passed === 'boolean') {
        latestGatePassed = p.passed;
      }
      if (typeof p.reportPath === 'string') {
        latestStage3ReportPath = p.reportPath;
      }
      if (p.rejectionDiagnostic) {
        latestStage3Rejection = p.rejectionDiagnostic;
      }
    } else if (ev.type === 'budget.updated' && ev.payload && typeof ev.payload === 'object') {
      latestBudgetSnapshot = ev.payload as Record<string, unknown>;
    }
  }

  return {
    branchesCreated,
    promotedCount,
    revertedCount,
    outerLoopEvents,
    coordinatorFeedbackEvents,
    latestCoordinatorFeedback,
    latestProfiling,
    latestStage3Rejection,
    latestStage3ReportPath,
    latestGatePassed,
    latestBudgetSnapshot,
  };
}

function formatNum(value: number | undefined, decimals = 2): string {
  if (value === undefined || !Number.isFinite(value)) {
    return 'N/A';
  }
  return value.toFixed(decimals);
}

function tryParseDraftJson(rawText: string): CoordinatorBriefingDraft | undefined {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return undefined;
  }

  const candidates: string[] = [trimmed];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced?.[1]) {
    candidates.push(fenced[1].trim());
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    try {
      const parsedJson = JSON.parse(candidate) as unknown;
      const validated = CoordinatorBriefingDraftSchema.safeParse(parsedJson);
      if (validated.success) {
        return validated.data;
      }
    } catch {
      // Try next candidate
    }
  }
  return undefined;
}

function summarizeRecentEvents(events: readonly WorkflowEventEnvelope[], limit = 15): string {
  const slice = events.slice(-limit);
  if (slice.length === 0) {
    return '(暂无事件)';
  }
  return slice
    .map((ev) => {
      let detail = '';
      if (ev.payload && typeof ev.payload === 'object') {
        const p = ev.payload as Record<string, unknown>;
        if (ev.type === 'state.transitioned') {
          detail = `${String(p['from'] ?? '')} -> ${String(p['to'] ?? '')}${p['reason'] ? ` (${String(p['reason'])})` : ''}`;
        } else if (ev.type === 'stage2.domain') {
          detail = String(p['kind'] ?? '');
        } else if (ev.type === 'stage3.gate_result') {
          detail = `passed=${String(p['passed'])} attempt=${String(p['attempt'] ?? '')}`;
        } else if (ev.type === 'spec.frozen') {
          detail = `sha256=${String(p['manifestSha256'] ?? '').slice(0, 12)}`;
        } else if (ev.type === 'error.recorded') {
          detail = String(p['message'] ?? '');
        }
      }
      return `- #${ev.seq} [${ev.type}]${detail ? ` ${detail}` : ''}`;
    })
    .join('\n');
}

function buildCoordinatorPrompts(
  snapshot: CoordinatorContextSnapshot,
  kind: CoordinatorBriefingKind,
  triggerState: TaskLifecycleState,
  opts: GenerateBriefingOptions,
): { staticBriefMarkdown: string; perTurnPrompt: string } {
  const { taskMeta, checkpoint, stage1Draft, deliveryReport, budgetStopSummary, telemetry } =
    snapshot;

  const staticBriefMarkdown = [
    '# MultiOps Coordinator Agent (Read-Only Supervisor)',
    '',
    `- Task ID: ${taskMeta.taskId}`,
    `- Operator: ${taskMeta.operatorName}`,
    '- Role: Cross-stage Coordinator Agent responsible for milestone reporting, anomaly diagnostics, and engineering Q&A.',
    '- Permission Constraint: STRICTLY read-only. Never modify workspace files or execute builds.',
    '- Output Requirement: Respond strictly with JSON matching `{ headline, summaryMarkdown, highlights, risksOrBlockers, recommendedActions }` in concise engineering Chinese.',
  ].join('\n');

  const budgetLimit = taskMeta.config.budgetLimit;
  const budgetUsage = checkpoint.budgetUsage;
  const latestBest = deliveryReport
    ? {
        candidateRef: deliveryReport.candidateRef,
        medianLatencyUs: deliveryReport.streamTiming.medianLatencyUs,
        speedup: deliveryReport.roofline.speedup,
        gainOpt: deliveryReport.roofline.gainOpt,
        etaHw: deliveryReport.roofline.etaHw,
        bottleneck: deliveryReport.profiling.primaryBottleneck,
      }
    : checkpoint.bestCandidate
      ? {
          candidateRef: checkpoint.bestCandidate.candidateRef,
          medianLatencyUs: checkpoint.bestCandidate.metrics.medianLatencyUs,
          speedup: checkpoint.bestCandidate.metrics.speedupVsBase,
          gainOpt: checkpoint.bestCandidate.metrics.gainVsFirst,
          etaHw: checkpoint.bestCandidate.metrics.etaHw,
          bottleneck: telemetry.latestProfiling?.primaryBottleneck,
        }
      : undefined;

  const sections: string[] = [
    `## Briefing Request`,
    `- **taskId**: \`${taskMeta.taskId}\``,
    `- **operatorName**: \`${taskMeta.operatorName}\``,
    `- **kind**: \`${kind}\``,
    `- **triggerState**: \`${triggerState}\``,
    `- **triggerReason**: \`${opts.triggerReason ?? 'manual_request'}\``,
    ...(opts.userQuestion ? [`- **userQuestion**: ${opts.userQuestion}`] : []),
    '',
    `## Task Meta & Budget`,
    `- Requirement: ${taskMeta.requirementPrompt}`,
    `- Strategy: ${taskMeta.config.stage2StrategyId} (enableRag=${taskMeta.config.enableRag}, enableOuterLoop=${taskMeta.config.enableOuterLoop})`,
    `- Budget Usage: evals=${budgetUsage.evalsUsed}/${budgetLimit.maxEvals}, branches=${budgetUsage.branchesCreated}/${budgetLimit.maxBranchesK}, wallClockMs=${Math.round(budgetUsage.wallClockElapsedMs)}/${budgetLimit.maxWallClockMs}`,
    `- Checkpoint: state=${checkpoint.state}, stageRevision=${checkpoint.stageRevision}, reworkAttempt=${checkpoint.reworkAttempt}, lastSeq=${checkpoint.lastSeq}`,
    ...(checkpoint.frozenManifestSha256
      ? [`- Frozen SHA-256: \`${checkpoint.frozenManifestSha256}\``]
      : []),
  ];

  if (stage1Draft) {
    sections.push(
      '',
      '## Stage 1 Specification Draft',
      `- Category: ${stage1Draft.specContract.operatorCategory} (${stage1Draft.specContract.theoreticalCost.dominantUnit})`,
      `- Test Cases (${stage1Draft.testCases.cases.length}): ${stage1Draft.testCases.cases.map((c) => `${c.caseId}[${c.category}]`).join(', ')}`,
    );
  }

  sections.push(
    '',
    '## Stage 2 Telemetry & Metrics',
    `- Branches Created: ${telemetry.branchesCreated.join(', ') || 'none'}`,
    `- Promoted Candidates: ${telemetry.promotedCount}, Reverted Attempts: ${telemetry.revertedCount}`,
    `- Outer-Loop Triggers: ${telemetry.outerLoopEvents.length}`,
  );

  if (latestBest) {
    sections.push(
      `- Best Candidate: ${latestBest.candidateRef} | medianLatencyUs=${formatNum(latestBest.medianLatencyUs)} | speedup=${formatNum(latestBest.speedup)} | gainOpt=${formatNum(latestBest.gainOpt)} | etaHw=${formatNum(latestBest.etaHw, 4)} | primaryBottleneck=${latestBest.bottleneck ?? 'unknown'}`,
    );
  }

  if (telemetry.latestStage3Rejection) {
    sections.push(
      '',
      '## Latest Stage 3 Rejection',
      `- Attempt: ${telemetry.latestStage3Rejection.attempt}`,
      `- Failed Gates: ${telemetry.latestStage3Rejection.failedGates.join(', ')}`,
      ...(telemetry.latestStage3Rejection.semanticAuditFindings?.violations.map(
        (v) => `- Violation [${v.rule}] in ${v.file}: ${v.explanation}`,
      ) ?? []),
    );
  }

  if (telemetry.latestCoordinatorFeedback) {
    const feedback = telemetry.latestCoordinatorFeedback;
    sections.push(
      '',
      '## Direct Stage 2 -> Coordinator Feedback',
      `- Feedback ID: \`${feedback.feedbackId}\` (total feedback events: ${telemetry.coordinatorFeedbackEvents.length})`,
      `- From Role: \`${feedback.fromRole}\``,
      `- Category: \`${feedback.category}\``,
      `- Blocking: ${String(feedback.blocking)}`,
      ...(feedback.branchId ? [`- Branch: \`${feedback.branchId}\``] : []),
      `- Summary: ${feedback.summary}`,
      ...(feedback.details ? [`- Details: ${feedback.details}`] : []),
      ...(feedback.suggestedActions.length > 0
        ? [`- Suggested Actions: ${feedback.suggestedActions.join(' | ')}`]
        : []),
    );
  }

  if (deliveryReport) {
    sections.push(
      '',
      '## Final Stage 3 Delivery Report',
      `- Attempt: ${deliveryReport.attempt}, Candidate: ${deliveryReport.candidateRef}`,
      `- CleanBuild: ${deliveryReport.cleanBuild.passed}, Accuracy: ${deliveryReport.accuracy.passed}, Sanitizer: ${deliveryReport.sanitizer.passed}, SemanticAudit: ${deliveryReport.semanticAudit.verdict}`,
      `- Median Latency: ${formatNum(deliveryReport.streamTiming.medianLatencyUs)} us, Speedup: ${formatNum(deliveryReport.roofline.speedup)}x, Gain_opt: ${formatNum(deliveryReport.roofline.gainOpt)}x, η_hw: ${formatNum(deliveryReport.roofline.etaHw, 4)}`,
      `- Delivered Files (${deliveryReport.deliveredFiles.length}): ${deliveryReport.deliveredFiles.join(', ')}`,
    );
  } else if (budgetStopSummary) {
    sections.push(
      '',
      '## Budget Stop Summary',
      `- Summary: ${budgetStopSummary.summary ?? 'Budget exhausted'}`,
      ...(budgetStopSummary.bestCandidateRef
        ? [`- Best Effort Ref: ${budgetStopSummary.bestCandidateRef}`]
        : []),
    );
  }

  if (opts.extraContext) {
    sections.push('', '## Extra Trigger Context', JSON.stringify(opts.extraContext));
  }

  sections.push('', '## Recent Workflow Events', summarizeRecentEvents(snapshot.events));

  return {
    staticBriefMarkdown,
    perTurnPrompt: sections.join('\n'),
  };
}

function buildDeterministicFallbackDraft(
  snapshot: CoordinatorContextSnapshot,
  kind: CoordinatorBriefingKind,
  triggerState: TaskLifecycleState,
  opts: GenerateBriefingOptions,
): CoordinatorBriefingDraft {
  const { taskMeta, checkpoint, stage1Draft, deliveryReport, budgetStopSummary, telemetry } =
    snapshot;
  const op = taskMeta.operatorName;
  const budgetLimit = taskMeta.config.budgetLimit;
  const budgetUsage = checkpoint.budgetUsage;
  const budgetSummary = `评测 ${budgetUsage.evalsUsed}/${budgetLimit.maxEvals} 次 · 分支 ${budgetUsage.branchesCreated}/${budgetLimit.maxBranchesK} 个`;

  const bestLatency =
    deliveryReport?.streamTiming.medianLatencyUs ??
    checkpoint.bestCandidate?.metrics.medianLatencyUs;
  const bestSpeedup =
    deliveryReport?.roofline.speedup ?? checkpoint.bestCandidate?.metrics.speedupVsBase;
  const bestEtaHw = deliveryReport?.roofline.etaHw ?? checkpoint.bestCandidate?.metrics.etaHw;
  const bottleneck =
    deliveryReport?.profiling.primaryBottleneck ?? telemetry.latestProfiling?.primaryBottleneck;

  if (opts.triggerReason === 'stage2.coordinator_feedback') {
    const rawContext = opts.extraContext ?? {};
    const nested =
      rawContext['coordinatorFeedback'] &&
      typeof rawContext['coordinatorFeedback'] === 'object'
        ? (rawContext['coordinatorFeedback'] as Record<string, unknown>)
        : rawContext;
    const latest = telemetry.latestCoordinatorFeedback;
    const fromRole = String(nested['fromRole'] ?? latest?.fromRole ?? 'stage2_runtime');
    const category = String(nested['category'] ?? latest?.category ?? 'other');
    const summaryText = String(nested['summary'] ?? latest?.summary ?? 'Stage 2 阻塞反馈');
    const details =
      typeof nested['details'] === 'string' && nested['details'].trim().length > 0
        ? nested['details'].trim()
        : latest?.details;
    const branchId =
      typeof nested['branchId'] === 'string'
        ? nested['branchId']
        : latest?.branchId;
    const blocking =
      typeof nested['blocking'] === 'boolean' ? nested['blocking'] : (latest?.blocking ?? true);
    const suggestedActions = Array.isArray(nested['suggestedActions'])
      ? nested['suggestedActions'].filter((v): v is string => typeof v === 'string')
      : (latest?.suggestedActions ?? []);
    const actions =
      suggestedActions.length > 0
        ? suggestedActions
        : [
            '检查 Stage 2 反馈详情；若涉及规格/测试清单问题，重新打开 Stage 1 修订后重新冻结',
            '修复环境/工具链问题后可执行 task.recover 恢复 Stage 2',
          ];
    const categoryLabelMap: Record<string, string> = {
      spec_contract: '规格契约',
      test_manifest: '测试清单/输出形状',
      toolchain: '工具链',
      environment: '环境/设备',
      harness: 'Harness/会话',
      verification: '验证/基准',
      strategy_blocked: '策略阻塞',
      other: '其他',
    };
    const categoryLabel = categoryLabelMap[category] ?? category;
    return {
      headline: `[Stage 2 反馈] ${op} ${categoryLabel}：${summaryText.slice(0, 48)}`,
      summaryMarkdown: [
        `Stage 2 执行方（\`${fromRole}\`）直接向总控上报了阻塞/反馈，当前状态 \`${triggerState}\`。`,
        '',
        `- **反馈摘要**：${summaryText}`,
        `- **反馈类别**：\`${category}\`（${categoryLabel}）`,
        `- **阻塞状态**：${blocking ? '阻塞，Stage 2 已挂起等待处理' : '非阻塞提示'}`,
        ...(branchId ? [`- **来源分支**：\`${branchId}\``] : []),
        ...(details ? [`- **详情**：${details}`] : []),
        `- **建议动作**：${actions.join('；')}`,
        `- **资源消耗**：${budgetSummary}`,
      ].join('\n'),
      highlights: [
        `Stage 2 ${fromRole} 反馈（${categoryLabel}）：${summaryText}`,
        `任务状态 ${triggerState}，${budgetSummary}`,
      ],
      risksOrBlockers: [summaryText, ...(details ? [details] : [])],
      recommendedActions: actions,
    };
  }

  if (kind === 'user_qa_reply' || opts.userQuestion) {
    const q = opts.userQuestion ?? '当前任务状态与性能总结';
    const perfLine =
      bestLatency !== undefined
        ? `当前最优延迟 **${formatNum(bestLatency)} μs**，相对基线加速比 **${formatNum(bestSpeedup)}x**，Roofline 硬件利用率 $\\eta_{hw}$ 为 **${formatNum(bestEtaHw, 4)}**。`
        : '目前尚未产生通过评测的候选内核，尚无稳定性能基准。';
    const bottleneckLine = bottleneck
      ? `最近识别的主要瓶颈为 \`${bottleneck}\`${telemetry.outerLoopEvents.length > 0 ? `，已触发 ${telemetry.outerLoopEvents.length} 次 Outer-Loop 架构分支重构` : ''}。`
      : '暂未采集到细粒度 Profiling 瓶颈画像。';

    const risks: string[] = [];
    if (telemetry.latestStage3Rejection) {
      risks.push(
        `最近 Stage 3 门禁曾打回（${telemetry.latestStage3Rejection.failedGates.join(', ')}）`,
      );
    }
    if (triggerState === 'S4_INTERRUPTED') {
      risks.push('任务当前处于中断挂起状态，需先执行恢复');
    }

    return {
      headline: `${op} 总控问答：${q.slice(0, 36)}`,
      summaryMarkdown: [
        `针对问题「**${q}**」，结合算子 **${op}**（\`${taskMeta.taskId}\`，当前状态 \`${triggerState}\`）真实遥测汇报如下：`,
        '',
        `- **性能表现**：${perfLine}`,
        `- **瓶颈诊断**：${bottleneckLine}`,
        `- **资源消耗**：${budgetSummary}；累计晋升候选 ${telemetry.promotedCount} 次、回退 ${telemetry.revertedCount} 次。`,
        ...(deliveryReport
          ? [
              `- **交付门禁**：Clean Build / 双黄金精度 / msSanitizer / 语义审计全部通过，已输出 ${deliveryReport.deliveredFiles.length} 个交付产物。`,
            ]
          : []),
      ].join('\n'),
      highlights: [
        ...(bestSpeedup !== undefined
          ? [`当前最优加速比 ${formatNum(bestSpeedup)}x（延迟 ${formatNum(bestLatency)} μs，η_hw=${formatNum(bestEtaHw, 4)}）`]
          : [`任务处于 ${triggerState}，${budgetSummary}`]),
        ...(telemetry.branchesCreated.length > 0
          ? [`演进分支：${telemetry.branchesCreated.join(' -> ')}`]
          : []),
      ],
      risksOrBlockers: risks,
      recommendedActions:
        triggerState === 'S7_DELIVERED'
          ? ['可直接导出交付产物并在目标 Ascend NPU 环境集成验证']
          : triggerState === 'S1_SPEC_DESIGNING'
            ? ['请审核 Stage 1 规格草案并执行冻结以启动 Stage 2 演进']
            : ['持续观察 Stage 2/3 演进日志，必要时可通过 Steering 注入架构约束'],
    };
  }

  if (opts.triggerReason === 'stage1.draft_ready' || opts.triggerReason === 'stage1.draft_revised') {
    const cases = stage1Draft?.testCases.cases ?? [];
    const categories = Array.from(new Set(cases.map((c) => c.category)));
    const isRevised = opts.triggerReason === 'stage1.draft_revised';
    return {
      headline: `${op} Stage 1 规格草案${isRevised ? '已修订' : '已就绪'}，等待人工审核冻结`,
      summaryMarkdown: [
        `已完成算子 **${op}** 的 Stage 1 数学规格、双黄金参考脚本（FP64 Golden + 同精度 Baseline）与测试用例生成。`,
        '',
        `- **覆盖用例**：共 ${cases.length} 组用例（类别：${categories.join(' / ') || 'standard'}），包含非整除尾块校验。`,
        `- **静态特征**：${stage1Draft ? `${stage1Draft.specContract.operatorCategory} 类算子，主导计算单元 ${stage1Draft.specContract.theoreticalCost.dominantUnit}` : '已完成基础张量契约构建'}。`,
        '- **下一步**：请确认精度阈值与测试边界，点击冻结（Freeze）后将生成只读 SHA-256 契约并进入 Stage 2。',
      ].join('\n'),
      highlights: [
        `已生成 ${cases.length} 组双黄金测试用例（覆盖 ${categories.join(' / ') || 'normal'}）`,
        '已配备 FP64 Golden 与同精度 Baseline 双参考实现',
      ],
      risksOrBlockers: [],
      recommendedActions: [
        '审核 Stage 1 规格草案与输入输出 Shape',
        '确认无误后执行规格冻结（task.stage1.freeze）进入 S2_SPEC_FROZEN',
      ],
    };
  }

  if (triggerState === 'S2_SPEC_FROZEN' || opts.triggerReason === 'S2_SPEC_FROZEN') {
    const sha =
      (typeof opts.extraContext?.['manifestSha256'] === 'string'
        ? opts.extraContext['manifestSha256']
        : undefined) ?? checkpoint.frozenManifestSha256;
    return {
      headline: `${op} 规格契约已完成 SHA-256 锁定，准备进入 Stage 2`,
      summaryMarkdown: [
        `Stage 1 规格与测试集已冻结为只读契约，状态机已推进至 \`S2_SPEC_FROZEN\`。`,
        '',
        `- **Manifest SHA-256**：\`${sha ?? 'verified'}\``,
        `- **演进配置**：策略 \`${taskMeta.config.stage2StrategyId}\`，${budgetSummary}。`,
      ].join('\n'),
      highlights: [
        `SHA-256 契约哈希锁定：${sha ? sha.slice(0, 16) + '...' : '已锁定'}`,
        'Stage 1/2/3 只读隔离边界已建立，可启动异步演进',
      ],
      risksOrBlockers: [],
      recommendedActions: ['启动 Stage 2 -> Stage 3 自动化算子演进与验证（task.run）'],
    };
  }

  if (opts.triggerReason === 'outer_loop.triggered') {
    const fromBranch = String(opts.extraContext?.['fromBranchId'] ?? 'arch-0');
    const toBranch = String(opts.extraContext?.['toBranchId'] ?? 'arch-1');
    const stagnationRounds = Number(opts.extraContext?.['stagnationRounds'] ?? 0);
    const primaryBottleneck = String(
      opts.extraContext?.['primaryBottleneck'] ?? bottleneck ?? 'memory_gm_ub',
    );
    const reason = String(opts.extraContext?.['reason'] ?? '局部微调收益停滞');

    return {
      headline: `${op} 触发 Outer-Loop 架构重构：${fromBranch} -> ${toBranch}`,
      summaryMarkdown: [
        `内循环在分支 \`${fromBranch}\` 连续 **${stagnationRounds}** 轮未取得有效增益，总控已记录架构分支切换。`,
        '',
        `- **主瓶颈定位**：\`${primaryBottleneck}\``,
        `- **触发原因**：${reason}`,
        `- **分支动作**：已从 \`${fromBranch}\` 分叉创建新架构分支 \`${toBranch}\` 开展 UB 对齐/双缓冲结构级重构。`,
      ].join('\n'),
      highlights: [
        `瓶颈定位为 ${primaryBottleneck}，已切换至架构分支 ${toBranch}`,
        `当前资源消耗：${budgetSummary}`,
      ],
      risksOrBlockers: [`原分支 ${fromBranch} 在局部调优窗口内出现收益停滞`],
      recommendedActions: [`关注新分支 ${toBranch} 的首个候选内核编译、精度与 Profiling 指标`],
    };
  }

  if (triggerState === 'S5_REJECTED_REWORK') {
    const rejection = telemetry.latestStage3Rejection;
    const gates = rejection?.failedGates.join('、') || 'Stage 3 门禁校验';
    const violations = rejection?.semanticAuditFindings?.violations ?? [];
    const reasonText =
      violations.length > 0
        ? violations.map((v) => `${v.rule}: ${v.explanation}`).join('；')
        : rejection?.deterministicFindings?.buildErrorSummary ??
          `第 ${rejection?.attempt ?? checkpoint.reworkAttempt + 1} 次干净验证未通过门禁（${gates}）`;

    return {
      headline: `[异常告警] ${op} Stage 3 验证打回返工（${gates}）`,
      summaryMarkdown: [
        `候选内核在 Stage 3 干净构建与隔离审计阶段被拒，状态已转入 \`S5_REJECTED_REWORK\` 并携带结构化诊断返工。`,
        '',
        `- **未通过门禁**：${gates}`,
        `- **打回详情**：${reasonText}`,
        `- **返工策略**：回退至 Stage 2 Leader/Subagent 修复违规或精度漂移项后重新提交干净验证（剩余预算 ${Math.max(0, budgetLimit.maxEvals - budgetUsage.evalsUsed)} 次）。`,
      ].join('\n'),
      highlights: [`已捕获结构化拒绝诊断并注入 Stage 2 返工上下文`],
      risksOrBlockers: [`Stage 3 门禁未通过：${gates}`, reasonText],
      recommendedActions: [
        '核查语义审计违规项与非整除尾块精度实现',
        '保留剩余预算自动触发返工修复并重新提交 Stage 3',
      ],
    };
  }

  if (triggerState === 'S4_INTERRUPTED') {
    const reason =
      typeof opts.extraContext?.['reason'] === 'string'
        ? opts.extraContext['reason']
        : '收到人工中断或守护进程停止信号';
    return {
      headline: `[中断告警] ${op} 任务已安全挂起于检查点 #${checkpoint.lastSeq}`,
      summaryMarkdown: [
        `任务运行过程中触发中断并保存至 \`S4_INTERRUPTED\`，所有进程级 Outbox 与资源租约已安全收敛。`,
        '',
        `- **中断原因**：${reason}`,
        `- **检查点进度**：${budgetSummary}，已记录事件序号 \`#${checkpoint.lastSeq}\`。`,
        '- **恢复建议**：可通过 `task.recover` 清理未完成 Outbox 并从上一安全状态无损断点续跑。',
      ].join('\n'),
      highlights: [`检查点状态已持久化（lastSeq=${checkpoint.lastSeq}）`],
      risksOrBlockers: [`任务中断：${reason}`],
      recommendedActions: ['确认环境与 NPU 设备就绪后，调用 task.recover（autoResume=true）恢复执行'],
    };
  }

  if (triggerState === 'S7_DELIVERED') {
    const files = deliveryReport?.deliveredFiles ?? [];
    return {
      headline: `${op} 已通过 Stage 3 全门禁验证并完成最终交付`,
      summaryMarkdown: [
        `算子 **${op}** 已完成 Stage 1-3 全流程闭环并推进至终态 \`S7_DELIVERED\`。`,
        '',
        `- **最终性能**：中位延迟 **${formatNum(bestLatency)} μs**，加速比 **${formatNum(bestSpeedup)}x**，Roofline 利用率 $\\eta_{hw}$ = **${formatNum(bestEtaHw, 4)}**。`,
        `- **质量门禁**：Clean Build、双黄金精度、msSanitizer 零错误与隔离语义审计均通过（返工次数 ${checkpoint.reworkAttempt}）。`,
        `- **预算消耗**：${budgetSummary}。`,
        `- **交付产物（${files.length} 个）**：${files.slice(0, 8).join('、') || 'verification_report.json'}`,
      ].join('\n'),
      highlights: [
        `最终加速比 ${formatNum(bestSpeedup)}x，中位延迟 ${formatNum(bestLatency)} μs，η_hw=${formatNum(bestEtaHw, 4)}`,
        `通过全量 Stage 3 门禁与语义审计，生成 ${files.length} 个交付文件`,
      ],
      risksOrBlockers: [],
      recommendedActions: ['使用 task.delivery.export 导出最终 Ascend C 算子工程与验证报告'],
    };
  }

  if (triggerState === 'S8_BUDGET_STOP') {
    const stopReason =
      budgetStopSummary?.summary ??
      (typeof opts.extraContext?.['reason'] === 'string'
        ? opts.extraContext['reason']
        : '达到硬预算上限 B，任务优雅收敛并归档最佳候选');
    return {
      headline: `${op} 达到预算上限并归档当前最佳成果（S8_BUDGET_STOP）`,
      summaryMarkdown: [
        `任务因触及硬预算上限而停止继续迭代，已保存最佳历史候选及总结报告至交付目录。`,
        '',
        `- **停止原因**：${stopReason}`,
        `- **最佳指标**：延迟 ${formatNum(bestLatency)} μs，加速比 ${formatNum(bestSpeedup)}x，η_hw=${formatNum(bestEtaHw, 4)}。`,
        `- **预算消耗**：${budgetSummary}。`,
      ].join('\n'),
      highlights: [`已完成 Best-Effort 成果归档（${budgetSummary}）`],
      risksOrBlockers: ['预算配额已耗尽，未能继续执行后续优化轮次'],
      recommendedActions: ['审阅 budget_stop_summary.json，如需进一步调优可放宽预算后新建任务'],
    };
  }

  return {
    headline: `${op} 阶段状态汇总（${triggerState}）`,
    summaryMarkdown: [
      `任务 \`${taskMeta.taskId}\`（算子 **${op}**）当前处于 \`${triggerState}\` 阶段。`,
      '',
      `- **预算进度**：${budgetSummary}`,
      ...(bestLatency !== undefined
        ? [
            `- **当前最优**：延迟 ${formatNum(bestLatency)} μs，加速比 ${formatNum(bestSpeedup)}x，η_hw=${formatNum(bestEtaHw, 4)}`,
          ]
        : ['- **当前最优**：尚无已通过评测的候选版本']),
    ].join('\n'),
    highlights: [
      `状态 ${triggerState}，${budgetSummary}`,
      ...(telemetry.branchesCreated.length > 0
        ? [`已探索分支：${telemetry.branchesCreated.join(', ')}`]
        : []),
    ],
    risksOrBlockers: [],
    recommendedActions: ['按当前生命周期状态推进下一步工作流操作'],
  };
}

/**
 * Cross-stage Coordinator Agent reporter & Q&A engine.
 * Invokes the configured `coordinator` harness strictly in `permissionMode: 'read_only'`
 * and gracefully falls back to deterministic telemetry synthesis whenever no harness is bound
 * or execution fails. Every briefing is atomically persisted to `events.jsonl` and broadcast.
 */
export class CoordinatorReporter {
  private readonly workspaceManager: TaskWorkspaceManager;
  private readonly harnessRegistry?: AgentHarnessRegistry;
  private readonly eventHub?: WorkflowEventHub;
  private readonly onBriefingGenerated?: (
    briefing: CoordinatorBriefing,
    envelope: WorkflowEventEnvelope,
  ) => void;
  private readonly harnessTimeoutMs?: number;

  constructor(options: CoordinatorReporterOptions) {
    this.workspaceManager = options.workspaceManager;
    this.harnessRegistry = options.harnessRegistry;
    this.eventHub = options.eventHub;
    this.onBriefingGenerated = options.onBriefingGenerated;
    this.harnessTimeoutMs = options.harnessTimeoutMs;
  }

  /**
   * Read all persisted `coordinator.briefing` records from `events.jsonl` for a task.
   */
  async listBriefings(taskId: string): Promise<CoordinatorBriefing[]> {
    await this.workspaceManager.loadTaskMeta(taskId);
    const events = await this.workspaceManager.readEvents(taskId);
    events.sort((a, b) => a.seq - b.seq);

    const briefings: CoordinatorBriefing[] = [];
    for (const ev of events) {
      if (ev.type !== 'coordinator.briefing') {
        continue;
      }
      const parsed = CoordinatorBriefingSchema.safeParse(ev.payload);
      if (parsed.success) {
        briefings.push(parsed.data);
      }
    }
    return briefings;
  }

  /**
   * Generate a structured Coordinator briefing (milestone report, anomaly alert, on-demand summary,
   * or user Q&A reply), persist it to `events.jsonl`, and push notifications.
   */
  async generateBriefing(
    taskId: string,
    opts: GenerateBriefingOptions = {},
  ): Promise<CoordinatorBriefing> {
    const snapshot = await this.loadContextSnapshot(taskId);
    const triggerState = opts.triggerState ?? snapshot.checkpoint.state;
    const kind: CoordinatorBriefingKind =
      opts.kind ??
      (opts.userQuestion
        ? 'user_qa_reply'
        : triggerState === 'S5_REJECTED_REWORK' || triggerState === 'S4_INTERRUPTED'
          ? 'anomaly_alert'
          : opts.triggerReason
            ? 'milestone_report'
            : 'on_demand_summary');

    let draft: CoordinatorBriefingDraft | undefined;
    let generatedBy: CoordinatorBriefing['generatedBy'] = 'deterministic_fallback';
    let presetId: string | undefined;

    if (!opts.skipHarness && this.harnessRegistry) {
      const harnessRes = await this.tryGenerateViaHarness(snapshot, kind, triggerState, opts);
      if (harnessRes) {
        draft = harnessRes.draft;
        generatedBy = 'coordinator_harness';
        presetId = harnessRes.presetId;
      }
    }

    if (!draft) {
      draft = buildDeterministicFallbackDraft(snapshot, kind, triggerState, opts);
      generatedBy = 'deterministic_fallback';
      presetId = undefined;
    }

    const briefing = CoordinatorBriefingSchema.parse({
      briefingId: `brief-${crypto.randomUUID().slice(0, 8)}`,
      taskId,
      kind,
      triggerState,
      headline: draft.headline,
      summaryMarkdown: draft.summaryMarkdown,
      highlights: draft.highlights,
      risksOrBlockers: draft.risksOrBlockers,
      recommendedActions: draft.recommendedActions,
      ...(opts.userQuestion !== undefined ? { userQuestion: opts.userQuestion } : {}),
      generatedBy,
      ...(presetId !== undefined ? { presetId } : {}),
      createdAt: new Date().toISOString(),
    });

    const envelope = await this.workspaceManager.appendEvent(taskId, {
      taskId,
      stageRevision: snapshot.checkpoint.stageRevision,
      type: 'coordinator.briefing',
      payload: briefing,
    });

    this.eventHub?.publish(envelope);
    this.onBriefingGenerated?.(briefing, envelope);
    return briefing;
  }

  async handleStage1DraftReady(
    taskId: string,
    opts: { revised?: boolean } = {},
  ): Promise<CoordinatorBriefing> {
    return this.generateBriefing(taskId, {
      kind: 'milestone_report',
      triggerState: 'S1_SPEC_DESIGNING',
      triggerReason: opts.revised ? 'stage1.draft_revised' : 'stage1.draft_ready',
    });
  }

  async handleSpecFrozen(
    taskId: string,
    manifestSha256?: string,
  ): Promise<CoordinatorBriefing> {
    return this.generateBriefing(taskId, {
      kind: 'milestone_report',
      triggerState: 'S2_SPEC_FROZEN',
      triggerReason: 'S2_SPEC_FROZEN',
      ...(manifestSha256 ? { extraContext: { manifestSha256 } } : {}),
    });
  }

  async handleOuterLoopTriggered(
    taskId: string,
    domainEvent: Extract<Stage2DomainEvent, { kind: 'outer_loop.triggered' }>,
  ): Promise<CoordinatorBriefing> {
    return this.generateBriefing(taskId, {
      kind: 'milestone_report',
      triggerState: 'S3_SELF_ITERATING',
      triggerReason: 'outer_loop.triggered',
      extraContext: domainEvent as unknown as Record<string, unknown>,
    });
  }

  async handleCoordinatorFeedback(
    taskId: string,
    domainEvent: Extract<Stage2DomainEvent, { kind: 'coordinator.feedback' }>,
  ): Promise<CoordinatorBriefing> {
    return this.generateBriefing(taskId, {
      kind: 'anomaly_alert',
      triggerReason: 'stage2.coordinator_feedback',
      extraContext: {
        ...(domainEvent as unknown as Record<string, unknown>),
        coordinatorFeedback: domainEvent,
      },
    });
  }

  async handleLifecycleTransition(
    taskId: string,
    toState: TaskLifecycleState,
    eventPayload: Record<string, unknown> = {},
    opts: { skipHarness?: boolean } = {},
  ): Promise<CoordinatorBriefing | undefined> {
    switch (toState) {
      case 'S2_SPEC_FROZEN':
        return this.generateBriefing(taskId, {
          kind: 'milestone_report',
          triggerState: 'S2_SPEC_FROZEN',
          triggerReason: 'S2_SPEC_FROZEN',
          extraContext: eventPayload,
          skipHarness: opts.skipHarness,
        });
      case 'S5_REJECTED_REWORK':
        return this.generateBriefing(taskId, {
          kind: 'anomaly_alert',
          triggerState: 'S5_REJECTED_REWORK',
          triggerReason: 'S5_REJECTED_REWORK',
          extraContext: eventPayload,
          skipHarness: opts.skipHarness,
        });
      case 'S4_INTERRUPTED':
        // A dedicated coordinator.feedback briefing is already scheduled for this transition.
        if (
          typeof eventPayload['coordinatorFeedbackId'] === 'string' &&
          eventPayload['coordinatorFeedbackId'].length > 0
        ) {
          return undefined;
        }
        return this.generateBriefing(taskId, {
          kind: 'anomaly_alert',
          triggerState: 'S4_INTERRUPTED',
          triggerReason: 'S4_INTERRUPTED',
          extraContext: eventPayload,
          skipHarness: opts.skipHarness,
        });
      case 'S7_DELIVERED':
        return this.generateBriefing(taskId, {
          kind: 'milestone_report',
          triggerState: 'S7_DELIVERED',
          triggerReason: 'S7_DELIVERED',
          extraContext: eventPayload,
          skipHarness: opts.skipHarness,
        });
      case 'S8_BUDGET_STOP':
        return this.generateBriefing(taskId, {
          kind: 'milestone_report',
          triggerState: 'S8_BUDGET_STOP',
          triggerReason: 'S8_BUDGET_STOP',
          extraContext: eventPayload,
          skipHarness: opts.skipHarness,
        });
      default:
        return undefined;
    }
  }

  private async loadContextSnapshot(taskId: string): Promise<CoordinatorContextSnapshot> {
    const layout = this.workspaceManager.getLayout(taskId);
    const [taskMeta, checkpoint, events, stage1Draft, deliveryReport, budgetStopSummary] =
      await Promise.all([
        this.workspaceManager.loadTaskMeta(taskId),
        this.workspaceManager.loadCheckpoint(taskId),
        this.workspaceManager.readEvents(taskId),
        readOptionalJson(path.join(layout.stage1Dir, DRAFT_FILENAME), Stage1DesignDraftSchema),
        readOptionalJson(
          path.join(layout.deliveryDir, VERIFICATION_REPORT_FILENAME),
          VerificationReportSchema,
        ),
        readOptionalRawJson<BudgetStopSummarySnapshot>(
          path.join(layout.deliveryDir, 'budget_stop_summary.json'),
        ),
      ]);

    events.sort((a, b) => a.seq - b.seq);
    const telemetry = extractStage2Telemetry(events, checkpoint);

    return {
      taskMeta,
      checkpoint,
      events,
      stage1Draft,
      deliveryReport,
      budgetStopSummary,
      telemetry,
    };
  }

  private resolveCoordinatorHarness(taskMeta: TaskMeta): {
    harness: AgentHarnessInstance;
    modelOverride?: string;
  } | null {
    if (!this.harnessRegistry) {
      return null;
    }
    const binding = taskMeta.config.roleBindings.find((b) => b.role === 'coordinator');
    if (!binding) {
      return null;
    }
    try {
      const taskAware = this.harnessRegistry as AgentHarnessRegistry & {
        resolveForTaskRole?: (meta: TaskMeta, role: string) => AgentHarnessInstance;
      };
      const harness =
        typeof taskAware.resolveForTaskRole === 'function'
          ? taskAware.resolveForTaskRole(taskMeta, 'coordinator')
          : (this.harnessRegistry.get(binding.instanceId) ??
            this.harnessRegistry.resolveForRole('coordinator'));
      return { harness, modelOverride: binding.model };
    } catch {
      return null;
    }
  }

  private async tryGenerateViaHarness(
    snapshot: CoordinatorContextSnapshot,
    kind: CoordinatorBriefingKind,
    triggerState: TaskLifecycleState,
    opts: GenerateBriefingOptions,
  ): Promise<{ draft: CoordinatorBriefingDraft; presetId: string } | null> {
    const resolved = this.resolveCoordinatorHarness(snapshot.taskMeta);
    if (!resolved) {
      return null;
    }

    const { harness, modelOverride } = resolved;
    const layout = this.workspaceManager.getLayout(snapshot.taskMeta.taskId);
    const { staticBriefMarkdown, perTurnPrompt } = buildCoordinatorPrompts(
      snapshot,
      kind,
      triggerState,
      opts,
    );

    const abortController = new AbortController();
    const timeoutMs = opts.timeoutMs ?? this.harnessTimeoutMs;

    try {
      await fs.mkdir(layout.taskDir, { recursive: true });
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const handle = await harness.execute<CoordinatorBriefingDraft>({
          dispatchId: `coord-${snapshot.taskMeta.taskId}-${crypto.randomUUID().slice(0, 8)}`,
          role: 'coordinator',
          workingDirectory: layout.taskDir,
          readOnlyPaths: [layout.taskDir],
          permissionMode: 'read_only',
          ...(modelOverride ? { modelOverride } : {}),
          staticBriefMarkdown,
          perTurnPrompt,
          outputSchema: CoordinatorBriefingDraftSchema,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          abortSignal: abortController.signal,
        });

        const drainEvents = (async () => {
          for await (const _ev of handle.events) {
            // Consuming stream ensures session-tracking wrapper pins providerSessionId early.
          }
        })();

        const [, result] = await Promise.all([drainEvents, handle.result]);
        if (result.status === 'failed' && result.errorCode === 'RATE_LIMITED' && attempt === 0) {
          await new Promise((r) => setTimeout(r, 20_000));
          continue;
        }
        if (result.status !== 'completed') {
          return null;
        }

        if (result.structuredOutput !== undefined) {
          const parsed = CoordinatorBriefingDraftSchema.safeParse(result.structuredOutput);
          if (parsed.success) {
            return { draft: parsed.data, presetId: harness.presetId };
          }
        }

        const parsedFromText = tryParseDraftJson(result.outputText);
        if (parsedFromText) {
          return { draft: parsedFromText, presetId: harness.presetId };
        }
        return null;
      }
      return null;
    } catch {
      return null;
    }
  }
}
