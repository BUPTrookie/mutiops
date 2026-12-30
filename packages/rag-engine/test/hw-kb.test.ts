import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  HardwareMechanismDraft,
  HardwareMechanismReview,
  MechanismProbeResult,
} from '@multiops/contracts';
import {
  ASCEND_A2_VERIFIED_HW_MECHANISMS,
  LocalHybridRagEngine,
  lintHardwareMechanism,
  parseHardwareMechanismReviewOutput,
} from '../src/index.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(
      () => undefined,
    );
  }
});

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-hwkb-'));
  dirs.push(dir);
  return dir;
}

function probe(passed = true): MechanismProbeResult {
  return {
    probeId: 'probe-1',
    passed,
    command: 'mock-probe',
    device: 'Ascend950DT',
    cannVersion: 'CANN 9.3.0',
    metrics: { improvementPct: 8.5 },
    executedAt: '2026-12-09T00:00:00.000Z',
  };
}

function draft(overrides: Partial<HardwareMechanismDraft> = {}): HardwareMechanismDraft {
  return {
    arch: 'dav-3510',
    soc: 'Ascend950DT',
    cannVersion: 'CANN 9.3.0',
    title: 'Pipelined tile overlap',
    mechanism: 'Overlap MTE2 transfers with compute using a two-stage buffer.',
    applicability: ['vector kernels', 'tiled pipelines'],
    triggerSymptoms: ['bubble ratio rises', 'copy and compute serialize'],
    minimalExample: 'enqueue next tile\ncompute current tile',
    limitations: ['extra buffer footprint'],
    status: undefined,
    provenance: { derivedFrom: 'stage2', author: 'test' },
    tags: ['a5'],
    ...overrides,
  } as HardwareMechanismDraft;
}

function certifyReview(): HardwareMechanismReview {
  return {
    reviewer: 'llm',
    verdict: 'certified',
    operatorAgnostic: true,
    zeroSourceLeak: true,
    evidenceSufficient: true,
    reason: 'clean',
    reviewedAt: '2026-12-09T00:00:00.000Z',
  };
}

describe('hardware mechanism KB', () => {
  it('quarantines contaminated operator-specific or sensitive entries', async () => {
    const store = await tempDir();
    const engine = new LocalHybridRagEngine({ storeDir: store });
    await engine.initialize({ seedDefaultSpecs: false });
    const contaminated = await engine.submitHardwareMechanism(
      draft({
        title: 'softmax_fp16_kernel tuning',
        mechanism: 'Call golden_reference from sealed/ref_bin.',
      }),
      { llmReviewer: async () => certifyReview() },
    );
    expect(contaminated.status).toBe('quarantined');
    expect(contaminated.lintWarnings.join(' ')).toContain('operator-specific');
    const queried = await engine.queryMechanisms({ topK: 10 });
    expect(queried.map((entry) => entry.id)).not.toContain(contaminated.id);
  });

  it('autocertifies only when lint + probe + independent LLM review pass', async () => {
    const store = await tempDir();
    const engine = new LocalHybridRagEngine({ storeDir: store });
    await engine.initialize({ seedDefaultSpecs: false });
    const entry = await engine.submitHardwareMechanism(
      draft({ probeResult: probe(true), id: 'hw-certified' }),
      { llmReviewer: async () => certifyReview() },
    );
    expect(entry.status).toBe('certified');
    expect(entry.review?.verdict).toBe('certified');
    const queried = await engine.queryMechanisms({ symptom: 'bubble', topK: 5 });
    expect(queried.map((item) => item.id)).toContain('hw-certified');
  });

  it('quarantines failed/malformed reviews and keeps no-reviewer entries as candidate', async () => {
    const store = await tempDir();
    const engine = new LocalHybridRagEngine({ storeDir: store });
    await engine.initialize({ seedDefaultSpecs: false });
    const failed = await engine.submitHardwareMechanism(
      draft({ id: 'hw-failed' }),
      {
        probeRunner: async () => probe(true),
        llmReviewer: async () => ({
          ...certifyReview(),
          verdict: 'quarantined',
          reason: 'evidence insufficient',
        }),
      },
    );
    expect(failed.status).toBe('quarantined');
    expect(failed.review?.reason).toContain('evidence');

    const parsed = parseHardwareMechanismReviewOutput('not json');
    expect(parsed.verdict).toBe('quarantined');

    const candidate = await engine.submitHardwareMechanism(
      draft({ id: 'hw-candidate' }),
      { probeRunner: async () => probe(true) },
    );
    expect(candidate.status).toBe('candidate');
    const listed = engine.listHardwareMechanisms({ status: 'candidate' });
    expect(listed.map((item) => item.id)).toContain('hw-candidate');
  });

  it('filters quarantined, orders certified first, persists, and supports human override', async () => {
    const store = await tempDir();
    const engine = new LocalHybridRagEngine({ storeDir: store });
    await engine.initialize({ seedDefaultSpecs: false });
    await engine.submitHardwareMechanism(draft({ id: 'hw-c' }), {
      probeRunner: async () => probe(true),
      llmReviewer: async () => certifyReview(),
    });
    await engine.submitHardwareMechanism(draft({ id: 'hw-q' }), {
      probeRunner: async () => probe(false),
    });
    await engine.submitHardwareMechanism(draft({ id: 'hw-cand' }), {
      probeRunner: async () => probe(true),
    });
    const results = await engine.queryMechanisms({ topK: 10 });
    expect(results.every((entry) => entry.status !== 'quarantined')).toBe(true);
    expect(results[0]?.status).toBe('certified');

    const overridden = await engine.overrideHardwareMechanismStatus(
      'hw-q',
      'certified',
      'human confirmed',
      'human',
    );
    expect(overridden.status).toBe('certified');
    expect(overridden.review?.reviewer).toBe('human');

    const reloaded = new LocalHybridRagEngine({ storeDir: store });
    await reloaded.initialize({ seedDefaultSpecs: false });
    expect(reloaded.listHardwareMechanisms().map((item) => item.id)).toEqual(
      expect.arrayContaining(['hw-c', 'hw-q', 'hw-cand']),
    );
  });

  it('ships three clean, silicon-verified A2 mechanism seeds', () => {
    expect(ASCEND_A2_VERIFIED_HW_MECHANISMS).toHaveLength(3);
    for (const seed of ASCEND_A2_VERIFIED_HW_MECHANISMS) {
      expect(seed.status).toBe('certified');
      expect(seed.soc).toBe('Ascend910B3');
      expect(seed.arch).toBe('dav-c220');
      expect(seed.cannVersion).toBe('9.2.0');
      expect(seed.probeResult?.passed).toBe(true);
      expect(lintHardwareMechanism(seed)).toEqual({ passed: true, violations: [] });
    }
  });
});
