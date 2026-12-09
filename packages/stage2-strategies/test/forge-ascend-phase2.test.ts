import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { AscendDecisionNode } from '../src/forge-ascend/types.js';
import {
  ForgeAscendConfigSchema,
  isEligibleCompanionExemption,
  renderBinaryInspectionSummary,
  validateM0ReopenGuard,
} from '../src/index.js';
import { parseAscendSassDisassembly } from '@multiops/ascend-toolchain';

function node(
  overrides: Partial<AscendDecisionNode> & Pick<AscendDecisionNode, 'id' | 'phase'>,
): AscendDecisionNode {
  return {
    id: overrides.id,
    phase: overrides.phase,
    action: overrides.action ?? 'action',
    purpose: overrides.purpose ?? 'purpose',
    triggerCondition: 'always',
    cost: 'low',
    dependsOn: overrides.dependsOn ?? [],
    companions: overrides.companions ?? [],
    verifyTag: overrides.verifyTag ?? 'msprof',
    status: overrides.status ?? 'kept',
    placeholderNote: undefined,
    ...(overrides.m0Contract ? { m0Contract: overrides.m0Contract } : {}),
  };
}

describe('ForgeKernel phase 2 M0 hard freeze and companion pricing', () => {
  it('rejects M0 reopen without a grounded reopenPrice and allows it with one', () => {
    const decisions = [
      node({ id: 'D0.1', phase: 'M0' }),
      node({ id: 'M1.1', phase: 'M1', dependsOn: ['D0.1'], status: 'pending' }),
    ];
    const denied = validateM0ReopenGuard(decisions, ['D0.1'], {
      m0Frozen: true,
      enableM0HardFreeze: true,
    });
    expect(denied).toMatchObject({ allowed: false, touchesM0: true });
    expect(denied.reason).toContain('grounded reopenPrice');

    const allowed = validateM0ReopenGuard(decisions, ['D0.1'], {
      m0Frozen: true,
      enableM0HardFreeze: true,
      reopenPrice: {
        kind: 'measured_evidence',
        source: 'msprof round 3',
        metricSummary: 'scalarRatio 41% > threshold',
      },
    });
    expect(allowed.allowed).toBe(true);

    const nonM0 = validateM0ReopenGuard(decisions, ['M1.1'], {
      m0Frozen: true,
      enableM0HardFreeze: true,
    });
    expect(nonM0).toEqual({ allowed: true, touchesM0: false });
  });

  it('only exempts real companion groups, never a single self-reported part k of n', () => {
    const single = node({ id: 'D1', phase: 'M1', status: 'reopened' });
    expect(
      isEligibleCompanionExemption([single], [single], { k: 1, n: 2 }),
    ).toBe(false);

    const coupledA = node({ id: 'A', phase: 'M1', companions: ['B'] });
    const coupledB = node({ id: 'B', phase: 'M1' });
    expect(
      isEligibleCompanionExemption([coupledA, coupledB], [coupledA, coupledB], {
        k: 1,
        n: 2,
      }),
    ).toBe(true);
    expect(
      isEligibleCompanionExemption([coupledA, coupledB], [coupledA, coupledB], {
        k: 2,
        n: 2,
      }),
    ).toBe(false);
  });

  it('renders source-free SASS diagnostics for ARCH_REF prompts', () => {
    const inspection = parseAscendSassDisassembly(
      [
        'Disassembly of section .text:',
        '0000000000000000 <softmax_fp16_kernel>:',
        ' 0:\t02004880\tMOV\tX0, PARA_BASE',
        ' 4:\t0cca0520\tLDP.b64\tX5, X10, [X0], #16',
        ' 8:\t15c00033\tMOVEMASK\tMASK[1], X0',
      ].join('\n'),
    );
    const rendered = renderBinaryInspectionSummary(inspection);
    expect(rendered).toContain('ARCH_REF');
    expect(rendered).toContain('Instructions: 3');
    expect(rendered).toContain('Cube=');
    expect(rendered).toContain('sourceLeakFree: true');
    expect(rendered).not.toContain('.cpp:');
    expect(rendered).not.toContain('/tmp/');
  });

  it('enables hard freeze and generation controls by default without breaking old configs', () => {
    expect(ForgeAscendConfigSchema.parse({})).toMatchObject({
      enableM0HardFreeze: true,
      maxGenerations: 1,
      stepRatio: 1.05,
      noiseFloorPct: 1.5,
      generationIndex: 0,
    });
  });

  it('wires M0 frozen/denied/reopened and anti-cheat events into the Forge strategy', async () => {
    const strategyPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../src/forge-ascend/strategy.ts',
    );
    const source = await fs.readFile(strategyPath, 'utf8');
    expect(source).toContain("kind: 'm0.frozen'");
    expect(source).toContain("kind: 'm0.reopen_denied'");
    expect(source).toContain("kind: 'm0.reopened'");
    expect(source).toContain('isEligibleCompanionExemption');
    expect(source).toContain('validateM0ReopenGuard');
  });
});
