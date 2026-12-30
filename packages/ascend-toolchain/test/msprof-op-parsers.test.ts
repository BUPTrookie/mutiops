import { describe, expect, it } from 'vitest';
import type { FrozenSpecContract } from '@multiops/contracts';
import {
  buildCaseManifest,
  buildReducedSimCasesPayload,
  parseMsprofOpDeviceDiagnostics,
  parseSimulatorOutputs,
} from '../src/index.js';

function makeContract(overrides: Partial<FrozenSpecContract> = {}): FrozenSpecContract {
  return {
    schemaVersion: '1.0',
    taskId: 'task-parser-unit',
    operatorName: 'VectorAdd',
    operatorCategory: 'elementwise',
    mathSpec: 'z[i] = x[i] + y[i]',
    inputs: [
      { name: 'x', dtype: 'FP16', format: 'ND', targetShapes: [[8192, 4096]] },
      { name: 'weight', dtype: 'FP16', format: 'ND', targetShapes: [[4096]] },
    ],
    outputs: [{ name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [[8192, 4096]] }],
    attributes: {},
    theoreticalCost: { ops: 4096, minBytes: 1_000_000, dominantUnit: 'vector' },
    accuracyPolicy: {
      tau: 1e-3,
      delta: 1e-3,
      eta: 1e-3,
      k: 2,
      kRmse: 2,
      epsRmse: 1e-3,
      epsEb: 1e-3,
      requireSanitizerZeroError: true,
    },
    deliveryMode: { kind: 'budget_optimal' },
    frozenFiles: {
      goldenScriptRelPath: 'golden_reference.py',
      testCasesRelPath: 'test_cases.json',
      manifestSha256: '0'.repeat(64),
    },
    ...overrides,
  };
}

describe('parseMsprofOpDeviceDiagnostics', () => {
  it('merges msprof op CSV tables with stdout reports, launch overhead, imbalance, conflicts and GM amplification', () => {
    const opBasic = [
      'Op Name,Op Type,Task Duration(us),Block Dim,Current Freq(MHz),Rated Freq(MHz)',
      'vector_add_kernel,AI_VECTOR_CORE,100.0,32,1650,1800',
    ].join('\n');
    const pipe = [
      'block_id,aiv_time_us,aiv_mte1_active_bw(GB/s),aiv_mte2_active_bw(GB/s),aiv_mte3_active_bw(GB/s),aic_fixpipe_active_bw(GB/s),aic_fixpipe_ratio,aiv_vec_ratio,aic_cube_ratio,aiv_scalar_ratio,aiv_mte2_ratio,aiv_mte3_ratio,aiv_scalar_mte2_stall_time(us),aiv_scalar_mte3_stall_time(us),aiv_scalar_stall_by_ub_time(us),aiv_scalar_vector_stall_time(us),aiv_scalar_wait_time(us)',
      '0,80,30,100,50,20,0.15,0.65,0.0,0.2,0.35,0.16,1.2,1.0,0.5,0.5,2.0',
      '1,100,50,140,70,40,0.25,0.75,0.0,0.3,0.45,0.24,1.8,2.0,1.5,1.0,4.0',
    ].join('\n');
    const resource = [
      'block_id,aiv_vec_total_cflt_ratio,aiv_vec_bankgroup_cflt_ratio,aiv_vec_bank_cflt_ratio,aiv_vec_resc_cflt_ratio,aiv_vec_mte_cflt_ratio,aiv_vec_wait_ratio,aiv_mte2_wait_ratio,aiv_mte3_wait_ratio,aic_cube_wait_ratio,aic_mte1_wait_ratio',
      '0,0.2,0.1,0.06,0.02,0.02,0.15,0.2,0.1,NA,NA',
      '1,0.4,0.2,0.14,0.04,0.08,0.25,0.4,0.3,0.2,0',
    ].join('\n');
    const memoryUb = [
      'block_id,aiv_ub_read_bw_vector(GB/s),aiv_ub_write_bw_vector(GB/s),aiv_ub_read_bw_scalar(GB/s),aiv_ub_write_bw_scalar(GB/s)',
      '0,100,70,10,6',
      '1,120,90,14,10',
    ].join('\n');
    const l2 = [
      'block_id,aiv_read_hit_rate,aiv_write_hit_rate,aiv_total_hit_rate',
      '0,80,60,70',
      '1,90,50,70',
    ].join('\n');
    const memory = [
      'block_id,gm_read_kb,gm_write',
      '0,1024,1.5 MB',
      '1,2048,0',
    ].join('\n');
    const memoryL0 = [
      'block_id,aic_l1_read_bw_gb_s,aic_l1_write_bw_gb_s,aic_l0a_read_bw_gb_s,aic_l0b_read_bw_gb_s,aic_l0c_read_bw_gb_s,aic_l0c_write_bw_gb_s',
      '0,200,150,300,280,90,120',
      '1,220,170,320,300,110,140',
    ].join('\n');
    const arithmetic = [
      'block_id,aic_mac_ratio,aiv_vec_fp16_ratio,aiv_vec_fp32_ratio,aiv_vec_int32_ratio',
      '0,0.0,0.6,0.2,0.05',
      '1,0.0,0.8,0.4,0.15',
    ].join('\n');
    const stdout = [
      '[INFO] msprof op start',
      'Op Name: stdout_name',
      'Op Type: AI_VECTOR_CORE',
      'Task Duration(us): 98',
      'Block Dim: 32',
      'Current Freq: 1600',
      'Rated Freq: 1800',
      'RoofLine Summary Report:',
      '  AI Core utilization: 65%',
      '  Memory Bandwidth: 48%',
      '[INFO] done',
      'Performance Summary Report:',
      '1) Vector pipe is dominant; optimize UB bank conflict.',
      '2) Increase double buffer overlap.',
      '[INFO] end',
    ].join('\n');

    const details = parseMsprofOpDeviceDiagnostics({
      opBasicInfoCsv: opBasic,
      pipeUtilizationCsv: pipe,
      resourceConflictCsv: resource,
      memoryUbCsv: memoryUb,
      l2CacheCsv: l2,
      memoryCsv: memory,
      memoryL0Csv: memoryL0,
      arithmeticCsv: arithmetic,
      stdout,
      hostEventMedianUs: 120,
      minBytes: 1_000_000,
    });

    expect(details.opName).toBe('vector_add_kernel');
    expect(details.opType).toBe('AI_VECTOR_CORE');
    expect(details.deviceTaskDurationUs).toBeCloseTo(100, 4);
    expect(details.blockDim).toBe(32);
    expect(details.currentFreqMhz).toBe(1650);
    expect(details.ratedFreqMhz).toBe(1800);
    expect(details.hostEventMedianUs).toBeCloseTo(120, 4);
    expect(details.launchOverheadUs).toBeCloseTo(20, 4);

    expect(details.coreImbalance).toEqual({
      activeBlocks: 2,
      minCoreTimeUs: 80,
      medianCoreTimeUs: 90,
      maxCoreTimeUs: 100,
      imbalanceRatio: 1.25,
      slowestBlockId: 1,
    });

    expect(details.pipeDetails).toMatchObject({
      mte1ActiveBwGBs: 40,
      mte2ActiveBwGBs: 120,
      mte3ActiveBwGBs: 60,
      fixpipeActiveBwGBs: 30,
      fixpipeRatio: 0.2,
      vecRatio: 0.7,
      scalarRatio: 0.25,
      mte2Ratio: 0.4,
      mte3Ratio: 0.2,
      scalarMte2StallUs: 1.5,
      scalarMte3StallUs: 1.5,
      scalarUbStallUs: 1,
      scalarVectorStallUs: 0.75,
      scalarWaitUs: 3,
    });
    // Pure AIV kernels have all-zero Cube-specific metrics; zero-noise filter drops them.
    expect(details.pipeDetails?.cubeRatio).toBeUndefined();
    expect(details.resourceConflict).toMatchObject({
      vecTotalConflictRatio: 0.3,
      vecBankgroupConflictRatio: 0.15,
      vecBankConflictRatio: 0.1,
      vecRescConflictRatio: 0.03,
      vecMteConflictRatio: 0.05,
      vecWaitRatio: 0.2,
      mte2WaitRatio: 0.3,
      mte3WaitRatio: 0.2,
      cubeWaitRatio: 0.2,
    });
    expect(details.resourceConflict?.mte1WaitRatio).toBeUndefined();
    expect(details.memoryDetails).toMatchObject({
      ubReadBwVectorGBs: 110,
      ubWriteBwVectorGBs: 80,
      ubReadBwScalarGBs: 12,
      ubWriteBwScalarGBs: 8,
      l1ReadBwGBs: 210,
      l1WriteBwGBs: 160,
      l0aReadBwGBs: 310,
      l0bReadBwGBs: 290,
      l0cReadBwGBs: 100,
      l0cWriteBwGBs: 130,
      l2ReadHitRatePct: 85,
      l2WriteHitRatePct: 55,
      l2TotalHitRatePct: 70,
      actualGmReadBytes: 3_145_728,
      actualGmWriteBytes: 1_572_864,
      actualGmTotalBytes: 4_718_592,
      memoryAmplification: 4.7186,
    });
    expect(details.arithmeticDetails).toMatchObject({
      vecFp16Ratio: 0.7,
      vecFp32Ratio: 0.3,
      vecInt32Ratio: 0.1,
    });
    expect(details.arithmeticDetails?.cubeMacRatio).toBeUndefined();
    expect(details.rooflineSummary).toContain('AI Core utilization: 65%');
    expect(details.rooflineSummary).toContain('Memory Bandwidth: 48%');
    expect(details.performanceAdvice).toEqual([
      'Vector pipe is dominant; optimize UB bank conflict.',
      'Increase double buffer overlap.',
    ]);
  });

  it('splits Mix (AIC + AIV) core imbalance into aivImbalance and aicImbalance', () => {
    const pipe = [
      'block_id,aiv_time_us,aic_time_us,aiv_vec_ratio,aic_cube_ratio,aic_cube_wait_ratio,aiv_mte2_ratio',
      '0,80,40,0.6,0.8,0.1,0.2',
      '1,100,50,0.7,0.9,0.2,0.3',
    ].join('\n');
    const details = parseMsprofOpDeviceDiagnostics({ pipeUtilizationCsv: pipe });
    expect(details.coreImbalance).toMatchObject({
      activeBlocks: 2,
      minCoreTimeUs: 80,
      maxCoreTimeUs: 100,
      imbalanceRatio: 1.25,
      aivImbalance: {
        activeBlocks: 2,
        minCoreTimeUs: 80,
        medianCoreTimeUs: 90,
        maxCoreTimeUs: 100,
        imbalanceRatio: 1.25,
        slowestBlockId: 1,
      },
      aicImbalance: {
        activeBlocks: 2,
        minCoreTimeUs: 40,
        medianCoreTimeUs: 45,
        maxCoreTimeUs: 50,
        imbalanceRatio: 1.25,
        slowestBlockId: 1,
      },
    });
    expect(details.pipeDetails).toMatchObject({
      vecRatio: 0.65,
      cubeRatio: 0.85,
      mte2Ratio: 0.25,
    });
  });

  it('keeps zero scalar L2 hit-rate fields while omitting all-zero bandwidth fields', () => {
    const details = parseMsprofOpDeviceDiagnostics({
      pipeUtilizationCsv: 'block_id,aiv_vec_ratio,aic_cube_ratio\n0,0.5,0\n',
      memoryUbCsv: 'block_id,aiv_ub_read_bw_vector(GB/s)\n0,0\n',
      l2CacheCsv: 'block_id,aiv_read_hit_rate,aiv_write_hit_rate,aiv_total_hit_rate\n0,0,0,0\n',
      arithmeticCsv: 'block_id,aic_mac_ratio,aiv_vec_fp16_ratio\n0,0,0.4\n',
    });
    expect(details.pipeDetails).toEqual({ vecRatio: 0.5 });
    expect(details.memoryDetails).toEqual({
      l2ReadHitRatePct: 0,
      l2WriteHitRatePct: 0,
      l2TotalHitRatePct: 0,
    });
    expect(details.arithmeticDetails).toEqual({ vecFp16Ratio: 0.4 });
  });

  it('falls back to stdout basic fields and vertical memory tables', () => {
    const stdout = [
      'Op Name: rms_norm_kernel',
      'Op Type: AI_VECTOR_CORE',
      'Task Duration(us): 42.5',
      'Block Dim: 16',
      'Current Freq(MHz): 1650',
      'Rated Freq(MHz): 1800',
    ].join('\n');
    const memory = ['Metric,Value', 'gm_read_bytes,2048', 'gm_write_bytes,1024'].join('\n');
    const details = parseMsprofOpDeviceDiagnostics({
      stdout,
      memoryCsv: memory,
      hostEventMedianUs: 30,
      minBytes: 1024,
    });
    expect(details.opName).toBe('rms_norm_kernel');
    expect(details.deviceTaskDurationUs).toBeCloseTo(42.5, 4);
    expect(details.blockDim).toBe(16);
    expect(details.launchOverheadUs).toBe(0);
    expect(details.memoryDetails).toMatchObject({
      actualGmReadBytes: 2048,
      actualGmWriteBytes: 1024,
      actualGmTotalBytes: 3072,
      memoryAmplification: 3,
    });
  });

  it('returns an empty object when no diagnostics are present', () => {
    expect(parseMsprofOpDeviceDiagnostics({})).toEqual({});
    expect(parseMsprofOpDeviceDiagnostics({ opBasicInfoCsv: 'Op Name,Op Type\n,NA\n' })).toEqual({});
  });

  it('parses Occupancy summary into advice and sanitizes Source PC hotspots', () => {
    const fdata = [
      'no_lbr bbcount:',
      '1 vector_add_kernel 304 4096',
      '1 vector_add_kernel 13c 1024',
      '1 vector_add_kernel 400 0',
      '1 other_kernel 304 9999',
      '1 vector_add_kernel 500 512',
    ].join('\n');
    const symbolizer = [
      '@@OFFSET 0x13c',
      'KernelVectorAdd<half>::Init(...) (.vector)',
      '/sandbox/workspace/op_kernel/vector_add_kernel.cpp:23:45',
      '',
      '@@OFFSET 0x304',
      'AscendC::GlobalTensor<half>::operator[](...)',
      '/opt/toolchain/include/kernel_tensor_impl.h:1273:27',
      'KernelVectorAdd<half>::Process() (.vector)',
      '/sandbox/isolated-worktree/op_kernel/vector_add_kernel.cpp:60:19',
      '',
      '@@OFFSET 0x500',
      'KernelVectorAdd<half>::Process() (.vector)',
      '/sandbox/isolated-worktree/op_kernel/vector_add_kernel.cpp:60:20',
    ].join('\n');
    const details = parseMsprofOpDeviceDiagnostics({
      stdout: [
        'Performance Summary Report:',
        '1) Reduce GM traffic.',
        '[INFO] section end',
        'Occupancy Summary Report:',
        '1) vector0, vector1 of core[1] take more time than other vector cores.',
        '2) scalar pipe is balanced.',
        '[INFO] done',
      ].join('\n'),
      replayMode: 'application_cold',
      sourceFdata: fdata,
      sourceSymbolizer: symbolizer,
      sourceOpName: 'vector_add_kernel',
    });
    expect(details.replayMode).toBe('application_cold');
    expect(details.performanceAdvice).toEqual([
      'Reduce GM traffic.',
      '[Occupancy] vector0, vector1 of core[1] take more time than other vector cores.',
      '[Occupancy] scalar pipe is balanced.',
    ]);
    expect(details.deviceSourceHotspots).toEqual([
      {
        location: 'vector_add_kernel.cpp:60',
        cycles: 4608,
        sharePct: 81.82,
        instruction: 'KernelVectorAdd<half>::Process() (.vector)',
      },
      {
        location: 'vector_add_kernel.cpp:23',
        cycles: 1024,
        sharePct: 18.18,
        instruction: 'KernelVectorAdd<half>::Init(...) (.vector)',
      },
    ]);
    expect(JSON.stringify(details.deviceSourceHotspots)).not.toContain('/sandbox/');
    expect(JSON.stringify(details.deviceSourceHotspots)).not.toContain('/sandbox/');
  });

  it('caps Source PC hotspots at Top 8 and omits hotspots when no symbolizer frame matches', () => {
    const fdataLines = ['no_lbr bbcount:'];
    const symbolizerLines: string[] = [];
    for (let i = 1; i <= 12; i += 1) {
      const offset = (i * 0x10).toString(16);
      fdataLines.push(`1 vector_add_kernel ${offset} ${100 + i}`);
      symbolizerLines.push(
        `@@OFFSET 0x${offset}`,
        'KernelVectorAdd<half>::Process() (.vector)',
        `/workspace/op_kernel/vector_add_kernel.cpp:${i}:7`,
        '',
      );
    }
    const capped = parseMsprofOpDeviceDiagnostics({
      sourceFdata: fdataLines.join('\n'),
      sourceSymbolizer: symbolizerLines.join('\n'),
      sourceOpName: 'vector_add_kernel',
    });
    expect(capped.deviceSourceHotspots).toHaveLength(8);
    expect(capped.deviceSourceHotspots?.[0]).toMatchObject({
      location: 'vector_add_kernel.cpp:12',
      cycles: 112,
    });
    expect(capped.deviceSourceHotspots?.[7]).toMatchObject({
      location: 'vector_add_kernel.cpp:5',
    });

    const unmatched = parseMsprofOpDeviceDiagnostics({
      sourceFdata: '1 vector_add_kernel 304 4096\n',
      sourceSymbolizer: '??\n??:0\n',
    });
    expect(unmatched.deviceSourceHotspots).toBeUndefined();
  });
});

describe('parseSimulatorOutputs', () => {
  function buildInstrCsv(): string {
    const rows = ['instr,pipe,call_count,cycles,running_time_us,detail'];
    rows.push('WAIT_FLAG,SCALAR,2,100,0.5,wait 0x1234abcd on flag');
    rows.push('WAIT_FLAG,SCALAR,3,150,0.75,wait 0xdeadbeef on flag');
    rows.push('VMUL,VECTOR,4,100,0.2,vector 0x1');
    rows.push('VMUL,VECTOR,1,50,0.1,vector 0x2');
    for (let i = 0; i < 9; i += 1) {
      rows.push(`OP_${i},VECTOR,1,10,0.01,detail ${i}`);
    }
    return rows.join('\n');
  }

  function buildCodeCsv(): string {
    return [
      'file,line,cycles,pipe',
      '/sandbox/sim-work/op_kernel/vector_add.cpp,42,1000,VECTOR',
      '/altroot/sim-work/op_kernel/vector_add.cpp,42,500,VECTOR',
      'Z:\\sandbox\\sim-work\\op_kernel\\tile.cpp,17,300,MTE2',
      '/sandbox/sim-work/op_kernel/vector_add.cpp,7,50,VECTOR',
      '/sandbox/sim-work/op_kernel/vector_add.cpp,7,0,VECTOR',
    ].join('\n');
  }

  function buildTrace(): string {
    return JSON.stringify({
      traceEvents: [
        { ph: 'M', name: 'process_name', pid: 100, args: { name: 'vector' } },
        { ph: 'M', name: 'process_name', pid: 200, args: { name: 'MTE2' } },
        { ph: 'X', cat: 'vector', pid: 100, ts: 0, dur: 40 },
        { ph: 'X', cat: 'vector', pid: 100, ts: 30, dur: 30 },
        { ph: 'X', cat: 'vector', pid: 100, ts: 140, dur: 60 },
        { ph: 'X', cat: 'MTE2', pid: 200, ts: 20, dur: 60 },
        { ph: 'X', cat: 'MTE2', pid: 200, ts: 30, dur: 0 },
        { ph: 'i', name: 'instant', pid: 200, ts: 50 },
      ],
    });
  }

  it('computes overlap, 20/60/20 segments, pipe shares, top instructions, source lines and a 48-col Gantt', () => {
    const result = parseSimulatorOutputs({
      instrExeCsv: buildInstrCsv(),
      codeExeCsv: buildCodeCsv(),
      traceJson: buildTrace(),
      stdout: 'core0.0 duration_time(us) 200 running_time(us) 180\nTotal tick: 320000',
      socVersion: 'Ascend950DT_9582',
      coreId: 0,
      caseId: 'c0',
      simulatedShapeSummary: 'x[6,4096], weight[4096], y[6,4096]',
      outerDimReduced: true,
      debugSymbolsAvailable: false,
    });

    expect(result.ok).toBe(true);
    expect(result.socVersion).toBe('Ascend950DT_9582');
    expect(result.coreId).toBe(0);
    expect(result.caseId).toBe('c0');
    expect(result.simulatedShapeSummary).toBe('x[6,4096], weight[4096], y[6,4096]');
    expect(result.outerDimReduced).toBe(true);
    expect(result.durationUs).toBe(200);
    expect(result.runningUs).toBe(180);
    expect(result.totalCycles).toBe(320000);

    expect(result.pipes).toEqual([
      { pipe: 'VECTOR', activeCycles: 192000, activeRatio: 0.6, instrCount: 3 },
      { pipe: 'MTE2', activeCycles: 96000, activeRatio: 0.3, instrCount: 1 },
    ]);
    expect(result.overlap).toEqual({
      totalWallCycles: 320000,
      unionActiveCycles: 224000,
      sumPipeActiveCycles: 288000,
      concurrencyRatio: 1.286,
      bubbleCycles: 96000,
      bubbleRatio: 0.3,
      theoreticalNoBubbleCycles: 224000,
      potentialSpeedupRatio: 1.429,
    });
    expect(result.segments).toEqual({
      prologueCycles: 64000,
      steadyStateCycles: 192000,
      epilogueCycles: 64000,
      steadyStateOverlapRatio: 1.333,
      steadyStateBubbleRatio: 0.5,
      steadyStatePipeShares: { VECTOR: 0.3333, MTE2: 0.3333 },
    });

    expect(result.topInstructions).toHaveLength(8);
    expect(result.topInstructions?.[0]).toMatchObject({
      instr: 'WAIT_FLAG',
      pipe: 'SCALAR',
      callCount: 5,
      cycles: 250,
      cycleSharePct: 51.02,
      runningUs: 1.25,
      detail: 'wait on flag',
    });
    expect(result.topInstructions?.[1]).toMatchObject({
      instr: 'VMUL',
      pipe: 'VECTOR',
      callCount: 5,
      cycles: 150,
      cycleSharePct: 30.61,
      runningUs: 0.3,
      detail: 'vector',
    });

    expect(result.debugSymbolsAvailable).toBe(true);
    expect(result.topSourceLines).toEqual([
      { file: 'vector_add.cpp', line: 42, cycles: 1500, cycleSharePct: 81.08, pipe: 'VECTOR' },
      { file: 'tile.cpp', line: 17, cycles: 300, cycleSharePct: 16.22, pipe: 'MTE2' },
      { file: 'vector_add.cpp', line: 7, cycles: 50, cycleSharePct: 2.7, pipe: 'VECTOR' },
    ]);
    expect(result.syncBreakdown).toEqual([
      {
        instr: 'WAIT_FLAG',
        pipe: 'SCALAR',
        direction: 'wait on flag',
        callCount: 5,
        cycles: 250,
        cycleSharePct: 51.02,
      },
    ]);

    const timeline = result.asciiTimeline ?? '';
    const lines = timeline.split('\n');
    expect(lines[0]).toBe(
      'Steady-State Pipe Timeline (40.0..160.0 us | █>=65% ▓>=25% ░>0% ·=idle)',
    );
    expect(lines).toHaveLength(3);
    const parsedRows = lines.slice(1).map((line) => {
      const match = /^([A-Z0-9]+)\s+\|(.+)\|$/.exec(line);
      expect(match).not.toBeNull();
      return { pipe: match?.[1], cells: match?.[2] };
    });
    expect(parsedRows.map((row) => row.pipe)).toEqual(['VECTOR', 'MTE2']);
    expect(parsedRows[0]?.cells).toBe(`${'█'.repeat(8)}${'·'.repeat(32)}${'█'.repeat(8)}`);
    expect(parsedRows[1]?.cells).toBe(`${'█'.repeat(16)}${'·'.repeat(32)}`);
    for (const line of lines.slice(1)) {
      const cells = line.split('|')[1] ?? '';
      expect(cells).toHaveLength(48);
    }
  });

  it('handles raw trace arrays, missing CSVs and debug symbol fallback', () => {
    const trace = [
      { ph: 'M', name: 'process_name', pid: 1, args: { name: 'SCALAR' } },
      { ph: 'X', pid: 1, ts: 0, dur: 50 },
      { ph: 'X', pid: 1, ts: 50, dur: 50 },
    ];
    const result = parseSimulatorOutputs({
      traceJson: trace,
      debugSymbolsAvailable: true,
    });
    expect(result.ok).toBe(true);
    expect(result.coreId).toBe(0);
    expect(result.debugSymbolsAvailable).toBe(false);
    expect(result.pipes).toEqual([
      { pipe: 'SCALAR', activeCycles: 100, activeRatio: 1, instrCount: 2 },
    ]);
    expect(result.overlap).toMatchObject({
      totalWallCycles: 100,
      unionActiveCycles: 100,
      bubbleCycles: 0,
      bubbleRatio: 0,
    });
    expect(result.topInstructions).toBeUndefined();
    expect(result.topSourceLines).toBeUndefined();
    expect(result.asciiTimeline).toContain('SCALAR');
  });

  it('merges register-only instruction variants into one semantic topInstructions entry', () => {
    const instrCsv = [
      'instr,pipe,call_count,cycles,running_time_us,detail',
      'ST_XD_XN_IMM,VECTOR,2,100,0.2,PIPE:V XD:1 XN:2 XM:3 IMM:0x10 id:1',
      'ST_XD_XN_IMM,VECTOR,3,150,0.3,PIPE:V XD:4 XN:5 XI:6 IMM:0x20 id:2',
      'ST_XD_XN_IMM,VECTOR,1,50,0.1,PIPE:V XD:7 XN:8 XJ:9 0xabcd',
      'ST_XD_XN_IMM,MTE2,1,40,0.05,PIPE:MTE2 XD:1 XN:2',
    ].join('\n');
    const result = parseSimulatorOutputs({ instrExeCsv: instrCsv });
    expect(result.topInstructions).toHaveLength(2);
    expect(result.topInstructions?.[0]).toMatchObject({
      instr: 'ST_XD_XN_IMM',
      pipe: 'VECTOR',
      callCount: 6,
      cycles: 300,
      runningUs: 0.6,
      detail: 'PIPE:V',
    });
    expect(result.topInstructions?.[0]?.cycleSharePct).toBeCloseTo(88.24, 2);
    expect(result.topInstructions?.[0]?.detail).not.toContain('XD:');
    expect(result.topInstructions?.[0]?.detail).not.toContain('IMM:');
    expect(result.topInstructions?.[1]).toMatchObject({
      instr: 'ST_XD_XN_IMM',
      pipe: 'MTE2',
      callCount: 1,
      cycles: 40,
      detail: 'PIPE:MTE2',
    });
  });

  it('aggregates syncBreakdown by instr/pipe/direction and trims top-8 source lines', () => {
    const instrCsv = [
      'instr,pipe,direction,call_count,cycles,running_time_us,detail',
      'WAIT_FLAG,SCALAR,V->MTE2,2,100,0.05,wait A',
      'WAIT_FLAG,SCALAR,V->MTE2,3,60,0.03,wait B',
      'SET_FLAG,SCALAR,MTE2->V,4,200,0.1,set',
      'BAR,SCALAR,,5,150,0.075,bar',
      'PIPE_BARRIER,SCALAR,,1,140,0.07,barrier',
      'WAIT_EVENT,SCALAR,C0,1,130,0.065,event',
      'SET_EVENT,SCALAR,C0,1,120,0.06,event',
      'WAIT_FLAG,SCALAR,MTE2->V,1,110,0.055,wait C',
      'WAIT_FLAG,SCALAR,MTE3->V,1,50,0.025,wait D',
      'VMUL,VECTOR,,1,400,0.2,vec',
    ].join('\n');
    const codeLines = ['file,line,cycles,pipe'];
    for (let i = 0; i < 10; i += 1) {
      codeLines.push(`kernel.cpp,${i + 1},${1000 - i * 50},${i % 2 === 0 ? 'VECTOR' : 'MTE2'}`);
    }
    const result = parseSimulatorOutputs({
      instrExeCsv: instrCsv,
      codeExeCsv: codeLines.join('\n'),
      stdout: 'duration_time(us) 10 running_time(us) 8\nTotal tick: 1000',
    });
    expect(result.topInstructions?.length).toBeLessThanOrEqual(8);
    expect(result.topSourceLines).toHaveLength(8);
    expect(result.topSourceLines?.[0]).toMatchObject({
      file: 'kernel.cpp',
      line: 1,
      pipe: 'VECTOR',
    });
    expect(result.syncBreakdown?.length).toBeLessThanOrEqual(6);
    expect(result.syncBreakdown?.[0]).toMatchObject({
      instr: 'SET_FLAG',
      pipe: 'SCALAR',
      direction: 'MTE2->V',
      callCount: 4,
      cycles: 200,
    });
    expect(result.syncBreakdown?.[0]?.cycleSharePct).toBeCloseTo((200 / 1460) * 100, 2);
    const waitGroup = result.syncBreakdown?.find(
      (entry) => entry.instr === 'WAIT_FLAG' && entry.direction === 'V->MTE2',
    );
    expect(waitGroup).toMatchObject({ callCount: 5, cycles: 160 });
    expect(result.syncBreakdown?.some((entry) => entry.instr === 'VMUL')).toBe(false);
  });

  it('derives syncBreakdown direction from detail when the direction column is absent', () => {
    const instrCsv = [
      'instr,pipe,call_count,cycles,running_time_us,detail',
      'PIPE_BARRIER,VECTOR,2,80,0.04,PIPE:VEC',
      'SET_FLAG,SCALAR,1,40,0.02,PIPE:V TRIGGERPIPE:MTE2',
    ].join('\n');
    const result = parseSimulatorOutputs({ instrExeCsv: instrCsv });
    expect(result.syncBreakdown).toMatchObject([
      {
        instr: 'PIPE_BARRIER',
        pipe: 'VECTOR',
        direction: 'PIPE:VEC',
        callCount: 2,
        cycles: 80,
      },
      {
        instr: 'SET_FLAG',
        pipe: 'SCALAR',
        direction: 'PIPE:V TRIGGERPIPE:MTE2',
        callCount: 1,
        cycles: 40,
      },
    ]);
    expect(result.syncBreakdown?.[0]?.cycleSharePct).toBeCloseTo((80 / 120) * 100, 2);
    expect(result.syncBreakdown?.[1]?.cycleSharePct).toBeCloseTo((40 / 120) * 100, 2);
  });

  it('parses composite code_exe.csv locations and running time, and rejects empty source line data', () => {
    const stdout = 'core0.0 duration_time(us) 12.5 running_time(us) 9.25\nTotal tick: 20000';
    const composite = parseSimulatorOutputs({
      stdout,
      codeExeCsv: [
        'code,running_time(us),call_count',
        '/sandbox/sim-work/op_kernel/rmsnorm_kernel.cpp:142,1.5,3',
        'rmsnorm_kernel.cpp:142,0.5,1',
        'op_kernel/tile.cpp:7,0.25,1',
      ].join('\n'),
    });
    expect(composite.debugSymbolsAvailable).toBe(true);
    expect(composite.topSourceLines).toEqual([
      { file: 'rmsnorm_kernel.cpp', line: 142, cycles: 3200, cycleSharePct: 88.89 },
      { file: 'tile.cpp', line: 7, cycles: 400, cycleSharePct: 11.11 },
    ]);

    const sourceColumn = parseSimulatorOutputs({
      stdout,
      codeExeCsv: 'source,cycles\nrmsnorm_kernel.cpp:142,800\n',
    });
    expect(sourceColumn.topSourceLines).toEqual([
      { file: 'rmsnorm_kernel.cpp', line: 142, cycles: 800, cycleSharePct: 100 },
    ]);

    const noLines = parseSimulatorOutputs({
      stdout,
      codeExeCsv: 'file,line,cycles\nrmsnorm_kernel.cpp,NA,100\n',
      debugSymbolsAvailable: true,
    });
    expect(noLines.debugSymbolsAvailable).toBe(false);
    expect(noLines.topSourceLines).toBeUndefined();
  });

  it('aggregates simulator PMSampling/Overhead events without polluting pipe timelines', () => {
    const baseTrace = {
      traceEvents: [
        { ph: 'M', name: 'process_name', pid: 1, args: { name: 'SCALAR' } },
        { ph: 'M', name: 'process_name', pid: 2, args: { name: 'VECTOR' } },
        { ph: 'X', pid: 1, ts: 0, dur: 4, name: 'WAIT_FLAG' },
        { ph: 'X', pid: 2, ts: 2, dur: 8, name: 'VMUL' },
      ],
    };
    const baseline = parseSimulatorOutputs({
      traceJson: JSON.stringify(baseTrace),
      stdout: 'core0.0 duration_time(us) 10 running_time(us) 8\nTotal tick: 18000',
    });
    expect(baseline.overheadSummary).toBeUndefined();
    expect(baseline.pipes?.map((pipe) => pipe.pipe)).toEqual(['VECTOR', 'SCALAR']);

    const withOverhead = parseSimulatorOutputs({
      traceJson: JSON.stringify({
        traceEvents: [
          ...baseTrace.traceEvents,
          { ph: 'X', pid: 3, ts: 1, dur: 2, name: 'cache_time' },
          { ph: 'X', pid: 3, ts: 5, dur: 1, name: 'ccu_time' },
          { ph: 'X', pid: 3, ts: 7, dur: 1.5, name: 'Cache_Time' },
        ],
      }),
      stdout: 'core0.0 duration_time(us) 10 running_time(us) 8\nTotal tick: 18000',
    });
    expect(withOverhead.pipes).toEqual(baseline.pipes);
    expect(withOverhead.asciiTimeline).toBe(baseline.asciiTimeline);
    expect(withOverhead.overheadSummary).toEqual({
      cacheTimeTotalUs: 3.5,
      ccuTimeTotalUs: 1,
      cacheTimeEvents: 2,
      ccuTimeEvents: 1,
      cacheTimeSharePct: 21.21,
      ccuTimeSharePct: 6.06,
    });
  });
});

describe('buildReducedSimCasesPayload', () => {
  const contract = makeContract();
  const rawCases = {
    randomSeed: 7,
    cases: [
      {
        caseId: 'c0',
        category: 'normal',
        inputShapes: { x: [8192, 4096], weight: [4096] },
      },
      {
        caseId: 'c1',
        category: 'tail',
        inputShapes: { x: [4, 257], weight: [257] },
      },
    ],
  };

  it('reduces only the outer loop dimension to 4-6 while preserving inner cols and 1D weights', () => {
    const payload = buildReducedSimCasesPayload(rawCases, contract);
    expect(payload.caseId).toBe('c0');
    expect(payload.outerDimReduced).toBe(true);
    expect(payload.simulatedShapeSummary).toBe('x[6,4096], weight[4096], y[6,4096]');
    const parsed = JSON.parse(payload.reducedTestCasesJson) as {
      primaryCaseId: string;
      cases: Array<{
        caseId: string;
        inputs: Array<{ name: string; shape: number[] }>;
        outputs: Array<{ name: string; shape: number[] }>;
      }>;
    };
    expect(parsed.primaryCaseId).toBe('c0');
    expect(parsed.cases).toHaveLength(1);
    expect(parsed.cases[0]?.caseId).toBe('c0');
    expect(parsed.cases[0]?.inputs).toMatchObject([
      { name: 'x', shape: [6, 4096] },
      { name: 'weight', shape: [4096] },
    ]);
    expect(parsed.cases[0]?.outputs).toMatchObject([{ name: 'y', shape: [6, 4096] }]);
    const manifest = buildCaseManifest(parsed, contract);
    expect(manifest.cases[0]?.inputs[0]?.shape).toEqual([6, 4096]);
    expect(manifest.cases[0]?.inputs[1]?.shape).toEqual([4096]);
  });

  it('honors maxOuterRows, caseId, and reduceOuterDim=false', () => {
    const four = buildReducedSimCasesPayload(rawCases, contract, { maxOuterRows: 4 });
    expect(JSON.parse(four.reducedTestCasesJson).cases[0].inputs[0].shape).toEqual([4, 4096]);
    expect(four.simulatedShapeSummary).toContain('x[4,4096]');

    const untouched = buildReducedSimCasesPayload(rawCases, contract, { caseId: 'c1' });
    expect(untouched.caseId).toBe('c1');
    expect(untouched.outerDimReduced).toBe(false);
    expect(untouched.simulatedShapeSummary).toBe('x[4,257], weight[257], y[4,257]');

    const full = buildReducedSimCasesPayload(rawCases, contract, { reduceOuterDim: false });
    expect(full.outerDimReduced).toBe(false);
    expect(JSON.parse(full.reducedTestCasesJson).cases[0].inputs[0].shape).toEqual([8192, 4096]);
  });
});
