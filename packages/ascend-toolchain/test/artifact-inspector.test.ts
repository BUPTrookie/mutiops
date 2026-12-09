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
