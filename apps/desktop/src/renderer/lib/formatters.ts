import type { CandidateMetrics, TaskLifecycleState } from '@multiops/contracts';

export interface StateBadgeMeta {
  short: string;
  concise: string;
  label: string;
  tone: 'cyan' | 'indigo' | 'amber' | 'orange' | 'rose' | 'violet' | 'emerald' | 'slate';
}

export const TASK_STATE_META: Record<TaskLifecycleState, StateBadgeMeta> = {
  S1_SPEC_DESIGNING: { short: 'S1', concise: '规格设计', label: 'S1 规格设计', tone: 'cyan' },
  S2_SPEC_FROZEN: { short: 'S2', concise: '契约冻结', label: 'S2 契约冻结', tone: 'indigo' },
  S3_SELF_ITERATING: { short: 'S3', concise: '双循环演进', label: 'S3 双循环演进', tone: 'amber' },
  S4_INTERRUPTED: { short: 'S4', concise: '已中断', label: 'S4 已中断', tone: 'orange' },
  S5_REJECTED_REWORK: { short: 'S5', concise: '退回返修', label: 'S5 退回返修', tone: 'rose' },
  S6_VERIFYING: { short: 'S6', concise: '门禁审计', label: 'S6 门禁审计', tone: 'violet' },
  S7_DELIVERED: { short: 'S7', concise: '已交付', label: 'S7 已交付', tone: 'emerald' },
  S8_BUDGET_STOP: { short: 'S8', concise: '预算停止', label: 'S8 预算停止', tone: 'slate' },
};

export function formatLatencyUs(val?: number): string {
  if (val === undefined || !Number.isFinite(val)) return '—';
  return val >= 100 ? `${val.toFixed(1)} μs` : `${val.toFixed(2)} μs`;
}

export function formatTokenCount(val?: number): string {
  if (val === undefined || !Number.isFinite(val)) return '—';
  if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(2)}M`;
  if (val >= 1000) return `${(val / 1000).toFixed(1)}k`;
  return `${Math.round(val)}`;
}

export function formatPct(ratio?: number): string {
  if (ratio === undefined || !Number.isFinite(ratio)) return '—';
  return `${(ratio * 100).toFixed(1)}%`;
}

export function formatSpeedup(val?: number): string {
  if (val === undefined || !Number.isFinite(val)) return '—';
  return `${val.toFixed(2)}×`;
}

export function formatSci(val?: number): string {
  if (val === undefined || !Number.isFinite(val)) return '—';
  if (val === 0) return '0';
  if (Math.abs(val) < 1e-3 || Math.abs(val) >= 1e5) {
    return val.toExponential(2);
  }
  return val.toFixed(5);
}

export function formatDurationMs(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

export function formatTimeShort(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

export function parseCandidateMetrics(raw: unknown): CandidateMetrics | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.accuracyPassed !== 'boolean' || typeof obj.sanitizerZeroError !== 'boolean') {
    return undefined;
  }
  return obj as unknown as CandidateMetrics;
}

export function formatStrategyShort(strategyId: string): string {
  if (strategyId === 'forge-ascend-loop') return 'Forge-Ascend DAG';
  if (strategyId === 'leader-subagent-dual-loop') return 'Dual-Loop';
  return strategyId;
}

export function formatStrategyDisplayName(strategyId: string, fallbackName?: string): string {
  if (strategyId === 'forge-ascend-loop') return 'Forge-Ascend DAG 双层优化';
  if (strategyId === 'leader-subagent-dual-loop') return 'Leader-Subagent 双循环演化';
  return fallbackName ?? strategyId;
}
