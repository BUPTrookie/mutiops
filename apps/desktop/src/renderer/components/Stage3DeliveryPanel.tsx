import { CheckCircle2, Download, FolderOpen, ShieldAlert } from 'lucide-react';
import { useState } from 'react';
import { isElectronEnv, openLocalPath } from '../lib/desktop-bridge';
import {
  formatLatencyUs,
  formatPct,
  formatSci,
  formatSpeedup,
} from '../lib/formatters';
import type {
  TaskDeliveryExportResult,
  TaskDeliveryInspectResult,
  TaskGetResult,
} from '../lib/rpc-client';

export interface Stage3DeliveryPanelProps {
  task: TaskGetResult;
  delivery?: TaskDeliveryInspectResult;
  busyAction: string | null;
  onExportDelivery: (targetDir: string, overwrite: boolean) => Promise<TaskDeliveryExportResult>;
}

export function Stage3DeliveryPanel({
  task,
  delivery,
  busyAction,
  onExportDelivery,
}: Stage3DeliveryPanelProps) {
  const [targetDir, setTargetDir] = useState(`./exports/${task.taskId}`);
  const [overwrite, setOverwrite] = useState(true);
  const [exportResult, setExportResult] = useState<TaskDeliveryExportResult | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  const report = delivery?.report ?? task.deliveryReport;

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

  const checks = report
    ? [
        {
          id: 'accuracy',
          label: '精度',
          passed: report.accuracy.passed,
          detail: `${report.accuracy.cases.length} 个用例 · maxRel ${formatSci(
            report.accuracy.worstMaxRelError,
          )} · RMSE ${formatSci(report.accuracy.worstRmse)}`,
        },
        {
          id: 'performance',
          label: '性能',
          passed: report.perfTargetMet,
          detail: `${formatLatencyUs(report.streamTiming.medianLatencyUs)} · ${formatSpeedup(
            report.roofline.speedup,
          )} · η ${formatPct(report.roofline.etaHw)}`,
        },
        {
          id: 'memory',
          label: '内存',
          passed: report.sanitizer.zeroError,
          detail:
            report.sanitizer.issueCount === 0
              ? 'msSanitizer 0 异常'
              : `msSanitizer ${report.sanitizer.issueCount} 处异常`,
        },
        {
          id: 'semantic',
          label: '语义',
          passed: report.semanticAudit.verdict === 'pass',
          detail:
            report.semanticAudit.verdict === 'pass'
              ? '独立语义审计无违规'
              : `发现 ${report.semanticAudit.violations.length} 处违规`,
        },
      ]
    : [];
  const allPassed = checks.length > 0 && checks.every((c) => c.passed);
  const failures = report
    ? [
        ...report.sanitizer.issues.map(
          (issue) => `[内存/${issue.kind}] ${issue.message}`,
        ),
        ...report.semanticAudit.violations.map(
          (v) => `[语义/${v.rule}] ${v.file}: ${v.explanation}`,
        ),
      ]
    : [];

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
          <div className="status-strip">
            <div className="status-strip-info">
              <span style={{ fontWeight: 600, color: '#0d0d0d' }}>复验结论</span>
              <span className={`badge ${allPassed ? 'tone-emerald' : 'tone-rose'}`}>
                {allPassed ? (
                  <CheckCircle2 size={12} />
                ) : (
                  <ShieldAlert size={12} />
                )}
                {allPassed ? '四项检查全部通过' : '存在未达标项'}
              </span>
            </div>

            <span className="mono text-muted" style={{ fontSize: 11.5 }}>
              Attempt #{report.attempt} · {report.candidateRef}
            </span>
          </div>

          <div className="table-scroll-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>检查项</th>
                  <th>结论</th>
                  <th>关键指标</th>
                </tr>
              </thead>
              <tbody>
                {checks.map((check) => (
                  <tr key={check.id}>
                    <td style={{ fontWeight: 600 }}>{check.label}</td>
                    <td>
                      <span
                        className={`badge ${check.passed ? 'tone-emerald' : 'tone-rose'}`}
                      >
                        {check.passed ? '达标' : '未达标'}
                      </span>
                    </td>
                    <td className="mono" style={{ fontSize: 11.5 }}>
                      {check.detail}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {failures.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {failures.map((line, idx) => (
                <div key={idx} className="banner-error mono">
                  {line}
                </div>
              ))}
            </div>
          )}
        </>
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
