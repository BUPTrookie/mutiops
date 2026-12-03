import { CheckCircle2, Download, FolderOpen, ShieldAlert } from 'lucide-react';
import { useState } from 'react';
import { isElectronEnv, openLocalPath } from '../lib/desktop-bridge';
import {
  formatDurationMs,
  formatLatencyUs,
  formatPct,
  formatSci,
  formatSpeedup,
} from '../lib/formatters';
import type {
  TaskDeliveryExportResult,
  TaskDeliveryInspectResult,
  TaskGetResult,
  WorkflowEventEnvelope,
} from '../lib/rpc-client';

export interface Stage3DeliveryPanelProps {
  task: TaskGetResult;
  delivery?: TaskDeliveryInspectResult;
  events: WorkflowEventEnvelope[];
  busyAction: string | null;
  onExportDelivery: (targetDir: string, overwrite: boolean) => Promise<TaskDeliveryExportResult>;
}

export function Stage3DeliveryPanel({
  task,
  delivery,
  events,
  busyAction,
  onExportDelivery,
}: Stage3DeliveryPanelProps) {
  const [targetDir, setTargetDir] = useState(`./exports/${task.taskId}`);
  const [overwrite, setOverwrite] = useState(true);
  const [exportResult, setExportResult] = useState<TaskDeliveryExportResult | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  const report = delivery?.report ?? task.deliveryReport;

  const rejectionEvents = events
    .filter(
      (ev) =>
        ev.type === 'stage3.gate_result' &&
        ev.payload &&
        typeof ev.payload === 'object' &&
        (ev.payload as { passed?: boolean }).passed === false,
    )
    .reverse();

  const handleExport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetDir.trim()) return;
    setExportError(null);
    try {
      const res = await onExportDelivery(targetDir.trim(), overwrite);
      setExportResult(res);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="stage-stack">
      {!report ? (
        <div className="empty-section">
          {task.checkpoint.state === 'S8_BUDGET_STOP'
            ? '任务在预算上限触发 S8_BUDGET_STOP，可在下方查看已归档文件。'
            : 'Stage 3 Clean Build 门禁与语义审计尚未产出报告。'}
        </div>
      ) : (
        <>
          {/* Gate Summary Strip */}
          <div className="status-strip">
            <div className="status-strip-info">
              <span
                className={`badge ${
                  report.cleanBuild.passed && report.accuracy.passed && report.sanitizer.zeroError
                    ? 'tone-emerald'
                    : 'tone-rose'
                }`}
              >
                Clean Build {report.cleanBuild.passed ? 'PASS' : 'FAIL'}
              </span>
              <span className={`badge ${report.sanitizer.zeroError ? 'tone-emerald' : 'tone-rose'}`}>
                msSanitizer {report.sanitizer.issueCount} 异常
              </span>
              <span className="mono" style={{ fontWeight: 600 }}>
                {formatLatencyUs(report.streamTiming.medianLatencyUs)}
              </span>
              <span className="mono text-secondary">
                {formatSpeedup(report.roofline.speedup)} · η {formatPct(report.roofline.etaHw)}
              </span>
            </div>

            <span className="mono text-muted" style={{ fontSize: 11.5 }}>
              Attempt #{report.attempt} · {report.candidateRef}
            </span>
          </div>

          {/* Accuracy Cases Table */}
          <section className="section-block">
            <div className="section-head">
              <h3>精度门禁用例 ({report.accuracy.cases.length})</h3>
              <span className="mono text-muted" style={{ fontSize: 11.5 }}>
                maxRel {formatSci(report.accuracy.worstMaxRelError)} · RMSE{' '}
                {formatSci(report.accuracy.worstRmse)} · |EB| {formatSci(report.accuracy.worstAbsErrorBalance)}
              </span>
            </div>

            <div className="table-scroll-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>用例</th>
                    <th>结果</th>
                    <th>MaxRelErr</th>
                    <th>RMSE</th>
                    <th>EB</th>
                  </tr>
                </thead>
                <tbody>
                  {report.accuracy.cases.map((c) => (
                    <tr key={c.caseId}>
                      <td className="mono">{c.caseId}</td>
                      <td>
                        <span className={`badge ${c.passed ? 'tone-emerald' : 'tone-rose'}`}>
                          {c.passed ? 'PASS' : 'FAIL'}
                        </span>
                      </td>
                      <td className="mono">{formatSci(c.maxRelError)}</td>
                      <td className="mono">{formatSci(c.rmse)}</td>
                      <td className="mono">{formatSci(c.errorBalance)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* Semantic Audit Conclusion */}
          <section className="section-block">
            <div className="section-head">
              <h3>
                {report.semanticAudit.verdict === 'pass' ? (
                  <CheckCircle2 size={14} color="#047857" />
                ) : (
                  <ShieldAlert size={14} color="#b91c1c" />
                )}
                独立语义审计结论
              </h3>
              <span
                className={`badge ${
                  report.semanticAudit.verdict === 'pass' ? 'tone-emerald' : 'tone-rose'
                }`}
              >
                {report.semanticAudit.verdict.toUpperCase()}
              </span>
            </div>

            <p style={{ margin: '0 0 8px', fontSize: 13, color: '#0d0d0d', lineHeight: 1.6 }}>
              {report.semanticAudit.summary}
            </p>

            <div className="inline-metrics mono" style={{ marginBottom: 8 }}>
              <span>
                Roofline: {report.roofline.regime} (AI={report.roofline.operationalIntensity.toFixed(2)})
              </span>
              <span>
                Build: {formatDurationMs(report.cleanBuild.durationMs)} · {report.environment.npuDeviceName}
              </span>
              {report.semanticAudit.checkedFiles && (
                <span>审计文件 {report.semanticAudit.checkedFiles.length} 个</span>
              )}
            </div>

            {report.semanticAudit.violations.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {report.semanticAudit.violations.map((v, i) => (
                  <div key={i} className="banner-error mono">
                    [{v.rule}] {v.file}: {v.explanation}
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {/* Collapsible Rejection Diagnostic History */}
      {(task.checkpoint.latestRejection || rejectionEvents.length > 0) && (
        <details className="clean-details">
          <summary>
            <span>退回诊断记录 ({rejectionEvents.length || 1})</span>
            {task.checkpoint.latestRejection && (
              <span className="mono" style={{ color: '#b91c1c' }}>
                {task.checkpoint.latestRejection.failedGates.join(', ')}
              </span>
            )}
          </summary>
          <div className="clean-details-body">
            {task.checkpoint.latestRejection && (
              <div style={{ marginBottom: 8 }}>
                <div className="mono" style={{ fontSize: 12, fontWeight: 600, color: '#b91c1c', marginBottom: 4 }}>
                  Attempt #{task.checkpoint.latestRejection.attempt} ·{' '}
                  {task.checkpoint.latestRejection.candidateRef}
                </div>
                {task.checkpoint.latestRejection.deterministicFindings.buildErrorSummary && (
                  <pre className="code-block" style={{ maxHeight: 140 }}>
                    {task.checkpoint.latestRejection.deterministicFindings.buildErrorSummary}
                  </pre>
                )}
              </div>
            )}
          </div>
        </details>
      )}

      {/* Export Delivery */}
      <section className="section-block">
        <div className="section-head">
          <h3>交付包导出</h3>
          {delivery && (
            <span className="mono text-muted" style={{ fontSize: 11.5 }}>
              {delivery.files.length} 个文件
            </span>
          )}
        </div>

        <form
          onSubmit={(e) => void handleExport(e)}
          className="inline-form-wrap"
        >
          <input
            className="input mono"
            style={{ flex: '1 1 180px', minWidth: 140 }}
            value={targetDir}
            onChange={(e) => setTargetDir(e.target.value)}
            placeholder="导出目录路径，例如 D:/exports/rmsnorm"
          />
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
            <input
              type="checkbox"
              checked={overwrite}
              onChange={(e) => setOverwrite(e.target.checked)}
            />
            覆盖
          </label>
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            disabled={!delivery?.exists || busyAction !== null || !targetDir.trim()}
          >
            <Download size={12} />
            {busyAction === 'delivery:export' ? '导出中...' : '一键导出'}
          </button>
        </form>

        {exportError && <div className="banner-error" style={{ marginTop: 8 }}>{exportError}</div>}

        {exportResult && (
          <div className="banner-info" style={{ marginTop: 8, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span>
              已导出 <strong>{exportResult.fileCount}</strong> 个文件至{' '}
              <code className="mono">{exportResult.exportedDir}</code>
            </span>
            {isElectronEnv() && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void openLocalPath(exportResult.exportedDir)}
              >
                <FolderOpen size={12} /> 打开
              </button>
            )}
          </div>
        )}

        {delivery?.exists && delivery.files.length > 0 && (
          <div className="mono text-muted" style={{ fontSize: 11, marginTop: 8, lineHeight: 1.7 }}>
            {delivery.files.map((f) => f.relPath).join(' · ')}
          </div>
        )}
      </section>
    </div>
  );
}
