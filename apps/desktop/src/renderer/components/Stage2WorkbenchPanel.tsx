import { CheckCircle2, Clock, GitBranch } from 'lucide-react';
import { useMemo } from 'react';
import {
  formatLatencyUs,
  formatPct,
  formatSpeedup,
  parseCandidateMetrics,
} from '../lib/formatters';
import {
  extractStage2PublicSnapshot,
  type ProfilingBottleneckSummary,
  type RooflineMetrics,
  type Stage2BranchSummary,
  type Stage2DomainEvent,
  type TaskGetResult,
  type TaskStage2StateResult,
  type WorkflowEventEnvelope,
} from '../lib/rpc-client';

const BOTTLENECK_LABELS: Record<string, string> = {
  compute_cube: 'Cube 算力受限',
  compute_vector: 'Vector 算力受限',
  memory_gm_ub: 'GM ↔ UB 带宽受限',
  pipeline_bubble: '流水线气泡',
  sync_overhead: '同步开销',
  balanced: '计算/访存均衡',
};

export interface Stage2WorkbenchPanelProps {
  task: TaskGetResult;
  branches: Stage2BranchSummary[];
  events: WorkflowEventEnvelope[];
  stage2State?: TaskStage2StateResult;
}

export function Stage2WorkbenchPanel({
  task,
  branches,
  events,
  stage2State,
}: Stage2WorkbenchPanelProps) {
  const publicSnapshot = useMemo(
    () => extractStage2PublicSnapshot(stage2State),
    [stage2State],
  );

  const fallbackMetrics = useMemo(() => {
    for (let i = branches.length - 1; i >= 0; i -= 1) {
      const candidates = branches[i]!.candidates;
      for (let j = candidates.length - 1; j >= 0; j -= 1) {
        const parsed = parseCandidateMetrics(candidates[j]!.metrics);
        if (parsed && (parsed.roofline || parsed.profiling)) return parsed;
      }
    }
    return undefined;
  }, [branches]);

  const eventMetrics = useMemo(() => {
    let profiling: ProfilingBottleneckSummary | undefined;
    let roofline: RooflineMetrics | undefined;
    let dispatchRound = 0;
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]!;
      if (ev.type !== 'stage2.domain' || !ev.payload || typeof ev.payload !== 'object') {
        continue;
      }
      const domain = ev.payload as Stage2DomainEvent;
      if (domain.kind === 'profiling.collected') {
        profiling ??= domain.summary;
        roofline ??= domain.roofline;
      } else if (domain.kind === 'dispatch.completed') {
        profiling ??= domain.summary.profilingFeatures;
        if (dispatchRound === 0) {
          const match = /-r\d+-(?:round)?(\d+)(?:-|$)/.exec(domain.dispatchId);
          if (match) dispatchRound = Number(match[1]);
        }
      }
      if (profiling && roofline && dispatchRound > 0) break;
    }
    return { profiling, roofline, dispatchRound };
  }, [events]);

  const round = useMemo(() => {
    let maxRound = 0;
    const strategyState = stage2State?.strategyState;
    if (strategyState && typeof strategyState === 'object') {
      const currentRound = (strategyState as { currentRound?: unknown }).currentRound;
      if (typeof currentRound === 'number' && Number.isFinite(currentRound)) {
        maxRound = Math.max(maxRound, Math.floor(currentRound));
      }
    }
    for (const entry of publicSnapshot?.triageHistory ?? []) {
      maxRound = Math.max(maxRound, entry.round);
    }
    for (const deadEnd of publicSnapshot?.deadEnds ?? []) {
      if (typeof deadEnd.round === 'number') {
        maxRound = Math.max(maxRound, deadEnd.round);
      }
    }
    maxRound = Math.max(
      maxRound,
      eventMetrics.dispatchRound,
      publicSnapshot?.campaign?.generations.length ?? 0,
    );
    return maxRound;
  }, [stage2State, publicSnapshot, eventMetrics.dispatchRound]);

  const best = task.checkpoint.bestCandidate;
  const bestMetrics = best?.metrics;
  const roofline = bestMetrics?.roofline ?? fallbackMetrics?.roofline ?? eventMetrics.roofline;
  const profiling =
    bestMetrics?.profiling ?? fallbackMetrics?.profiling ?? eventMetrics.profiling;
  const accuracyPassed = Boolean(bestMetrics?.accuracyPassed && bestMetrics?.sanitizerZeroError);

  const componentShares = profiling
    ? [
        { id: 'aic-cube', label: 'AIC Cube', value: profiling.cubeUtil },
        { id: 'aiv-vector', label: 'AIV Vector', value: profiling.vectorUtil },
        { id: 'scalar', label: 'Scalar', value: profiling.scalarRatio },
        { id: 'mte', label: 'MTE 搬运', value: profiling.mteRatio },
        { id: 'bubble', label: '流水气泡', value: profiling.bubbleRatio },
      ]
    : [];

  const state = task.checkpoint.state;
  const chatHint =
    state === 'S4_INTERRUPTED'
      ? '在下方对话中发送「继续」即可从断点恢复演进'
      : task.isActive
        ? '在下方对话中向 Agent 实时发送调整指令，按 Esc 停止当前运行'
        : state === 'S2_SPEC_FROZEN'
          ? '在下方对话中发送「开始」启动演进流程'
          : state === 'S3_SELF_ITERATING' ||
              state === 'S5_REJECTED_REWORK' ||
              state === 'S6_VERIFYING'
            ? '在下方对话中发送「继续」或调整指令恢复演进'
            : '';

  return (
    <div className="stage-stack">
      <div className="status-strip">
        <div className="status-strip-info">
          <span style={{ fontWeight: 600, color: '#0d0d0d' }}>演进状态</span>
          <span className="badge tone-slate">
            <GitBranch size={12} />
            {round > 0 ? `第 ${round} 轮迭代` : '尚未开始迭代'}
          </span>
          {task.isActive && <span className="badge tone-cyan">演进中</span>}
          {accuracyPassed ? (
            <span className="badge tone-emerald">
              <CheckCircle2 size={12} />
              有效结果
              {bestMetrics?.speedupVsBase !== undefined
                ? ` · ${formatSpeedup(bestMetrics.speedupVsBase)}`
                : ''}
            </span>
          ) : (
            <span className="badge tone-amber">
              <Clock size={12} />
              待产出有效结果
            </span>
          )}
        </div>

        <span className="text-muted" style={{ fontSize: 12 }}>
          {chatHint}
        </span>
      </div>

      <div className="s2-glance">
        <div className="s2-glance-metrics">
          <div className="s2-glance-metric" title="MFU：算子实际算力利用率">
            <span className="s2-glance-label">MFU</span>
            <span className="s2-glance-value mono">
              {roofline ? formatPct(roofline.computeUtil) : '—'}
            </span>
          </div>
          <div className="s2-glance-metric" title="MBU：算子实际内存带宽利用率">
            <span className="s2-glance-label">MBU</span>
            <span className="s2-glance-value mono">
              {roofline ? formatPct(roofline.bandwidthUtil) : '—'}
            </span>
          </div>
          <div className="s2-glance-metric" title="当前最佳候选的基准时延">
            <span className="s2-glance-label">最佳时延</span>
            <span className="s2-glance-value mono">
              {formatLatencyUs(bestMetrics?.medianLatencyUs)}
            </span>
          </div>
        </div>

        <div className="s2-glance-shares">
          <div className="coordinator-perf-section-title">元件耗时占比</div>
          {componentShares.length === 0 ? (
            <div className="text-muted" style={{ fontSize: 12 }}>
              暂无 AIC / AIV 元件级 profiling 数据
            </div>
          ) : (
            <div className="coordinator-perf-breakdown">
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
                  主瓶颈：
                  <span className="mono">
                    {BOTTLENECK_LABELS[profiling.primaryBottleneck] ??
                      profiling.primaryBottleneck}
                  </span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
