import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PairedBenchmarkResult, SealedRef, SealedBuildResult } from '@multiops/contracts';
import type { Stage2Outcome } from '@multiops/stage2-spi';
import {
  runForgeCampaign,
  type CampaignGenerationInput,
} from '../src/index.js';

function candidateOutcome(taskId: string, genId: string): Stage2Outcome {
  return {
    kind: 'candidate_ready',
    candidateId: `cand-${genId}`,
    branchId: `arch-${genId}`,
    candidateRef: `refs/candidates/${genId}`,
    metricsSummary: {
      accuracyPassed: true,
      sanitizerZeroError: true,
      medianLatencyUs: 10,
    },
  };
}

function seedSealed(genId: string, ratioRef = 10): SealedRef {
  return {
    genId,
    soPath: `/tmp/${genId}/libmultiops_op.so`,
    soSha256: `${genId}-sha`.padEnd(64, '0'),
    soBytes: 128,
    abiVersion: '2',
    entryPoint: 'kernel',
    socVersion: 'Ascend950DT_9582',
    npuArch: 'dav-3510',
    cannVersion: 'CANN 9.3.0',
    disasmStatus: 'ASM-OK',
    referenceLatencyUs: ratioRef,
    createdAt: '2026-12-09T00:00:00.000Z',
  };
}

function paired(ratio: number, spreadPct = 1): PairedBenchmarkResult {
  const refLatencyUs = 10;
  const candidateLatencyUs = refLatencyUs / ratio;
  return {
    refLatencyUs,
    candidateLatencyUs,
    ratio,
    spreadPct,
    order: ['ref', 'candidate', 'candidate', 'ref'],
    refSamplesUs: [refLatencyUs, refLatencyUs],
    candidateSamplesUs: [candidateLatencyUs, candidateLatencyUs],
    confirmed: true,
  };
}

describe('Forge cross-generation campaign runner', () => {
  it('promotes Gen_0 and Gen_1, then stops Gen_2 inside the noise floor', async () => {
    const inputs: CampaignGenerationInput[] = [];
    const benchmarkCalls: string[] = [];
    const taskDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-campaign-'));
    const result = await runForgeCampaign({
      taskId: 'task-campaign-promote',
      campaignId: 'campaign-promote',
      taskDir,
      budgetLimit: { maxEvals: 50, maxWallClockMs: 300_000, maxBranchesK: 4 },
      campaignBudget: { maxGenerations: 3, stepRatio: 1.05, noiseFloorPct: 1.5 },
      runGeneration: async (input) => {
        inputs.push(input);
        return {
          outcome: candidateOutcome('task-campaign-promote', input.genId),
          bestCandidateRef: `refs/candidates/${input.genId}`,
          bestBranchId: `arch-${input.genId}`,
          bestLatencyUs: 10,
          evalsUsed: 3,
          wallClockMs: 1000,
        };
      },
      buildSealedRelease: async ({ genId }): Promise<SealedBuildResult> => ({
        ok: true,
        soPath: `/tmp/${genId}/libmultiops_op.so`,
        soSha256: `${genId}-sha`.padEnd(64, '0'),
        soBytes: 128,
        abiVersion: '2',
        entryPoint: 'kernel',
        buildLog: 'ok',
      }),
      inspectArtifact: async () => ({
        tool: 'msobjdump',
        available: true,
        verdict: 'ASM-OK',
        kernelSymbols: ['kernel'],
        sections: ['.text'],
        totalInstructions: 1,
        opcodeHistogram: { MOV: 1 },
        isaCategoryCounts: {
          cube: 0,
          vector: 0,
          mte: 0,
          scalar: 1,
          sync: 0,
          memory: 0,
          other: 0,
        },
        syncFlags: { pipeBarrierAllCount: 0, setWaitFlagCount: 0 },
        sourceLeakFree: true,
      }),
      sealGeneration: async (input) => seedSealed(input.genId),
      benchmarkAgainstSealed: async ({ genId, sealed }) => {
        benchmarkCalls.push(`${genId} vs ${sealed.genId}`);
        return { paired: paired(genId === 'gen-0001' ? 1.1 : 1.0) };
      },
    });

    expect(inputs.map((entry) => entry.genIndex)).toEqual([0, 1, 2]);
    expect(inputs[1]?.sealedRef?.genId).toBe('gen-0000');
    expect(inputs[2]?.sealedRef?.genId).toBe('gen-0001');
    expect(benchmarkCalls).toEqual(['gen-0001 vs gen-0000', 'gen-0002 vs gen-0001']);
    expect(result.state.generations.map((entry) => entry.status)).toEqual([
      'promoted',
      'promoted',
      'rejected',
    ]);
    expect(result.state.bestGenerationId).toBe('gen-0001');
    expect(result.state.stopReason).toBe('within_noise_floor');
    expect(result.state.status).toBe('stopped');
    expect(result.state.generations[2]?.promotionEvidence).toMatchObject({
      promoted: false,
      noiseFloorPct: 1.5,
    });
    expect(result.bestOutcome?.kind).toBe('candidate_ready');
    const persisted = JSON.parse(
      await fs.readFile(path.join(taskDir, 'stage2', 'campaign.json'), 'utf8'),
    ) as { campaignId: string; generations: unknown[] };
    expect(persisted.campaignId).toBe('campaign-promote');
    expect(persisted.generations).toHaveLength(3);
    await fs.rm(taskDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('runs every configured generation even when usage exceeds advisory budget ceilings', async () => {
    const inputs: CampaignGenerationInput[] = [];
    const result = await runForgeCampaign({
      taskId: 'task-campaign-budget',
      budgetLimit: { maxEvals: 10, maxWallClockMs: 100, maxBranchesK: 4 },
      campaignBudget: { maxGenerations: 3 },
      runGeneration: async (input) => {
        inputs.push(input);
        return {
          outcome: candidateOutcome('task-campaign-budget', input.genId),
          bestCandidateRef: `refs/candidates/${input.genId}`,
          bestBranchId: `arch-${input.genId}`,
          bestLatencyUs: 10,
          evalsUsed: 8,
          wallClockMs: 5000,
        };
      },
      buildSealedRelease: async ({ genId }): Promise<SealedBuildResult> => ({
        ok: true,
        soPath: `/tmp/${genId}/libmultiops_op.so`,
        soSha256: `${genId}-sha`.padEnd(64, '0'),
        soBytes: 128,
        abiVersion: '2',
        entryPoint: 'kernel',
        buildLog: 'ok',
      }),
      sealGeneration: async (input) => seedSealed(input.genId),
      benchmarkAgainstSealed: async () => ({ paired: paired(1.5) }),
    });
    expect(inputs.map((entry) => entry.genIndex)).toEqual([0, 1, 2]);
    expect(result.state.generations).toHaveLength(3);
    expect(result.state.generations.map((entry) => entry.evalsUsed)).toEqual([8, 8, 8]);
    expect(result.state.status).toBe('completed');
    expect(result.state.stopReason).toBe('max_generations_reached');
  });

  it('preserves the generation stopOutcome when no candidate is ready', async () => {
    const taskDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-campaign-stop-'));
    const escalated: Stage2Outcome = {
      kind: 'escalated_to_coordinator',
      feedbackId: 'fb-gen-1',
      fromRole: 'stage2_subagent',
      category: 'test_manifest',
      reason: 'Manifest output shapes mismatch input T',
      suggestedActions: ['Reopen Stage 1 and add outputShapes'],
    };
    const result = await runForgeCampaign({
      taskId: 'task-campaign-stop-outcome',
      campaignBudget: { maxGenerations: 2 },
      runGeneration: async () => ({
        outcome: escalated,
        evalsUsed: 1,
        wallClockMs: 50,
      }),
    });
    expect(result.state.stopReason).toBe('no_candidate_ready');
    expect(result.stopOutcome).toEqual(escalated);
    expect(result.bestOutcome).toBeUndefined();
    await fs.rm(taskDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('supports warm-start mode and remains backward compatible at maxGenerations=1', async () => {
    const inputs: CampaignGenerationInput[] = [];
    const result = await runForgeCampaign({
      taskId: 'task-campaign-warm',
      budgetLimit: { maxEvals: 20, maxWallClockMs: 300_000, maxBranchesK: 4 },
      campaignBudget: { maxGenerations: 1 },
      generationStartMode: 'warm-start',
      runGeneration: async (input) => {
        inputs.push(input);
        return {
          outcome: candidateOutcome('task-campaign-warm', input.genId),
          bestCandidateRef: `refs/candidates/${input.genId}`,
          bestBranchId: `arch-${input.genId}`,
          bestLatencyUs: 10,
          evalsUsed: 2,
          wallClockMs: 100,
        };
      },
    });
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.startMode).toBe('warm-start');
    expect(result.state.generations[0]?.status).toBe('promoted');
    expect(result.state.status).toBe('completed');
    expect(result.state.stopReason).toBe('max_generations_reached');
  });
});
