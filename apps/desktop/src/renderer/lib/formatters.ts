import type { TaskLifecycleState } from '@multiops/contracts';

export interface StateBadgeMeta {
  short: string;
  concise: string;
  label: string;
  tone: 'cyan' | 'indigo' | 'amber' | 'orange' | 'rose' | 'violet' | 'emerald' | 'slate';
}

export const TASK_STATE_META: Partial<Record<TaskLifecycleState, StateBadgeMeta>> = {
  S1_SPEC_DESIGNING: { short: 'S1', concise: '规格设计', label: 'S1 规格设计', tone: 'cyan' },
  S2_SPEC_FROZEN: { short: 'S2', concise: '契约冻结', label: 'S2 契约冻结', tone: 'indigo' },
  S3_SELF_ITERATING: { short: 'S3', concise: '双循环演进', label: 'S3 双循环演进', tone: 'amber' },
  S4_INTERRUPTED: { short: 'S4', concise: '已中断', label: 'S4 已中断', tone: 'orange' },
  S5_REJECTED_REWORK: { short: 'S5', concise: '退回返修', label: 'S5 退回返修', tone: 'rose' },
  S6_VERIFYING: { short: 'S6', concise: '门禁审计', label: 'S6 门禁审计', tone: 'violet' },
  S7_DELIVERED: { short: 'S7', concise: '已交付', label: 'S7 已交付', tone: 'emerald' },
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

export function formatTimeShort(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}
