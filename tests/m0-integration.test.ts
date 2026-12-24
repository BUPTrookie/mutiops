import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_ACCURACY_POLICY_BY_DTYPE,
  FrozenSpecContractSchema,
  TaskCheckpointSchema,
  TaskMetaSchema,
  type FrozenSpecContract,
  type RefactorExperienceDraft,
  type Stage2DomainEvent,
} from '@multiops/contracts';
import {
  freezeSpecDirectory,
  loadFrozenSpec,
  makeWritableRecursive,
  Stage2GitWorkspace,
  TaskWorkspaceManager,
  verifyFrozenIntegrity,
} from '@multiops/workspace-manager';
import { LocalHybridRagEngine } from '@multiops/rag-engine';
import {
  BudgetTracker,
  MeteredToolchainService,
  MockAscendToolchainRunner,
  NpuDeviceLeaseManager,
} from '@multiops/ascend-toolchain';

interface Stage2StrategyPersistedState {
  bestCandidateId: string;
  bestCandidateRef: string;
  bestBranchId: string;
  bestEtaHw: number;
  baselineLatencyUs: number;
  firstCandidateLatencyUs: number;
  branches: string[];
}

interface ToolCallResult {
  ok: boolean;
  output?: unknown;
  errorMessage?: string;
}

describe('M0 cross-package end-to-end integration', () => {
  const cleanupDirs: Array<{ rootDir: string; frozenDir?: string }> = [];
  const activeTrackers: BudgetTracker[] = [];

  afterEach(async () => {
    for (const tracker of activeTrackers.splice(0)) {
      tracker.dispose();
    }
    for (const entry of cleanupDirs.splice(0)) {
      if (entry.frozenDir) {
        await makeWritableRecursive(entry.frozenDir).catch(() => undefined);
      }
      await fs.rm(entry.rootDir, { recursive: true, force: true });
    }
  });

  it('runs full Stage1 freeze -> Stage2 hybrid loop + rollback + outer refactor -> Stage3 clean build -> RAG writeback & reload', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-m0-e2e-'));
    const multiopsHome = path.join(tempRoot, '.multiops');
    const ragStoreDir = path.join(multiopsHome, 'rag_store');

    const taskId = 'task-rmsnorm-m0-001';
    const workspaceManager = new TaskWorkspaceManager(multiopsHome);
    const layout = workspaceManager.getLayout(taskId);
    cleanupDirs.push({ rootDir: tempRoot, frozenDir: layout.frozenDir });

    const createdAt = '2026-11-28T16:30:00.000Z';

    const taskMeta = TaskMetaSchema.parse({
      schemaVersion: '1.0',
      taskId,
      operatorName: 'RmsNorm',
      requirementPrompt: 'Implement FP16 RmsNorm operator on Ascend 910B with tail handling.',
      config: {
        stage2StrategyId: 'm0-hybrid-test-strategy',
        roleBindings: [
          {
            role: 'stage1_design',
            instanceId: 'claude-local',
            presetId: 'claude-code',
            protocolDriver: 'stream-json',
            model: 'claude-sonnet-4-5',
          },
          {
            role: 'stage2_leader',
            instanceId: 'qoder-leader',
            presetId: 'qoder',
            protocolDriver: 'acp',
            model: 'qwen3-coder-plus',
          },
          {
            role: 'stage2_subagent',
            instanceId: 'codex-local',
            presetId: 'codex',
            protocolDriver: 'app-server',
            model: 'gpt-5-codex',
          },
          {
            role: 'stage3_verify',
            instanceId: 'custom-verify-cli',
            customProfile: {
              profileId: 'workbuddy',
              protocolDriver: 'acp',
              executable: 'workbuddy',
              briefDelivery: { mode: 'acp-meta' },
              mcpInjection: { mode: 'acp-session-servers' },
              resumeStrategy: { mode: 'acp-load' },
            },
            model: 'deepseek-r1',
          },
        ],
        budgetLimit: {
          maxEvals: 20,
          maxWallClockMs: 120_000,
          maxBranchesK: 4,
        },
        deliveryMode: { kind: 'budget_optimal' },
        enableRag: true,
        enableOuterLoop: true,
        stagnationWindowW: 2,
      },
      environment: {
        osPlatform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        cannVersion: '8.5.0-mock',
        npuDeviceName: 'Ascend910B',
        pPeakOpsPerSec: 3.2e14,
        bPeakBytesPerSec: 1.6e12,
        isMockToolchain: true,
      },
      createdAt,
    });

    const initialCheckpoint = TaskCheckpointSchema.parse({
      schemaVersion: '1.0',
      taskId,
      lastSeq: 0,
      stageRevision: 0,
      state: 'S1_SPEC_DESIGNING',
      budgetUsage: {
        evalsUsed: 0,
        wallClockElapsedMs: 0,
        branchesCreated: 0,
      },
      reworkAttempt: 0,
      updatedAt: createdAt,
    });

    await workspaceManager.createTaskWorkspace(taskMeta, initialCheckpoint);

    // 1. Freeze spec contract & golden assets read-only
    const specContract: FrozenSpecContract = FrozenSpecContractSchema.parse({
      schemaVersion: '1.0',
      taskId,
      operatorName: 'RmsNorm',
      operatorCategory: 'normalization',
      mathSpec: 'y = x * rsqrt(mean(x^2, axis=-1) + eps) * weight',
      inputs: [
        {
          name: 'x',
          dtype: 'FP16',
          format: 'ND',
          targetShapes: [
            [128, 4096],
            [33, 4099],
          ],
        },
      ],
      outputs: [
        {
          name: 'y',
          dtype: 'FP16',
          format: 'ND',
          targetShapes: [
            [128, 4096],
            [33, 4099],
          ],
        },
      ],
      attributes: { eps: 1e-6 },
      theoreticalCost: {
        ops: 2.5e7,
        minBytes: 4.0e6,
        dominantUnit: 'vector',
      },
      accuracyPolicy: DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP16,
      deliveryMode: { kind: 'budget_optimal' },
      frozenFiles: {
        goldenScriptRelPath: 'golden_reference.py',
        testCasesRelPath: 'test_cases.json',
        manifestSha256: '0'.repeat(64),
      },
    });

    const freezeResult = await freezeSpecDirectory(layout.frozenDir, {
      specContract,
      goldenScriptContent: '# Double-golden reference runner for RmsNorm\n',
      testCasesContent: { cases: ['normal_128x4096', 'tail_33x4099'] },
    });

    // 2. Initialize Stage 2 Git workspace, RAG engine (seeded), NPU lease pool, Budget B, and Metered toolchain
    const gitWorkspace = new Stage2GitWorkspace(layout.stage2RepoDir, layout.stage2BranchesDir);
    await gitWorkspace.initRepo();

    const ragEngine = new LocalHybridRagEngine({ storeDir: ragStoreDir });
    await ragEngine.initialize({ seedDefaultSpecs: true });

    const leaseManager = new NpuDeviceLeaseManager({ deviceIds: [0] });
    const budget = new BudgetTracker(taskMeta.config.budgetLimit, { armWallClockTimer: false });
    activeTrackers.push(budget);

    const mockRunner = new MockAscendToolchainRunner({
      defaultPPeakOpsPerSec: taskMeta.environment.pPeakOpsPerSec,
      defaultBPeakBytesPerSec: taskMeta.environment.bPeakBytesPerSec,
    });

    const meteredToolchain = new MeteredToolchainService({
      port: mockRunner,
      leaseManager,
      budget,
      defaultPPeakOpsPerSec: taskMeta.environment.pPeakOpsPerSec,
      defaultBPeakBytesPerSec: taskMeta.environment.bPeakBytesPerSec,
      ragQuery: async (args) => {
        if (args.kind === 'refactor_cases') {
          return ragEngine.queryRefactorCases({
            queryText: args.queryText,
            operatorCategory: args.operatorCategory,
            topK: args.topK,
          });
        }
        return ragEngine.queryStaticSpecs({
          queryText: args.queryText,
          operatorCategory: args.operatorCategory,
          topK: args.topK,
        });
      },
    });

    const stageRevision = 1;
    const emitEvent = async (event: Stage2DomainEvent): Promise<void> => {
      await workspaceManager.appendEvent(taskId, {
        taskId,
        stageRevision,
        type: 'stage2.domain',
        payload: event,
      });
    };

    let baselineLatencyUs: number | undefined;
    let firstCandidateLatencyUs: number | undefined;

    // 3. Hybrid loop: RAG lookup -> branch + scoped MCP relay -> inner-loop optimize -> rollback -> outer-loop refactor
    const specs = await ragEngine.queryStaticSpecs({
      queryText: 'UB 32B DataCopy TQue double buffer',
      dtypes: ['FP16'],
      topK: 3,
    });
    expect(specs.length).toBeGreaterThan(0);
    await emitEvent({
      kind: 'rag.hit',
      queryKind: 'static_specs',
      hitCount: specs.length,
      snippetIds: specs.map((s) => s.id),
    });

    // 3.1 Branch arch-0 + init project + scoped MCP relay
    const arch0 = await gitWorkspace.createBranch('arch-0');
    await emitEvent({ kind: 'branch.created', branchId: arch0.branchId });
    const initRes = await meteredToolchain.initOperatorProject({
      workDir: arch0.worktreePath,
      contract: freezeResult.specContract,
    });
    expect(initRes.ok).toBe(true);

    const dispatcher = meteredToolchain.issueBranchMcpRelay({
      taskId,
      branchId: arch0.branchId,
      worktreePath: arch0.worktreePath,
      contract: freezeResult.specContract,
      maxEvalQuota: 6,
      allowRag: ragEngine.enabled,
      frozenDirPath: layout.frozenDir,
      baselineLatencyUs,
      firstCandidateLatencyUs,
    });

    const invokeTool = async (
      toolName: string,
      args: Record<string, unknown> = {},
    ): Promise<ToolCallResult> => {
      try {
        const output = await dispatcher.invoke(toolName, args);
        if (toolName === 'ascend_profile') {
          const prof = output as { profiling: { medianLatencyUs: number } };
          if (baselineLatencyUs === undefined) {
            baselineLatencyUs = prof.profiling.medianLatencyUs;
          }
          if (firstCandidateLatencyUs === undefined) {
            firstCandidateLatencyUs = prof.profiling.medianLatencyUs;
          }
        }
        return { ok: true, output };
      } catch (err) {
        return {
          ok: false,
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      }
    };

    const baseBuild = await invokeTool('ascend_build');
    expect(baseBuild.ok).toBe(true);
    const baseVerify = await invokeTool('ascend_verify');
    expect(baseVerify.ok).toBe(true);
    const baseProfileRes = await invokeTool('ascend_profile');
    expect(baseProfileRes.ok).toBe(true);
    const baseProfOutput = baseProfileRes.output as {
      profiling: { medianLatencyUs: number };
      roofline: { etaHw: number };
    };
    const baseProfileMedianUs = baseProfOutput.profiling.medianLatencyUs;
    const baseEtaHw = baseProfOutput.roofline.etaHw;

    // 3.2 Apply inner-loop DOUBLE_BUFFER optimization -> build/verify/profile -> commit cand-1
    const kernelPath0 = path.join(arch0.worktreePath, 'op_kernel', 'rms_norm.cpp');
    const originalSource = await fs.readFile(kernelPath0, 'utf8');
    await fs.writeFile(kernelPath0, `// OPT: DOUBLE_BUFFER\n${originalSource}`, 'utf8');

    const opt1Build = await invokeTool('ascend_build');
    expect(opt1Build.ok).toBe(true);
    const opt1Verify = await invokeTool('ascend_verify');
    expect(opt1Verify.ok).toBe(true);
    const opt1Profile = await invokeTool('ascend_profile');
    expect(opt1Profile.ok).toBe(true);
    const opt1Output = opt1Profile.output as {
      profiling: { medianLatencyUs: number };
      roofline: { etaHw: number; speedup: number; gainOpt: number };
    };
    const cand1ProfileMedianUs = opt1Output.profiling.medianLatencyUs;
    const cand1EtaHw = opt1Output.roofline.etaHw;
    expect(cand1ProfileMedianUs).toBeLessThan(baseProfileMedianUs);
    expect(cand1EtaHw).toBeGreaterThan(baseEtaHw);

    const cand1 = await gitWorkspace.commitCandidate('arch-0', {
      candidateId: 'cand-1',
      summary: 'Enabled double-buffer UB pipelining',
    });
    await emitEvent({
      kind: 'candidate.committed',
      branchId: 'arch-0',
      candidateId: cand1.candidateId,
      candidateRef: cand1.candidateRef,
      metrics: {
        accuracyPassed: true,
        sanitizerZeroError: true,
        medianLatencyUs: cand1ProfileMedianUs,
        speedupVsBase: opt1Output.roofline.speedup,
        gainVsFirst: opt1Output.roofline.gainOpt,
        etaHw: cand1EtaHw,
      },
    });
    dispatcher.revoke('Dispatch completed');

    // 3.3 Negative optimization introducing // MOCK_ACCURACY_FAIL -> rollback -> anti-pattern
    const brokenSource = `// MOCK_ACCURACY_FAIL\n// OPT: DOUBLE_BUFFER\n${originalSource}`;
    await fs.writeFile(kernelPath0, brokenSource, 'utf8');

    const badVerify = await meteredToolchain.verifyAccuracyAndMemory({
      workDir: arch0.worktreePath,
      contract: freezeResult.specContract,
      frozenDirPath: layout.frozenDir,
    });
    expect(badVerify.ok).toBe(false);
    expect(badVerify.accuracy.passed).toBe(false);

    await gitWorkspace.rollbackBranch('arch-0', cand1.candidateRef);
    await emitEvent({
      kind: 'branch.rolled_back',
      branchId: 'arch-0',
      toCandidateRef: cand1.candidateRef,
      reason: 'Accuracy or performance regression detected',
    });
    const restoredSource = await fs.readFile(kernelPath0, 'utf8');
    expect(restoredSource).not.toContain('MOCK_ACCURACY_FAIL');
    expect(restoredSource).toContain('OPT: DOUBLE_BUFFER');

    await ragEngine.recordAntiPattern({
      taskId,
      branchId: 'arch-0',
      operatorCategory: 'normalization',
      bottleneckType: 'memory_gm_ub',
      symptom: 'Double-golden numerical error spike on tail rows',
      attemptedChange: 'Unsafe FP16 accumulation without FP32 cast during reduction',
      rootCause: 'FP16 variance accumulation overflowed on large hidden dimension',
      tags: ['fp16', 'reduction', 'double_golden'],
    });

    // 3.4 Outer loop: fork arch-1 from cand-1 -> apply ARCH_REFACTOR -> verify speedup & etaHw -> checkpoint
    const arch1 = await gitWorkspace.createBranch('arch-1', cand1.candidateRef);
    await emitEvent({
      kind: 'outer_loop.triggered',
      fromBranchId: 'arch-0',
      toBranchId: 'arch-1',
      stagnationRounds: 2,
      primaryBottleneck: 'memory_gm_ub',
      reason: 'MTE ratio still high; restructuring tiling and UB pass fusion',
    });

    const kernelPath1 = path.join(arch1.worktreePath, 'op_kernel', 'rms_norm.cpp');
    const arch1Base = await fs.readFile(kernelPath1, 'utf8');
    await fs.writeFile(
      kernelPath1,
      `// OPT: ARCH_REFACTOR\n// OPT: TILING_ALIGN\n${arch1Base}`,
      'utf8',
    );

    const build2 = await meteredToolchain.build({
      workDir: arch1.worktreePath,
      operatorName: freezeResult.specContract.operatorName,
    });
    expect(build2.ok).toBe(true);
    const verify2 = await meteredToolchain.verifyAccuracyAndMemory({
      workDir: arch1.worktreePath,
      contract: freezeResult.specContract,
      frozenDirPath: layout.frozenDir,
    });
    expect(verify2.ok).toBe(true);
    expect(verify2.accuracy.passed).toBe(true);
    expect(verify2.sanitizer.zeroError).toBe(true);

    const profile2 = await meteredToolchain.benchmarkAndProfile({
      workDir: arch1.worktreePath,
      contract: freezeResult.specContract,
      frozenDirPath: layout.frozenDir,
      baselineLatencyUs,
      firstCandidateLatencyUs,
    });
    expect(profile2.ok).toBe(true);
    await emitEvent({
      kind: 'profiling.collected',
      branchId: 'arch-1',
      summary: profile2.profiling,
      roofline: profile2.roofline,
    });
    const cand2ProfileMedianUs = profile2.profiling.medianLatencyUs;
    const cand2EtaHw = profile2.roofline.etaHw;
    const cand2Speedup = profile2.roofline.speedup;

    expect(cand2ProfileMedianUs).toBeLessThan(cand1ProfileMedianUs);
    expect(cand2EtaHw).toBeGreaterThan(cand1EtaHw);
    expect(cand2Speedup).toBeGreaterThan(1.5);

    const cand2 = await gitWorkspace.commitCandidate('arch-1', {
      candidateId: 'cand-2',
      summary: 'Outer-loop arch refactor with aligned tiling and fused UB pass',
    });
    await emitEvent({
      kind: 'candidate.committed',
      branchId: 'arch-1',
      candidateId: cand2.candidateId,
      candidateRef: cand2.candidateRef,
      metrics: {
        accuracyPassed: true,
        sanitizerZeroError: true,
        medianLatencyUs: cand2ProfileMedianUs,
        speedupVsBase: cand2Speedup,
        gainVsFirst: profile2.roofline.gainOpt,
        etaHw: cand2EtaHw,
        roofline: profile2.roofline,
        profiling: profile2.profiling,
      },
    });

    const diff = await gitWorkspace.diffCandidates(cand1.candidateRef, cand2.candidateRef);
    expect(diff.changedFiles).toContain('op_kernel/rms_norm.cpp');
    expect(diff.unifiedDiff).toContain('OPT: ARCH_REFACTOR');

    const persistedState: Stage2StrategyPersistedState = {
      bestCandidateId: cand2.candidateId,
      bestCandidateRef: cand2.candidateRef,
      bestBranchId: 'arch-1',
      bestEtaHw: cand2EtaHw,
      baselineLatencyUs: baseProfileMedianUs,
      firstCandidateLatencyUs: baseProfileMedianUs,
      branches: ['arch-0', 'arch-1'],
    };
    await workspaceManager.saveStage2State(taskId, persistedState);
    const loadedStrategyState =
      await workspaceManager.loadStage2State<Stage2StrategyPersistedState>(taskId);
    expect(loadedStrategyState?.bestCandidateRef).toBe(cand2.candidateRef);

    const experienceDraft: RefactorExperienceDraft = {
      taskId,
      operatorName: freezeResult.specContract.operatorName,
      operatorCategory: freezeResult.specContract.operatorCategory ?? 'normalization',
      inputShapeSummary: '[128,4096] & [33,4099] FP16',
      initialBottleneck: 'memory_gm_ub',
      refactorAction: 'Aligned 32B tiling with fused single-pass UB double buffering',
      architectureSummary: 'Vector single-pass fused RmsNorm with double-buffer TQue',
      etaHwBefore: baseEtaHw,
      etaHwAfter: cand2EtaHw,
      gainOpt: profile2.roofline.gainOpt,
      speedupVsBase: cand2Speedup,
      tags: ['rmsnorm', 'tiling_align', 'double_buffer'],
    };

    // 4. Stage 3 clean-build verification & RAG writeback + reload
    const integrity = await verifyFrozenIntegrity(layout.frozenDir, {
      expectedManifestSha256: freezeResult.manifestSha256,
    });
    expect(integrity.ok).toBe(true);

    const loadedContract = await loadFrozenSpec(layout.frozenDir, {
      expectedManifestSha256: freezeResult.manifestSha256,
    });
    expect(loadedContract.operatorName).toBe('RmsNorm');

    const cleanExportDir = path.join(layout.stage3Dir, 'export-attempt-1');
    await gitWorkspace.checkoutCandidateToCleanDir(cand2.candidateRef, cleanExportDir);

    // Verify exported clean source tree contains NO .git metadata
    await expect(fs.access(path.join(cleanExportDir, '.git'))).rejects.toThrow();
    const exportedKernel = await fs.readFile(
      path.join(cleanExportDir, 'op_kernel', 'rms_norm.cpp'),
      'utf8',
    );
    expect(exportedKernel).toContain('OPT: ARCH_REFACTOR');

    const cleanBuildDir = await workspaceManager.createCleanBuildDir(taskId, 1);
    const stage3Result = await meteredToolchain.runCleanBuildVerification({
      cleanDir: cleanBuildDir,
      sourceDir: cleanExportDir,
      contract: loadedContract,
      frozenDirPath: layout.frozenDir,
      expectedManifestSha256: freezeResult.manifestSha256,
      baselineLatencyUs,
      firstCandidateLatencyUs,
    });

    expect(stage3Result.passed).toBe(true);
    expect(stage3Result.manifestVerified).toBe(true);
    expect(stage3Result.failedGates).toEqual([]);
    expect(stage3Result.verify?.accuracy.passed).toBe(true);
    expect(stage3Result.verify?.sanitizer.zeroError).toBe(true);

    // Persist experienceDraft to RAG, then reload a fresh LocalHybridRagEngine instance
    await ragEngine.recordRefactorExperience(experienceDraft);

    const reloadedRag = new LocalHybridRagEngine({ storeDir: ragStoreDir });
    await reloadedRag.initialize({ seedDefaultSpecs: false });

    const expHits = await reloadedRag.queryRefactorCases({
      queryText: 'RmsNorm fused single-pass UB double buffering',
      operatorCategory: 'normalization',
      bottleneckType: 'memory_gm_ub',
      topK: 3,
    });
    expect(expHits.length).toBeGreaterThan(0);
    expect(expHits[0]!.refactorAction).toContain('Aligned 32B tiling');

    const antiHits = await reloadedRag.queryAntiPatterns({
      queryText: 'FP16 reduction overflow double golden tail rows',
      operatorCategory: 'normalization',
      bottleneckType: 'memory_gm_ub',
      topK: 3,
    });
    expect(antiHits.length).toBeGreaterThan(0);
    expect(antiHits[0]!.content).toContain('FP16 variance accumulation');

    // Verify persisted event log & budget accounting
    const events = await workspaceManager.readEvents(taskId);
    expect(events.length).toBeGreaterThanOrEqual(6);
    for (let i = 1; i < events.length; i += 1) {
      expect(events[i]!.seq).toBeGreaterThan(events[i - 1]!.seq);
    }

    const finalBudget = budget.getSnapshot();
    expect(finalBudget.usedEvals).toBe(8);
    expect(finalBudget.branchesCreated).toBe(1);
    expect(finalBudget.exhausted).toBe(false);
  });
});
