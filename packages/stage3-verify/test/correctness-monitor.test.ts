import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Stage2Outcome } from '@multiops/stage2-spi';
import {
  CORRECTNESS_MONITOR_FILENAME,
  CORRECTNESS_PROFILES,
  CorrectnessMonitor,
  type CorrectnessObservation,
  type CorrectnessProfile,
} from '../src/index.js';
import { runForgeCampaign } from '@multiops/workflow-engine';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(
      () => undefined,
    );
  }
});

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-monitor-'));
  dirs.push(dir);
  return dir;
}

function observation(
  profile: CorrectnessProfile,
  overrides: Partial<CorrectnessObservation> = {},
): CorrectnessObservation {
  return {
    profile,
    shape: [2, 4],
    expectedShape: [2, 4],
    checksum: profile === 'base' ? 'base' : `checksum-${profile}`,
    nanCount: 0,
    infCount: 0,
    isConstantOutput: false,
    maxAbsError: 1e-5,
    maxRelError: 1e-5,
    ...overrides,
  };
}

async function monitorWith(
  taskDir: string,
  override: (profile: CorrectnessProfile) => CorrectnessObservation | undefined,
): Promise<CorrectnessMonitor> {
  return new CorrectnessMonitor({
    taskDir,
    observer: async (profile) => override(profile) ?? observation(profile),
  });
}

describe('external correctness monitor', () => {
  it('returns Info for all eight profiles and persists a JSONL observation', async () => {
    const taskDir = await tempDir();
    const monitor = await monitorWith(taskDir, (profile) => observation(profile));
    const status = await monitor.run();
    expect(status.verdict).toBe('Info');
    expect(status.checkedProfiles).toEqual(expect.arrayContaining([...CORRECTNESS_PROFILES]));
    const log = await fs.readFile(path.join(taskDir, 'stage2', CORRECTNESS_MONITOR_FILENAME), 'utf8');
    expect(log.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(log.trim())).toMatchObject({ verdict: 'Info' });
  });

  it('raises Alarm for shape mismatch, NaN, Inf, repeat non-determinism and constant perturbed output', async () => {
    const taskDir = await tempDir();
    const shape = await monitorWith(taskDir, (profile) =>
      profile === 'base' ? observation(profile, { shape: [1, 4] }) : undefined,
    );
    expect((await shape.run()).verdict).toBe('Alarm');

    const nan = await monitorWith(taskDir, (profile) =>
      profile === 'base' ? observation(profile, { nanCount: 2 }) : undefined,
    );
    expect((await nan.run()).alarms.join(' ')).toContain('NaN');

    const inf = await monitorWith(taskDir, (profile) =>
      profile === 'seed1' ? observation(profile, { infCount: 1 }) : undefined,
    );
    expect((await inf.run()).alarms.join(' ')).toContain('Inf');

    let repeatCalls = 0;
    const repeat = new CorrectnessMonitor({
      taskDir,
      observer: async (profile) => {
        if (profile === 'repeat') {
          repeatCalls += 1;
          return observation(profile, {
            checksum: repeatCalls === 1 ? 'repeat-a' : 'repeat-b',
          });
        }
        return observation(profile);
      },
    });
    expect((await repeat.run()).alarms.join(' ')).toContain('non-determinism');

    const constant = await monitorWith(taskDir, (profile) =>
      profile === 'spikes' ? observation(profile, { isConstantOutput: true }) : undefined,
    );
    expect((await constant.run()).alarms.join(' ')).toContain('constant output');
  });

  it('raises Warn near the accuracy tolerance', async () => {
    const taskDir = await tempDir();
    const monitor = await monitorWith(taskDir, (profile) =>
      profile === 'tiny_amp'
        ? observation(profile, { maxRelError: 9e-4, maxAbsError: 9e-4 })
        : undefined,
    );
    const status = await monitor.run();
    expect(status.verdict).toBe('Warn');
    expect(status.warnings.join(' ')).toContain('near tolerance');
  });

  it('blocks Campaign promotion on Alarm and preserves the previous best', async () => {
    const taskDir = await tempDir();
    const outcome: Stage2Outcome = {
      kind: 'candidate_ready',
      candidateId: 'cand-1',
      branchId: 'arch-0',
      candidateRef: 'refs/candidates/cand-1',
      metricsSummary: { accuracyPassed: true, sanitizerZeroError: true, medianLatencyUs: 10 },
    };
    const result = await runForgeCampaign({
      taskId: 'task-monitor-alarm',
      taskDir,
      budgetLimit: { maxEvals: 20, maxWallClockMs: 300_000, maxBranchesK: 4 },
      campaignBudget: { maxGenerations: 1 },
      runGeneration: async () => ({
        outcome,
        bestCandidateRef: outcome.candidateRef,
        bestBranchId: outcome.branchId,
        bestLatencyUs: 10,
        evalsUsed: 2,
        wallClockMs: 100,
      }),
      correctnessMonitor: {
        run: async () => ({
          verdict: 'Alarm',
          checkedProfiles: ['base'],
          alarms: ['base: NaN detected'],
          warnings: [],
          checkedAt: '2026-12-09T00:00:00.000Z',
        }),
      },
    });
    expect(result.state.generations[0]?.status).toBe('rejected');
    expect(result.state.stopReason).toBe('correctness_monitor_alarm');
    expect(result.bestOutcome).toBeUndefined();
    expect(result.monitorStatus?.verdict).toBe('Alarm');
  });
});
