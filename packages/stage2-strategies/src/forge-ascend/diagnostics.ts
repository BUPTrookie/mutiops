import type {
  BinaryInspectionResult,
  CandidateMetrics,
  FrozenSpecContract,
} from '@multiops/contracts';
import {
  DEFAULT_ASCEND_950DT_B_PEAK_BYTES_PER_SEC,
  DEFAULT_ASCEND_950DT_P_PEAK_OPS_PER_SEC,
} from './config.js';
import { computeRooflineFloorUs } from './dag.js';
import type { AscendRoundTraceEntry, DeadEndDirection } from './types.js';

function fmtNum(val: number | undefined, digits = 2): string {
  return val !== undefined && Number.isFinite(val) ? val.toFixed(digits) : 'n/a';
}

function fmtPct(ratio: number | undefined): string {
  return ratio !== undefined && Number.isFinite(ratio) ? `${(ratio * 100).toFixed(1)}%` : 'n/a';
}

/**
 * Mechanically generate an objective Markdown profiling ledger table from round trace entries.
 * Separates measured msprof hardware counters from subjective LLM narrative.
 */
export function renderMsprofTraceTable(trace: readonly AscendRoundTraceEntry[]): string {
  const header =
    '| Round | Branch | Decisions | lat_us | etaHw | Cube% | Vec% | MTE% | Scalar% | Bubble% | MemAmp | Verdict |';
  const separator =
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |';

  if (trace.length === 0) {
    return [header, separator, '| - | - | (no rounds recorded) | - | - | - | - | - | - | - | - | - |'].join('\n');
  }

  const rows = trace.map((entry) => {
    const pkgTag = entry.packageProgress
      ? ` (part ${entry.packageProgress.k} of ${entry.packageProgress.n})`
      : '';
    const decisionsCol = `${entry.decisionIds.join(',') || '-'}${pkgTag}`;
    const m = entry.metrics;
    const p = m?.profiling;
    const latUs = fmtNum(m?.medianLatencyUs ?? p?.medianLatencyUs, 2);
    const etaHw = fmtNum(m?.etaHw ?? m?.roofline?.etaHw, 3);
    const cube = fmtPct(p?.cubeUtil);
    const vec = fmtPct(p?.vectorUtil);
    const mte = fmtPct(p?.mteRatio);
    const scalar = fmtPct(p?.scalarRatio);
    const bubble = fmtPct(p?.bubbleRatio);
    const memAmp = fmtNum(p?.memoryAmplification, 2);
    const verdictCol = entry.failureSignature
      ? `${entry.verdict} (${entry.failureSignature})`
      : entry.verdict;

    return `| ${entry.round} | ${entry.branchId} | ${decisionsCol} | ${latUs} | ${etaHw} | ${cube} | ${vec} | ${mte} | ${scalar} | ${bubble} | ${memAmp} | ${verdictCol} |`;
  });

  return [header, separator, ...rows].join('\n');
}

/**
 * Render a compact single-line-per-entry failure memory forbidding repeated dead-end explorations.
 */
export function renderReflectSummary(
  deadEnds: readonly DeadEndDirection[],
  reopenedCount: number,
): string {
  if (deadEnds.length === 0) {
    return `Reflect Memory (reopened=${reopenedCount}, deadEnds=0): none.`;
  }

  const lines = deadEnds.map(
    (d) =>
      `[dead end] R${d.round} locus=${d.locus} | direction="${d.direction}" | reason="${d.reason}" — DO NOT REVISIT`,
  );
  return [`Reflect Memory (reopened=${reopenedCount}, deadEnds=${deadEnds.length}):`, ...lines].join(
    '\n',
  );
}

/**
 * Mechanically compute theoretical arithmetic intensity, optimistic hardware floor `t_floor_us`,
 * and deterministic bottleneck classification (`OVERLAP-BOUND`, `SCALAR-BOUND`, `MTE-BOUND`, etc.).
 */
export function renderRooflineAnalysis(
  contract: Readonly<FrozenSpecContract>,
  latestMetrics: CandidateMetrics | undefined,
  pPeak = DEFAULT_ASCEND_950DT_P_PEAK_OPS_PER_SEC,
  bPeak = DEFAULT_ASCEND_950DT_B_PEAK_BYTES_PER_SEC,
): string {
  const floor = computeRooflineFloorUs(contract, pPeak, bPeak);
  const measuredUs = latestMetrics?.medianLatencyUs ?? latestMetrics?.profiling?.medianLatencyUs;
  const etaHw = latestMetrics?.etaHw ?? latestMetrics?.roofline?.etaHw;

  const flags: string[] = [];
  const p = latestMetrics?.profiling;
  if (p) {
    if (
      p.bubbleRatio >= 0.2 ||
      p.primaryBottleneck === 'pipeline_bubble' ||
      p.primaryBottleneck === 'sync_overhead'
    ) {
      flags.push(`OVERLAP-BOUND (bubble=${(p.bubbleRatio * 100).toFixed(1)}%)`);
    }
    if (p.scalarRatio >= 0.15) {
      flags.push(`SCALAR-BOUND (scalar=${(p.scalarRatio * 100).toFixed(1)}%)`);
    }
    if (
      p.mteRatio >= 0.45 ||
      p.memoryAmplification >= 2.0 ||
      p.primaryBottleneck === 'memory_gm_ub'
    ) {
      flags.push(
        `MTE-BOUND (mte=${(p.mteRatio * 100).toFixed(1)}%, memAmp=${p.memoryAmplification.toFixed(2)}x)`,
      );
    }
    if (flags.length === 0) {
      if (p.primaryBottleneck === 'compute_cube' || p.primaryBottleneck === 'compute_vector') {
        flags.push(`COMPUTE-BOUND (${p.primaryBottleneck})`);
      } else {
        flags.push('BALANCED');
      }
    }
  } else {
    flags.push(`THEORETICAL-${floor.regime.toUpperCase()}`);
  }

  const lines = [
    `### Mechanical Roofline & Bottleneck Analysis`,
    `- Theoretical AI: ${floor.arithmeticIntensity.toFixed(2)} Ops/Byte (ridge=${floor.ridgePoint.toFixed(1)} Ops/Byte, regime=${floor.regime})`,
    `- Optimistic Hardware Floor t_floor_us: ${floor.tFloorUs.toFixed(3)} us (opsFloor=${floor.opsFloorUs.toFixed(3)} us, bytesFloor=${floor.bytesFloorUs.toFixed(3)} us)`,
    `- Measured Latency: ${measuredUs !== undefined ? `${measuredUs.toFixed(2)} us` : 'n/a'} | etaHw: ${etaHw !== undefined ? etaHw.toFixed(3) : 'n/a'}`,
    `- Mechanical Classification: ${flags.join(' | ')}`,
  ];

  if (floor.targetLatencyUs !== undefined) {
    lines.push(
      `- Target Latency: ${floor.targetLatencyUs.toFixed(2)} us (${floor.infeasible ? 'INFEASIBLE: t_floor_us > 1.2 * targetLatencyUs' : 'feasible vs hardware floor'})`,
    );
  }

  return lines.join('\n');
}

/**
 * Render a source-free SASS capability profile for Teacher diagnostics.
 */
export function renderBinaryInspectionSummary(
  inspection?: BinaryInspectionResult,
): string {
  if (!inspection) {
    return '### Binary Inspection (ARCH_REF)\n- unavailable: no sealed reference inspection';
  }
  const total = Math.max(1, inspection.totalInstructions);
  const pct = (count: number): string => `${((count / total) * 100).toFixed(1)}%`;
  const categories = inspection.isaCategoryCounts;
  const topOpcodes = Object.entries(inspection.opcodeHistogram)
    .slice(0, 8)
    .map(([opcode, count]) => `${opcode}=${count}`)
    .join(', ');
  return [
    '### Binary Inspection (ARCH_REF)',
    `- Tool: ${inspection.tool} | Verdict: ${inspection.verdict} | Instructions: ${inspection.totalInstructions}`,
    `- ISA: Cube=${pct(categories.cube)} (${categories.cube}), Vector=${pct(categories.vector)} (${categories.vector}), MTE=${pct(categories.mte)} (${categories.mte}), Scalar=${pct(categories.scalar)} (${categories.scalar}), Sync=${pct(categories.sync)} (${categories.sync}), Memory=${pct(categories.memory)} (${categories.memory}), Other=${pct(categories.other)} (${categories.other})`,
    `- Top opcodes: ${topOpcodes || 'n/a'}`,
    `- PIPE_ALL/PIPE_BARRIER: ${inspection.syncFlags.pipeBarrierAllCount} | SET/WAIT flag: ${inspection.syncFlags.setWaitFlagCount}`,
    `- sourceLeakFree: ${inspection.sourceLeakFree}${inspection.sourceLeakFree ? '' : ' (LEAK DETECTED)'}`,
  ].join('\n');
}
