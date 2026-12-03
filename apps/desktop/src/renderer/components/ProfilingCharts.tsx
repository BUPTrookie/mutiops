import type { ProfilingBottleneckSummary } from '../lib/rpc-client';

export interface CandidatePlotPoint {
  candidateRef?: string;
  label: string;
  branchId: string;
  latencyUs: number;
  etaHwPct: number;
  speedupVsBase?: number;
}

export interface ProfilingChartsProps {
  points: CandidatePlotPoint[];
  latestProfiling?: ProfilingBottleneckSummary;
}

const BOTTLENECK_LABELS: Record<string, { text: string; tone: string }> = {
  compute_cube: { text: 'Cube 算力受限', tone: 'tone-cyan' },
  compute_vector: { text: 'Vector 算力受限', tone: 'tone-indigo' },
  memory_gm_ub: { text: 'GM ↔ UB 带宽受限', tone: 'tone-amber' },
  pipeline_bubble: { text: '流水线气泡', tone: 'tone-rose' },
  sync_overhead: { text: '同步开销', tone: 'tone-orange' },
  balanced: { text: '计算/访存均衡', tone: 'tone-emerald' },
};

export function ProfilingCharts({ points: rawPoints, latestProfiling }: ProfilingChartsProps) {
  const pointMap = new Map<string, CandidatePlotPoint>();
  for (const p of rawPoints) {
    const key = p.candidateRef ?? `${p.branchId}/${p.label}`;
    pointMap.set(key, p);
  }
  const points = Array.from(pointMap.values());

  const width = 560;
  const height = 195;
  const padL = 44;
  const padR = 44;
  const padT = 20;
  const padB = 30;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const maxLat =
    points.length > 0 ? Math.max(...points.map((p) => p.latencyUs)) * 1.15 : 100;
  const minLat =
    points.length > 0 ? Math.max(0, Math.min(...points.map((p) => p.latencyUs)) * 0.75) : 0;
  const latSpan = Math.max(1e-3, maxLat - minLat);

  const maxEta = 100;

  const getX = (idx: number): number => {
    if (points.length <= 1) return padL + plotW / 2;
    return padL + (idx / (points.length - 1)) * plotW;
  };
  const getLatY = (lat: number): number => {
    const norm = (lat - minLat) / latSpan;
    return padT + plotH - norm * plotH;
  };
  const getEtaY = (etaPct: number): number => {
    const clamped = Math.max(0, Math.min(maxEta, etaPct));
    return padT + plotH - (clamped / maxEta) * plotH;
  };

  const latPath = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${getX(i).toFixed(1)} ${getLatY(p.latencyUs).toFixed(1)}`)
    .join(' ');
  const etaPath = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${getX(i).toFixed(1)} ${getEtaY(p.etaHwPct).toFixed(1)}`)
    .join(' ');

  const bottleneckMeta = latestProfiling
    ? BOTTLENECK_LABELS[latestProfiling.primaryBottleneck] ?? {
        text: latestProfiling.primaryBottleneck,
        tone: 'tone-slate',
      }
    : undefined;

  const bars = latestProfiling
    ? [
        { name: 'Cube 利用率', val: latestProfiling.cubeUtil, color: '#0d0d0d' },
        { name: 'Vector 利用率', val: latestProfiling.vectorUtil, color: '#2563eb' },
        { name: 'MTE 搬运', val: latestProfiling.mteRatio, color: '#d97706' },
        { name: 'Scalar 控制', val: latestProfiling.scalarRatio, color: '#6b7280' },
        { name: 'Bubble 气泡', val: latestProfiling.bubbleRatio, color: '#dc2626' },
      ]
    : [];

  return (
    <div className="charts-grid-2">
      {/* Candidate Evolution Curve */}
      <section className="section-block">
        <div className="section-head">
          <h3>演进曲线</h3>
          <div style={{ display: 'flex', gap: 10, fontSize: 11, fontWeight: 500 }}>
            <span style={{ color: '#2563eb' }}>● 时延 μs</span>
            <span style={{ color: '#059669' }}>● η_hw %</span>
          </div>
        </div>

        {points.length === 0 ? (
          <div className="chart-empty">暂无候选测速数据</div>
        ) : (
          <svg viewBox={`0 0 ${width} ${height}`} style={{ width: '100%', height: 195 }}>
            {[0, 0.25, 0.5, 0.75, 1].map((t) => {
              const y = padT + plotH * (1 - t);
              const latTick = minLat + latSpan * t;
              const etaTick = maxEta * t;
              return (
                <g key={t}>
                  <line
                    x1={padL}
                    y1={y}
                    x2={width - padR}
                    y2={y}
                    stroke="#f0f0f2"
                    strokeDasharray="3 3"
                  />
                  <text
                    x={padL - 6}
                    y={y + 3}
                    textAnchor="end"
                    fill="#8e8ea0"
                    fontSize="9.5"
                    fontFamily="var(--font-mono)"
                  >
                    {latTick.toFixed(0)}
                  </text>
                  <text
                    x={width - padR + 6}
                    y={y + 3}
                    textAnchor="start"
                    fill="#059669"
                    fontSize="9.5"
                    fontFamily="var(--font-mono)"
                  >
                    {etaTick.toFixed(0)}%
                  </text>
                </g>
              );
            })}

            {points.length > 1 && (
              <>
                <path d={latPath} fill="none" stroke="#2563eb" strokeWidth="2" />
                <path
                  d={etaPath}
                  fill="none"
                  stroke="#059669"
                  strokeWidth="1.8"
                  strokeDasharray="4 2"
                />
              </>
            )}

            {points.map((p, i) => {
              const x = getX(i);
              const yLat = getLatY(p.latencyUs);
              const yEta = getEtaY(p.etaHwPct);
              return (
                <g key={p.candidateRef ?? `${p.branchId}-${p.label}-${i}`}>
                  <circle cx={x} cy={yLat} r="3.8" fill="#2563eb" stroke="#ffffff" strokeWidth="1.5">
                    <title>{`${p.branchId} / ${p.label}: ${p.latencyUs.toFixed(2)} μs`}</title>
                  </circle>
                  <circle cx={x} cy={yEta} r="3.2" fill="#059669" stroke="#ffffff" strokeWidth="1.5">
                    <title>{`${p.branchId} / ${p.label}: η_hw ${p.etaHwPct.toFixed(1)}%`}</title>
                  </circle>
                  <text
                    x={x}
                    y={height - 8}
                    textAnchor="middle"
                    fill="#8e8ea0"
                    fontSize="9.5"
                    fontFamily="var(--font-mono)"
                  >
                    {p.label}
                  </text>
                </g>
              );
            })}
          </svg>
        )}
      </section>

      {/* msprof Pipeline Breakdown */}
      <section className="section-block">
        <div className="section-head">
          <h3>msprof 流水线占比</h3>
          {bottleneckMeta && (
            <span className={`badge ${bottleneckMeta.tone}`}>{bottleneckMeta.text}</span>
          )}
        </div>

        {!latestProfiling ? (
          <div className="chart-empty">尚无硬件流水线剖析数据</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <svg viewBox="0 0 460 148" style={{ width: '100%', height: 148 }}>
              {bars.map((bar, idx) => {
                const y = 6 + idx * 29;
                const barW = 248;
                const pct = Math.max(0, Math.min(1, bar.val));
                return (
                  <g key={bar.name}>
                    <text x="0" y={y + 12} fill="#3f3f46" fontSize="11" fontWeight="500">
                      {bar.name}
                    </text>
                    <rect x="135" y={y + 2} width={barW} height="11" rx="4" fill="#f4f4f5" />
                    <rect
                      x="135"
                      y={y + 2}
                      width={Math.max(2, barW * pct)}
                      height="11"
                      rx="4"
                      fill={bar.color}
                    />
                    <text
                      x={135 + barW + 10}
                      y={y + 12}
                      fill="#0d0d0d"
                      fontSize="11"
                      fontWeight="600"
                      fontFamily="var(--font-mono)"
                    >
                      {(pct * 100).toFixed(1)}%
                    </text>
                  </g>
                );
              })}
            </svg>

            <div className="inline-metrics mono">
              <span>中位时延 {latestProfiling.medianLatencyUs.toFixed(2)} μs</span>
              <span>访存放大率 {latestProfiling.memoryAmplification.toFixed(2)}×</span>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
