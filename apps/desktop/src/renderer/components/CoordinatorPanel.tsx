import { ArrowRight, Check } from 'lucide-react';
import { useMemo } from 'react';
import {
  formatPct,
  formatTimeShort,
  formatTokenCount,
  TASK_STATE_META,
} from '../lib/formatters';
import type {
  CoordinatorBriefing,
  CoordinatorBriefingKind,
  TaskGetResult,
} from '../lib/rpc-client';

export type WorkbenchTab = 'coordinator' | 'stage1' | 'stage2' | 'stage3';

export interface CoordinatorPanelProps {
  task: TaskGetResult;
  briefings: CoordinatorBriefing[];
  onNavigateTab: (tab: WorkbenchTab) => void;
}

const BRIEFING_KIND_LABELS: Record<CoordinatorBriefingKind, string> = {
  milestone_report: '里程碑汇报',
  anomaly_alert: '异常告警',
  on_demand_summary: '主动汇总',
  user_qa_reply: '问答回复',
};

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

/** Keep only the leading diagnosis/clause so alert lines stay one-line concise. */
function toConciseText(text: string, max = 56): string {
  const trimmed = text.trim();
  const firstClause = trimmed.split(/[。；;！!？?\n]/)[0] ?? trimmed;
  const colonIdx = firstClause.indexOf('：');
  const head = colonIdx >= 8 ? firstClause.slice(0, colonIdx) : firstClause;
  return head.length > max ? `${head.slice(0, max - 1)}…` : head;
}

const RED_ALERT_STATES = new Set(['S8_BUDGET_STOP', 'S9_FAILED']);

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
  briefings,
  onNavigateTab,
}: CoordinatorPanelProps) {
  const best = task.checkpoint.bestCandidate;
  const requirementPrompt = task.meta.requirementPrompt.trim();

  const sortedBriefings = useMemo(() => {
    return [...briefings].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
  }, [briefings]);

  const roofline = best?.metrics.roofline;
  const profiling = best?.metrics.profiling;
  const tokenUsage = task.tokenUsage;
  const componentShares = profiling
    ? [
        { id: 'aic-cube', label: 'AIC Cube', value: profiling.cubeUtil },
        { id: 'aiv-vector', label: 'AIV Vector', value: profiling.vectorUtil },
        { id: 'scalar', label: 'Scalar', value: profiling.scalarRatio },
        { id: 'mte', label: 'MTE 搬运', value: profiling.mteRatio },
        { id: 'bubble', label: '流水气泡', value: profiling.bubbleRatio },
      ]
    : [];

  return (
    <div className="coordinator-layout">
      <div className="stage-stack">
        {requirementPrompt.length > 0 && (
          <section className="section-block">
            <details className="clean-details" open>
              <summary>
                <span>原始需求</span>
                <span className="text-muted mono" style={{ fontSize: 11.5, fontWeight: 400 }}>
                  {requirementPrompt.length} 字符
                </span>
              </summary>
              <div className="clean-details-body">
                <div className="spec-details-text" style={{ whiteSpace: 'pre-wrap' }}>
                  {requirementPrompt}
                </div>
              </div>
            </details>
          </section>
        )}

        {/* Clean Briefing Timeline */}
        {sortedBriefings.length === 0 ? (
          <div className="empty-section">
            <div style={{ fontWeight: 600, color: '#0d0d0d', marginBottom: 4 }}>
              一切正常
            </div>
            <div style={{ fontSize: 12.5, color: '#5d5d66' }}>
              阶段完成以勾选显示，异常以黄/红圆点提示；也可以在下方对话框直接提问。
            </div>
          </div>
        ) : (
          <div className="briefing-timeline">
            {sortedBriefings.map((briefing) => {
              if (briefing.kind === 'milestone_report') {
                return (
                  <div
                    key={briefing.briefingId}
                    className="briefing-line"
                    title={briefing.headline}
                  >
                    <span className="briefing-check">
                      <Check size={11} strokeWidth={3.5} />
                    </span>
                    <span className="briefing-line-text">
                      {toConciseText(briefing.headline)}
                    </span>
                    <span className="mono text-muted briefing-line-time">
                      {formatTimeShort(briefing.createdAt)}
                    </span>
                  </div>
                );
              }

              const isStage2FeedbackAlert =
                briefing.kind === 'anomaly_alert' &&
                briefing.headline.startsWith('[Stage 2 反馈]');
              if (briefing.kind === 'anomaly_alert' && !isStage2FeedbackAlert) {
                const isError = RED_ALERT_STATES.has(briefing.triggerState);
                return (
                  <div
                    key={briefing.briefingId}
                    className="briefing-line"
                    title={briefing.headline}
                  >
                    <span className={`briefing-dot ${isError ? 'error' : 'warn'}`} />
                    <span className="briefing-line-text">
                      {toConciseText(briefing.headline)}
                    </span>
                    <span className="mono text-muted briefing-line-time">
                      {formatTimeShort(briefing.createdAt)}
                    </span>
                  </div>
                );
              }

              const actionTargets = inferTargetTabs(
                briefing,
                isStage2FeedbackAlert
                  ? [
                      briefing.headline,
                      briefing.summaryMarkdown,
                      briefing.recommendedActions.join(' '),
                    ].join(' ')
                  : briefing.recommendedActions.join(' '),
              );

              return (
                <article
                  key={briefing.briefingId}
                  className={`briefing-item${isStage2FeedbackAlert ? ' briefing-item-alert' : ''}`}
                >
                  <div className="briefing-item-meta">
                    <span className="briefing-kind-tag">
                      {isStage2FeedbackAlert
                        ? 'Stage 2 反馈'
                        : BRIEFING_KIND_LABELS[briefing.kind]}
                    </span>
                    <span className="mono text-muted">
                      {TASK_STATE_META[briefing.triggerState]?.short ?? briefing.triggerState}
                    </span>
                    <span className="mono text-muted" style={{ marginLeft: 'auto' }}>
                      {formatTimeShort(briefing.createdAt)}
                    </span>
                  </div>

                  {briefing.userQuestion && (
                    <details className="briefing-user-q">
                      <summary>用户提问</summary>
                      <div className="briefing-user-q-text">{briefing.userQuestion}</div>
                    </details>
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
      </div>

      <aside className="coordinator-perf-rail" aria-label="性能概览">
        <div className="coordinator-perf-metrics">
          <div className="coordinator-perf-metric" title="MFU：当前算子实际算力利用率">
            <span className="coordinator-perf-label">MFU</span>
            <span className="coordinator-perf-value mono">
              {roofline ? formatPct(roofline.computeUtil) : '—'}
            </span>
          </div>
          <div className="coordinator-perf-metric" title="MBU：当前算子实际内存带宽利用率">
            <span className="coordinator-perf-label">MBU</span>
            <span className="coordinator-perf-value mono">
              {roofline ? formatPct(roofline.bandwidthUtil) : '—'}
            </span>
          </div>
        </div>

        <div className="coordinator-perf-section coordinator-token-section">
          <div className="coordinator-perf-section-title">Token 消耗</div>
          <div className="coordinator-token-total mono">
            {formatTokenCount(tokenUsage?.totalTokens)}
          </div>
          <div className="coordinator-token-breakdown">
            <div className="coordinator-token-row">
              <span className="text-muted">输入</span>
              <span className="mono">{formatTokenCount(tokenUsage?.inputTokens)}</span>
            </div>
            <div className="coordinator-token-row">
              <span className="text-muted">输出</span>
              <span className="mono">{formatTokenCount(tokenUsage?.outputTokens)}</span>
            </div>
            <div className="coordinator-token-row">
              <span className="text-muted">缓存</span>
              <span className="mono">{formatTokenCount(tokenUsage?.cachedTokens)}</span>
            </div>
          </div>
        </div>

        <div className="coordinator-perf-section">
          <div className="coordinator-perf-section-title">元件耗时占比</div>
          <div className="coordinator-perf-breakdown">
            {componentShares.length === 0 ? (
              <div className="text-muted">暂无 AIC / AIV 元件级 profiling 数据</div>
            ) : (
              <>
                {componentShares.map((share) => (
                  <div key={share.id} className="coordinator-perf-row">
                    <span>{share.label}</span>
                    <div className="coordinator-perf-bar">
                      <span style={{ width: `${Math.max(0, Math.min(1, share.value)) * 100}%` }} />
                    </div>
                    <span className="mono">{formatPct(share.value)}</span>
                  </div>
                ))}
                {profiling && (
                  <div className="coordinator-perf-bottleneck">
                    主瓶颈：<span className="mono">{profiling.primaryBottleneck}</span>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </aside>
    </div>
  );
}
