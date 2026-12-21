import { CheckCircle2, Clock, PencilLine } from 'lucide-react';
import { useMemo } from 'react';
import type { TaskGetResult } from '../lib/rpc-client';

/** Pull the leading assignment (e.g. "z = x + y") out of a prose math spec. */
function extractDisplayFormula(mathSpec: string): { formula?: string; details?: string } {
  const trimmed = mathSpec.trim();
  if (!trimmed) return {};
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const firstLine = lines[0] ?? '';
  const singleLine = lines.length === 1;
  const equation = firstLine.match(
    /[A-Za-z_][\w[\]]*(?:\s*\[[^\]]*\])?\s*=\s*[^,;.]+(?:\s*[+\-*/]\s*[^,;.]+)*/,
  );
  if (equation) {
    return {
      formula: equation[0].trim(),
      ...(singleLine ? {} : { details: trimmed }),
    };
  }
  if (singleLine) {
    return { formula: trimmed };
  }
  return { formula: firstLine, details: lines.slice(1).join('\n') };
}

export interface Stage1SpecPanelProps {
  task: TaskGetResult;
  onReopenStage1?: () => void;
  reopening?: boolean;
}

export function Stage1SpecPanel({ task, onReopenStage1, reopening = false }: Stage1SpecPanelProps) {
  const draft = task.stage1Draft;
  const frozen = task.frozenSpec;
  const spec =
    task.checkpoint.state === 'S1_SPEC_DESIGNING'
      ? draft?.specContract ?? frozen
      : frozen ?? draft?.specContract;
  const isFrozen =
    task.checkpoint.state !== 'S1_SPEC_DESIGNING' || Boolean(task.checkpoint.frozenManifestSha256);
  const canReopen = isFrozen && Boolean(onReopenStage1) && !reopening;
  const manifestSha256 =
    task.checkpoint.frozenManifestSha256 ?? frozen?.frozenFiles.manifestSha256;
  const requirementText = task.meta.requirementPrompt.trim();

  const mathSpecText = spec?.mathSpec?.trim() ?? '';
  const displayFormula = useMemo(() => extractDisplayFormula(mathSpecText), [mathSpecText]);
  const testCases = draft?.testCases?.cases ?? [];

  const paramRangeText = (name: string, targetShapes: readonly number[][]): string => {
    const caseShapes = testCases
      .map((tc) => tc.inputShapes?.[name] ?? tc.inputs?.find((t) => t.name === name)?.shape)
      .filter((s): s is number[] => Array.isArray(s) && s.length > 0);
    const shapes = caseShapes.length > 0 ? caseShapes : targetShapes.map((s) => [...s]);
    if (shapes.length === 0) return '—';
    const rank = shapes[0]!.length;
    if (!shapes.every((s) => s.length === rank)) {
      return Array.from(new Set(shapes.map((s) => s.join('×')))).join(' / ');
    }
    return shapes[0]!
      .map((_, dim) => {
        const values = shapes.map((s) => s[dim]!);
        const min = Math.min(...values);
        const max = Math.max(...values);
        return min === max ? String(min) : `${min}–${max}`;
      })
      .join(' × ');
  };

  return (
    <div className="stage-stack">
      <div className="status-strip">
        <div className="status-strip-info">
          <span style={{ fontWeight: 600, color: '#0d0d0d' }}>规格契约</span>
          {isFrozen ? (
            <span
              className="badge tone-emerald"
              title={manifestSha256 ? `SHA-256: ${manifestSha256}` : undefined}
            >
              <CheckCircle2 size={12} />
              已冻结
            </span>
          ) : (
            <span className="badge tone-amber">
              <Clock size={12} />
              待冻结
            </span>
          )}
        </div>

        <span className="text-muted" style={{ fontSize: 12 }}>
          {!spec
            ? '在下方对话框输入算子需求，直接开始 Stage 1 设计'
            : !isFrozen
              ? '在下方对话中发送修订意见；发送「冻结规格」确认冻结'
              : '规格已冻结；如需修改可重新打开 Stage 1，确认后再次冻结'}
        </span>

        {canReopen && (
          <button
            type="button"
            className="btn btn-sm"
            onClick={onReopenStage1}
            disabled={reopening}
            title="归档当前 Stage 2/3 产物并回到 Stage 1 修订规格"
          >
            <PencilLine size={12} />
            {reopening ? '正在打开…' : '重新打开修改'}
          </button>
        )}
      </div>

      {requirementText.length > 0 && (
        <section className="section-block">
          <div className="section-head">
            <h3>原始需求</h3>
          </div>
          <div className="spec-details-text" style={{ whiteSpace: 'pre-wrap' }}>
            {requirementText}
          </div>
        </section>
      )}

      {!spec ? (
        <div className="empty-section">
          {requirementText
            ? '尚未生成 Stage 1 规格草案。在下方对话中发送需求或「重新生成」，Agent 会生成数学契约与测试用例。'
            : '在下方对话框直接输入算子需求与数学规格，Agent 会据此开始 Stage 1 设计并生成规格草案。'}
        </div>
      ) : (
        <>
          {/* Formula */}
          <section className="section-block">
            <div className="section-head">
              <h3>公式</h3>
            </div>

            <div className="spec-formula" role="figure" aria-label="算子数学公式">
              {displayFormula.formula ?? '—'}
            </div>

            {displayFormula.details && (
              <details className="clean-details" style={{ marginTop: 10 }}>
                <summary>
                  <span>数学规格详情</span>
                </summary>
                <div className="clean-details-body">
                  <div className="spec-details-text">{displayFormula.details}</div>
                </div>
              </details>
            )}
          </section>

          {/* Parameter Ranges Table */}
          <section className="section-block">
            <div className="section-head">
              <h3>参数范围</h3>
            </div>
            <div className="table-scroll-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>输入参数</th>
                    <th>数据类型</th>
                    <th>范围</th>
                  </tr>
                </thead>
                <tbody>
                  {spec.inputs.map((input) => (
                    <tr key={input.name}>
                      <td className="mono" style={{ fontWeight: 600 }}>
                        {input.name}
                      </td>
                      <td className="mono" style={{ fontSize: 11.5 }}>
                        {input.dtype}
                      </td>
                      <td className="mono" style={{ fontSize: 11.5 }}>
                        {paramRangeText(input.name, input.targetShapes)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
