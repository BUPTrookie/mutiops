import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_ACCURACY_POLICY_BY_DTYPE,
  FrozenSpecContractSchema,
  TaskCheckpointSchema,
  TaskMetaSchema,
  type CandidateMetrics,
  type FrozenSpecContract,
  type RefactorExperienceDraft,
  type Stage2DomainEvent,
} from '@multiops/contracts';
import {
  Stage2OutcomeSchema,
  Stage2StrategyRegistry,
  type AgentHarnessInstance,
  type BranchWorkspaceHandle,
  type BuildResult as SpiBuildResult,
  type CandidateCommitMeta as SpiCandidateCommitMeta,
  type CandidateSnapshot as SpiCandidateSnapshot,
  type InitProjectResult as SpiInitProjectResult,
  type ProfileResult as SpiProfileResult,
  type ScopedMcpEndpoint,
  type ScopedMcpToolCall,
  type ScopedMcpToolResult,
  type Stage2HostContext,
  type Stage2StrategyPlugin,
  type UnifiedDiffResult as SpiUnifiedDiffResult,
  type VerifyResult as SpiVerifyResult,
} from '@multiops/stage2-spi';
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

interface KernelStage2Config {
  enableRag: boolean;
  enableOuterLoop: boolean;
}

interface Stage2StrategyPersistedState {
  bestCandidateId: string;
  bestCandidateRef: string;
  bestBranchId: string;
  bestEtaHw: number;
  baselineLatencyUs: number;
  firstCandidateLatencyUs: number;
  branches: string[];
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

    // 1. Stage 1: freeze spec contract & golden assets read-only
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

    // 3. Assemble strict Stage2HostContext bridging all real packages
    const branchCreatedAt = new Map<string, string>();
    const branchWorktrees = new Map<string, string>();
    const branchHeadRefs = new Map<string, string>();
    const candidateMetricsMap = new Map<string, CandidateMetrics>();
    let candidateSeq = 0;
    let baselineLatencyUs: number | undefined;
    let firstCandidateLatencyUs: number | undefined;
    const stageRevision = 1;

    const resolveWorktree = async (branchId: string): Promise<string> => {
      const cached = branchWorktrees.get(branchId);
      if (cached) {
        return cached;
      }
      const listed = await gitWorkspace.listBranches();
      const found = listed.find((b) => b.branchId === branchId);
      if (!found) {
        throw new Error(`Branch "${branchId}" not found`);
      }
      branchWorktrees.set(branchId, found.worktreePath);
      return found.worktreePath;
    };

    const stubHarness: AgentHarnessInstance = {
      instanceId: 'm0-stub-harness',
      presetId: 'openai-direct',
      protocolDriver: 'direct-llm-api',
      getCapabilities: () => ({
        supportsSessionResume: false,
        supportsActiveSteering: false,
        supportsStructuredOutput: true,
        supportsMcpInjection: true,
        supportsToolApprovalHooks: false,
      }),
      execute: async () => {
        throw new Error('Harness execution is tested in M1');
      },
      healthCheck: async () => ({ ok: true, version: 'mock-0.1.0' }),
    };

    const hostContext: Stage2HostContext = {
      taskId,
      stageRevision,
      frozenContract: freezeResult.specContract,
      frozenDirReadOnlyPath: layout.frozenDir,
      abortSignal: budget.signal,

      workspace: {
        async createBranch(branchId: string, fromCandidateRef?: string): Promise<BranchWorkspaceHandle> {
          const handle = await gitWorkspace.createBranch(branchId, fromCandidateRef);
          const nowIso = new Date().toISOString();
          branchCreatedAt.set(branchId, nowIso);
          branchWorktrees.set(branchId, handle.worktreePath);
          if (fromCandidateRef) {
            branchHeadRefs.set(branchId, fromCandidateRef);
          }
          await hostContext.state.emitEvent({
            kind: 'branch.created',
            branchId,
            ...(fromCandidateRef ? { fromCandidateRef } : {}),
          });
          return {
            branchId: handle.branchId,
            worktreePath: handle.worktreePath,
            ...(handle.baseCandidateRef ? { baseCandidateRef: handle.baseCandidateRef } : {}),
            ...(fromCandidateRef ? { headCandidateRef: fromCandidateRef } : {}),
            createdAt: nowIso,
          };
        },

        async listBranches(): Promise<BranchWorkspaceHandle[]> {
          const branches = await gitWorkspace.listBranches();
          return branches.map((b) => {
            const headRef = branchHeadRefs.get(b.branchId);
            return {
              branchId: b.branchId,
              worktreePath: b.worktreePath,
              ...(b.baseCandidateRef ? { baseCandidateRef: b.baseCandidateRef } : {}),
              ...(headRef ? { headCandidateRef: headRef } : {}),
              createdAt: branchCreatedAt.get(b.branchId) ?? new Date().toISOString(),
            };
          });
        },

        async commitCandidate(
          branchId: string,
          meta: SpiCandidateCommitMeta,
        ): Promise<SpiCandidateSnapshot> {
          candidateSeq += 1;
          const candidateId = meta.candidateId ?? `cand-${candidateSeq}`;
          const snap = await gitWorkspace.commitCandidate(branchId, {
            candidateId,
            summary: meta.summary,
            ...(meta.tags ? { tags: meta.tags } : {}),
          });
          branchHeadRefs.set(branchId, snap.candidateRef);
          if (meta.metrics) {
            candidateMetricsMap.set(snap.candidateRef, meta.metrics);
          }
          await hostContext.state.emitEvent({
            kind: 'candidate.committed',
            branchId,
            candidateId: snap.candidateId,
            candidateRef: snap.candidateRef,
            ...(meta.metrics ? { metrics: meta.metrics } : {}),
          });
          return {
            candidateId: snap.candidateId,
            branchId: snap.branchId,
            candidateRef: snap.candidateRef,
            commitSha: snap.commitSha,
            summary: snap.summary,
            ...(meta.metrics ? { metrics: meta.metrics } : {}),
            createdAt: snap.createdAt,
          };
        },

        async rollbackBranch(branchId: string, toCandidateRef: string): Promise<void> {
          await gitWorkspace.rollbackBranch(branchId, toCandidateRef);
          branchHeadRefs.set(branchId, toCandidateRef);
          await hostContext.state.emitEvent({
            kind: 'branch.rolled_back',
            branchId,
            toCandidateRef,
            reason: 'Accuracy or performance regression detected',
          });
        },

        async diffCandidates(baseRef: string, targetRef: string): Promise<SpiUnifiedDiffResult> {
          const diff = await gitWorkspace.diffCandidates(baseRef, targetRef);
          const lines = diff.unifiedDiff.split(/\r?\n/);
          let insertions = 0;
          let deletions = 0;
          for (const line of lines) {
            if (line.startsWith('+') && !line.startsWith('+++')) {
              insertions += 1;
            } else if (line.startsWith('-') && !line.startsWith('---')) {
              deletions += 1;
            }
          }
          return {
            baseRef: diff.baseRef,
            targetRef: diff.targetRef,
            patch: diff.unifiedDiff,
            filesChanged: diff.changedFiles,
            insertions,
            deletions,
          };
        },
      },

      toolchain: {
        async initOperatorProject(branchId: string): Promise<SpiInitProjectResult> {
          const workDir = await resolveWorktree(branchId);
          const res = await meteredToolchain.initOperatorProject({
            workDir,
            contract: freezeResult.specContract,
          });
          return {
            ok: res.ok,
            branchId,
            projectPath: res.projectDir,
            generatedFiles: res.generatedFiles,
            ...(res.message ? { message: res.message } : {}),
          };
        },

        async build(
          branchId: string,
          opts?: { clean?: boolean; timeoutMs?: number },
        ): Promise<SpiBuildResult> {
          const workDir = await resolveWorktree(branchId);
          const res = await meteredToolchain.build({
            workDir,
            operatorName: freezeResult.specContract.operatorName,
            clean: opts?.clean,
            timeoutMs: opts?.timeoutMs,
          });
          return {
            ok: res.ok,
            durationMs: res.durationMs,
            exitCode: res.exitCode,
            diagnostics: res.diagnostics,
            rawLogRef: `stage2/branches/${branchId}/build.log`,
            ...(res.artifactPath ? { artifactPath: res.artifactPath } : {}),
          };
        },

        async verifyAccuracyAndMemory(
          branchId: string,
          opts?: { timeoutMs?: number },
        ): Promise<SpiVerifyResult> {
          const workDir = await resolveWorktree(branchId);
          const res = await meteredToolchain.verifyAccuracyAndMemory({
            workDir,
            contract: freezeResult.specContract,
            frozenDirPath: layout.frozenDir,
            timeoutMs: opts?.timeoutMs,
          });
          return {
            ok: res.ok,
            accuracy: res.accuracy,
            sanitizer: res.sanitizer,
            evalConsumed: 1,
            durationMs: res.durationMs,
            rawLogRef: `stage2/branches/${branchId}/verify.log`,
          };
        },

        async benchmarkAndProfile(
          branchId: string,
          opts?: { warmupRuns?: number; repeatRuns?: number; timeoutMs?: number },
        ): Promise<SpiProfileResult> {
          const workDir = await resolveWorktree(branchId);
          const res = await meteredToolchain.benchmarkAndProfile({
            workDir,
            contract: freezeResult.specContract,
            baselineLatencyUs,
            firstCandidateLatencyUs,
            warmupRuns: opts?.warmupRuns,
            repeatRuns: opts?.repeatRuns,
            timeoutMs: opts?.timeoutMs,
          });
          if (baselineLatencyUs === undefined) {
            baselineLatencyUs = res.profiling.medianLatencyUs;
          }
          if (firstCandidateLatencyUs === undefined) {
            firstCandidateLatencyUs = res.profiling.medianLatencyUs;
          }
          await hostContext.state.emitEvent({
            kind: 'profiling.collected',
            branchId,
            summary: res.profiling,
            roofline: res.roofline,
          });
          return {
            ok: res.ok,
            medianLatencyUs: res.profiling.medianLatencyUs,
            speedupVsBase: res.roofline.speedup,
            gainVsFirst: res.roofline.gainOpt,
            roofline: res.roofline,
            bottleneck: res.profiling,
            evalConsumed: 1,
            durationMs: res.durationMs,
            rawLogRef: `stage2/branches/${branchId}/profile.log`,
          };
        },

        async issueBranchMcpRelay(
          branchId: string,
          opts: { maxEvalQuota: number; allowRag: boolean },
        ): Promise<ScopedMcpEndpoint> {
          const worktreePath = await resolveWorktree(branchId);
          const dispatcher = meteredToolchain.issueBranchMcpRelay({
            taskId,
            branchId,
            worktreePath,
            contract: freezeResult.specContract,
            maxEvalQuota: opts.maxEvalQuota,
            allowRag: opts.allowRag,
            frozenDirPath: layout.frozenDir,
            baselineLatencyUs,
            firstCandidateLatencyUs,
          });
          const descriptor = dispatcher.getEndpoint();
          return {
            endpointId: descriptor.endpointId,
            url: `mcp://local-relay/${descriptor.endpointId}`,
            bearerToken: descriptor.token,
            branchId: descriptor.branchId,
            allowedTools: descriptor.allowedTools,
            maxEvalQuota: descriptor.maxEvalQuota,
            allowRag: descriptor.allowRag,
            async invokeTool(call: ScopedMcpToolCall): Promise<ScopedMcpToolResult> {
              try {
                const output = await dispatcher.invoke(call.toolName, call.arguments);
                if (call.toolName === 'ascend_profile') {
                  const prof = output as { profiling: { medianLatencyUs: number } };
                  if (baselineLatencyUs === undefined) {
                    baselineLatencyUs = prof.profiling.medianLatencyUs;
                  }
                  if (firstCandidateLatencyUs === undefined) {
                    firstCandidateLatencyUs = prof.profiling.medianLatencyUs;
                  }
                }
                return {
                  ok: true,
                  output,
                  textSummary: `${call.toolName} succeeded`,
                };
              } catch (err) {
                return {
                  ok: false,
                  errorCode: 'TOOLCHAIN_RUNTIME_ERROR',
                  errorMessage: err instanceof Error ? err.message : String(err),
                };
              }
            },
            async revoke(): Promise<void> {
              dispatcher.revoke('Dispatch completed');
            },
          };
        },
      },

      harnesses: {
        resolveForRole: () => stubHarness,
      },

      rag: {
        get enabled() {
          return ragEngine.enabled;
        },
        queryStaticSpecs: (query) => ragEngine.queryStaticSpecs(query),
        queryRefactorCases: (query) => ragEngine.queryRefactorCases(query),
        async recordAntiPattern(record) {
          await ragEngine.recordAntiPattern(record);
        },
      },

      budget: {
        getSnapshot: () => budget.getSnapshot(),
        hasEvalBudget: (needed?: number) => budget.hasEvalBudget(needed),
      },

      state: {
        saveStrategyCheckpoint: (opaqueState) => workspaceManager.saveStage2State(taskId, opaqueState),
        loadStrategyCheckpoint: <T>() => workspaceManager.loadStage2State<T>(taskId),
        async emitEvent(event: Stage2DomainEvent): Promise<void> {
          await workspaceManager.appendEvent(taskId, {
            taskId,
            stageRevision,
            type: 'stage2.domain',
            payload: event,
          });
        },
        async requestHumanAssistance(req) {
          return {
            requestId: req.requestId,
            decision: 'resume',
            respondedAt: new Date().toISOString(),
          };
        },
      },
    };

    // 4. Register & run a hybrid-mode Stage 2 strategy plugin
    let baseProfileMedianUs = 0;
    let baseEtaHw = 0;
    let cand1ProfileMedianUs = 0;
    let cand1EtaHw = 0;
    let cand2ProfileMedianUs = 0;
    let cand2EtaHw = 0;
    let cand2Speedup = 0;

    const hybridPlugin: Stage2StrategyPlugin<KernelStage2Config> = {
      id: 'm0-hybrid-test-strategy',
      displayName: 'M0 Hybrid Test Strategy',
      version: '0.1.0',
      capabilities: {
        supportsReworkResume: true,
        supportsMultiBranch: true,
        supportsLiveSteering: false,
        supportsCheckpointResume: true,
        supportsRagToggle: true,
        supportsOuterLoopToggle: true,
      },

      async execute(ctx, config) {
        expect(config.enableRag).toBe(true);
        expect(config.enableOuterLoop).toBe(true);

        // 4.1 RAG static specs lookup
        const specs = await ctx.rag.queryStaticSpecs({
          queryText: 'UB 32B DataCopy TQue double buffer',
          dtypes: ['FP16'],
          topK: 3,
        });
        expect(specs.length).toBeGreaterThan(0);
        await ctx.state.emitEvent({
          kind: 'rag.hit',
          queryKind: 'static_specs',
          hitCount: specs.length,
          snippetIds: specs.map((s) => s.id),
        });

        // 4.2 Branch arch-0 + init project + scoped MCP relay
        const arch0 = await ctx.workspace.createBranch('arch-0');
        const initRes = await ctx.toolchain.initOperatorProject('arch-0');
        expect(initRes.ok).toBe(true);

        const relay = await ctx.toolchain.issueBranchMcpRelay('arch-0', {
          maxEvalQuota: 6,
          allowRag: ctx.rag.enabled,
        });

        const baseBuild = await relay.invokeTool({ toolName: 'ascend_build', arguments: {} });
        expect(baseBuild.ok).toBe(true);
        const baseVerify = await relay.invokeTool({ toolName: 'ascend_verify', arguments: {} });
        expect(baseVerify.ok).toBe(true);
        const baseProfileRes = await relay.invokeTool({ toolName: 'ascend_profile', arguments: {} });
        expect(baseProfileRes.ok).toBe(true);
        const baseProfOutput = baseProfileRes.output as {
          profiling: { medianLatencyUs: number };
          roofline: { etaHw: number };
        };
        baseProfileMedianUs = baseProfOutput.profiling.medianLatencyUs;
        baseEtaHw = baseProfOutput.roofline.etaHw;

        // 4.3 Apply inner-loop DOUBLE_BUFFER optimization -> build/verify/profile -> commit cand-1
        const kernelPath0 = path.join(arch0.worktreePath, 'op_kernel', 'rms_norm.cpp');
        const originalSource = await fs.readFile(kernelPath0, 'utf8');
        await fs.writeFile(
          kernelPath0,
          `// OPT: DOUBLE_BUFFER\n${originalSource}`,
          'utf8',
        );

        const opt1Build = await relay.invokeTool({ toolName: 'ascend_build', arguments: {} });
        expect(opt1Build.ok).toBe(true);
        const opt1Verify = await relay.invokeTool({ toolName: 'ascend_verify', arguments: {} });
        expect(opt1Verify.ok).toBe(true);
        const opt1Profile = await relay.invokeTool({ toolName: 'ascend_profile', arguments: {} });
        expect(opt1Profile.ok).toBe(true);
        const opt1Output = opt1Profile.output as {
          profiling: { medianLatencyUs: number };
          roofline: { etaHw: number; speedup: number; gainOpt: number };
        };
        cand1ProfileMedianUs = opt1Output.profiling.medianLatencyUs;
        cand1EtaHw = opt1Output.roofline.etaHw;
        expect(cand1ProfileMedianUs).toBeLessThan(baseProfileMedianUs);
        expect(cand1EtaHw).toBeGreaterThan(baseEtaHw);

        const cand1 = await ctx.workspace.commitCandidate('arch-0', {
          candidateId: 'cand-1',
          summary: 'Enabled double-buffer UB pipelining',
          metrics: {
            accuracyPassed: true,
            sanitizerZeroError: true,
            medianLatencyUs: cand1ProfileMedianUs,
            speedupVsBase: opt1Output.roofline.speedup,
            gainVsFirst: opt1Output.roofline.gainOpt,
            etaHw: cand1EtaHw,
          },
        });
        await relay.revoke();

        // 4.4 Negative optimization introducing // MOCK_ACCURACY_FAIL -> rollback -> anti-pattern
        const brokenSource = `// MOCK_ACCURACY_FAIL\n// OPT: DOUBLE_BUFFER\n${originalSource}`;
        await fs.writeFile(kernelPath0, brokenSource, 'utf8');

        const badVerify = await ctx.toolchain.verifyAccuracyAndMemory('arch-0');
        expect(badVerify.ok).toBe(false);
        expect(badVerify.accuracy.passed).toBe(false);

        await ctx.workspace.rollbackBranch('arch-0', cand1.candidateRef);
        const restoredSource = await fs.readFile(kernelPath0, 'utf8');
        expect(restoredSource).not.toContain('MOCK_ACCURACY_FAIL');
        expect(restoredSource).toContain('OPT: DOUBLE_BUFFER');

        await ctx.rag.recordAntiPattern({
          taskId: ctx.taskId,
          branchId: 'arch-0',
          operatorCategory: 'normalization',
          bottleneckType: 'memory_gm_ub',
          symptom: 'Double-golden numerical error spike on tail rows',
          attemptedChange: 'Unsafe FP16 accumulation without FP32 cast during reduction',
          rootCause: 'FP16 variance accumulation overflowed on large hidden dimension',
          tags: ['fp16', 'reduction', 'double_golden'],
        });

        // 4.5 Outer loop: fork arch-1 from cand-1 -> apply ARCH_REFACTOR -> verify speedup & etaHw -> checkpoint
        const arch1 = await ctx.workspace.createBranch('arch-1', cand1.candidateRef);
        await ctx.state.emitEvent({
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

        const build2 = await ctx.toolchain.build('arch-1');
        expect(build2.ok).toBe(true);
        const verify2 = await ctx.toolchain.verifyAccuracyAndMemory('arch-1');
        expect(verify2.ok).toBe(true);
        expect(verify2.accuracy.passed).toBe(true);
        expect(verify2.sanitizer.zeroError).toBe(true);

        const profile2 = await ctx.toolchain.benchmarkAndProfile('arch-1');
        expect(profile2.ok).toBe(true);
        cand2ProfileMedianUs = profile2.medianLatencyUs;
        cand2EtaHw = profile2.roofline?.etaHw ?? 0;
        cand2Speedup = profile2.speedupVsBase ?? 0;

        expect(cand2ProfileMedianUs).toBeLessThan(cand1ProfileMedianUs);
        expect(cand2EtaHw).toBeGreaterThan(cand1EtaHw);
        expect(cand2Speedup).toBeGreaterThan(1.5);

        const cand2 = await ctx.workspace.commitCandidate('arch-1', {
          candidateId: 'cand-2',
          summary: 'Outer-loop arch refactor with aligned tiling and fused UB pass',
          metrics: {
            accuracyPassed: true,
            sanitizerZeroError: true,
            medianLatencyUs: cand2ProfileMedianUs,
            speedupVsBase: cand2Speedup,
            gainVsFirst: profile2.gainVsFirst,
            etaHw: cand2EtaHw,
            roofline: profile2.roofline,
            profiling: profile2.bottleneck,
          },
        });

        const diff = await ctx.workspace.diffCandidates(cand1.candidateRef, cand2.candidateRef);
        expect(diff.filesChanged).toContain('op_kernel/rms_norm.cpp');
        expect(diff.patch).toContain('OPT: ARCH_REFACTOR');

        const persistedState: Stage2StrategyPersistedState = {
          bestCandidateId: cand2.candidateId,
          bestCandidateRef: cand2.candidateRef,
          bestBranchId: 'arch-1',
          bestEtaHw: cand2EtaHw,
          baselineLatencyUs: baseProfileMedianUs,
          firstCandidateLatencyUs: baseProfileMedianUs,
          branches: ['arch-0', 'arch-1'],
        };
        await ctx.state.saveStrategyCheckpoint(persistedState);

        const experienceDraft: RefactorExperienceDraft = {
          taskId: ctx.taskId,
          operatorName: ctx.frozenContract.operatorName,
          operatorCategory: ctx.frozenContract.operatorCategory ?? 'normalization',
          inputShapeSummary: '[128,4096] & [33,4099] FP16',
          initialBottleneck: 'memory_gm_ub',
          refactorAction: 'Aligned 32B tiling with fused single-pass UB double buffering',
          architectureSummary: 'Vector single-pass fused RmsNorm with double-buffer TQue',
          etaHwBefore: baseEtaHw,
          etaHwAfter: cand2EtaHw,
          gainOpt: profile2.gainVsFirst,
          speedupVsBase: cand2Speedup,
          tags: ['rmsnorm', 'tiling_align', 'double_buffer'],
        };

        return {
          kind: 'candidate_ready',
          candidateId: cand2.candidateId,
          branchId: 'arch-1',
          candidateRef: cand2.candidateRef,
          metricsSummary: {
            accuracyPassed: true,
            sanitizerZeroError: true,
            medianLatencyUs: cand2ProfileMedianUs,
            speedupVsBase: cand2Speedup,
            gainVsFirst: profile2.gainVsFirst,
            etaHw: cand2EtaHw,
            roofline: profile2.roofline,
            profiling: profile2.bottleneck,
          },
          experienceDraft,
        };
      },
    };

    const registry = new Stage2StrategyRegistry([hybridPlugin]);
    const outcome = await registry.require<KernelStage2Config>('m0-hybrid-test-strategy').execute(
      hostContext,
      { enableRag: true, enableOuterLoop: true },
    );

    const parsedOutcome = Stage2OutcomeSchema.parse(outcome);
    expect(parsedOutcome.kind).toBe('candidate_ready');
    if (parsedOutcome.kind !== 'candidate_ready') {
      throw new Error('Expected candidate_ready outcome');
    }

    const loadedStrategyState =
      await workspaceManager.loadStage2State<Stage2StrategyPersistedState>(taskId);
    expect(loadedStrategyState?.bestCandidateRef).toBe(parsedOutcome.candidateRef);

    // 5. Stage 3 clean-build verification & RAG writeback + reload
    const integrity = await verifyFrozenIntegrity(layout.frozenDir, {
      expectedManifestSha256: freezeResult.manifestSha256,
    });
    expect(integrity.ok).toBe(true);

    const loadedContract = await loadFrozenSpec(layout.frozenDir, {
      expectedManifestSha256: freezeResult.manifestSha256,
    });
    expect(loadedContract.operatorName).toBe('RmsNorm');

    const cleanExportDir = path.join(layout.stage3Dir, 'export-attempt-1');
    await gitWorkspace.checkoutCandidateToCleanDir(parsedOutcome.candidateRef, cleanExportDir);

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
    expect(parsedOutcome.experienceDraft).toBeDefined();
    await ragEngine.recordRefactorExperience(parsedOutcome.experienceDraft!);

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
