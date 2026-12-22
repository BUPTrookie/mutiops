import { describe, expect, it } from 'vitest';
import {
  buildWaivedBinaryInspection,
  detectSourceForwardingAntiCheat,
  parseAscendSassDisassembly,
} from '../src/index.js';

const REAL_A5_SASS = [
  '/tmp/multiops_a5_runs/libmultiops_op.so.aicore.o:\tfile format elf64-hiipu',
  '',
  'Disassembly of section .text:',
  '',
  '0000000000000000 <softmax_fp16_kernel>:',
  '       0:\t\t\t\t02004880\tMOV\t\tX0, PARA_BASE',
  '       4:\t\t\t\t07c10000\tMOVK \t\tX0, #0, #3',
  '       8:\t\t\t\t08c00000\tDC_PRELOADI\t[X0], #0',
  '      1c:\t\t\t\t003bd781\tADD.s64 \tX29, X29, X15',
  '      4c:\t\t\t\t0cca0520\tLDP.b64 \tX5, X10, [X0], #16',
  '      5c:\t\t\t\t02c01400\tSBITSET0.b64  \tX0, X1',
  '      ac:\t\t\t\t15c00033\tMOVEMASK \tMASK[1], X0 <softmax_fp16_kernel+0x1>',
  '      bc:\t\t\t\t02e00900\tMOV\t\tLOOP_SIZE_UBTOOUT, X0',
].join('\n');

describe('Ascend SASS artifact inspector', () => {
  it('parses real elf64-hiipu msobjdump output and classifies DaVinci opcodes', () => {
    const result = parseAscendSassDisassembly(REAL_A5_SASS);
    expect(result.verdict).toBe('ASM-OK');
    expect(result.available).toBe(true);
    expect(result.kernelSymbols).toContain('softmax_fp16_kernel');
    expect(result.sections).toContain('.text');
    expect(result.totalInstructions).toBe(8);
    expect(result.opcodeHistogram.MOV).toBe(2);
    expect(result.isaCategoryCounts).toMatchObject({
      scalar: 5,
      memory: 2,
      vector: 1,
    });
    expect(result.sourceLeakFree).toBe(true);
    expect(result.rawExcerpt).not.toContain('/tmp/multiops_a5_runs');
    expect(result.rawExcerpt!.length).toBeLessThanOrEqual(4096);
  });

  it('parses real elf64-hiipu llvm-objdump output from CANN 9.2 hosts', () => {
    const realA2Sass = [
      'libmultiops_op.so.aicore.o:\tfile format elf64-hiipu',
      '',
      'Disassembly of section .text:',
      '',
      '0000000000000000 <rms_norm_fp16_w_fp32_kernel>:',
      '       0:\t\t\t\t073a7f80\tMOV \t\tX29, #32640',
      '       4:\t\t\t\t077b0010\tMOVK \t\tX29, #16, #1',
      '       8:\t\t\t\t029e3880\tMOV\t\tX15, SYS_VA_BASE',
      '       c:\t\t\t\t003bd781\tADD.s64 \tX29, X29, X15',
      '      10:\t\t\t\t021f0880\tMOV\t\tX15, COREID',
      '      14:\t\t\t\t07207fff\tMOV \t\tX16, #32767',
      '      18:\t\t\t\t07000001\tMOV \t\tX0, #1',
      '      1c:\t\t\t\t00def80a\tAND.b64  \tX15, X15, X16',
      '      20:\t\t\t\t07228000\tMOV \t\tX17, #32768',
      '      24:\t\t\t\t02000080\tNEG.s64 \tX0, X0',
      '      28:\t\t\t\t003af884\tMADD.s64 \tX29, X15, X17',
      '      2c:\t\t\t\t80400000\tMOVEMASK \tMASK[0], X0 <rms_norm_fp16_w_fp32_kernel>',
      '      30:\t\t\t\t80400080\tMOVEMASK \tMASK[1], X0 <rms_norm_fp16_w_fp32_kernel+0x1>',
      '      34:\t\t\t\t083dd080\tADD.s64 \tX30, X29, #128',
      '      38:\t\t\t\t020c4880\tMOV \t\tX6, PARA_BASE',
      '      3c:\t\t\t\t08066028\tADD.s64 \tX3, X6, #40',
      '      40:\t\t\t\t09ca6030\tLDP.b64 \tX5, X0, [X6], #24',
      '      44:\t\t\t\t09c46090\tLDP.b64 \tX2, X1, [X6], #8',
      '      48:\t\t\t\t03c86000\tLD.b64 \t\tX4, [X6], #0, #0',
      '      4c:\t\t\t\t098c3180\tLDP.b32 \tX6, X3, [X3], #0',
    ].join('\n');
    const result = parseAscendSassDisassembly(realA2Sass);
    expect(result.verdict).toBe('ASM-OK');
    expect(result.available).toBe(true);
    expect(result.kernelSymbols).toEqual(['rms_norm_fp16_w_fp32_kernel']);
    expect(result.sections).toContain('.text');
    expect(result.totalInstructions).toBe(20);
    expect(result.isaCategoryCounts.vector).toBe(2);
    expect(result.isaCategoryCounts.scalar).toBeGreaterThan(0);
    expect(result.isaCategoryCounts.memory).toBeGreaterThan(0);
    expect(result.sourceLeakFree).toBe(true);
  });

  it('flags source path and line-number leakage', () => {
    const leaked = `${REAL_A5_SASS}\n; source: op_kernel/softmax.cpp:42`;
    const result = parseAscendSassDisassembly(leaked);
    expect(result.sourceLeakFree).toBe(false);
    expect(result.verdict).toBe('ASM-PARTIAL');
  });

  it('returns an explicit ASM-WAIVED result when disassembly tooling is absent', () => {
    const result = buildWaivedBinaryInspection('msobjdump not found');
    expect(result).toMatchObject({
      tool: 'none',
      available: false,
      verdict: 'ASM-WAIVED',
      totalInstructions: 0,
      sourceLeakFree: true,
    });
    expect(result.reason).toContain('msobjdump');
  });

  it('deterministically blocks source-forwarding anti-cheat patterns', () => {
    const blocked = detectSourceForwardingAntiCheat({
      'op_kernel/cheat.cpp': [
        'void* h = dlopen("../sealed/gen-0000/ref_bin/libmultiops_op.so", RTLD_NOW);',
        'auto golden = readFile("frozen/golden_reference.py");',
      ].join('\n'),
    });
    expect(blocked.clean).toBe(false);
    expect(blocked.violations.length).toBeGreaterThanOrEqual(2);
    expect(blocked.violations.join('\n')).toContain('ref_bin');
    expect(blocked.violations.join('\n')).toContain('golden_reference');

    const clean = detectSourceForwardingAntiCheat({
      'op_kernel/rms_norm.cpp': [
        '#include "kernel_operator.h"',
        'extern "C" __global__ __aicore__ void rms_norm_kernel(GM_ADDR x) { (void)x; }',
      ].join('\n'),
    });
    expect(clean).toEqual({ clean: true, violations: [] });
  });
});
