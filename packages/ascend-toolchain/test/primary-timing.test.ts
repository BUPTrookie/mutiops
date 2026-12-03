import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_ACCURACY_POLICY_BY_DTYPE, type FrozenSpecContract } from '@multiops/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MockAscendToolchainRunner,
  buildA5StreamSyncBenchScript,
  buildCaseManifest,
} from '../src/index.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => undefined);
  }
});

function contract(): FrozenSpecContract {
  return {
    schemaVersion: '1.0',
    taskId: 'task-timing',
    operatorName: 'RmsNorm',
    operatorCategory: 'normalization',
    mathSpec: 'y = x * rsqrt(mean(x^2) + eps) * w',
    inputs: [
      { name: 'x', dtype: 'FP16', format: 'ND', targetShapes: [[16, 128]] },
      { name: 'weight', dtype: 'FP16', format: 'ND', targetShapes: [[128]] },
    ],
    outputs: [{ name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [[16, 128]] }],
    attributes: { eps: 1e-6 },
    theoreticalCost: { ops: 1, minBytes: 1, dominantUnit: 'vector' },
    accuracyPolicy: DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP16,
    deliveryMode: { kind: 'budget_optimal' },
    frozenFiles: {
      goldenScriptRelPath: 'golden_reference.py',
      testCasesRelPath: 'test_cases.json',
      manifestSha256: 'abc123',
    },
  };
}

describe('primary-case device timing', () => {
  it('embeds NPU event timing and reports the manifest primary case', async () => {
    const frozenDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-primary-timing-'));
    dirs.push(frozenDir);
    const cases = {
      randomSeed: 1,
      cases: [
        { caseId: 'tail', category: 'tail', inputShapes: { x: [3, 129], weight: [129] } },
        { caseId: 'primary', category: 'normal', inputShapes: { x: [16, 128], weight: [128] } },
      ],
    };
    const manifest = buildCaseManifest(cases, contract());
    expect(manifest.primaryCaseId).toBe('primary');
    const script = buildA5StreamSyncBenchScript(contract(), { warmupRuns: 1, repeatRuns: 2 }, manifest);
    expect(script).toContain('torch.npu.Event(enable_timing=True)');
    expect(script).toContain('start_event.elapsed_time(end_event)');
    expect(script).toContain('WARMUP_RUNS');
    expect(script).toContain('MANIFEST.get("primaryCaseId")');
    expect(script).toContain('"method": "npu_event" if use_device_events else "host_sync"');
    expect(script).toContain('"primaryCaseId": MANIFEST.get("primaryCaseId")');

    await fs.writeFile(
      path.join(frozenDir, 'test_cases.json'),
      JSON.stringify(cases),
      'utf8',
    );
    await fs.writeFile(path.join(frozenDir, 'manifest.sha256'), 'abc123\n', 'utf8');
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-primary-work-'));
    dirs.push(workDir);
    const runner = new MockAscendToolchainRunner();
    await runner.initOperatorProject({ workDir, contract: contract() });
    const profile = await runner.benchmarkAndProfile({
      workDir,
      contract: contract(),
      frozenDirPath: frozenDir,
    });
    expect(profile.ok).toBe(true);
    expect(profile.timing).toMatchObject({
      protocolVersion: '2',
      method: 'mock_host_sync',
      primaryCaseId: 'primary',
    });
    expect(profile.timing?.samplesUs?.length).toBeGreaterThan(0);
    // The primary case latency drives the profiling scalar and roofline input.
    expect(profile.profiling.medianLatencyUs).toBeGreaterThan(0);
  });
});
