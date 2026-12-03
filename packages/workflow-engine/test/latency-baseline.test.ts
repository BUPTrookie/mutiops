import { describe, expect, it } from 'vitest';
import { compatibleLatencyBaseline } from '../src/orchestrator.js';

describe('host latency protocol compatibility', () => {
  it('keeps a legacy unversioned baseline for history but does not expose it as a denominator', () => {
    expect(compatibleLatencyBaseline({ baselineLatencyUs: 99 })).toEqual({});
    expect(compatibleLatencyBaseline({ baselineLatencyUs: 99, timingProtocolVersion: '1' })).toEqual(
      {},
    );
  });

  it('uses only protocol-2 baselines', () => {
    expect(
      compatibleLatencyBaseline({
        baselineLatencyUs: 99,
        firstCandidateLatencyUs: 99,
        timingProtocolVersion: '2',
        primaryCaseId: 'c0',
        device: 'npu:0',
      }),
    ).toEqual({ baselineLatencyUs: 99, firstCandidateLatencyUs: 99 });
  });

  it('computes the new-protocol ratio against the first new measurement, not the legacy 99us', () => {
    const legacy = compatibleLatencyBaseline({ baselineLatencyUs: 99 });
    const firstUs = 10;
    const secondUs = 5;
    const baselineUs = legacy.baselineLatencyUs ?? firstUs;
    const firstCandidateUs = legacy.firstCandidateLatencyUs ?? baselineUs;
    expect(baselineUs).toBe(10);
    expect(firstCandidateUs).toBe(10);
    expect(baselineUs / secondUs).toBe(2);
    expect(baselineUs / secondUs).not.toBeCloseTo(99 / secondUs, 1);
  });
});
