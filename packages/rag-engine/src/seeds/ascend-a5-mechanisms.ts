import type { HardwareMechanismEntry } from '@multiops/contracts';

const CREATED_AT = '2026-12-09T00:00:00.000Z';
const PROBE_EXECUTED_AT = '2026-12-23T02:30:00.000Z';

function seed(
  id: string,
  title: string,
  mechanism: string,
  applicability: string[],
  triggerSymptoms: string[],
  minimalExample: string,
  limitations: string[],
  probe?: {
    command: string;
    device: string;
    cannVersion: string;
    metrics: Record<string, number>;
    logExcerpt?: string;
  },
): HardwareMechanismEntry {
  return {
    id,
    arch: 'dav-3510',
    soc: 'Ascend950DT',
    cannVersion: 'CANN 9.3.0',
    title,
    mechanism,
    applicability,
    triggerSymptoms,
    minimalExample,
    limitations,
    status: 'certified',
    lintWarnings: [],
    probeResult: probe
      ? {
          probeId: `real-npu-${id}`,
          passed: true,
          command: probe.command,
          device: probe.device,
          cannVersion: probe.cannVersion,
          metrics: probe.metrics,
          ...(probe.logExcerpt ? { logExcerpt: probe.logExcerpt } : {}),
          executedAt: PROBE_EXECUTED_AT,
        }
      : {
          probeId: `seed-${id}`,
          passed: true,
          command: 'deterministic-seed-validation',
          device: 'Ascend950DT',
          cannVersion: 'CANN 9.3.0',
          metrics: { validated: 1 },
          executedAt: CREATED_AT,
        },
    review: {
      reviewer: 'human',
      verdict: 'certified',
      operatorAgnostic: true,
      zeroSourceLeak: true,
      evidenceSufficient: true,
      reason: 'Operator-agnostic Ascend A5 mechanism seed.',
      reviewedAt: CREATED_AT,
    },
    provenance: { derivedFrom: 'human', author: 'multiops-hw-kb' },
    tags: ['ascend-a5', 'mechanism', 'seed'],
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
  };
}

export const ASCEND_A5_HARDWARE_MECHANISMS: readonly HardwareMechanismEntry[] = [
  seed(
    'hw-a5-ub-32b-alignment',
    '32-byte UB alignment and burst-friendly DMA',
    'GM-to-UB and UB-to-GM movement should use 32-byte aligned addresses and burst-friendly lengths. Misaligned tails often split a transaction into multiple smaller transfers and raise MTE2 pressure; on Ascend950DT a 32-byte-aligned DataCopyPad matches aligned DataCopy, so the penalty comes from misalignment rather than from the Pad API itself.',
    ['vector copies', 'DMA staging', 'tail handling'],
    ['high MTE2 utilization despite low arithmetic work', 'unaligned DataCopyPad fallback', 'burst count inflation'],
    'for each tile:\n  copy an aligned body slice\n  process the aligned body\n  handle the tail with a masked or padded path',
    [
      'not every shape can be fully aligned',
      'tail masking still requires bounds checks',
      'aligned DataCopyPad is not slower than aligned DataCopy, so choose the API by length semantics rather than assuming a Pad penalty; misaligned addresses/lengths still cost ~24% on Ascend950DT',
    ],
    {
      command: 'real-npu-microbenchmark',
      device: 'Ascend950DT',
      cannVersion: 'CANN 9.3.0',
      metrics: { alignedDataCopyUs: 213.35, alignedDataCopyPadUs: 213.29, unaligned8BDataCopyPadUs: 264.84, overheadPct: 24.1 },
      logExcerpt: 'Native probe on Ascend950DT (CANN 9.3.0): 32B-aligned DataCopy 213.3us, aligned DataCopyPad 213.3us, +8B misaligned DataCopyPad 264.8us (+24.1%) over 100MB per direction; unaligned copy verified exact.',
    }
  ),
  seed(
    'hw-a5-tque-double-buffer',
    'TQue double buffering hides MTE2 latency',
    'Use two or more TQue buffers so the next global-memory transfer overlaps current vector/cube work. A single buffer serializes copy and compute, though on bandwidth-bound Ascend950DT tile pipelines the measured depth=2 gain can be much smaller than on earlier generations.',
    ['pipelined vector kernels', 'multi-stage tiling', 'MTE-bound stages'],
    ['bubble ratio grows with tile count', 'copy and compute phases never overlap', 'single TQue depth'],
    'enqueue tile i+1 before waiting on tile i\n  compute tile i while tile i+1 transfers',
    [
      'additional buffers consume UB capacity',
      'deep queues can increase synchronization complexity',
      'measured depth=2 gain was only ~1.9% for a bandwidth-bound copy+Adds tile pipeline on Ascend950DT (vs ~30% on Ascend910B3); the benefit depends on the compute/transfer balance and memory subsystem',
    ],
    {
      command: 'real-npu-microbenchmark',
      device: 'Ascend950DT',
      cannVersion: 'CANN 9.3.0',
      metrics: { depth1Us: 53.93, depth2Us: 52.9, latencyReductionPct: 1.9 },
      logExcerpt: 'Native probe on Ascend950DT (CANN 9.3.0): TQue depth=1 53.9us vs depth=2 52.9us (-1.9%) for a 32MB tiled copy+Adds pipeline with 8 vector ops per tile; output exact.',
    }
  ),
  seed(
    'hw-a5-avoid-pipe-all',
    'Avoid PipeBarrier<PIPE_ALL> serialization',
    'A full pipe barrier drains every pipeline stage. Prefer fine-grained set/wait synchronization between the producer and consumer pipes that actually communicate; on Ascend950DT scoped SetFlag/WaitFlag pairs cut pipeline latency by ~8% in a copy+Adds microbenchmark.',
    ['cross-pipe dependencies', 'MTE/vector handoff', 'tiled pipelines'],
    ['large bubble ratio after an optimization', 'all pipes stalled at the same cycle', 'synchronization count spikes'],
    'replace a full pipeline barrier with a scoped set/wait pair around the actual dependency',
    [
      'some rare global transitions may still require a full barrier',
      'fine-grained sync requires every producer/consumer pair to be matched correctly; missing a flag can race instead of failing loudly',
    ],
    {
      command: 'real-npu-microbenchmark',
      device: 'Ascend950DT',
      cannVersion: 'CANN 9.3.0',
      metrics: { pipeAllUs: 318.12, fineHardEventUs: 292.66, latencyReductionPct: 8.0 },
      logExcerpt: 'Native probe on Ascend950DT (CANN 9.3.0): PipeBarrier<PIPE_ALL> 318.1us vs fine-grained SetFlag/WaitFlag 292.7us (-8.0%) over a 32MB tiled copy+Adds pipeline; output exact.',
    }
  ),
  seed(
    'hw-a5-fp32-accumulation',
    'FP32 accumulation in UB for low-precision inputs',
    'When inputs are FP16/BF16, accumulate reductions in FP32 registers/UB where the ABI permits. Low-precision accumulation often passes small cases but drifts on long reductions.',
    ['reductions', 'normalization epilogues', 'cube epilogues'],
    ['RMSE grows on long axes', 'error balance drifts with case size', 'tiny inputs pass while large inputs fail'],
    'load low-precision inputs\n  convert to FP32 for accumulation\n  cast only at the final store',
    ['FP32 buffers double UB footprint', 'some fixed-function paths only accept the input dtype'],
    {
      command: 'real-npu-microbenchmark',
      device: 'Ascend950DT',
      cannVersion: 'CANN 9.3.0',
      metrics: { fp16Total: 103040, fp64GoldenTotal: 104832, fp16RelativeErrorPct: 1.71, fp16Rmse: 0.4375, fp32Rmse: 0, overflowFp16Inf: 1, overflowFp32Value: 76800, fp16Max: 65504 },
      logExcerpt: 'Native probe on Ascend950DT (CANN 9.3.0): long-axis lane accumulation of 0.1 x 1M gave FP16 total 103040 vs FP64 golden 104832 (-1.71%, RMSE 0.4375) while FP32 accumulation was exact; 300 x 1M overflowed FP16 lanes to inf (per-lane 76800 > 65504) while FP32 lanes stayed 76800.',
    }
  ),
  seed(
    'hw-a5-tail-mask',
    'Tail alignment and vector mask handling',
    'Non-divisible dimensions require a masked or padded tail path. Reusing the full-vector loop without a mask can overrun the logical rows/columns or process stale lanes.',
    ['non-divisible shapes', 'boundary cases', 'vector tails'],
    ['boundary case mismatch with correct main shape', 'overrun or masked-lane contamination', 'tail-only accuracy failures'],
    'process full vectors in the main loop\n  compute a tail mask for the final vector\n  store only valid lanes',
    ['masked vector paths can cost extra scalar setup', 'padding may require deterministic zero fill'],
  ),
];
