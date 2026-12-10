import { ArrowRight, Sparkles } from 'lucide-react';
import { useMemo } from 'react';
import {
  formatDurationMs,
  formatLatencyUs,
  formatPct,
  formatSpeedup,
  formatTimeShort,
  TASK_STATE_META,
} from '../lib/formatters';
import type {
  CoordinatorBriefing,
  CoordinatorBriefingKind,
  Stage2BranchSummary,
  TaskGetResult,
} from '../lib/rpc-client';

export type WorkbenchTab = 'coordinator' | 'stage1' | 'stage2' | 'stage3';

export interface CoordinatorPanelProps {
  task: TaskGetResult;
  branches: Stage2BranchSummary[];
  briefings: CoordinatorBriefing[];
  busyAction: string | null;
  onRequestBriefing: (question?: string) => Promise<void>;
  onNavigateTab: (tab: WorkbenchTab) => void;
}

const BRIEFING_KIND_LABELS: Record<CoordinatorBriefingKind, string> = {
  milestone_report: '里程碑汇报',
  anomaly_alert: '异常告警',
  on_demand_summary: '主动汇总',
  user_qa_reply: '问答回复',
};

const QUICK_ASK_CHIPS = [
  '总结当前性能瓶颈与提速收益',
  '还有哪些风险或未完成门禁？',
  '对比各架构分支演进与下一步建议',
];

function inferTargetTabs(
  briefing: CoordinatorBriefing,
  actionText?: string,
): Array<{ tab: WorkbenchTab; label: string }> {
  const combined = `${actionText ?? ''} ${briefing.triggerState}`.toLowerCase();
  const targets: Array<{ tab: WorkbenchTab; label: string }> = [];
  if (combined.includes('stage 1') || combined.includes('s1_') || combined.includes('规格') || combined.includes('冻结')) {
    targets.push({ tab: 'stage1', label: '规格契约' });
  }
  if (
    combined.includes('stage 2') ||
    combined.includes('s2_') ||
    combined.includes('s3_') ||
    combined.includes('s4_') ||
    combined.includes('双循环') ||
    combined.includes('分支')
  ) {
    targets.push({ tab: 'stage2', label: '演进对比' });
  }
  if (
    combined.includes('stage 3') ||
    combined.includes('s5_') ||
    combined.includes('s6_') ||
    combined.includes('s7_') ||
    combined.includes('门禁') ||
    combined.includes('交付')
  ) {
    targets.push({ tab: 'stage3', label: '复验交付' });
  }
  return targets;
}

function renderSummaryParagraphs(markdown: string) {
  const lines = markdown.split(/\r?\n/);
  return (
    <div className="briefing-markdown">
      {lines.map((rawLine, idx) => {
        const line = rawLine.trimEnd();
        if (!line.trim()) {
          return <div key={idx} style={{ height: 4 }} />;
        }
        const cleaned = line.replace(/^#{1,4}\s+/, '').replace(/\*\*(.*?)\*\*/g, '$1');
        const isHeading = line.startsWith('#');
        const isBullet = /^[-*•]\s+/.test(cleaned);
        return (
          <div
            key={idx}
            style={{
              paddingLeft: isBullet ? 12 : 0,
              fontWeight: isHeading ? 600 : 400,
              color: isHeading ? '#0d0d0d' : '#27272a',
            }}
          >
            {cleaned}
          </div>
        );
      })}
    </div>
  );
}

export function CoordinatorPanel({
  task,
  branches,
  briefings,
  busyAction,
  onRequestBriefing,
  onNavigateTab,
}: CoordinatorPanelProps) {
  const coordBinding = task.meta.config.roleBindings.find((b) => b.role === 'coordinator');
  const stateMeta = TASK_STATE_META[task.checkpoint.state];
  const best = task.checkpoint.bestCandidate;

  const sortedBriefings = useMemo(() => {
    return [...briefings].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
  }, [briefings]);

  const isGenerating = busyAction === 'coordinator:brief';

  const branchCount = Math.max(task.checkpoint.budgetUsage.branchesCreated, branches.length);

  return (
    <div className="stage-stack">
      {/* Lightweight Single-line Status Strip */}
      <div className="status-strip">
        <div className="status-strip-info">
          <span className={`badge tone-${stateMeta.tone}`}>{stateMeta.label}</span>
          <span className="mono text-secondary">
            {task.checkpoint.budgetUsage.evalsUsed}/{task.meta.config.budgetLimit.maxEvals} evals
          </span>
          <span className="mono text-secondary">
            {branchCount}/{task.meta.config.budgetLimit.maxBranchesK} 分支
          </span>
          <span className="mono text-secondary">
            {formatDurationMs(task.checkpoint.budgetUsage.wallClockElapsedMs)}
          </span>
          {best && (
            <span className="mono" style={{ color: '#047857', fontWeight: 600 }}>
              {formatLatencyUs(best.metrics.medianLatencyUs)} ({formatSpeedup(best.metrics.speedupVsBase)} · η{' '}
              {formatPct(best.metrics.etaHw)})
            </span>
          )}
          {coordBinding?.presetId && (
            <span className="mono text-muted">
              {coordBinding.presetId}
              {coordBinding.model ? ` · ${coordBinding.model}` : ''}
            </span>
          )}
        </div>

        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={busyAction !== null}
          onClick={() => void onRequestBriefing()}
        >
          <Sparkles size={12} />
          {isGenerating ? '生成中...' : '生成汇报'}
        </button>
      </div>

      {/* Clean Briefing Timeline */}
      {sortedBriefings.length === 0 ? (
        <div className="empty-section">
          <div style={{ fontWeight: 600, color: '#0d0d0d', marginBottom: 4 }}>
            暂无总控汇报
          </div>
          <div style={{ fontSize: 12.5, color: '#5d5d66', marginBottom: 14 }}>
            里程碑推进或门禁退回时会自动汇总；也可以点击右上角「生成汇报」或在下方提问。
          </div>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busyAction !== null}
            onClick={() => void onRequestBriefing()}
          >
            <Sparkles size={12} />
            生成首份汇报
          </button>
        </div>
      ) : (
        <div className="briefing-timeline">
          {sortedBriefings.map((briefing) => {
            const isCompactMilestone = briefing.kind === 'milestone_report';
            const actionTargets = inferTargetTabs(
              briefing,
              briefing.recommendedActions.join(' '),
            );

            if (isCompactMilestone) {
              const state = TASK_STATE_META[briefing.triggerState];
              return (
                <article key={briefing.briefingId} className="briefing-item briefing-item-compact">
                  <div className="briefing-item-meta">
                    <span className="briefing-kind-tag">里程碑汇报</span>
                    <span className={`badge tone-${state?.tone ?? 'slate'}`}>
                      {state?.label ?? briefing.triggerState}
                    </span>
                    <span className="briefing-complete-text">阶段已完成</span>
                    <span className="mono text-muted" style={{ marginLeft: 'auto' }}>
                      {formatTimeShort(briefing.createdAt)}
                    </span>
                  </div>
                </article>
              );
            }

            return (
              <article key={briefing.briefingId} className="briefing-item">
                <div className="briefing-item-meta">
                  <span className="briefing-kind-tag">
                    {BRIEFING_KIND_LABELS[briefing.kind]}
                  </span>
                  <span className="mono text-muted">
                    {TASK_STATE_META[briefing.triggerState]?.short ?? briefing.triggerState}
                  </span>
                  <span className="mono text-muted" style={{ marginLeft: 'auto' }}>
                    {formatTimeShort(briefing.createdAt)}
                  </span>
                </div>

                {briefing.userQuestion && (
                  <div className="briefing-user-q">{briefing.userQuestion}</div>
                )}

                <h3 className="briefing-headline">{briefing.headline}</h3>

                {renderSummaryParagraphs(briefing.summaryMarkdown)}

                {briefing.highlights.length > 0 && (
                  <div className="briefing-note positive">
                    <div className="briefing-note-label">进展亮点</div>
                    <ul>
                      {briefing.highlights.map((item, i) => (
                        <li key={i}>{item}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {briefing.risksOrBlockers.length > 0 && (
                  <div className="briefing-note warn">
                    <div className="briefing-note-label">风险与阻塞</div>
                    <ul>
                      {briefing.risksOrBlockers.map((item, i) => (
                        <li key={i}>{item}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {(briefing.recommendedActions.length > 0 || actionTargets.length > 0) && (
                  <div className="briefing-actions-row">
                    {briefing.recommendedActions.length > 0 && (
                      <div className="briefing-note info" style={{ flex: 1 }}>
                        <div className="briefing-note-label">建议下一步</div>
                        <ul>
                          {briefing.recommendedActions.map((act, i) => (
                            <li key={i}>{act}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {actionTargets.length > 0 && (
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                        {actionTargets.map((t) => (
                          <button
                            key={t.tab}
                            type="button"
                            className="btn btn-sm"
                            onClick={() => onNavigateTab(t.tab)}
                          >
                            {t.label}
                            <ArrowRight size={11} />
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}

      {/* Quick Ask Chips */}
      <div className="ask-chips">
        {QUICK_ASK_CHIPS.map((chip) => (
          <button
            key={chip}
            type="button"
            className="chip-btn"
            disabled={busyAction !== null}
            onClick={() => void onRequestBriefing(chip)}
          >
            {chip}
          </button>
        ))}
      </div>
    </div>
  );
}
