import { Columns2, GitCompare, PauseCircle, Play, RotateCcw, Search, Send } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import {
  formatLatencyUs,
  formatPct,
  formatSpeedup,
  formatStrategyShort,
  parseCandidateMetrics,
} from '../lib/formatters';
import {
  extractStage2PublicSnapshot,
  type ProfilingBottleneckSummary,
  type RagQueryParams,
  type RagQueryResult,
  type RagStatsResult,
  type Stage2BranchSummary,
  type Stage2DomainEvent,
  type TaskGetResult,
  type TaskStage2DiffResult,
  type TaskStage2StateResult,
  type WorkflowEventEnvelope,
} from '../lib/rpc-client';
import { ProfilingCharts, type CandidatePlotPoint } from './ProfilingCharts';

type DagStatusCapsule = 'completed' | 'active' | 'reverted' | 'pending' | 'skipped' | 'failed';

const DAG_STATUS_MAP: Readonly<Record<string, DagStatusCapsule>> = {
  completed: 'completed',
  complete: 'completed',
  done: 'completed',
  kept: 'completed',
  success: 'completed',
  active: 'active',
  running: 'active',
  in_progress: 'active',
  reopened: 'active',
  open: 'active',
  scaffold: 'active',
  reverted: 'reverted',
  revert: 'reverted',
  rolled_back: 'reverted',
  dead_end: 'reverted',
  'dead-end': 'reverted',
  skipped: 'skipped',
  skip: 'skipped',
  failed: 'failed',
  failure: 'failed',
  error: 'failed',
  pending: 'pending',
  planned: 'pending',
};

function mapDagStatus(status: string): DagStatusCapsule {
  return DAG_STATUS_MAP[status.trim().toLowerCase()] ?? 'pending';
}

function mapBranchDot(status: string): 'open' | 'stagnated' | 'pruned' {
  const normalized = status.trim().toLowerCase();
  if (normalized === 'stagnated') return 'stagnated';
  if (normalized === 'pruned') return 'pruned';
  return 'open';
}

function triageLabel(failureClass: string, action: string): string {
  if (action === 'outer_refactor') return '外循环重构';
  if (action === 'revert_and_replan') return '回滚换向';
  if (action === 'debug_resume') {
    if (failureClass === 'compile_error') return '编译修错';
    if (failureClass === 'near_miss_accuracy') return '近失精修';
    if (failureClass === 'memory_violation') return '越界修错';
    return '调试续跑';
  }
  if (failureClass === 'compile_error') return '编译修错';
  if (failureClass === 'near_miss_accuracy') return '近失精修';
  if (failureClass === 'memory_violation') return '越界修错';
  return failureClass && action ? `${failureClass}/${action}` : '分诊';
}

export interface Stage2WorkbenchPanelProps {
  task: TaskGetResult;
  branches: Stage2BranchSummary[];
  events: WorkflowEventEnvelope[];
  stage2State?: TaskStage2StateResult;
  ragStats?: RagStatsResult;
  busyAction: string | null;
  onRunTask: () => Promise<void>;
  onInterruptTask: () => Promise<void>;
  onRecoverTask: (autoResume: boolean) => Promise<void>;
  onSteerTask: (instruction: string, branchId?: string) => Promise<void>;
  onDiffCandidates: (baseRef: string, targetRef: string) => Promise<TaskStage2DiffResult>;
  onOpenSplitDiff?: (opts: { baseRef: string; targetRef: string; filePath?: string }) => void;
  onQueryRag: (params: RagQueryParams) => Promise<RagQueryResult>;
}

export function Stage2WorkbenchPanel({
  task,
  branches,
  events,
  stage2State,
  ragStats,
  busyAction,
  onRunTask,
  onInterruptTask,
  onRecoverTask,
  onSteerTask,
  onDiffCandidates,
  onOpenSplitDiff,
  onQueryRag,
}: Stage2WorkbenchPanelProps) {
  const [steerInput, setSteerInput] = useState('');
  const [selectedBranchId, setSelectedBranchId] = useState('');
  const [baseRef, setBaseRef] = useState('');
  const [targetRef, setTargetRef] = useState('');
  const [diffResult, setDiffResult] = useState<TaskStage2DiffResult | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [ragKind, setRagKind] = useState<'static_specs' | 'refactor_cases' | 'anti_patterns'>(
    'static_specs',
  );
  const [ragQueryText, setRagQueryText] = useState(task.meta.operatorName);
  const [ragResult, setRagResult] = useState<RagQueryResult | null>(null);

  const dedupedBranches = useMemo<Stage2BranchSummary[]>(() => {
    const branchMap = new Map<string, Stage2BranchSummary>();
    for (const b of branches) {
      const existing = branchMap.get(b.branchId);
      const candMap = new Map<string, Stage2BranchSummary['candidates'][number]>();
      if (existing) {
        for (const c of existing.candidates) {
          candMap.set(c.candidateRef, c);
        }
      }
      for (const c of b.candidates) {
        const prev = candMap.get(c.candidateRef);
        if (!prev) {
          candMap.set(c.candidateRef, c);
        } else {
          candMap.set(c.candidateRef, {
            ...prev,
            ...c,
            metrics: c.metrics ?? prev.metrics,
          });
        }
      }
      branchMap.set(b.branchId, {
        ...b,
        candidates: Array.from(candMap.values()),
      });
    }
    return Array.from(branchMap.values());
  }, [branches]);

  const publicSnapshot = useMemo(
    () => extractStage2PublicSnapshot(stage2State),
    [stage2State],
  );
  const dagNodes = publicSnapshot?.dagNodes ?? [];
  const deadEnds = publicSnapshot?.deadEnds ?? [];
  const triageHistory = publicSnapshot?.triageHistory ?? [];
  const hasDecisionPanel =
    dagNodes.length > 0 || deadEnds.length > 0 || triageHistory.length > 0;

  useEffect(() => {
    if (dedupedBranches.length === 0) {
      setSelectedBranchId('');
      return;
    }
    if (!selectedBranchId || !dedupedBranches.some((b) => b.branchId === selectedBranchId)) {
      setSelectedBranchId(dedupedBranches[dedupedBranches.length - 1]!.branchId);
    }
  }, [dedupedBranches, selectedBranchId]);

  const activeBranch = useMemo(
    () => dedupedBranches.find((b) => b.branchId === selectedBranchId) ?? dedupedBranches[0],
    [dedupedBranches, selectedBranchId],
  );

  const allCandidates = useMemo(() => {
    const seenRefs = new Set<string>();
    const list: Array<{ branchId: string; candidateId: string; candidateRef: string }> = [];
    for (const b of dedupedBranches) {
      for (const c of b.candidates) {
        if (seenRefs.has(c.candidateRef)) continue;
        seenRefs.add(c.candidateRef);
        list.push({
          branchId: b.branchId,
          candidateId: c.candidateId,
          candidateRef: c.candidateRef,
        });
      }
    }
    return list;
  }, [dedupedBranches]);

  useEffect(() => {
    if (allCandidates.length >= 2) {
      if (!baseRef || !allCandidates.some((c) => c.candidateRef === baseRef)) {
        setBaseRef(allCandidates[0]!.candidateRef);
      }
      if (!targetRef || !allCandidates.some((c) => c.candidateRef === targetRef)) {
        setTargetRef(allCandidates[allCandidates.length - 1]!.candidateRef);
      }
    }
  }, [allCandidates, baseRef, targetRef]);

  const plotPoints = useMemo<CandidatePlotPoint[]>(() => {
    const pointMap = new Map<string, CandidatePlotPoint>();
    for (const b of dedupedBranches) {
      for (const c of b.candidates) {
        const m = parseCandidateMetrics(c.metrics);
        if (m?.medianLatencyUs !== undefined) {
          pointMap.set(c.candidateRef, {
            candidateRef: c.candidateRef,
            label: c.candidateId,
            branchId: b.branchId,
            latencyUs: m.medianLatencyUs,
            etaHwPct: (m.etaHw ?? 0) * 100,
            speedupVsBase: m.speedupVsBase,
          });
        }
      }
    }
    return Array.from(pointMap.values());
  }, [dedupedBranches]);

  const latestProfiling = useMemo<ProfilingBottleneckSummary | undefined>(() => {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]!;
      if (ev.type === 'stage2.domain' && ev.payload && typeof ev.payload === 'object') {
        const domain = ev.payload as Stage2DomainEvent;
        if (domain.kind === 'profiling.collected') {
          return domain.summary;
        }
        if (domain.kind === 'dispatch.completed' && domain.summary.profilingFeatures) {
          return domain.summary.profilingFeatures;
        }
      }
    }
    for (let i = dedupedBranches.length - 1; i >= 0; i -= 1) {
      const cands = dedupedBranches[i]!.candidates;
      for (let j = cands.length - 1; j >= 0; j -= 1) {
        const m = parseCandidateMetrics(cands[j]!.metrics);
        if (m?.profiling) return m.profiling;
      }
    }
    return undefined;
  }, [dedupedBranches, events]);

  const state = task.checkpoint.state;
  const canStart =
    !task.isActive &&
    (state === 'S2_SPEC_FROZEN' ||
      state === 'S3_SELF_ITERATING' ||
      state === 'S5_REJECTED_REWORK' ||
      state === 'S6_VERIFYING');
  const canInterrupt = task.isActive || state === 'S3_SELF_ITERATING' || state === 'S6_VERIFYING';
  const canRecover = state === 'S4_INTERRUPTED';

  const handleRunDiff = async () => {
    if (!baseRef || !targetRef) return;
    setDiffError(null);
    try {
      const res = await onDiffCandidates(baseRef, targetRef);
      setDiffResult(res);
    } catch (err) {
      setDiffError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSearchRag = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ragQueryText.trim()) return;
    const res = await onQueryRag({
      kind: ragKind,
      queryText: ragQueryText.trim(),
      topK: 5,
      includeAntiPatterns: true,
    });
    setRagResult(res);
  };

  return (
    <div className="stage-stack">
      {/* Control + Steering Strip */}
      <div className="status-strip" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!canStart || busyAction !== null}
              onClick={() => void onRunTask()}
            >
              <Play size={12} />
              {busyAction === 'task:run' ? '启动中...' : '启动 / 继续'}
            </button>

            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={!canInterrupt || busyAction !== null}
              onClick={() => void onInterruptTask()}
            >
              <PauseCircle size={12} />
              暂停 (S4)
            </button>

            {canRecover && (
              <button
                type="button"
                className="btn btn-amber btn-sm"
                disabled={busyAction !== null}
                onClick={() => void onRecoverTask(true)}
              >
                <RotateCcw size={12} />
                断点恢复
              </button>
            )}
          </div>

          <div className="mono text-muted" style={{ fontSize: 11.5 }}>
            {formatStrategyShort(task.meta.config.stage2StrategyId)} · OuterLoop{' '}
            {task.meta.config.enableOuterLoop ? 'ON' : 'OFF'} · RAG{' '}
            {task.meta.config.enableRag ? 'ON' : 'OFF'} · W={task.meta.config.stagnationWindowW}
            {(task.meta.config.parallelBranches ?? 1) > 1
              ? ` · 并行 ${task.meta.config.parallelBranches}`
              : ''}
            {task.meta.config.enableMultiFidelity === false ? ' · 单保真' : ''}
            {task.meta.config.workspaceDir ? ` · 工作目录 ${task.meta.config.workspaceDir}` : ''}
          </div>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!steerInput.trim()) return;
            void onSteerTask(steerInput.trim(), activeBranch?.branchId).then(() => {
              setSteerInput('');
            });
          }}
          className="ask-form"
        >
          <input
            className="input"
            value={steerInput}
            onChange={(e) => setSteerInput(e.target.value)}
            placeholder={
              activeBranch
                ? `向 ${activeBranch.branchId} 发送任务级 Steering 指令...`
                : '发送任务级 Steering 指令...'
            }
          />
          <button
            type="submit"
            className="btn btn-sm"
            disabled={busyAction !== null || !steerInput.trim()}
          >
            <Send size={12} />
            Steering
          </button>
        </form>
      </div>

      {/* Compact Multi-Branch & Multi-Fidelity Overview */}
      {(publicSnapshot?.branches?.length || publicSnapshot?.rungStats) && (
        <div className="s2-snapshot-strip" aria-label="Stage 2 多分支与多保真概览">
          {publicSnapshot?.branches?.map((b) => {
            const branchExists = dedupedBranches.some((x) => x.branchId === b.branchId);
            const metric =
              b.bestLatencyUs !== undefined
                ? formatLatencyUs(b.bestLatencyUs)
                : b.priorityScore !== undefined
                  ? `p=${b.priorityScore.toFixed(2)}`
                  : '';
            return (
              <button
                key={b.branchId}
                type="button"
                className={`s2-branch-pill ${selectedBranchId === b.branchId ? 'selected' : ''}`}
                onClick={() => {
                  if (branchExists) setSelectedBranchId(b.branchId);
                }}
                disabled={!branchExists}
                aria-pressed={selectedBranchId === b.branchId}
                title={`${b.branchId} · ${b.status}${b.bottleneck ? ` · ${b.bottleneck}` : ''}`}
              >
                <span className={`s2-branch-dot ${mapBranchDot(b.status)}`} />
                <span className="mono">{b.branchId}</span>
                {metric && <span className="s2-branch-metric mono">{metric}</span>}
              </button>
            );
          })}
          {publicSnapshot?.rungStats && (
            <span className="s2-rung-pill mono">
              R0 {publicSnapshot.rungStats.rung0Passed}/{publicSnapshot.rungStats.rung0Attempted}
              {' · '}R1 {publicSnapshot.rungStats.rung1Passed}
              {' · '}R2 {publicSnapshot.rungStats.rung2Passed}
              {' · '}R3 {publicSnapshot.rungStats.rung3Passed}
              {publicSnapshot.rungStats.earlyPrunedCount > 0
                ? ` · 早停 ${publicSnapshot.rungStats.earlyPrunedCount}`
                : ''}
            </span>
          )}
        </div>
      )}

      {/* Collapsible Decision DAG / Dead Ends / Triage */}
      {hasDecisionPanel && (
        <details className="clean-details">
          <summary>
            <span>决策 DAG / 死胡同与分诊</span>
            <span className="s2-summary-counter mono text-muted">
              DAG {dagNodes.length} · 死胡同 {deadEnds.length} · 分诊 {triageHistory.length}
            </span>
          </summary>
          <div className="clean-details-body s2-decision-body">
            {dagNodes.length > 0 && (
              <div>
                <div className="s2-detail-title">决策 DAG</div>
                <div className="s2-dag-list">
                  {dagNodes.map((node) => {
                    const capsule = mapDagStatus(node.status);
                    return (
                      <div key={node.id} className="s2-dag-row">
                        <span className="s2-dag-id mono">{node.id}</span>
                        {node.milestoneType && (
                          <span className="s2-mini-tag">{node.milestoneType}</span>
                        )}
                        <span className="s2-dag-title" title={node.title}>
                          {node.title}
                        </span>
                        <span className={`s2-dag-status ${capsule}`} title={node.status}>
                          {capsule}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {deadEnds.length > 0 && (
              <div>
                <div className="s2-detail-title">死胡同方向</div>
                <div className="s2-deadend-list">
                  {deadEnds.map((deadEnd, idx) => (
                    <div key={`${deadEnd.direction}-${idx}`} className="s2-deadend-row">
                      <span className="s2-mini-tag s2-mini-tag-muted">[dead end]</span>
                      {deadEnd.round !== undefined && (
                        <span className="mono text-muted" style={{ fontSize: 10.5 }}>
                          R{deadEnd.round}
                        </span>
                      )}
                      <span className="s2-detail-strong" title={deadEnd.direction}>
                        {deadEnd.direction}
                      </span>
                      <span className="s2-detail-note text-secondary">{deadEnd.reason}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {triageHistory.length > 0 && (
              <div>
                <div className="s2-detail-title">DRDebug 分诊记录</div>
                <div className="s2-triage-list">
                  {triageHistory.map((entry, idx) => (
                    <div
                      key={`${entry.round}-${entry.branchId}-${idx}`}
                      className="s2-triage-row"
                    >
                      <span className="mono text-muted" style={{ fontSize: 10.5 }}>
                        R{entry.round}
                      </span>
                      <span className="mono">{entry.branchId}</span>
                      <span className="s2-triage-badge">
                        {triageLabel(entry.failureClass, entry.action)}
                      </span>
                      <span className="s2-detail-note text-secondary" title={entry.summary}>
                        {entry.summary}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </details>
      )}

      {/* ForgeKernel cross-generation / M0 / SASS / Monitor evidence */}
      {(publicSnapshot?.campaign ||
        publicSnapshot?.m0Status ||
        publicSnapshot?.refInspection ||
        publicSnapshot?.monitorStatus) && (
        <section className="section-block forge-evidence-section">
          <div className="section-head">
            <h3>ForgeKernel 证据与跨代进化</h3>
          </div>
          {publicSnapshot?.campaign && (
            <div className="forge-campaign-strip">
              <div className="s2-detail-title">跨代进化 · {publicSnapshot.campaign.status}</div>
              <div className="forge-generation-list">
                {publicSnapshot.campaign.generations.map((generation) => (
                  <div key={generation.genId} className="forge-generation-card">
                    <div className="mono" style={{ fontWeight: 600 }}>
                      Gen {generation.genIndex}
                    </div>
                    <span className={`forge-status status-${generation.status}`}>
                      {generation.status}
                    </span>
                    <div className="text-muted" style={{ fontSize: 10.5 }}>
                      {generation.startMode}
                    </div>
                    <div className="mono" style={{ fontSize: 11 }}>
                      {formatLatencyUs(generation.bestLatencyUs)}
                    </div>
                    <div className="mono" style={{ fontSize: 11 }}>
                      vs Ref {generation.ratioVsRef ? `${generation.ratioVsRef.toFixed(3)}x` : 'n/a'}
                    </div>
                  </div>
                ))}
              </div>
              {publicSnapshot.campaign.stopReason && (
                <div className="text-muted" style={{ fontSize: 11 }}>
                  stop: {publicSnapshot.campaign.stopReason}
                </div>
              )}
            </div>
          )}
          <div className="forge-evidence-grid">
            {publicSnapshot?.m0Status && (
              <div className="forge-evidence-card">
                <div className="s2-detail-title">M0 硬冻结与审计</div>
                <div className="mono" style={{ fontSize: 11.5 }}>
                  M0 v{publicSnapshot.m0Status.version} ·{' '}
                  {publicSnapshot.m0Status.frozen ? '已冻结' : '未冻结'} ·{' '}
                  {publicSnapshot.m0Status.audited ? '已审计' : '待审计'}
                </div>
                {publicSnapshot.m0Status.lastAuditVerdict && (
                  <div className="text-secondary" style={{ fontSize: 11 }}>
                    verdict: {publicSnapshot.m0Status.lastAuditVerdict}
                  </div>
                )}
                {publicSnapshot.m0Status.contractSummary && (
                  <div className="text-muted" style={{ fontSize: 10.5 }}>
                    {publicSnapshot.m0Status.contractSummary}
                  </div>
                )}
              </div>
            )}
            {publicSnapshot?.refInspection && (
              <div className="forge-evidence-card">
                <div className="s2-detail-title">Ascend SASS 反汇编画像</div>
                <div className="mono" style={{ fontSize: 11.5 }}>
                  {publicSnapshot.refInspection.tool} · {publicSnapshot.refInspection.verdict} ·{' '}
                  {publicSnapshot.refInspection.totalInstructions} insn
                </div>
                <div className="mono text-secondary" style={{ fontSize: 10.5 }}>
                  C{publicSnapshot.refInspection.isaCategoryCounts.cube} · V
                  {publicSnapshot.refInspection.isaCategoryCounts.vector} · MTE
                  {publicSnapshot.refInspection.isaCategoryCounts.mte} · S
                  {publicSnapshot.refInspection.isaCategoryCounts.scalar} · Sync
                  {publicSnapshot.refInspection.isaCategoryCounts.sync} · Mem
                  {publicSnapshot.refInspection.isaCategoryCounts.memory}
                </div>
                <div className="text-muted" style={{ fontSize: 10.5 }}>
                  PIPE_ALL {publicSnapshot.refInspection.syncFlags.pipeBarrierAllCount} · 零源码泄漏{' '}
                  {publicSnapshot.refInspection.sourceLeakFree ? '✓' : '✗'}
                </div>
              </div>
            )}
            {publicSnapshot?.monitorStatus && (
              <div className="forge-evidence-card">
                <div className="s2-detail-title">Correctness Monitor</div>
                <div
                  className={`mono forge-monitor-verdict verdict-${publicSnapshot.monitorStatus.verdict.toLowerCase()}`}
                >
                  {publicSnapshot.monitorStatus.verdict}
                </div>
                <div className="text-secondary" style={{ fontSize: 11 }}>
                  检查 {publicSnapshot.monitorStatus.checkedProfiles.length} 个扰动 profile
                </div>
                {publicSnapshot.monitorStatus.alarms.length > 0 && (
                  <div className="text-muted" style={{ fontSize: 10.5, color: '#b91c1c' }}>
                    {publicSnapshot.monitorStatus.alarms[0]}
                  </div>
                )}
              </div>
            )}
          </div>
        </section>
      )}

      {/* Charts */}
      <ProfilingCharts points={plotPoints} latestProfiling={latestProfiling} />

      {/* Clean Branch Switcher + Candidates */}
      <section className="section-block">
        <div className="section-head">
          <h3>架构分支与候选 ({dedupedBranches.length})</h3>
          {activeBranch?.baseCandidateRef && (
            <span className="mono text-muted" style={{ fontSize: 11.5 }}>
              forked from {activeBranch.baseCandidateRef}
            </span>
          )}
        </div>

        {dedupedBranches.length === 0 ? (
          <div className="text-muted" style={{ fontSize: 12.5 }}>
            尚无 Stage 2 分支，下方实时对话流会同步展示演进过程。
          </div>
        ) : (
          <>
            <div className="branch-tabs">
              {dedupedBranches.map((b) => (
                <button
                  key={b.branchId}
                  type="button"
                  className={`branch-tab ${activeBranch?.branchId === b.branchId ? 'active' : ''}`}
                  onClick={() => setSelectedBranchId(b.branchId)}
                >
                  <span className="mono">{b.branchId}</span>
                  <span className="mono text-muted">({b.candidates.length})</span>
                </button>
              ))}
            </div>

            {activeBranch && (
              activeBranch.candidates.length === 0 ? (
                <div className="text-muted" style={{ fontSize: 12, paddingTop: 8 }}>
                  当前分支暂无已提交候选
                </div>
              ) : (
                <div className="table-scroll-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>候选</th>
                        <th>Ref</th>
                        <th>时延</th>
                        <th>加速比</th>
                        <th>η_hw</th>
                      </tr>
                    </thead>
                    <tbody>
                      {activeBranch.candidates.map((c) => {
                        const m = parseCandidateMetrics(c.metrics);
                        return (
                          <tr key={c.candidateRef}>
                            <td className="mono" style={{ fontWeight: 600 }}>
                              {c.candidateId}
                            </td>
                            <td className="mono text-secondary" style={{ fontSize: 11.5 }}>
                              {c.candidateRef}
                            </td>
                            <td className="mono">{formatLatencyUs(m?.medianLatencyUs)}</td>
                            <td className="mono">{formatSpeedup(m?.speedupVsBase)}</td>
                            <td className="mono" style={{ color: '#047857', fontWeight: 600 }}>
                              {formatPct(m?.etaHw)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )
            )}
          </>
        )}
      </section>

      {/* Dual Candidate Diff Viewer */}
      <section className="section-block">
        <div className="section-head">
          <h3>
            <GitCompare size={14} />
            双候选源码 Diff
          </h3>
          {diffResult && (
            <div className="mono" style={{ display: 'flex', gap: 10, fontSize: 11.5 }}>
              <span style={{ color: '#047857' }}>+{diffResult.insertions}</span>
              <span style={{ color: '#b91c1c' }}>-{diffResult.deletions}</span>
              <span className="text-muted">{diffResult.filesChanged.length} 文件</span>
            </div>
          )}
        </div>

        <div className="diff-toolbar">
          <select
            className="select mono"
            value={baseRef}
            onChange={(e) => setBaseRef(e.target.value)}
            aria-label="Base Candidate Ref"
          >
            <option value="">选择 Base...</option>
            {allCandidates.map((c) => (
              <option key={`base-${c.candidateRef}`} value={c.candidateRef}>
                {c.branchId} / {c.candidateId}
              </option>
            ))}
          </select>
          <select
            className="select mono"
            value={targetRef}
            onChange={(e) => setTargetRef(e.target.value)}
            aria-label="Target Candidate Ref"
          >
            <option value="">选择 Target...</option>
            {allCandidates.map((c) => (
              <option key={`target-${c.candidateRef}`} value={c.candidateRef}>
                {c.branchId} / {c.candidateId}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!baseRef || !targetRef || busyAction !== null}
            onClick={() => void handleRunDiff()}
          >
            对比
          </button>
          {onOpenSplitDiff && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={!baseRef || !targetRef}
              onClick={() =>
                onOpenSplitDiff({
                  baseRef,
                  targetRef,
                  filePath: diffResult?.filesChanged[0],
                })
              }
              title="在完整分栏 Diff 工作台中打开"
            >
              <Columns2 size={12} />
              在完整分栏 Diff 中打开
            </button>
          )}
        </div>

        {diffError && <div className="banner-error" style={{ marginTop: 8 }}>{diffError}</div>}

        {diffResult && diffResult.filesChanged.length > 0 && onOpenSplitDiff && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
            {diffResult.filesChanged.map((fp) => (
              <button
                key={fp}
                type="button"
                className="chip-btn mono"
                onClick={() => onOpenSplitDiff({ baseRef, targetRef, filePath: fp })}
                title={`在分栏 Diff 中查看 ${fp}`}
              >
                <Columns2 size={11} />
                {fp}
              </button>
            ))}
          </div>
        )}

        {diffResult && (
          <div className="diff-container" style={{ marginTop: 10 }}>
            {diffResult.patch.split(/\r?\n/).map((line, idx) => {
              const cls =
                line.startsWith('+') && !line.startsWith('+++')
                  ? 'add'
                  : line.startsWith('-') && !line.startsWith('---')
                    ? 'del'
                    : line.startsWith('@@')
                      ? 'hunk'
                      : '';
              return (
                <div key={idx} className={`diff-line ${cls}`}>
                  {line || ' '}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Collapsible RAG Knowledge Search */}
      <details className="clean-details">
        <summary>
          <span>本地混合 RAG 知识库检索</span>
          {ragStats && (
            <span className="mono text-muted">
              specs {ragStats.collections.cann_static_specs ?? 0} · cases{' '}
              {ragStats.collections.refactor_experiences ?? 0} · anti{' '}
              {ragStats.collections.anti_patterns ?? 0}
            </span>
          )}
        </summary>
        <div className="clean-details-body">
          <form
            onSubmit={(e) => void handleSearchRag(e)}
            className="inline-form-wrap"
            style={{
              marginBottom: ragResult ? 10 : 0,
            }}
          >
            <select
              className="select mono"
              style={{ flex: '0 1 170px', minWidth: 130 }}
              value={ragKind}
              onChange={(e) =>
                setRagKind(e.target.value as 'static_specs' | 'refactor_cases' | 'anti_patterns')
              }
            >
              <option value="static_specs">cann_static_specs</option>
              <option value="refactor_cases">refactor_experiences</option>
              <option value="anti_patterns">anti_patterns</option>
            </select>
            <input
              className="input"
              style={{ flex: '1 1 150px', minWidth: 120 }}
              value={ragQueryText}
              onChange={(e) => setRagQueryText(e.target.value)}
              placeholder="输入关键词..."
            />
            <button type="submit" className="btn btn-sm" disabled={busyAction !== null}>
              <Search size={12} />
              检索
            </button>
          </form>

          {ragResult?.snippets && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {ragResult.snippets.length === 0 ? (
                <div className="text-muted" style={{ fontSize: 12 }}>未命中相关条目。</div>
              ) : (
                ragResult.snippets.map((s) => (
                  <div key={s.id} className="rag-hit-row">
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 2 }}>
                      <strong style={{ fontSize: 12.5 }}>{s.title}</strong>
                      <span className="mono text-muted" style={{ fontSize: 11 }}>
                        {s.score?.toFixed(3) ?? '—'}
                      </span>
                    </div>
                    <div className="text-secondary" style={{ fontSize: 12, whiteSpace: 'pre-wrap' }}>
                      {s.content}
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {ragResult?.refactorCases && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {ragResult.refactorCases.length === 0 ? (
                <div className="text-muted" style={{ fontSize: 12 }}>未命中历史重构经验。</div>
              ) : (
                ragResult.refactorCases.map((rc) => (
                  <div key={rc.id} className="rag-hit-row">
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 2 }}>
                      <strong style={{ fontSize: 12.5 }}>{rc.title}</strong>
                      <span className="mono text-muted" style={{ fontSize: 11 }}>
                        gain {formatSpeedup(rc.gainOpt)}
                      </span>
                    </div>
                    <div style={{ fontSize: 12, color: '#047857', marginBottom: 2 }}>
                      {rc.refactorAction}
                    </div>
                    <div className="text-secondary" style={{ fontSize: 12 }}>{rc.content}</div>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </details>
    </div>
  );
}
