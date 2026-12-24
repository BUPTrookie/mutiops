import { Check } from 'lucide-react';
import { formatLatencyUs, formatSpeedup } from '../lib/formatters';
import { computeOperatorProgress } from '../lib/mesh-workbench';
import type { MeshCandidateRecord, MeshSnapshotResult, TaskGetResult } from '../lib/rpc-client';

export interface OverviewPanelProps {
  task: TaskGetResult | null;
  snapshot?: MeshSnapshotResult;
}

function kernelLanguageLabel(kernelLanguage: string): string {
  if (kernelLanguage === 'ascendc') return 'Ascend C';
  if (kernelLanguage === 'tilelang') return 'TileLang';
  return kernelLanguage;
}

function templateShortLabel(templateId: string): string {
  if (templateId === 'forgekernel-whitebox') return '明盒';
  if (templateId === 'forgekernel-blackbox') return '黑盒';
  return '标准';
}

function candidateTone(candidate: MeshCandidateRecord): 'emerald' | 'amber' | 'rose' | 'slate' {
  if (candidate.statusTag === 'dead_end') return 'rose';
  if (candidate.statusTag === 'delivered' || (candidate.verifyOk && candidate.antiCheatClean)) {
    return 'emerald';
  }
  if (candidate.buildOk) return 'amber';
  return 'slate';
}

function formatShape(shape: readonly number[]): string {
  return `[${shape.join(', ')}]`;
}

export function OverviewPanel({ task, snapshot }: OverviewPanelProps) {
  const progress = computeOperatorProgress(snapshot);
  const doneCount = progress.filter((step) => step.status === 'done').length;
  const bestLatency =
    snapshot?.bestCandidate?.medianLatencyUs ??
    task?.checkpoint.bestCandidate?.metrics.medianLatencyUs;

  const specDetail = snapshot?.specDetail;
  const operatorName =
    snapshot?.latestSpecVersion?.operatorName ?? task?.meta.operatorName ?? '—';
  const kernelLanguage =
    snapshot?.latestSpecVersion?.kernelLanguage ?? task?.meta.config.kernelLanguage ?? 'ascendc';
  const templateId =
    snapshot?.templateId ?? task?.meta.config.meshTemplate ?? 'standard-operator';
  const requirementSummary = task?.meta.requirementPrompt?.trim();
  const mathText = specDetail?.mathSpec?.trim() || requirementSummary || '待冻结';
  const mathIsFrozen = Boolean(specDetail?.mathSpec?.trim());

  const rawCandidates = snapshot?.candidates ?? [];
  const candidates = [...rawCandidates].sort((a, b) => {
    const la = a.medianLatencyUs ?? Number.POSITIVE_INFINITY;
    const lb = b.medianLatencyUs ?? Number.POSITIVE_INFINITY;
    if (la !== lb) return la - lb;
    return b.createdAt.localeCompare(a.createdAt);
  });
  const bestCandidateId = snapshot?.bestCandidate?.candidateId;
  const recentRagEvents = [...(snapshot?.recentRagEvents ?? [])].slice(-6).reverse();

  return (
    <div className="overview-panel">
      <section className="overview-card">
        <div className="overview-card-head">
          <span className="overview-card-title">进度</span>
          <span className="overview-card-meta">
            <span className="mono">
              {doneCount}/{progress.length}
            </span>
            {bestLatency !== undefined && (
              <span className="mono">{formatLatencyUs(bestLatency)}</span>
            )}
          </span>
        </div>
        <div className="overview-progress-list">
          {progress.map((step) => (
            <div
              key={step.key}
              className={`overview-progress-step status-${step.status}`}
            >
              <span className={`overview-step-dot status-${step.status}`}>
                {step.status === 'done' && <Check size={10} />}
              </span>
              <span className="overview-step-label">{step.label}</span>
            </div>
          ))}
        </div>
      </section>

      <section className="overview-card">
        <div className="overview-card-head">
          <span className="overview-card-title">算子定义与测试 Shape</span>
        </div>
        <div className="overview-spec-head">
          <span className="overview-op-name">{operatorName}</span>
          <span className="overview-tag mono">{kernelLanguageLabel(kernelLanguage)}</span>
          <span className="overview-tag">{templateShortLabel(templateId)}</span>
        </div>
        <div
          className={`overview-math ${mathIsFrozen ? '' : 'is-placeholder'}`}
          title={mathText}
        >
          {mathText}
        </div>
        {specDetail && specDetail.inputs.length > 0 && (
          <div className="overview-tensor-group">
            <span className="overview-tensor-group-label">输入</span>
            {specDetail.inputs.map((tensor) => (
              <div key={tensor.name} className="overview-tensor-row">
                <span className="overview-tensor-name">{tensor.name}</span>
                <span className="overview-tensor-dtype mono">{tensor.dtype}</span>
                {tensor.targetShapes.length > 0 && (
                  <span className="overview-shape-tags">
                    {tensor.targetShapes.map((shape, index) => (
                      <span key={index} className="overview-shape-tag mono">
                        {formatShape(shape)}
                      </span>
                    ))}
                  </span>
                )}
              </div>
            ))}
          </div>
        )}
        {specDetail && specDetail.outputs.length > 0 && (
          <div className="overview-tensor-group">
            <span className="overview-tensor-group-label">输出</span>
            {specDetail.outputs.map((tensor) => (
              <div key={tensor.name} className="overview-tensor-row">
                <span className="overview-tensor-name">{tensor.name}</span>
                <span className="overview-tensor-dtype mono">{tensor.dtype}</span>
                {tensor.targetShapes.length > 0 && (
                  <span className="overview-shape-tags">
                    {tensor.targetShapes.map((shape, index) => (
                      <span key={index} className="overview-shape-tag mono">
                        {formatShape(shape)}
                      </span>
                    ))}
                  </span>
                )}
              </div>
            ))}
          </div>
        )}
        {specDetail && specDetail.testShapes.length > 0 && (
          <div className="overview-test-shapes">
            <span className="overview-tensor-group-label">测试 Shape</span>
            <span className="overview-shape-tags">
              {specDetail.testShapes.map((shape, index) => (
                <span key={index} className="overview-shape-tag mono">
                  {shape}
                </span>
              ))}
            </span>
          </div>
        )}
      </section>

      <section className="overview-card">
        <div className="overview-card-head">
          <span className="overview-card-title">候选排行</span>
          <span className="overview-card-meta mono">{candidates.length}</span>
        </div>
        {candidates.length === 0 ? (
          <div className="overview-empty">暂无候选</div>
        ) : (
          <div className="overview-leaderboard">
            {candidates.map((candidate) => (
              <div
                key={candidate.candidateId}
                className={`overview-leader-row ${
                  candidate.candidateId === bestCandidateId ? 'best' : ''
                }`}
              >
                <span
                  className={`orca-agent-dot tone-${candidateTone(candidate)}`}
                  aria-label={candidate.statusTag ?? 'candidate'}
                />
                <span className="overview-leader-id mono" title={candidate.candidateId}>
                  {candidate.candidateId}
                </span>
                <span className="overview-leader-latency mono">
                  {formatLatencyUs(candidate.medianLatencyUs)}
                </span>
                <span className="overview-leader-speedup mono">
                  {candidate.speedupVsBase !== undefined
                    ? formatSpeedup(candidate.speedupVsBase)
                    : '—'}
                </span>
                {candidate.sealedGenId && (
                  <span className="overview-seal-badge mono">{candidate.sealedGenId}</span>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {recentRagEvents.length > 0 && (
        <section className="overview-card">
          <div className="overview-card-head">
            <span className="overview-card-title">经验沉淀</span>
            <span className="overview-card-meta mono">{recentRagEvents.length}</span>
          </div>
          <div className="overview-rag-list">
            {recentRagEvents.map((entry) => (
              <div
                key={`${entry.eventSeq}-${entry.docId}`}
                className="overview-rag-row"
                title={entry.title}
              >
                <span
                  className={`orca-agent-dot tone-${
                    entry.collection === 'anti_patterns' ? 'rose' : 'emerald'
                  }`}
                />
                <span className="overview-rag-title">{entry.title}</span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
