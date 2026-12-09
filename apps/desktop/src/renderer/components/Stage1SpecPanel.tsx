import { Lock, Play, RefreshCw, ShieldCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import { formatSci } from '../lib/formatters';
import type { Stage1HumanFeedback, TaskGetResult } from '../lib/rpc-client';

export interface Stage1SpecPanelProps {
  task: TaskGetResult;
  busyAction: string | null;
  onRunStage1: (requirementPrompt?: string) => Promise<void>;
  onReviseStage1: (feedback: Stage1HumanFeedback) => Promise<void>;
  onFreezeStage1: () => Promise<void>;
  onStartExecution: () => Promise<void>;
}

const CATEGORY_TONE: Record<string, string> = {
  normal: 'tone-cyan',
  boundary: 'tone-indigo',
  tail: 'tone-amber',
};

export function Stage1SpecPanel({
  task,
  busyAction,
  onRunStage1,
  onReviseStage1,
  onFreezeStage1,
  onStartExecution,
}: Stage1SpecPanelProps) {
  const [revisionInstruction, setRevisionInstruction] = useState('');
  const [annotationTarget, setAnnotationTarget] = useState('testCases.tail');
  const [annotationComment, setAnnotationComment] = useState('');
  const [annotations, setAnnotations] = useState<Array<{ target: string; comment: string }>>([]);
  const [requirementPrompt, setRequirementPrompt] = useState(
    task.meta.requirementPrompt ?? '',
  );
  const [promptError, setPromptError] = useState<string | null>(null);

  useEffect(() => {
    setRequirementPrompt(task.meta.requirementPrompt ?? '');
    setPromptError(null);
  }, [task.taskId, task.meta.requirementPrompt]);

  const draft = task.stage1Draft;
  const frozen = task.frozenSpec;
  const spec = frozen ?? draft?.specContract;
  const isFrozen =
    task.checkpoint.state !== 'S1_SPEC_DESIGNING' || Boolean(task.checkpoint.frozenManifestSha256);
  const manifestSha256 =
    task.checkpoint.frozenManifestSha256 ?? frozen?.frozenFiles.manifestSha256;
  const showInitialPrompt =
    !draft && task.checkpoint.state === 'S1_SPEC_DESIGNING';

  const submitInitialPrompt = async (): Promise<void> => {
    const prompt = requirementPrompt.trim();
    if (!prompt) {
      setPromptError('请先输入算子需求描述。');
      return;
    }
    setPromptError(null);
    await onRunStage1(prompt);
  };

  const runFromHeader = async (): Promise<void> => {
    const prompt = requirementPrompt.trim() || task.meta.requirementPrompt.trim();
    if (!prompt) {
      setPromptError('请先在 Stage 1 输入算子需求描述。');
      return;
    }
    setPromptError(null);
    await onRunStage1(prompt);
  };

  const handleAddAnnotation = () => {
    if (!annotationComment.trim()) return;
    setAnnotations((prev) => [
      ...prev,
      { target: annotationTarget.trim() || 'specContract', comment: annotationComment.trim() },
    ]);
    setAnnotationComment('');
  };

  const handleSubmitRevision = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!revisionInstruction.trim()) return;
    await onReviseStage1({
      instruction: revisionInstruction.trim(),
      ...(annotations.length > 0 ? { annotations } : {}),
    });
    setRevisionInstruction('');
    setAnnotations([]);
  };

  return (
    <div className="stage-stack">
      {/* Action Bar */}
      <div className="status-strip">
        <div className="status-strip-info">
          <span style={{ fontWeight: 600, color: '#0d0d0d' }}>规格契约</span>
          {isFrozen && manifestSha256 ? (
            <span className="badge tone-emerald mono" title={`SHA-256: ${manifestSha256}`}>
              <Lock size={11} />
              已冻结 · {manifestSha256.slice(0, 12)}
            </span>
          ) : (
            <span className="badge tone-cyan">待确认冻结</span>
          )}
          {spec && (
            <span className="mono text-muted">
              {spec.theoreticalCost.dominantUnit.toUpperCase()} · AI{' '}
              {(spec.theoreticalCost.ops / Math.max(1, spec.theoreticalCost.minBytes)).toFixed(2)}
            </span>
          )}
        </div>

        <div style={{ display: 'flex', gap: 8 }}>
          {!isFrozen && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busyAction !== null}
              onClick={() => void runFromHeader()}
            >
              <RefreshCw size={12} />
              {busyAction === 'stage1:run'
                ? '设计中...'
                : draft
                  ? '重新生成'
                  : '运行 Stage 1'}
            </button>
          )}

          {!isFrozen && draft && (
            <button
              type="button"
              className="btn btn-success btn-sm"
              disabled={busyAction !== null}
              onClick={() => void onFreezeStage1()}
            >
              <ShieldCheck size={12} />
              {busyAction === 'stage1:freeze' ? '冻结中...' : '冻结规格'}
            </button>
          )}

          {task.checkpoint.state === 'S2_SPEC_FROZEN' && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busyAction !== null}
              onClick={() => void onStartExecution()}
            >
              <Play size={12} />
              {busyAction === 'task:run' ? '启动中...' : '启动演进'}
            </button>
          )}
        </div>
      </div>

      {showInitialPrompt && (
        <section className="section-block">
          <div className="section-head">
            <h3>输入算子需求与数学规格</h3>
            <span className="text-muted" style={{ fontSize: 11.5 }}>
              Ctrl+Enter 提交
            </span>
          </div>
          <textarea
            className="textarea"
            rows={6}
            value={requirementPrompt}
            onChange={(e) => {
              setRequirementPrompt(e.target.value);
              if (promptError) setPromptError(null);
            }}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                void submitInitialPrompt();
              }
            }}
            placeholder="请描述算子数学公式、输入输出精度（如 FP16/BF16/FP32）、典型与尾块形状、边界约束等..."
            autoFocus
          />
          {promptError && <div className="banner-error">{promptError}</div>}
          <div
            style={{
              display: 'flex',
              justifyContent: 'flex-end',
              gap: 8,
              marginTop: 8,
            }}
          >
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busyAction !== null || !requirementPrompt.trim()}
              onClick={() => void submitInitialPrompt()}
            >
              <RefreshCw size={12} />
              {busyAction === 'stage1:run'
                ? '设计中...'
                : '生成规格草案（运行 Stage 1）'}
            </button>
          </div>
        </section>
      )}

      {!spec ? (
        showInitialPrompt ? null : (
          <div className="empty-section">
            尚未生成 Stage 1 规格草案。点击右上角「运行 Stage 1」自动生成数学契约与测试用例。
          </div>
        )
      ) : (
        <>
          {/* Math Spec & Signature */}
          <section className="section-block">
            <div className="section-head">
              <h3>数学规格 · {spec.operatorName}</h3>
              <span className="mono text-secondary" style={{ fontSize: 12 }}>
                {spec.inputs.map((i) => `${i.name}:${i.dtype}`).join(', ')} →{' '}
                {spec.outputs.map((o) => `${o.name}:${o.dtype}`).join(', ')}
              </span>
            </div>

            <pre className="code-block" style={{ whiteSpace: 'pre-wrap' }}>
              {spec.mathSpec}
            </pre>

            {draft?.rationale && (
              <p className="spec-rationale">{draft.rationale}</p>
            )}

            <div className="inline-metrics mono">
              <span>Ops: {formatSci(spec.theoreticalCost.ops)}</span>
              <span>minBytes: {formatSci(spec.theoreticalCost.minBytes)} B</span>
              <span>
                AI: {(spec.theoreticalCost.ops / Math.max(1, spec.theoreticalCost.minBytes)).toFixed(2)}
              </span>
              <span>{spec.operatorCategory ?? 'custom'}</span>
            </div>
          </section>

          {/* Test Cases Table */}
          {draft?.testCases && (
            <section className="section-block">
              <div className="section-head">
                <h3>测试用例矩阵 ({draft.testCases.cases.length})</h3>
                <span className="mono text-muted" style={{ fontSize: 11.5 }}>
                  seed={draft.testCases.randomSeed}
                </span>
              </div>
              <div className="table-scroll-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Case</th>
                      <th>类别</th>
                      <th>Shape</th>
                      <th>分布</th>
                      <th>说明</th>
                    </tr>
                  </thead>
                  <tbody>
                    {draft.testCases.cases.map((tc) => (
                      <tr key={tc.caseId}>
                        <td className="mono" style={{ fontWeight: 600 }}>
                          {tc.caseId}
                        </td>
                        <td>
                          <span className={`badge ${CATEGORY_TONE[tc.category] ?? 'tone-slate'}`}>
                            {tc.category}
                          </span>
                        </td>
                        <td className="mono" style={{ fontSize: 11.5 }}>
                          {Object.entries(
                            tc.inputShapes ??
                              Object.fromEntries((tc.inputs ?? []).map((t) => [t.name, t.shape])),
                          )
                            .map(([name, shape]) => `${name}=[${shape.join('×')}]`)
                            .join(' ')}
                        </td>
                        <td className="mono text-secondary">{tc.distribution}</td>
                        <td className="text-secondary">{tc.description ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {/* Collapsible Double-Golden Thresholds */}
          <details className="clean-details">
            <summary>
              <span>双标杆精度门禁阈值 (Eq 4-1 &amp; Eq 4-2)</span>
              <span className="mono text-muted">
                τ={formatSci(spec.accuracyPolicy.tau)} · η={formatSci(spec.accuracyPolicy.eta)} · msSanitizer{' '}
                {spec.accuracyPolicy.requireSanitizerZeroError ? '强制零异常' : '可选'}
              </span>
            </summary>
            <div className="clean-details-body">
              <div className="inline-metrics mono" style={{ marginBottom: 8 }}>
                <span>τ={formatSci(spec.accuracyPolicy.tau)}</span>
                <span>δ={formatSci(spec.accuracyPolicy.delta)}</span>
                <span>η={formatSci(spec.accuracyPolicy.eta)}</span>
                <span>
                  k/k_rmse={spec.accuracyPolicy.k}/{spec.accuracyPolicy.kRmse}
                </span>
                <span>ε_rmse={formatSci(spec.accuracyPolicy.epsRmse)}</span>
                <span>ε_EB={formatSci(spec.accuracyPolicy.epsEb)}</span>
              </div>
              <div className="text-secondary" style={{ fontSize: 11.5 }}>
                <div>• Eq 4-1 (|G_i| ≥ τ): |M_i - G_i|/|G_i| ≤ max(k·|B_i - G_i|/|G_i|, η)</div>
                <div>• Eq 4-2: RMSE(M,G) ≤ max(k_rmse·RMSE(B,G), ε_rmse) 且 |EB(M,G)| ≤ ε_EB</div>
              </div>
            </div>
          </details>

          {/* Collapsible Reference Python Script */}
          {draft?.goldenScriptContent && (
            <details className="clean-details">
              <summary>
                <span>双标杆参考 Python 脚本 (FP64 Golden + Baseline)</span>
                <span className="mono text-muted">
                  {draft.goldenScriptContent.split(/\r?\n/).length} 行
                </span>
              </summary>
              <div className="clean-details-body">
                <pre className="code-block">{draft.goldenScriptContent}</pre>
              </div>
            </details>
          )}

          {/* Revision Form (only before freeze) */}
          {!isFrozen && draft && (
            <section className="section-block">
              <div className="section-head">
                <h3>修订规格</h3>
              </div>

              <details className="clean-details" style={{ marginBottom: 10 }}>
                <summary>
                  <span>局部 Batch 批注 ({annotations.length})</span>
                </summary>
                <div className="clean-details-body">
                  <div className="inline-form-wrap">
                    <input
                      className="input mono"
                      style={{ flex: '0 1 150px', minWidth: 110 }}
                      value={annotationTarget}
                      onChange={(e) => setAnnotationTarget(e.target.value)}
                      placeholder="testCases.tail"
                    />
                    <input
                      className="input"
                      style={{ flex: '1 1 160px', minWidth: 140 }}
                      value={annotationComment}
                      onChange={(e) => setAnnotationComment(e.target.value)}
                      placeholder="局部批注（如：增加 32B 非对齐尾块用例）"
                    />
                    <button type="button" className="btn btn-sm" onClick={handleAddAnnotation}>
                      + 添加
                    </button>
                  </div>

                  {annotations.length > 0 && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
                      {annotations.map((ann, idx) => (
                        <span key={`${ann.target}-${idx}`} className="badge tone-amber">
                          <span className="mono">[{ann.target}]</span> {ann.comment}
                          <button
                            type="button"
                            onClick={() =>
                              setAnnotations((prev) => prev.filter((_, i) => i !== idx))
                            }
                            style={{ background: 'transparent', border: 'none', color: 'inherit', marginLeft: 4, padding: 0 }}
                          >
                            ×
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </details>

              <form onSubmit={(e) => void handleSubmitRevision(e)} className="ask-form">
                <input
                  className="input"
                  value={revisionInstruction}
                  onChange={(e) => setRevisionInstruction(e.target.value)}
                  placeholder="输入整体修订意见，例如：将 tail 用例扩展到 [33, 4099]..."
                />
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={busyAction !== null || !revisionInstruction.trim()}
                >
                  {busyAction === 'stage1:revise' ? '修订中...' : '提交修订'}
                </button>
              </form>
            </section>
          )}
        </>
      )}
    </div>
  );
}
