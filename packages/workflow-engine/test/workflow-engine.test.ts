import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  MockAscendToolchainRunner,
  NpuDeviceLeaseManager,
} from '@multiops/ascend-toolchain';
import {
  DEFAULT_ACCURACY_POLICY_BY_DTYPE,
  RuntimeProfileSchema,
  TaskCheckpointSchema,
  type AgentRole,
  type HarnessCapabilities,
  type RefactorExperienceDraft,
  type RuntimeProfile,
  type TaskCheckpoint,
  type TaskMeta,
  type WorkflowEventEnvelope,
} from '@multiops/contracts';
import { LocalHybridRagEngine } from '@multiops/rag-engine';
import type { Stage1DesignDraft } from '@multiops/stage1-design';
import {
  Stage2StrategyRegistry,
  type AgentExecutionResult,
  type AgentHarnessInstance,
  type AgentHarnessRegistry,
  type AgentSessionHandle,
  type AgentTaskEnvelope,
  type HumanSteeringMessage,
  type Stage2HostContext,
  type Stage2StrategyPlugin,
} from '@multiops/stage2-spi';
import { LeaderSubagentDualLoopStrategy } from '@multiops/stage2-strategies';
import {
  CollaborationStore,
  isCollaborationSqliteAvailable,
  makeWritableRecursive,
  readJsonFile,
  TaskWorkspaceManager,
} from '@multiops/workspace-manager';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildOutboxEntry,
  DurableWorkflowEngine,
  InvalidStateTransitionError,
  StageSkillLoader,
  transitionState,
  WorkflowEventHub,
} from '../src/index.js';
import { SingleLoopTestStrategy } from './single-loop-test-strategy.js';

const VALID_GOLDEN_SCRIPT = `import torch

def compute_golden(x: torch.Tensor, weight: torch.Tensor, eps: float = 1e-6) -> torch.Tensor:
    x_f64 = x.to(torch.float64)
    w_f64 = weight.to(torch.float64)
    rms = torch.sqrt(torch.mean(x_f64 * x_f64, dim=-1, keepdim=True) + eps)
    return (x_f64 / rms) * w_f64

def compute_baseline(x: torch.Tensor, weight: torch.Tensor, eps: float = 1e-6) -> torch.Tensor:
    rms = torch.sqrt(torch.mean(x.float() * x.float(), dim=-1, keepdim=True) + eps)
    return (x.float() / rms).to(x.dtype) * weight
`;

function createStage1Draft(taskId: string, mathSpecSuffix = ''): Stage1DesignDraft {
  return {
    specContract: {
      schemaVersion: '1.0',
      taskId,
      operatorName: 'RmsNorm',
      operatorCategory: 'normalization',
      mathSpec: `y = x * rsqrt(mean(x^2, axis=-1) + eps) * weight${mathSpecSuffix}`,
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
        {
          name: 'weight',
          dtype: 'FP16',
          format: 'ND',
          targetShapes: [[4096], [4099]],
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
    },
    goldenScriptContent: VALID_GOLDEN_SCRIPT,
    testCases: {
      randomSeed: 42,
      cases: [
        {
          caseId: 'normal_128x4096',
          category: 'normal',
          inputShapes: { x: [128, 4096], weight: [4096] },
          distribution: 'uniform',
          seed: 101,
        },
        {
          caseId: 'boundary_1x32',
          category: 'boundary',
          inputShapes: { x: [1, 32], weight: [32] },
          distribution: 'uniform',
          seed: 102,
        },
        {
          caseId: 'tail_33x4099',
          category: 'tail',
          inputShapes: { x: [33, 4099], weight: [4099] },
          distribution: 'uniform',
          seed: 103,
        },
      ],
    },
    rationale: 'Double-golden FP16 RmsNorm specification with non-divisible tail coverage.',
  };
}

class ScriptedMockHarness implements AgentHarnessInstance {
  readonly instanceId: string;
  readonly presetId = 'direct-llm-api';
  readonly protocolDriver = 'direct-llm-api' as const;
  readonly profile?: Readonly<RuntimeProfile>;
  readonly envelopes: AgentTaskEnvelope[] = [];
  readonly steeredTargets: Array<{ workingDirectory: string; instruction: string }> = [];
  private readonly responder: (
    envelope: AgentTaskEnvelope,
  ) => AgentExecutionResult | Promise<AgentExecutionResult>;

  constructor(
    instanceId: string,
    responder: (envelope: AgentTaskEnvelope) => AgentExecutionResult | Promise<AgentExecutionResult>,
    profile?: Readonly<RuntimeProfile>,
  ) {
    this.instanceId = instanceId;
    this.responder = responder;
    if (profile !== undefined) {
      this.profile = profile;
    }
  }

  getCapabilities(): HarnessCapabilities {
    return {
      supportsSessionResume: false,
      supportsActiveSteering: false,
      supportsStructuredOutput: true,
      supportsMcpInjection: false,
      supportsToolApprovalHooks: false,
    };
  }

  async execute<TOutput = unknown>(
    envelope: AgentTaskEnvelope,
  ): Promise<AgentSessionHandle<TOutput>> {
    this.envelopes.push(envelope);
    const resultPromise = Promise.resolve()
      .then(() => this.responder(envelope))
      .then((result) => result as AgentExecutionResult<TOutput>);
    return {
      dispatchId: envelope.dispatchId,
      events: (async function* () {
        yield { type: 'text.delta', text: 'executing scripted turn' };
      })(),
      result: resultPromise,
      steer: async (instruction: string) => {
        this.steeredTargets.push({ workingDirectory: envelope.workingDirectory, instruction });
      },
      abort: async () => {},
    };
  }

  async healthCheck() {
    return { ok: true, version: 'mock-1.0.0' };
  }
}

function createHarnessRegistry(instances: Record<string, AgentHarnessInstance>): AgentHarnessRegistry {
  const byId = new Map<string, AgentHarnessInstance>(Object.entries(instances));
  return {
    resolveForRole(role: AgentRole | (string & {})): AgentHarnessInstance {
      const direct = byId.get(role);
      if (direct) {
        return direct;
      }
      throw new Error(`No scripted harness registered for role "${role}"`);
    },
    get(instanceId: string): AgentHarnessInstance | undefined {
      return byId.get(instanceId);
    },
    require(instanceId: string): AgentHarnessInstance {
      const found = byId.get(instanceId);
      if (!found) {
        throw new Error(`Unknown harness instance "${instanceId}"`);
      }
      return found;
    },
    list(): readonly AgentHarnessInstance[] {
      return Array.from(byId.values());
    },
  };
}

function buildTaskMeta(
  taskId: string,
  strategyId: string,
  overrides: {
    maxEvals?: number;
    maxBranchesK?: number;
    enableRag?: boolean;
  } = {},
): TaskMeta {
  return {
    schemaVersion: '1.0',
    taskId,
    operatorName: 'RmsNorm',
    requirementPrompt: 'Implement FP16 RmsNorm on Ascend 910B with tail alignment.',
    config: {
      stage2StrategyId: strategyId,
      roleBindings: [
        {
          role: 'stage1_design',
          instanceId: 'stage1_design',
          presetId: 'openai-direct',
          protocolDriver: 'direct-llm-api',
        },
        {
          role: 'stage2_leader',
          instanceId: 'stage2_leader',
          presetId: 'openai-direct',
          protocolDriver: 'direct-llm-api',
        },
        {
          role: 'stage2_subagent',
          instanceId: 'stage2_subagent',
          presetId: 'openai-direct',
          protocolDriver: 'direct-llm-api',
        },
        {
          role: 'stage3_verify',
          instanceId: 'stage3_verify',
          presetId: 'openai-direct',
          protocolDriver: 'direct-llm-api',
        },
      ],
      budgetLimit: {
        maxEvals: overrides.maxEvals ?? 20,
        maxWallClockMs: 120_000,
        maxBranchesK: overrides.maxBranchesK ?? 4,
      },
      deliveryMode: { kind: 'budget_optimal' },
      enableRag: overrides.enableRag ?? true,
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
    createdAt: '2026-11-29T05:00:00.000Z',
  };
}

describe('packages/workflow-engine', () => {
  const cleanupDirs: Array<{
    rootDir: string;
    frozenDirs: string[];
    close?: () => Promise<void>;
  }> = [];

  afterEach(async () => {
    for (const item of cleanupDirs.splice(0)) {
      await item.close?.().catch(() => undefined);
      for (const frozenDir of item.frozenDirs) {
        await makeWritableRecursive(frozenDir).catch(() => undefined);
      }
      // Windows can keep a freshly closed SQLite handle locked for a moment.
      for (let attempt = 0; ; attempt += 1) {
        try {
          await fs.rm(item.rootDir, { recursive: true, force: true });
          break;
        } catch (err) {
          if (attempt >= 4 || !/EBUSY|EPERM/.test(String(err))) throw err;
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
      }    }
  });

  async function createHarnessEnv(
    strategies: Stage2StrategyPlugin<any>[],
    options: {
      stage1Responder?: (env: AgentTaskEnvelope) => AgentExecutionResult;
      stage3Responder?: (env: AgentTaskEnvelope) => AgentExecutionResult;
      stage2LeaderResponder?: (env: AgentTaskEnvelope) => AgentExecutionResult;
      stage2SubagentResponder?: (
        env: AgentTaskEnvelope,
      ) => AgentExecutionResult | Promise<AgentExecutionResult>;
      stageSkillLoader?: import('../src/index.js').StageSkillLoader;
      leaderProfile?: RuntimeProfile;
      /** Wire a real per-task `CollaborationStore` so Stage 2 runs on the v2 mailbox. */
      collaborationV2?: boolean;
    } = {},
  ) {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-wf-'));
    const multiopsHome = path.join(rootDir, '.multiops');
    const ragStoreDir = path.join(multiopsHome, 'rag_store');

    const workspaceManager = new TaskWorkspaceManager(multiopsHome);
    const ragEngine = new LocalHybridRagEngine({ storeDir: ragStoreDir });
    await ragEngine.initialize({ seedDefaultSpecs: true });

    const toolchainPort = new MockAscendToolchainRunner();
    const leaseManager = new NpuDeviceLeaseManager({ deviceIds: [0] });
    const strategyRegistry = new Stage2StrategyRegistry(strategies);

    let stage1CallCount = 0;
    const stage1Harness = new ScriptedMockHarness(
      'stage1_design',
      options.stage1Responder ??
        ((env) => {
          stage1CallCount += 1;
          const isRevision = env.perTurnPrompt.includes('Batch') || stage1CallCount > 1;
          const draft = createStage1Draft(
            'task-placeholder',
            isRevision ? ' (revised eps=1e-5)' : '',
          );
          if (isRevision) {
            draft.specContract.attributes = { eps: 1e-5 };
          }
          return {
            status: 'completed',
            outputText: JSON.stringify(draft),
            structuredOutput: draft,
          };
        }),
    );

    const noopHarness = new ScriptedMockHarness('stage2_noop', () => ({
      status: 'completed',
      outputText: '{}',
    }));

    const stage2LeaderHarness = options.stage2LeaderResponder
      ? new ScriptedMockHarness(
          'stage2_leader',
          options.stage2LeaderResponder,
          options.leaderProfile,
        )
      : noopHarness;
    const stage2SubagentHarness = options.stage2SubagentResponder
      ? new ScriptedMockHarness('stage2_subagent', options.stage2SubagentResponder)
      : noopHarness;

    const stage3Harness = new ScriptedMockHarness(
      'stage3_verify',
      options.stage3Responder ??
        (() => ({
          status: 'completed',
          outputText: JSON.stringify({
            verdict: 'pass',
            summary: 'Clean Ascend C kernel with proper UB tiling and no high-level API bypass.',
            violations: [],
          }),
          structuredOutput: {
            verdict: 'pass',
            summary: 'Clean Ascend C kernel with proper UB tiling and no high-level API bypass.',
            violations: [],
          },
        })),
    );

    const harnessRegistry = createHarnessRegistry({
      stage1_design: stage1Harness,
      stage2_leader: stage2LeaderHarness,
      stage2_subagent: stage2SubagentHarness,
      stage3_verify: stage3Harness,
    });

    const tracker = {
      rootDir,
      frozenDirs: [] as string[],
      close: async () => {
        // `CollaborationStore.close()` is synchronous and must release the SQLite file
        // handle before the temp directory is removed on Windows.
        for (const store of collaborationStores.splice(0)) {
          try {
            store.close();
          } catch {
            // best effort
          }
        }
      },
    };
    cleanupDirs.push(tracker);

    // Stage 2 v2 mailbox: one store handle per task, always closed before rm -rf
    // (Windows keeps a SQLite file open otherwise).
    const collaborationStores: CollaborationStore[] = [];
    const openCollaborationStore = (id: string): CollaborationStore => {
      const store = new CollaborationStore(workspaceManager.getLayout(id));
      collaborationStores.push(store);
      return store;
    };
    const sharedStores = new Map<string, CollaborationStore>();
    const collaborationStoreProvider = (id: string): CollaborationStore | undefined => {
      if (options.collaborationV2 !== true) {
        return undefined;
      }
      const existing = sharedStores.get(id);
      if (existing !== undefined) {
        return existing;
      }
      const created = openCollaborationStore(id);
      sharedStores.set(id, created);
      return created;
    };

    const buildEngine = () =>
      new DurableWorkflowEngine({
        workspaceManager,
        ragEngine,
        toolchainPort,
        leaseManager,
        strategyRegistry,
        harnessRegistry,
        ...(options.stageSkillLoader !== undefined
          ? { stageSkillLoader: options.stageSkillLoader }
          : {}),
        ...(options.collaborationV2 === true
          ? {
              collaborationStoreProvider,
              collaborationV2Enabled: true,
            }
          : {}),
        armWallClockTimer: false,
      });

    return {
      rootDir,
      multiopsHome,
      ragStoreDir,
      workspaceManager,
      ragEngine,
      toolchainPort,
      leaseManager,
      strategyRegistry,
      harnessRegistry,
      stage1Harness,
      stage2LeaderHarness,
      stage2SubagentHarness,
      stage3Harness,
      trackFrozenDir: (taskId: string) => {
        tracker.frozenDirs.push(workspaceManager.getLayout(taskId).frozenDir);
      },
      collaborationStore: (taskId: string) => sharedStores.get(taskId),
      /** Second connection onto the same persistent task database (restart/daemon share). */
      openCollaborationStore,
      buildEngine,
    };
  }

  it('hands a completed baseline candidate to Stage 3 and delivers even past advisory maxEvals=3', async () => {
    const taskId = 'task-baseline-stage3-001';
    const env = await createHarnessEnv([new SingleLoopTestStrategy()]);
    env.trackFrozenDir(taskId);
    const engine = env.buildEngine();
    const meta = buildTaskMeta(taskId, 'single-loop-test');
    meta.config.roleBindings = meta.config.roleBindings.filter(
      (binding) => binding.role !== 'stage2_leader',
    );
    meta.config.budgetLimit = { ...meta.config.budgetLimit, maxEvals: 3 };
    await engine.createTask(meta);
    await engine.runStage1(taskId);
    await engine.confirmAndFreezeSpec(taskId);
    const finalSnap = await engine.runFromCurrentState(taskId);
    expect(finalSnap.state).toBe('S7_DELIVERED');
    expect(finalSnap.checkpoint.bestCandidate).toBeDefined();
    const events = await env.workspaceManager.readEvents(taskId);
    expect(
      events.some(
        (event) =>
          event.type === 'stage3.gate_result' &&
          (event.payload as { passed?: boolean }).passed === true,
      ),
    ).toBe(true);
    expect(finalSnap.checkpoint.budgetUsage.evalsUsed).toBeGreaterThan(3);
  }, 60_000);

  it('turns an R1 SSH tool failure into one-eval tool_error and a resumable pause', async () => {
    const taskId = 'task-tool-error-r1';
    const env = await createHarnessEnv([new SingleLoopTestStrategy()]);
    const originalVerify = env.toolchainPort.verifyAccuracyAndMemory.bind(env.toolchainPort);
    let verifyCalls = 0;
    env.toolchainPort.verifyAccuracyAndMemory = async (req) => {
      const base = await originalVerify(req);
      verifyCalls += 1;
      return {
        ...base,
        ok: false,
        failureSource: 'tool',
        toolFailure: { phase: 'verify', reason: 'SSH upload failed with exit 255' },
        accuracy: { ...base.accuracy, passed: false },
        sanitizer: { ...base.sanitizer, passed: false, zeroError: false },
      };
    };
    const meta = buildTaskMeta(taskId, 'single-loop-test');
    meta.config.roleBindings = meta.config.roleBindings.filter(
      (binding) => binding.role !== 'stage2_leader',
    );
    env.trackFrozenDir(taskId);
    const engine = env.buildEngine();
    await engine.createTask(meta);
    await engine.runStage1(taskId);
    await engine.confirmAndFreezeSpec(taskId);
    const finalSnap = await engine.runFromCurrentState(taskId);
    expect(finalSnap.state).toBe('S4_INTERRUPTED');
    expect(verifyCalls).toBe(1);
    expect(finalSnap.checkpoint.budgetUsage.evalsUsed).toBe(1);
    const events = await env.workspaceManager.readEvents(taskId);
    const errorEvent = events.find((event) => event.type === 'error.recorded')?.payload as
      | { errorCode?: string; retryable?: boolean }
      | undefined;
    expect(errorEvent).toMatchObject({
      errorCode: 'TOOLCHAIN_TOOL_ERROR',
      retryable: true,
    });
    expect(
      events.some(
        (event) =>
          event.type === 'stage2.domain' &&
          (event.payload as { kind?: string }).kind === 'branch.rolled_back',
      ),
    ).toBe(false);
  }, 60_000);

  it('runs single-loop-test without a stage2_leader binding, with skills on and off', async () => {
    for (const enabled of [true, false]) {
      const taskId = `task-baseline-${enabled ? 'skills-on' : 'skills-off'}`;
      const env = await createHarnessEnv([new SingleLoopTestStrategy()]);
      const meta = buildTaskMeta(taskId, 'single-loop-test');
      meta.config.roleBindings = meta.config.roleBindings.filter(
        (binding) => binding.role !== 'stage2_leader',
      );
      meta.config.enableStageSkills = enabled;
      env.trackFrozenDir(taskId);
      const engine = env.buildEngine();
      expect(engine.stageSkillLoader.sharedLibraryDir).toBe(
        path.join(env.workspaceManager.baseDir, 'skills'),
      );
      await engine.createTask(meta);
      await engine.runStage1(taskId);
      await engine.confirmAndFreezeSpec(taskId);
      const finalSnap = await engine.runFromCurrentState(taskId);
      expect(finalSnap.state).toBe('S7_DELIVERED');
    }
  }, 60_000);

  it('injects Stage 1 reference skills into every draft and revision turn', async () => {
    const env = await createHarnessEnv([], {});
    const skillLibrary = path.join(env.rootDir, 'skills');
    const skillDir = path.join(skillLibrary, 'stage1', 'stage1-marker');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: stage1-marker\ndescription: Stage 1 marker skill\n---\n\nSTAGE1_SKILL_MARKER\n',
      'utf8',
    );
    const loader = new StageSkillLoader({
      sharedLibraryDir: skillLibrary,
      homeDir: env.rootDir,
    });
    const engine = new DurableWorkflowEngine({
      workspaceManager: env.workspaceManager,
      ragEngine: env.ragEngine,
      toolchainPort: env.toolchainPort,
      leaseManager: env.leaseManager,
      strategyRegistry: env.strategyRegistry,
      harnessRegistry: env.harnessRegistry,
      stageSkillLoader: loader,
      armWallClockTimer: false,
    });
    const meta = buildTaskMeta('task-skills-s1', 'single-loop-test');
    meta.config.skillLibraryDir = skillLibrary;
    await engine.createTask(meta);
    env.trackFrozenDir('task-skills-s1');

    await engine.runStage1('task-skills-s1');
    expect(env.stage1Harness.envelopes.at(-1)?.perTurnPrompt).toContain('STAGE1_SKILL_MARKER');
    await expect(
      fs.access(
        path.join(
          env.workspaceManager.getLayout('task-skills-s1').stage1Dir,
          '.multiops-stage-skills/stage1/stage1-marker/SKILL.md',
        ),
      ),
    ).resolves.toBeUndefined();

    await engine.reviseStage1Draft('task-skills-s1', 'Tighten the tail accuracy threshold.');
    expect(env.stage1Harness.envelopes.at(-1)?.perTurnPrompt).toContain('STAGE1_SKILL_MARKER');
  });

  it('enforces pure FSM transitions, stageRevision increments, interruptedFromState, and Outbox classes', () => {
    const base = TaskCheckpointSchema.parse({
      schemaVersion: '1.0',
      taskId: 'task-fsm-001',
      lastSeq: 1,
      stageRevision: 0,
      state: 'S1_SPEC_DESIGNING',
      budgetUsage: { evalsUsed: 0, wallClockElapsedMs: 0, branchesCreated: 0 },
      reworkAttempt: 0,
      updatedAt: '2026-11-29T05:00:00.000Z',
    });

    expect(() => transitionState(base, 'S7_DELIVERED')).toThrow(InvalidStateTransitionError);

    const s2 = transitionState(base, 'S2_SPEC_FROZEN', { frozenManifestSha256: 'abc123' });
    expect(s2.stageRevision).toBe(0);

    const s3 = transitionState(s2, 'S3_SELF_ITERATING');
    expect(s3.stageRevision).toBe(1);

    const s4 = transitionState(s3, 'S4_INTERRUPTED');
    expect(s4.interruptedFromState).toBe('S3_SELF_ITERATING');
    expect(s4.stageRevision).toBe(1);

    const recovered = transitionState(s4, 'S3_SELF_ITERATING');
    expect(recovered.interruptedFromState).toBeUndefined();
    expect(recovered.stageRevision).toBe(2);

    const s6 = transitionState(recovered, 'S6_VERIFYING');
    const s5 = transitionState(s6, 'S5_REJECTED_REWORK');
    expect(s5.stageRevision).toBe(3);

    const replaySafe = buildOutboxEntry({
      taskId: 'task-fsm-001',
      stageRevision: 0,
      actionType: 'stage1.freeze',
      replayClass: 'REPLAY_SAFE',
    });
    const processBound = buildOutboxEntry({
      taskId: 'task-fsm-001',
      stageRevision: 1,
      dispatchId: 'disp-1',
      actionType: 'stage2.execute',
      replayClass: 'PROCESS_BOUND',
      status: 'in_flight',
    });
    expect(replaySafe.replayClass).toBe('REPLAY_SAFE');
    expect(processBound.replayClass).toBe('PROCESS_BOUND');
    expect(processBound.status).toBe('in_flight');
  });

  it('executes full happy path S1 -> S2 -> S3 -> S6 -> S7 with rawLog persistence, delivery bundle, and auto RAG experience writeback', async () => {
    const taskId = 'task-happy-001';
    let capturedRawLogRefs: string[] = [];

    const happyPlugin: Stage2StrategyPlugin = {
      id: 'test-happy-strategy',
      displayName: 'Test Happy Strategy',
      version: '0.1.0',
      capabilities: {
        supportsReworkResume: true,
        supportsMultiBranch: true,
        supportsLiveSteering: false,
        supportsCheckpointResume: true,
        supportsRagToggle: true,
        supportsOuterLoopToggle: true,
      },
      async execute(ctx) {
        const specs = await ctx.rag.queryStaticSpecs({
          queryText: 'UB DataCopy double buffer',
          topK: 2,
        });
        expect(specs.length).toBeGreaterThan(0);

        const branch = await ctx.workspace.createBranch('arch-0');
        await ctx.toolchain.initOperatorProject('arch-0');
        const kernelPath = path.join(branch.worktreePath, 'op_kernel', 'rms_norm.cpp');
        const orig = await fs.readFile(kernelPath, 'utf8');
        await fs.writeFile(kernelPath, `// OPT: DOUBLE_BUFFER\n// OPT: TILING_ALIGN\n${orig}`, 'utf8');

        const buildRes = await ctx.toolchain.build('arch-0');
        const verifyRes = await ctx.toolchain.verifyAccuracyAndMemory('arch-0');
        const profRes = await ctx.toolchain.benchmarkAndProfile('arch-0');
        capturedRawLogRefs = [buildRes.rawLogRef, verifyRes.rawLogRef, profRes.rawLogRef];

        expect(buildRes.ok).toBe(true);
        expect(verifyRes.ok).toBe(true);
        expect(profRes.ok).toBe(true);

        const snap = await ctx.workspace.commitCandidate('arch-0', {
          candidateId: 'cand-happy-1',
          summary: 'Double buffer + aligned tiling RmsNorm',
          metrics: {
            accuracyPassed: true,
            sanitizerZeroError: true,
            medianLatencyUs: profRes.medianLatencyUs,
            speedupVsBase: profRes.speedupVsBase,
            gainVsFirst: profRes.gainVsFirst,
            etaHw: profRes.roofline?.etaHw,
          },
        });

        const experienceDraft: RefactorExperienceDraft = {
          taskId: ctx.taskId,
          operatorName: ctx.frozenContract.operatorName,
          operatorCategory: 'normalization',
          inputShapeSummary: '[128,4096] FP16',
          initialBottleneck: 'memory_gm_ub',
          refactorAction: 'Fused RmsNorm with 32B aligned tiling and UB double buffering',
          architectureSummary: 'Single-pass vector fused RmsNorm',
          etaHwBefore: 0.25,
          etaHwAfter: profRes.roofline?.etaHw ?? 0.65,
          gainOpt: 1.5,
          speedupVsBase: 1.5,
          tags: ['rmsnorm', 'happy_path'],
        };

        return {
          kind: 'candidate_ready',
          candidateId: snap.candidateId,
          branchId: 'arch-0',
          candidateRef: snap.candidateRef,
          metricsSummary: {
            accuracyPassed: true,
            sanitizerZeroError: true,
            medianLatencyUs: profRes.medianLatencyUs,
            speedupVsBase: profRes.speedupVsBase,
            etaHw: profRes.roofline?.etaHw,
          },
          experienceDraft,
        };
      },
    };

    const env = await createHarnessEnv([happyPlugin]);
    env.trackFrozenDir(taskId);
    const engine = env.buildEngine();
    const taskMeta = buildTaskMeta(taskId, 'test-happy-strategy');

    const created = await engine.createTask(taskMeta);
    expect(created.state).toBe('S1_SPEC_DESIGNING');

    const draft1 = await engine.runStage1(taskId);
    expect(draft1.draft.specContract.operatorName).toBe('RmsNorm');

    const revised = await engine.reviseStage1Draft(taskId, {
      instruction: 'Tighten eps attribute to 1e-5 for FP16 stability',
      annotations: [
        { target: 'specContract.attributes', comment: 'Use eps=1e-5' },
      ],
    });
    expect(revised.draft.specContract.attributes['eps']).toBe(1e-5);

    const frozen = await engine.confirmAndFreezeSpec(taskId);
    expect(frozen.checkpoint.state).toBe('S2_SPEC_FROZEN');
    expect(frozen.checkpoint.frozenManifestSha256).toBe(frozen.manifestSha256);

    const finalSnap = await engine.runFromCurrentState(taskId);
    expect(finalSnap.state).toBe('S7_DELIVERED');
    expect(finalSnap.checkpoint.bestCandidate?.candidateId).toBe('cand-happy-1');
    // 2 evals in Stage 2 (verify + profile) + 1 eval in Stage 3 clean-build
    expect(finalSnap.checkpoint.budgetUsage.evalsUsed).toBe(3);

    // Verify rawLog files were actually written under stage2/dispatches/<dispatchId>/
    expect(capturedRawLogRefs.length).toBe(3);
    for (const ref of capturedRawLogRefs) {
      expect(ref.replaceAll('\\', '/')).toContain('stage2/dispatches/');
      const content = await fs.readFile(ref, 'utf8');
      expect(content.length).toBeGreaterThan(0);
    }

    // Verify Stage 3 delivery bundle was produced
    const layout = env.workspaceManager.getLayout(taskId);
    const reportPath = path.join(layout.deliveryDir, 'verification_report.json');
    const report = await readJsonFile<{ taskId: string; semanticAudit: { verdict: string } }>(
      reportPath,
    );
    expect(report.taskId).toBe(taskId);
    expect(report.semanticAudit.verdict).toBe('pass');

    const journalPath = path.join(layout.taskDir, `journal-${taskId}.md`);
    const journal = await fs.readFile(journalPath, 'utf8');
    expect(journal).toContain('S7_DELIVERED');
    const outbox = await env.workspaceManager.readOutbox(taskId);
    expect(
      outbox.some((entry) => entry.actionType === 'rag.writeback' && entry.status === 'completed'),
    ).toBe(true);

    // Verify automatic RAG refactor experience writeback on S7_DELIVERED
    const ragHits = await env.ragEngine.queryRefactorCases({
      queryText: 'Fused RmsNorm 32B aligned tiling UB double buffering',
      operatorCategory: 'normalization',
      bottleneckType: 'memory_gm_ub',
      topK: 3,
    });
    expect(ragHits.length).toBeGreaterThan(0);
    expect(ragHits[0]!.refactorAction).toContain('32B aligned tiling');
  });

  it('handles Stage 3 rejection rework closed loop S3 -> S6 -> S5 -> S3 -> S6 -> S7 with incrementing stageRevision and reworkDiagnostic', async () => {
    const taskId = 'task-rework-001';
    const seenDiagnostics: Array<{
      stageRevision: number;
      failedGates?: string[];
    }> = [];

    const reworkPlugin: Stage2StrategyPlugin = {
      id: 'test-rework-strategy',
      displayName: 'Test Rework Strategy',
      version: '0.1.0',
      capabilities: {
        supportsReworkResume: true,
        supportsMultiBranch: false,
        supportsLiveSteering: false,
        supportsCheckpointResume: true,
        supportsRagToggle: true,
        supportsOuterLoopToggle: false,
      },
      async execute(ctx) {
        seenDiagnostics.push({
          stageRevision: ctx.stageRevision,
          failedGates: ctx.reworkDiagnostic?.failedGates,
        });

        const branches = await ctx.workspace.listBranches();
        const branch =
          branches.find((b) => b.branchId === 'arch-0') ??
          (await ctx.workspace.createBranch('arch-0'));

        const kernelPath = path.join(branch.worktreePath, 'op_kernel', 'rms_norm.cpp');
        if (!ctx.reworkDiagnostic) {
          await ctx.toolchain.initOperatorProject('arch-0');
          const orig = await fs.readFile(kernelPath, 'utf8');
          // First submission intentionally fails double_golden in Stage 3
          await fs.writeFile(kernelPath, `// MOCK_ACCURACY_FAIL\n${orig}`, 'utf8');
        } else {
          const broken = await fs.readFile(kernelPath, 'utf8');
          await fs.writeFile(
            kernelPath,
            broken.replace('// MOCK_ACCURACY_FAIL\n', '// OPT: DOUBLE_BUFFER\n'),
            'utf8',
          );
        }

        const buildRes = await ctx.toolchain.build('arch-0');
        expect(buildRes.ok).toBe(true);
        const snap = await ctx.workspace.commitCandidate('arch-0', {
          candidateId: ctx.reworkDiagnostic ? 'cand-fixed' : 'cand-broken',
          summary: ctx.reworkDiagnostic ? 'Fixed double-golden failure' : 'Initial candidate',
        });

        return {
          kind: 'candidate_ready',
          candidateId: snap.candidateId,
          branchId: 'arch-0',
          candidateRef: snap.candidateRef,
          metricsSummary: {
            accuracyPassed: Boolean(ctx.reworkDiagnostic),
            sanitizerZeroError: true,
          },
        };
      },
    };

    const env = await createHarnessEnv([reworkPlugin]);
    env.trackFrozenDir(taskId);
    const engine = env.buildEngine();
    await engine.createTask(buildTaskMeta(taskId, 'test-rework-strategy'));
    await engine.runStage1(taskId);
    await engine.confirmAndFreezeSpec(taskId);

    const finalSnap = await engine.runFromCurrentState(taskId);
    expect(finalSnap.state).toBe('S7_DELIVERED');
    expect(finalSnap.checkpoint.reworkAttempt).toBe(2);
    expect(finalSnap.checkpoint.latestRejection).toBeUndefined();

    expect(seenDiagnostics).toEqual([
      { stageRevision: 1, failedGates: undefined },
      { stageRevision: 3, failedGates: ['double_golden'] },
    ]);

    const transitions = finalSnap.events
      .filter((e) => e.type === 'state.transitioned')
      .map((e) => {
        const p = e.payload as { from: string; to: string };
        return `${p.from}->${p.to}`;
      });
    expect(transitions).toEqual([
      'S1_SPEC_DESIGNING->S2_SPEC_FROZEN',
      'S2_SPEC_FROZEN->S3_SELF_ITERATING',
      'S3_SELF_ITERATING->S6_VERIFYING',
      'S6_VERIFYING->S5_REJECTED_REWORK',
      'S5_REJECTED_REWORK->S3_SELF_ITERATING',
      'S3_SELF_ITERATING->S6_VERIFYING',
      'S6_VERIFYING->S7_DELIVERED',
    ]);

    // Stage 3 rejection must automatically write an anti-pattern retrievable via RAG.
    const antiPatternHits = await env.ragEngine.queryAntiPatterns({
      queryText: 'RmsNorm double-golden precision drift',
      operatorName: 'RmsNorm',
      targetSoc: 'Ascend910B',
      cannVersion: '8.5.0-mock',
      topK: 5,
    });
    expect(antiPatternHits.length).toBeGreaterThan(0);
    expect(antiPatternHits[0]!.content).toContain('double_golden');
    expect(antiPatternHits[0]!.targetSoc).toBe('Ascend910B');
    expect(antiPatternHits[0]!.cannVersion).toBe('8.5.0-mock');
  });

  it('continues rework past advisory budget ceilings and delivers instead of S8_BUDGET_STOP', async () => {
    const taskId = 'task-budget-advisory-001';
    const observedSnapshots: Array<{
      usedEvals: number;
      remainingEvals: number;
      exhausted: boolean;
    }> = [];

    const budgetReworkPlugin: Stage2StrategyPlugin = {
      id: 'test-budget-strategy',
      displayName: 'Test Budget Strategy',
      version: '0.1.0',
      capabilities: {
        supportsReworkResume: true,
        supportsMultiBranch: false,
        supportsLiveSteering: false,
        supportsCheckpointResume: true,
        supportsRagToggle: false,
        supportsOuterLoopToggle: false,
      },
      async execute(ctx) {
        const snapBefore = ctx.budget.getSnapshot();
        observedSnapshots.push({
          usedEvals: snapBefore.usedEvals,
          remainingEvals: snapBefore.remainingEvals,
          exhausted: snapBefore.exhausted,
        });

        const branches = await ctx.workspace.listBranches();
        const branch =
          branches.find((b) => b.branchId === 'arch-0') ??
          (await ctx.workspace.createBranch('arch-0'));
        const kernelPath = path.join(branch.worktreePath, 'op_kernel', 'rms_norm.cpp');

        if (!ctx.reworkDiagnostic) {
          await ctx.toolchain.initOperatorProject('arch-0');
          const orig = await fs.readFile(kernelPath, 'utf8');
          await fs.writeFile(kernelPath, `// MOCK_ACCURACY_FAIL\n${orig}`, 'utf8');

          // Consume 2 evals in Stage 2 (advisory maxEvals = 4, Stage 3 then consumes 1)
          await ctx.toolchain.verifyAccuracyAndMemory('arch-0');
          await ctx.toolchain.benchmarkAndProfile('arch-0');

          const snap = await ctx.workspace.commitCandidate('arch-0', {
            candidateId: 'cand-budget-1',
            summary: 'Attempt 1 candidate',
          });
          return {
            kind: 'candidate_ready',
            candidateId: snap.candidateId,
            branchId: 'arch-0',
            candidateRef: snap.candidateRef,
            metricsSummary: { accuracyPassed: false, sanitizerZeroError: true },
          };
        }

        // Rework re-dispatch starts with usedEvals=3 and still runs verify + profile
        // past the advisory ceiling before submitting a fixed candidate.
        const broken = await fs.readFile(kernelPath, 'utf8');
        await fs.writeFile(
          kernelPath,
          broken.replace('// MOCK_ACCURACY_FAIL\n', '// OPT: DOUBLE_BUFFER\n'),
          'utf8',
        );
        const verifyRes = await ctx.toolchain.verifyAccuracyAndMemory('arch-0');
        const profileRes = await ctx.toolchain.benchmarkAndProfile('arch-0');
        const snap = await ctx.workspace.commitCandidate('arch-0', {
          candidateId: 'cand-budget-2',
          summary: 'Rework candidate',
        });
        return {
          kind: 'candidate_ready',
          candidateId: snap.candidateId,
          branchId: 'arch-0',
          candidateRef: snap.candidateRef,
          metricsSummary: {
            accuracyPassed: verifyRes.accuracy.passed,
            sanitizerZeroError: verifyRes.sanitizer.zeroError,
            ...(profileRes.ok ? { medianLatencyUs: profileRes.medianLatencyUs } : {}),
          },
        };
      },
    };

    const env = await createHarnessEnv([budgetReworkPlugin]);
    env.trackFrozenDir(taskId);
    const engine = env.buildEngine();
    await engine.createTask(
      buildTaskMeta(taskId, 'test-budget-strategy', { maxEvals: 4, maxBranchesK: 2 }),
    );
    await engine.runStage1(taskId);
    await engine.confirmAndFreezeSpec(taskId);

    const finalSnap = await engine.runFromCurrentState(taskId);
    expect(finalSnap.state).toBe('S7_DELIVERED');
    expect(observedSnapshots).toHaveLength(2);
    expect(observedSnapshots[0]?.usedEvals).toBe(0);
    expect(observedSnapshots[1]?.usedEvals).toBe(3);
    expect(observedSnapshots.every((snapshot) => snapshot.exhausted === false)).toBe(true);
    expect(finalSnap.checkpoint.budgetUsage.evalsUsed).toBeGreaterThan(4);
    expect(finalSnap.checkpoint.budgetUsage.branchesCreated).toBe(1);

    const layout = env.workspaceManager.getLayout(taskId);
    await expect(
      fs.access(path.join(layout.deliveryDir, 'budget_stop_summary.json')),
    ).rejects.toThrow();
    const transitions = finalSnap.events
      .filter((event) => event.type === 'state.transitioned')
      .map((event) => (event.payload as { to?: string }).to);
    expect(transitions).toContain('S5_REJECTED_REWORK');
    expect(transitions).toContain('S7_DELIVERED');
    expect(transitions).not.toContain('S8_BUDGET_STOP');
  });

  it('isolates task-level enableRag=false ablation without mutating global LocalHybridRagEngine', async () => {
    const taskId = 'task-rag-ablation-001';
    let ragEnabledInCtx: boolean | undefined;
    let staticHitsInCtx = -1;
    let refactorHitsInCtx = -1;
    let relayAllowRag = true;
    let relayRagResultOk = true;

    const ragProbePlugin: Stage2StrategyPlugin = {
      id: 'test-rag-probe-strategy',
      displayName: 'Test RAG Probe Strategy',
      version: '0.1.0',
      capabilities: {
        supportsReworkResume: false,
        supportsMultiBranch: false,
        supportsLiveSteering: false,
        supportsCheckpointResume: false,
        supportsRagToggle: true,
        supportsOuterLoopToggle: false,
      },
      async execute(ctx) {
        ragEnabledInCtx = ctx.rag.enabled;
        const staticHits = await ctx.rag.queryStaticSpecs({ queryText: 'UB DataCopy', topK: 3 });
        const refactorHits = await ctx.rag.queryRefactorCases({ queryText: 'RmsNorm', topK: 3 });
        staticHitsInCtx = staticHits.length;
        refactorHitsInCtx = refactorHits.length;

        const branch = await ctx.workspace.createBranch('arch-0');
        await ctx.toolchain.initOperatorProject('arch-0');
        const relay = await ctx.toolchain.issueBranchMcpRelay('arch-0', {
          maxEvalQuota: 3,
          allowRag: true, // Host must still clamp this to false when taskMeta.config.enableRag === false
        });
        relayAllowRag = relay.allowRag;
        const ragCall = await relay.invokeTool({
          toolName: 'ascend_rag_query',
          arguments: { queryText: 'UB DataCopy' },
        });
        relayRagResultOk = ragCall.ok;
        await relay.revoke();

        const snap = await ctx.workspace.commitCandidate('arch-0', {
          candidateId: 'cand-no-rag',
          summary: 'No-RAG ablation run',
        });
        return {
          kind: 'candidate_ready',
          candidateId: snap.candidateId,
          branchId: 'arch-0',
          candidateRef: snap.candidateRef,
          metricsSummary: { accuracyPassed: true, sanitizerZeroError: true },
        };
      },
    };

    const env = await createHarnessEnv([ragProbePlugin]);
    env.trackFrozenDir(taskId);
    expect(env.ragEngine.enabled).toBe(true);

    const engine = env.buildEngine();
    await engine.createTask(buildTaskMeta(taskId, 'test-rag-probe-strategy', { enableRag: false }));
    await engine.runStage1(taskId);
    await engine.confirmAndFreezeSpec(taskId);
    const snap = await engine.runFromCurrentState(taskId);

    expect(snap.state).toBe('S7_DELIVERED');
    expect(ragEnabledInCtx).toBe(false);
    expect(staticHitsInCtx).toBe(0);
    expect(refactorHitsInCtx).toBe(0);
    expect(relayAllowRag).toBe(false);
    expect(relayRagResultOk).toBe(false);
    // Global ragEngine state must remain completely untouched
    expect(env.ragEngine.enabled).toBe(true);
  });

  it('delivers live human steering via steerActiveStage2 and persists human.steering event', async () => {
    const taskId = 'task-steer-001';
    const receivedSteers: HumanSteeringMessage[] = [];
    let releaseStage2!: () => void;
    let signalStage2Started!: () => void;
    const stage2Started = new Promise<void>((resolve) => {
      signalStage2Started = resolve;
    });
    const stage2Gate = new Promise<void>((resolve) => {
      releaseStage2 = resolve;
    });

    const steerPlugin: Stage2StrategyPlugin = {
      id: 'test-steer-strategy',
      displayName: 'Test Steer Strategy',
      version: '0.1.0',
      capabilities: {
        supportsReworkResume: false,
        supportsMultiBranch: false,
        supportsLiveSteering: true,
        supportsCheckpointResume: false,
        supportsRagToggle: false,
        supportsOuterLoopToggle: false,
      },
      async onHumanSteering(msg) {
        receivedSteers.push(msg);
      },
      async execute(ctx) {
        const branch = await ctx.workspace.createBranch('arch-0');
        await ctx.toolchain.initOperatorProject('arch-0');
        signalStage2Started();
        await stage2Gate;

        const snap = await ctx.workspace.commitCandidate('arch-0', {
          candidateId: 'cand-steered',
          summary: `Steered: ${receivedSteers[0]?.instruction ?? 'none'}`,
        });
        return {
          kind: 'candidate_ready',
          candidateId: snap.candidateId,
          branchId: branch.branchId,
          candidateRef: snap.candidateRef,
          metricsSummary: { accuracyPassed: true, sanitizerZeroError: true },
        };
      },
    };

    const env = await createHarnessEnv([steerPlugin]);
    env.trackFrozenDir(taskId);
    const engine = env.buildEngine();
    await engine.createTask(buildTaskMeta(taskId, 'test-steer-strategy'));
    await engine.runStage1(taskId);
    await engine.confirmAndFreezeSpec(taskId);

    const runPromise = engine.runFromCurrentState(taskId);
    await stage2Started;

    const steerRes = await engine.steerActiveStage2(taskId, {
      branchId: 'arch-0',
      instruction: 'Prefer 32B aligned vector loads in inner loop',
    });
    expect(steerRes.delivered).toBe(true);
    expect(receivedSteers).toHaveLength(1);
    expect(receivedSteers[0]!.instruction).toContain('32B aligned');

    releaseStage2();
    const finalSnap = await runPromise;
    expect(finalSnap.state).toBe('S7_DELIVERED');
    expect(finalSnap.events.some((e) => e.type === 'human.steering')).toBe(true);
  });

  it('recovers crashed/interrupted Stage 2 across new DurableWorkflowEngine instance, marks PROCESS_BOUND Outbox as aborted_on_recovery, and resumes to S7_DELIVERED', async () => {
    const taskId = 'task-crash-recovery-001';
    let attemptIndex = 0;
    let signalDispatchEntered!: () => void;
    const dispatchEntered = new Promise<void>((resolve) => {
      signalDispatchEntered = resolve;
    });

    const recoverablePlugin: Stage2StrategyPlugin = {
      id: 'test-recoverable-strategy',
      displayName: 'Test Recoverable Strategy',
      version: '0.1.0',
      capabilities: {
        supportsReworkResume: true,
        supportsMultiBranch: false,
        supportsLiveSteering: false,
        supportsCheckpointResume: true,
        supportsRagToggle: false,
        supportsOuterLoopToggle: false,
      },
      async execute(ctx) {
        attemptIndex += 1;
        const branches = await ctx.workspace.listBranches();
        const branch =
          branches.find((b) => b.branchId === 'arch-0') ??
          (await ctx.workspace.createBranch('arch-0'));

        if (attemptIndex === 1) {
          await ctx.toolchain.initOperatorProject('arch-0');
          await ctx.state.saveStrategyCheckpoint({ step: 'initialized' });
          signalDispatchEntered();

          // Wait until host aborts this run via interruptTask
          await new Promise<void>((resolve) => {
            if (ctx.abortSignal.aborted) {
              resolve();
              return;
            }
            ctx.abortSignal.addEventListener('abort', () => resolve(), { once: true });
          });

          return {
            kind: 'interrupted',
            checkpointSaved: true,
          };
        }

        // Resumed execution in fresh engine2 instance
        const saved = await ctx.state.loadStrategyCheckpoint<{ step: string }>();
        expect(saved?.step).toBe('initialized');

        const kernelPath = path.join(branch.worktreePath, 'op_kernel', 'rms_norm.cpp');
        const orig = await fs.readFile(kernelPath, 'utf8');
        await fs.writeFile(kernelPath, `// OPT: DOUBLE_BUFFER\n${orig}`, 'utf8');

        const buildRes = await ctx.toolchain.build('arch-0');
        expect(buildRes.ok).toBe(true);

        const snap = await ctx.workspace.commitCandidate('arch-0', {
          candidateId: 'cand-recovered-1',
          summary: 'Recovered after crash and completed optimization',
        });

        return {
          kind: 'candidate_ready',
          candidateId: snap.candidateId,
          branchId: 'arch-0',
          candidateRef: snap.candidateRef,
          metricsSummary: { accuracyPassed: true, sanitizerZeroError: true },
        };
      },
    };

    const env = await createHarnessEnv([recoverablePlugin]);
    env.trackFrozenDir(taskId);

    // Instance 1: start Stage 2 and interrupt mid-flight into S4_INTERRUPTED
    const engine1 = env.buildEngine();
    await engine1.createTask(buildTaskMeta(taskId, 'test-recoverable-strategy'));
    await engine1.runStage1(taskId);
    await engine1.confirmAndFreezeSpec(taskId);

    const run1Promise = engine1.runFromCurrentState(taskId);
    await dispatchEntered;
    const interruptedCp = await engine1.interruptTask(taskId, 'simulated process crash');
    const interruptedSnap = await run1Promise;

    expect(interruptedCp.state).toBe('S4_INTERRUPTED');
    expect(interruptedSnap.state).toBe('S4_INTERRUPTED');
    expect(interruptedSnap.checkpoint.interruptedFromState).toBe('S3_SELF_ITERATING');
    expect(
      interruptedSnap.outbox.some(
        (e) => e.replayClass === 'PROCESS_BOUND' && e.status === 'in_flight',
      ),
    ).toBe(true);

    // Instance 2: brand new DurableWorkflowEngine reading persisted workspace state
    const engine2 = env.buildEngine();
    const recovery = await engine2.recoverInterruptedTask(taskId);
    expect(recovery.recoveredToState).toBe('S3_SELF_ITERATING');
    expect(recovery.checkpoint.interruptedFromState).toBeUndefined();
    expect(recovery.abortedOutboxEntries.length).toBeGreaterThanOrEqual(1);
    expect(recovery.abortedOutboxEntries[0]!.status).toBe('failed');
    expect(recovery.abortedOutboxEntries[0]!.errorMessage).toContain('aborted_on_recovery');

    const finalSnap = await engine2.runFromCurrentState(taskId);
    expect(finalSnap.state).toBe('S7_DELIVERED');
    expect(finalSnap.checkpoint.bestCandidate?.candidateId).toBe('cand-recovered-1');
  });

  it('replays historical events afterSeq and seamlessly transitions to live push without drops or duplicates', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-hub-'));
    cleanupDirs.push({ rootDir, frozenDirs: [] });

    const workspaceManager = new TaskWorkspaceManager(rootDir);
    const taskId = 'task-hub-001';
    const createdAt = '2026-11-29T05:00:00.000Z';
    const meta = buildTaskMeta(taskId, 'any-strategy');
    const cp: TaskCheckpoint = {
      schemaVersion: '1.0',
      taskId,
      lastSeq: 0,
      stageRevision: 0,
      state: 'S1_SPEC_DESIGNING',
      budgetUsage: { evalsUsed: 0, wallClockElapsedMs: 0, branchesCreated: 0 },
      reworkAttempt: 0,
      updatedAt: createdAt,
    };
    await workspaceManager.createTaskWorkspace(meta, cp);

    const hub = new WorkflowEventHub(workspaceManager);
    const emit = async (seqType: string) => {
      const env = await workspaceManager.appendEvent(taskId, {
        taskId,
        stageRevision: 0,
        type: 'task.created',
        payload: { marker: seqType },
      });
      hub.publish(env);
      return env;
    };

    // Persist seq 1..4 before subscribing
    await emit('e1');
    await emit('e2');
    await emit('e3');
    await emit('e4');

    const received: WorkflowEventEnvelope[] = [];
    // Simulate concurrent live publish while replay is awaiting disk I/O
    const subPromise = hub.subscribe(taskId, 2, (ev) => {
      received.push(ev);
    });
    const e5 = await emit('e5');
    const unsubscribe = await subPromise;
    const e6 = await emit('e6');

    expect(e5.seq).toBe(5);
    expect(e6.seq).toBe(6);
    expect(received.map((e) => e.seq)).toEqual([3, 4, 5, 6]);

    unsubscribe();
    await emit('e7');
    expect(received.map((e) => e.seq)).toEqual([3, 4, 5, 6]);
  });

  it('cleans shared stage2 skill mounts before a disabled-resume leader dispatch', async () => {
    const taskId = 'task-skill-resume-001';
    let resolveFirstLeader!: () => void;
    const firstLeaderEntered = new Promise<void>((resolve) => {
      resolveFirstLeader = resolve;
    });
    let leaderCalls = 0;
    let resumePrompt = '';
    let skillFileExists = true;
    let settingsFileExists = false;

    const stage2LeaderResponder = async (
      env: AgentTaskEnvelope,
    ): Promise<AgentExecutionResult> => {
      leaderCalls += 1;
      if (leaderCalls === 1) {
        resolveFirstLeader();
        await new Promise<void>((resolve) => {
          if (env.abortSignal.aborted) {
            resolve();
            return;
          }
          env.abortSignal.addEventListener('abort', () => resolve(), { once: true });
        });
        return { status: 'interrupted', outputText: '' };
      }
      if (leaderCalls === 2) {
        resumePrompt = env.perTurnPrompt;
        skillFileExists = await fs
          .access(path.join(env.workingDirectory, '.claude/skills/shared-skill/SKILL.md'))
          .then(() => true)
          .catch(() => false);
        settingsFileExists = await fs
          .access(path.join(env.workingDirectory, '.claude/settings.json'))
          .then(() => true)
          .catch(() => false);
      }
      const hasGlobalBest = env.perTurnPrompt.includes('## Global Best Candidate');
      const decision = hasGlobalBest
        ? {
            action: 'converge',
            reason: 'Converged on the verified best candidate after resume.',
          }
        : {
            action: 'dispatch_inner',
            reason: 'Implement the initial RmsNorm kernel.',
            taskBrief: {
              loopKind: 'initial_impl',
              objective: 'Implement FP16 RmsNorm with 32B-aligned UB tiling.',
              ragSnippets: [],
              constraints: ['Pass double-golden accuracy and msSanitizer'],
            },
          };
      return {
        status: 'completed',
        outputText: JSON.stringify(decision),
        structuredOutput: decision,
      };
    };

    const stage2SubagentResponder = async (
      env: AgentTaskEnvelope,
    ): Promise<AgentExecutionResult> => {
      const kernelDir = path.join(env.workingDirectory, 'op_kernel');
      const entries = await fs.readdir(kernelDir).catch(() => [] as string[]);
      const kernelFile = entries.find((entry) => /\.(cpp|cc|c)$/i.test(entry));
      if (kernelFile) {
        const absPath = path.join(kernelDir, kernelFile);
        const source = await fs.readFile(absPath, 'utf8');
        if (!source.includes('// OPT: DOUBLE_BUFFER')) {
          await fs.writeFile(absPath, `// OPT: DOUBLE_BUFFER\n${source}`, 'utf8');
        }
      }
      return { status: 'completed', outputText: 'Applied UB tiling.' };
    };

    const skillRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-skill-resume-'));
    cleanupDirs.push({ rootDir: skillRoot, frozenDirs: [] });
    const env = await createHarnessEnv([new LeaderSubagentDualLoopStrategy()], {
      stage2LeaderResponder,
      stage2SubagentResponder,
      leaderProfile: RuntimeProfileSchema.parse({
        profileId: 'claude-code',
        protocolDriver: 'stream-json',
        fixedArgs: [],
        blockedArgs: [],
        skillInstallDir: '.claude/skills',
      }),
      stageSkillLoader: new StageSkillLoader({
        sharedLibraryDir: skillRoot,
        homeDir: path.dirname(skillRoot),
      }),
    });
    env.trackFrozenDir(taskId);
    const skillDir = path.join(skillRoot, 'stage2', 'shared-skill');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: shared-skill\ndescription: Shared stage2 skill\n---\n\nSHARED_STAGE2_BODY\n',
      'utf8',
    );

    const engine1 = env.buildEngine();
    await engine1.createTask(buildTaskMeta(taskId, 'leader-subagent-dual-loop'));
    await engine1.runStage1(taskId);
    await engine1.confirmAndFreezeSpec(taskId);

    const run1Promise = engine1.runFromCurrentState(taskId);
    await firstLeaderEntered;
    const worktree = path.join(
      env.workspaceManager.getLayout(taskId).stage2BranchesDir,
      'arch-0',
    );
    await fs.access(path.join(worktree, '.claude/skills/shared-skill/SKILL.md'));
    await fs.writeFile(
      path.join(worktree, '.claude/settings.json'),
      '{"keep":true}',
      'utf8',
    );
    await engine1.interruptTask(taskId, 'pause to disable stage skills');
    const interruptedSnap = await run1Promise;
    expect(interruptedSnap.state).toBe('S4_INTERRUPTED');

    const layout = env.workspaceManager.getLayout(taskId);
    const meta = await env.workspaceManager.loadTaskMeta(taskId);
    meta.config.enableStageSkills = false;
    await fs.writeFile(layout.taskMetaFile, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');

    const engine2 = env.buildEngine();
    await engine2.recoverInterruptedTask(taskId);
    const finalSnap = await engine2.runFromCurrentState(taskId);

    expect(finalSnap.state).toBe('S7_DELIVERED');
    expect(leaderCalls).toBeGreaterThanOrEqual(2);
    expect(resumePrompt).not.toContain('shared-skill');
    expect(resumePrompt).not.toContain('SHARED_STAGE2_BODY');
    expect(skillFileExists).toBe(false);
    expect(settingsFileExists).toBe(true);
  }, 60_000);

  it('routes branch steering to the matching live subagent session only', async () => {
    const taskId = 'task-branch-steer-001';
    let started = 0;
    let resolveBoth!: () => void;
    const bothStarted = new Promise<void>((resolve) => {
      resolveBoth = resolve;
    });
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const stage2LeaderResponder = (env: AgentTaskEnvelope): AgentExecutionResult => {
      const hasGlobalBest = env.perTurnPrompt.includes('## Global Best Candidate');
      const decision = hasGlobalBest
        ? { action: 'converge', reason: 'Converged.' }
        : {
            action: 'dispatch_inner',
            reason: 'Dispatch parallel branches.',
            taskBrief: {
              loopKind: 'initial_impl',
              objective: 'Implement RmsNorm with UB tiling.',
              ragSnippets: [],
              constraints: ['Pass double-golden accuracy'],
            },
          };
      return {
        status: 'completed',
        outputText: JSON.stringify(decision),
        structuredOutput: decision,
      };
    };

    const stage2SubagentResponder = async (
      env: AgentTaskEnvelope,
    ): Promise<AgentExecutionResult> => {
      started += 1;
      if (started === 2) {
        resolveBoth();
      }
      await gate;
      const kernelDir = path.join(env.workingDirectory, 'op_kernel');
      const entries = await fs.readdir(kernelDir).catch(() => [] as string[]);
      const kernelFile = entries.find((entry) => /\.(cpp|cc|c)$/i.test(entry));
      if (kernelFile) {
        const absPath = path.join(kernelDir, kernelFile);
        const source = await fs.readFile(absPath, 'utf8');
        if (!source.includes('// OPT: DOUBLE_BUFFER')) {
          await fs.writeFile(absPath, `// OPT: DOUBLE_BUFFER\n${source}`, 'utf8');
        }
      }
      return { status: 'completed', outputText: 'Applied UB tiling.' };
    };

    const env = await createHarnessEnv([new LeaderSubagentDualLoopStrategy()], {
      stage2LeaderResponder,
      stage2SubagentResponder,
    });
    env.trackFrozenDir(taskId);
    const engine = env.buildEngine();
    const meta = buildTaskMeta(taskId, 'leader-subagent-dual-loop');
    meta.config.parallelBranches = 2;
    await engine.createTask(meta);
    await engine.runStage1(taskId);
    await engine.confirmAndFreezeSpec(taskId);

    const runPromise = engine.runFromCurrentState(taskId);
    await bothStarted;
    const steerRes = await engine.steerActiveStage2(taskId, {
      branchId: 'arch-0',
      instruction: 'BRANCH_ZERO_ONLY',
    });
    expect(steerRes.delivered).toBe(true);
    releaseGate();
    const finalSnap = await runPromise;
    expect(finalSnap.state).toBe('S7_DELIVERED');

    const targeted = env.stage2SubagentHarness.steeredTargets.filter((entry) =>
      entry.instruction.includes('BRANCH_ZERO_ONLY'),
    );
    expect(targeted.length).toBeGreaterThanOrEqual(1);
    for (const entry of targeted) {
      expect(entry.workingDirectory.replaceAll('\\', '/')).toContain('/arch-0');
    }
  }, 60_000);

  it('runs leader-subagent-dual-loop with parallelBranches=2, multi-fidelity and failure triage through DurableWorkflowEngine, persisting publicSnapshot.branches and rungStats', async () => {
    const taskId = 'task-leader-parallel-001';

    const stage2LeaderResponder = (env: AgentTaskEnvelope): AgentExecutionResult => {
      const hasGlobalBest = env.perTurnPrompt.includes('## Global Best Candidate');
      const decision = hasGlobalBest
        ? {
            action: 'converge',
            reason: 'Converged on the verified best candidate after the parallel exploration wave.',
          }
        : {
            action: 'dispatch_inner',
            reason: 'Implement the initial RmsNorm kernel.',
            taskBrief: {
              loopKind: 'initial_impl',
              objective: 'Implement FP16 RmsNorm with 32B-aligned UB tiling and double buffering.',
              ragSnippets: [],
              constraints: ['Pass double-golden accuracy and msSanitizer'],
            },
          };
      return {
        status: 'completed',
        outputText: JSON.stringify(decision),
        structuredOutput: decision,
      };
    };

    const stage2SubagentResponder = async (
      env: AgentTaskEnvelope,
    ): Promise<AgentExecutionResult> => {
      const kernelDir = path.join(env.workingDirectory, 'op_kernel');
      const entries = await fs.readdir(kernelDir).catch(() => [] as string[]);
      const kernelFile = entries.find((entry) => /\.(cpp|cc|c)$/i.test(entry));
      if (kernelFile) {
        const absPath = path.join(kernelDir, kernelFile);
        const source = await fs.readFile(absPath, 'utf8');
        if (!source.includes('// OPT: DOUBLE_BUFFER')) {
          await fs.writeFile(absPath, `// OPT: DOUBLE_BUFFER\n${source}`, 'utf8');
        }
      }
      return {
        status: 'completed',
        outputText: 'Applied OPT: DOUBLE_BUFFER with 32B-aligned tiling.',
      };
    };

    const env = await createHarnessEnv([new LeaderSubagentDualLoopStrategy()], {
      stage2LeaderResponder,
      stage2SubagentResponder,
    });
    env.trackFrozenDir(taskId);
    const engine = env.buildEngine();

    const taskMeta = buildTaskMeta(taskId, 'leader-subagent-dual-loop');
    taskMeta.config = {
      ...taskMeta.config,
      parallelBranches: 2,
      enableMultiFidelity: true,
      enableFailureTriage: true,
      enableOuterLoop: true,
      stagnationWindowW: 2,
    };

    await engine.createTask(taskMeta);
    await engine.runStage1(taskId);
    await engine.confirmAndFreezeSpec(taskId);

    const finalSnap = await engine.runFromCurrentState(taskId);
    expect(finalSnap.state).toBe('S7_DELIVERED');

    const layout = env.workspaceManager.getLayout(taskId);
    const strategyState = (await env.workspaceManager.loadStage2State<{
      publicSnapshot?: {
        branches?: Array<{ branchId: string }>;
        rungStats?: Record<string, number>;
      };
    }>(taskId))!;

    expect(strategyState.publicSnapshot).toBeDefined();
    expect(strategyState.publicSnapshot?.branches?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(
      strategyState.publicSnapshot?.branches?.some((b) => b.branchId === 'arch-1'),
    ).toBe(true);
    expect(strategyState.publicSnapshot?.rungStats).toBeDefined();
    expect(strategyState.publicSnapshot?.rungStats?.rung3Passed ?? 0).toBeGreaterThan(0);
  });

  it('persists Stage 2 Leader dispatch and Student structured report through real collaboration artifacts and mailbox', async () => {
    const taskId = 'task-direct-collab-001';

    const stage2LeaderResponder = (env: AgentTaskEnvelope): AgentExecutionResult => {
      const hasGlobalBest = env.perTurnPrompt.includes('## Global Best Candidate');
      const decision = hasGlobalBest
        ? { action: 'converge', reason: 'Converged after direct Student report.' }
        : {
            action: 'dispatch_inner',
            reason: 'Initial design requires double-buffered UB pipeline.',
            messageToSubagent: 'REAL-MAILBOX-DIRECT-MSG: implement double-buffered UB tiling.',
            designDocument: '# REAL-DESIGN-DOC\nUse TQue<2> double buffering.',
            taskBrief: {
              loopKind: 'initial_impl',
              objective: 'Implement FP16 RmsNorm with UB tiling.',
              ragSnippets: [],
              constraints: ['Pass double-golden accuracy and msSanitizer'],
            },
          };
      return {
        status: 'completed',
        outputText: JSON.stringify(decision),
        structuredOutput: decision,
      };
    };

    const stage2SubagentResponder = async (
      env: AgentTaskEnvelope,
    ): Promise<AgentExecutionResult> => {
      const kernelDir = path.join(env.workingDirectory, 'op_kernel');
      const entries = await fs.readdir(kernelDir).catch(() => [] as string[]);
      const kernelFile = entries.find((entry) => /\.(cpp|cc|c)$/i.test(entry));
      if (kernelFile) {
        const absPath = path.join(kernelDir, kernelFile);
        const source = await fs.readFile(absPath, 'utf8');
        if (!source.includes('// OPT: DOUBLE_BUFFER')) {
          await fs.writeFile(absPath, `// OPT: DOUBLE_BUFFER\n${source}`, 'utf8');
        }
      }
      return {
        status: 'completed',
        outputText: JSON.stringify({
          status: 'completed',
          changeSummary: 'Applied double-buffered UB tiling',
          leaderReport:
            'STUDENT-DIRECT-REPORT: implemented double-buffered UB tiling; ready for profiling.',
          filesChanged: ['op_kernel/rms_norm_kernel.cpp'],
          designDecisions: ['Double-buffered TQue<2>'],
          verificationNotes: 'Edited branch worktree; host verification follows.',
          openIssues: ['Scalar overhead remains'],
          nextStep: 'Profile host latency and tune vector unroll',
        }),
      };
    };

    const env = await createHarnessEnv([new LeaderSubagentDualLoopStrategy()], {
      stage2LeaderResponder,
      stage2SubagentResponder,
    });
    env.trackFrozenDir(taskId);
    const engine = env.buildEngine();
    await engine.createTask(buildTaskMeta(taskId, 'leader-subagent-dual-loop'));
    await engine.runStage1(taskId);
    await engine.confirmAndFreezeSpec(taskId);

    const finalSnap = await engine.runFromCurrentState(taskId);
    expect(finalSnap.state).toBe('S7_DELIVERED');

    const firstSubagentPrompt = env.stage2SubagentHarness.envelopes[0]?.perTurnPrompt ?? '';
    expect(firstSubagentPrompt).toContain('REAL-MAILBOX-DIRECT-MSG');
    expect(firstSubagentPrompt).toContain('# REAL-DESIGN-DOC');
    const followUpLeaderPrompt =
      env.stage2LeaderHarness.envelopes[env.stage2LeaderHarness.envelopes.length - 1]
        ?.perTurnPrompt ?? '';
    expect(followUpLeaderPrompt).toContain('## Direct Reports from Student');
    expect(followUpLeaderPrompt).toContain('STUDENT-DIRECT-REPORT');

    const messages = await env.workspaceManager.readAgentCommsMessages(taskId);
    const brief = messages.find(
      (m) => m.kind === 'brief' && m.fromRole === 'stage2_leader' && m.toRole === 'stage2_subagent',
    );
    expect(brief).toBeDefined();
    expect(brief!.body).toContain('REAL-MAILBOX-DIRECT-MSG');
    const report = messages.find(
      (m) =>
        m.kind === 'report' && m.fromRole === 'stage2_subagent' && m.toRole === 'stage2_leader',
    );
    expect(report).toBeDefined();
    expect(report!.body).toContain('STUDENT-DIRECT-REPORT');

    const layout = env.workspaceManager.getLayout(taskId);
    const briefPath = String(brief!.metadata?.artifactPath ?? '');
    expect(briefPath).toContain(
      path.join(layout.stage2Dir, 'collaboration', 'artifacts', 'leader_dispatch'),
    );
    const briefContent = await fs.readFile(briefPath, 'utf8');
    expect(briefContent).toContain('REAL-MAILBOX-DIRECT-MSG');
    expect(briefContent).toContain('# REAL-DESIGN-DOC');

    const reportPath = String(report!.metadata?.artifactPath ?? '');
    expect(reportPath).toContain(
      path.join(layout.stage2Dir, 'collaboration', 'artifacts', 'student_report'),
    );
    const reportPayload = JSON.parse(await fs.readFile(reportPath, 'utf8')) as {
      parseStatus: string;
      report: { filesChanged: string[]; designDecisions: string[]; openIssues: string[] };
      rawOutput: string;
    };
    expect(reportPayload.parseStatus).toBe('structured');
    expect(reportPayload.report.filesChanged).toContain('op_kernel/rms_norm_kernel.cpp');
    expect(reportPayload.report.designDecisions).toContain('Double-buffered TQue<2>');
    expect(reportPayload.report.openIssues).toContain('Scalar overhead remains');
    expect(reportPayload.rawOutput).toContain('STUDENT-DIRECT-REPORT');
  });

  it.skipIf(!isCollaborationSqliteAvailable())(
    'runs the Stage 2 Leader/Student loop on the durable collaboration v2 mailbox',
    async () => {
      const taskId = 'task-collab-v2-loop-001';

      const stage2LeaderResponder = (env: AgentTaskEnvelope): AgentExecutionResult => {
        const hasGlobalBest = env.perTurnPrompt.includes('## Global Best Candidate');
        const decision = hasGlobalBest
          ? { action: 'converge', reason: 'V2 mailbox report reviewed; candidate is good.' }
          : {
              action: 'dispatch_inner',
              reason: 'Round 1 needs the double-buffered UB pipeline.',
              messageToSubagent: 'V2-MAILBOX-DISPATCH: implement double-buffered UB tiling.',
              designDocument: '# V2-DESIGN-DOC\nUse TQue<2> double buffering.',
              taskBrief: {
                loopKind: 'initial_impl',
                objective: 'Implement FP16 RmsNorm with UB tiling.',
                ragSnippets: [],
                constraints: ['Pass double-golden accuracy and msSanitizer'],
              },
            };
        return {
          status: 'completed',
          outputText: JSON.stringify(decision),
          structuredOutput: decision,
        };
      };

      const stage2SubagentResponder = async (
        env: AgentTaskEnvelope,
      ): Promise<AgentExecutionResult> => {
        const kernelDir = path.join(env.workingDirectory, 'op_kernel');
        const entries = await fs.readdir(kernelDir).catch(() => [] as string[]);
        const kernelFile = entries.find((entry) => /\.(cpp|cc|c)$/i.test(entry));
        if (kernelFile) {
          const absPath = path.join(kernelDir, kernelFile);
          const source = await fs.readFile(absPath, 'utf8');
          if (!source.includes('// OPT: DOUBLE_BUFFER')) {
            await fs.writeFile(absPath, `// OPT: DOUBLE_BUFFER\n${source}`, 'utf8');
          }
        }
        return {
          status: 'completed',
          outputText: JSON.stringify({
            status: 'completed',
            changeSummary: 'Applied double-buffered UB tiling through the v2 mailbox',
            leaderReport: 'V2-STUDENT-REPORT: dispatch consumed, kernel updated.',
            filesChanged: ['op_kernel/rms_norm_kernel.cpp'],
            openIssues: [],
            nextStep: 'Profile host latency',
          }),
        };
      };

      const env = await createHarnessEnv([new LeaderSubagentDualLoopStrategy()], {
        stage2LeaderResponder,
        stage2SubagentResponder,
        collaborationV2: true,
      });
      env.trackFrozenDir(taskId);
      const engine = env.buildEngine();
      const meta = buildTaskMeta(taskId, 'leader-subagent-dual-loop');
      meta.config = { ...meta.config, parallelBranches: 2 };
      await engine.createTask(meta);
      await engine.runStage1(taskId);
      await engine.confirmAndFreezeSpec(taskId);

      const finalSnap = await engine.runFromCurrentState(taskId);
      expect(finalSnap.state).toBe('S7_DELIVERED');

      const store = env.collaborationStore(taskId);
      expect(store).toBeDefined();
      const run = await store!.getRunByStageRevision(1);
      expect(run).toBeDefined();
      const runId = run!.runId;
      const messages = (await store!.listMessages(runId, { limit: 500 })).messages;
      const dispatches = messages.filter((message) => message.kind === 'dispatch');
      const reports = messages.filter((message) => message.kind === 'report');
      const workerDone = messages.filter((message) => message.kind === 'worker_done');

      // Every real dispatch is a durable assignment + attempt + task_brief message,
      // and a wave keeps one slot per branch under the same policy step.
      expect(dispatches.length).toBeGreaterThan(1);
      expect(new Set(dispatches.map((message) => message.messageId)).size).toBe(
        dispatches.length,
      );
      expect(dispatches.every((message) => message.typedPayload?.schemaId === 'task_brief')).toBe(
        true,
      );
      const assignments = await store!.listAssignments(runId);
      const firstStep = assignments[0]!.strategyStepId;
      const firstWave = assignments.filter((item) => item.strategyStepId === firstStep);
      expect(new Set(firstWave.map((item) => item.slot)).size).toBe(firstWave.length);
      expect(firstWave.length).toBe(2);

      // The Student actually ran: attempts are settled under the live fencing epoch.
      const attempts = await store!.listDispatchAttempts(runId, {});
      expect(attempts).toHaveLength(dispatches.length);
      expect(attempts.every((attempt) => attempt.executionState === 'completed')).toBe(true);
      expect(attempts.every((attempt) => attempt.ownerEpoch === run!.epoch)).toBe(true);
      const turns = await store!.listTurns(runId);
      expect(turns).toHaveLength(dispatches.length);
      expect(turns.every((turn) => turn.status !== 'open' && turn.status !== 'unknown')).toBe(
        true,
      );

      // Report + worker_done are durable one-per-dispatch, and the dispatch delivery is
      // only acked after the report commit; leader-side reads never ack implicitly.
      expect(reports).toHaveLength(dispatches.length);
      expect(workerDone).toHaveLength(dispatches.length);
      for (const dispatch of dispatches) {
        const deliveries = (await store!.listDeliveries(runId, { messageId: dispatch.messageId }))
          .deliveries;
        expect(deliveries[0]?.status).toBe('acked');
      }
      for (const inbound of [...reports, ...workerDone]) {
        const deliveries = (await store!.listDeliveries(runId, { messageId: inbound.messageId }))
          .deliveries;
        expect(deliveries.every((delivery) => delivery.status !== 'acked')).toBe(true);
      }

      // Reports are content-addressed artifacts readable through the store.
      const reportMessage = reports[0]!;
      expect(reportMessage.artifactRefs.length).toBeGreaterThan(0);
      const reportTexts = await Promise.all(
        reportMessage.artifactRefs.map((ref) =>
          store!
            .readArtifactText(runId, ref.artifactId, { dispatchId: reportMessage.dispatchId })
            .then((artifact) => artifact.text),
        ),
      );
      expect(reportTexts.join('\n')).toContain('V2-STUDENT-REPORT');

      // Harness prompts come from the mailbox, and the next Leader turn reads the
      // persisted Student report.
      const studentEnvelopes = env.stage2SubagentHarness.envelopes;
      const studentPrompt = studentEnvelopes[0]?.perTurnPrompt ?? '';
      expect(studentPrompt).toContain('## Mailbox Identity (durable dispatch)');
      // With `parallelBranches: 2` the wave starts two Students and only the branch the Leader
      // addressed gets the verbatim `messageToSubagent` (siblings get the synthesized brief), and
      // which one is dispatched first is scheduling-dependent. Assert the mailbox text reached a
      // Student instead of pinning `envelopes[0]` to a specific branch.
      expect(
        studentEnvelopes.some((envelope) => envelope.perTurnPrompt.includes('V2-MAILBOX-DISPATCH')),
      ).toBe(true);
      const followUpLeaderPrompt =
        env.stage2LeaderHarness.envelopes[env.stage2LeaderHarness.envelopes.length - 1]
          ?.perTurnPrompt ?? '';
      expect(followUpLeaderPrompt).toContain('## Direct Reports from Student');
      expect(followUpLeaderPrompt).toContain('V2-STUDENT-REPORT');
      expect(followUpLeaderPrompt).toContain('Mailbox: dispatch');

      // v2 owns the dispatch: the legacy JSONL mailbox is not written for v2 rounds.
      const legacyMessages = await env.workspaceManager.readAgentCommsMessages(taskId);
      expect(
        legacyMessages.some((message) => String(message.body ?? '').includes('V2-MAILBOX-DISPATCH')),
      ).toBe(false);

      // A second connection onto the same persistent DB sees the identical settled state.
      const reopened = env.openCollaborationStore(taskId);
      expect((await reopened.listDispatchAttempts(runId, {})).length).toBe(dispatches.length);
      expect((await reopened.listMessages(runId, { limit: 500 })).messages).toHaveLength(
        messages.length,
      );
    },
    120_000,
  );
  it('recovers only full candidate results and ignores metric-less Git snapshots', async () => {
    const env = await createHarnessEnv([new SingleLoopTestStrategy()]);
    const engine = env.buildEngine();
    const taskId = 'task-hydrate-candidates';
    await engine.createTask(buildTaskMeta(taskId, 'single-loop-test'));
    await env.workspaceManager.appendOutbox(
      taskId,
      buildOutboxEntry({
        entryId: 'cand-intermediate',
        taskId,
        stageRevision: 0,
        actionType: 'candidate.commit',
        replayClass: 'PROCESS_BOUND',
        status: 'completed',
        payload: {
          candidateId: 'intermediate',
          branchId: 'arch-0',
          candidateRef: 'refs/multiops/candidates/intermediate',
        },
      }),
    );
    const hydrate = (
      engine as unknown as {
        hydrateBestCandidateFromOutbox: (
          taskId: string,
          checkpoint: TaskCheckpoint,
        ) => Promise<TaskCheckpoint>;
      }
    ).hydrateBestCandidateFromOutbox.bind(engine);
    const checkpoint = await env.workspaceManager.loadCheckpoint(taskId);
    const afterIntermediate = await hydrate(taskId, checkpoint);
    expect(afterIntermediate.bestCandidate).toBeUndefined();

    await env.workspaceManager.appendOutbox(
      taskId,
      buildOutboxEntry({
        entryId: 'cand-slow',
        taskId,
        stageRevision: 0,
        actionType: 'candidate.commit',
        replayClass: 'PROCESS_BOUND',
        status: 'completed',
        payload: {
          candidateId: 'slow',
          branchId: 'arch-0',
          candidateRef: 'refs/multiops/candidates/slow',
          metrics: {
            accuracyPassed: true,
            sanitizerZeroError: true,
            medianLatencyUs: 10,
            speedupVsBase: 1,
            gainVsFirst: 1,
          },
        },
      }),
    );
    await env.workspaceManager.appendOutbox(
      taskId,
      buildOutboxEntry({
        entryId: 'cand-fast',
        taskId,
        stageRevision: 0,
        actionType: 'candidate.commit',
        replayClass: 'PROCESS_BOUND',
        status: 'completed',
        payload: {
          candidateId: 'fast',
          branchId: 'arch-1',
          candidateRef: 'refs/multiops/candidates/fast',
          metrics: {
            accuracyPassed: true,
            sanitizerZeroError: true,
            medianLatencyUs: 5,
            speedupVsBase: 2,
            gainVsFirst: 2,
          },
        },
      }),
    );
    const afterFull = await hydrate(
      taskId,
      await env.workspaceManager.loadCheckpoint(taskId),
    );
    // Recovery ranks by the formal best metric, not by Git commit order: the later
    // 10us commit must not shadow the earlier 5us candidate.
    expect(afterFull.bestCandidate).toMatchObject({
      candidateId: 'fast',
      candidateRef: 'refs/multiops/candidates/fast',
      metrics: { medianLatencyUs: 5 },
    });
  }, 30_000);

  it('re-dispatches Stage 2 for rework past advisory maxEvals instead of stopping on budget', async () => {
    const taskId = 'task-s5-budget-redispatch';
    let stage3Calls = 0;
    const rejectPayload = {
      verdict: 'reject',
      summary: 'Semantic rejection for advisory budget probe.',
      violations: [
        {
          rule: 'other',
          file: 'op_kernel/vector_add.cpp',
          explanation: 'Reject during advisory budget probe.',
        },
      ],
    };
    const passPayload = {
      verdict: 'pass',
      summary: 'Clean candidate after rework.',
      violations: [],
    };
    const env = await createHarnessEnv([new SingleLoopTestStrategy()], {
      stage3Responder: () => {
        stage3Calls += 1;
        const payload = stage3Calls === 1 ? rejectPayload : passPayload;
        return {
          status: 'completed',
          outputText: JSON.stringify(payload),
          structuredOutput: payload,
        };
      },
    });
    env.trackFrozenDir(taskId);
    const engine = env.buildEngine();
    const meta = buildTaskMeta(taskId, 'single-loop-test');
    meta.config.budgetLimit = { ...meta.config.budgetLimit, maxEvals: 4 };
    await engine.createTask(meta);
    await engine.runStage1(taskId);
    await engine.confirmAndFreezeSpec(taskId);
    const finalSnap = await engine.runFromCurrentState(taskId);
    expect(finalSnap.state).toBe('S7_DELIVERED');
    expect(stage3Calls).toBe(2);
    expect(finalSnap.checkpoint.budgetUsage.evalsUsed).toBeGreaterThan(4);
    const events = await env.workspaceManager.readEvents(taskId);
    const gateAttempts = events
      .filter((event) => event.type === 'stage3.gate_result')
      .map((event) => (event.payload as { attempt?: number }).attempt);
    expect(gateAttempts).toEqual([1, 2]);
  }, 60_000);

  it('replays RAG writebacks only for committed verdicts and respects the task toggle', async () => {
    const makePending = async (
      taskId: string,
      verdict: 'passed' | 'rejected',
      attempt = 1,
      candidateRef = 'refs/multiops/candidates/cand-x',
    ) => {
      await env.workspaceManager.appendOutbox(
        taskId,
        buildOutboxEntry({
          entryId: 'rag-test-op',
          taskId,
          stageRevision: 0,
          actionType: 'rag.writeback',
          replayClass: 'REPLAY_SAFE',
          status: 'pending',
          payload: {
            operationId: 'rag-test-op',
            kind: 'anti_pattern',
            attempt,
            candidateRef,
            verdict,
            draft: {
              taskId,
              branchId: 'arch-0',
              operatorCategory: 'elementwise',
              symptom: 'test symptom',
              attemptedChange: 'test change',
              rootCause: 'test cause',
              tags: [],
            },
          },
        }),
      );
    };
    const env = await createHarnessEnv([new SingleLoopTestStrategy()]);
    const engine = env.buildEngine();

    // 1. Disabled RAG must never learn from a pending row.
    const disabledId = 'task-replay-disabled';
    const disabledMeta = buildTaskMeta(disabledId, 'single-loop-test');
    disabledMeta.config.enableRag = false;
    await engine.createTask(disabledMeta);
    await makePending(disabledId, 'rejected');
    const disabledSpy = vi.spyOn(env.ragEngine, 'recordAntiPattern');
    await engine.replayRagWritebacks(disabledId);
    expect(disabledSpy).not.toHaveBeenCalled();
    expect(
      (await env.workspaceManager.readOutbox(disabledId)).at(-1)?.status,
    ).toBe('failed');
    disabledSpy.mockRestore();

    // 2. Same attempt later committed a pass: the stale rejected row is discarded.
    const changedId = 'task-replay-changed';
    await engine.createTask(buildTaskMeta(changedId, 'single-loop-test'));
    await env.workspaceManager.appendEvent(changedId, {
      taskId: changedId,
      stageRevision: 0,
      type: 'stage3.gate_result',
      payload: { passed: true, attempt: 1, candidateRef: 'refs/multiops/candidates/cand-x' },
    });
    const changedCp = await env.workspaceManager.loadCheckpoint(changedId);
    await env.workspaceManager.saveCheckpoint(
      changedId,
      TaskCheckpointSchema.parse({
        ...changedCp,
        committedRagVerdicts: [
          {
            attempt: 1,
            candidateRef: 'refs/multiops/candidates/cand-x',
            verdict: 'passed',
          },
        ],
      }),
    );
    await makePending(changedId, 'rejected');
    const changedSpy = vi.spyOn(env.ragEngine, 'recordAntiPattern');
    await engine.replayRagWritebacks(changedId);
    expect(changedSpy).not.toHaveBeenCalled();
    expect((await env.workspaceManager.readOutbox(changedId)).at(-1)?.errorMessage).toContain(
      'committed verdict differs',
    );
    changedSpy.mockRestore();

    // 3. A transient write failure is retryable under the same operation id.
    const retryId = 'task-replay-retry';
    await engine.createTask(buildTaskMeta(retryId, 'single-loop-test'));
    await env.workspaceManager.appendEvent(retryId, {
      taskId: retryId,
      stageRevision: 0,
      type: 'stage3.gate_result',
      payload: { passed: false, attempt: 1, candidateRef: 'refs/multiops/candidates/cand-x' },
    });
    const cp = await env.workspaceManager.loadCheckpoint(retryId);
    await env.workspaceManager.saveCheckpoint(
      retryId,
      TaskCheckpointSchema.parse({
        ...cp,
        state: 'S5_REJECTED_REWORK',
        reworkAttempt: 1,
        committedRagVerdicts: [
          {
            attempt: 1,
            candidateRef: 'refs/multiops/candidates/cand-x',
            verdict: 'rejected',
          },
        ],
      }),
    );
    await makePending(retryId, 'rejected');
    const retrySpy = vi
      .spyOn(env.ragEngine, 'recordAntiPattern')
      .mockRejectedValueOnce(new Error('temporary IO failure'));
    await engine.replayRagWritebacks(retryId);
    const failedEntry = (await env.workspaceManager.readOutbox(retryId)).at(-1)!;
    expect(failedEntry.errorMessage).toContain('retryable:');
    await engine.replayRagWritebacks(retryId);
    const completedEntry = (await env.workspaceManager.readOutbox(retryId)).at(-1)!;
    expect(completedEntry.status).toBe('completed');
    expect(retrySpy).toHaveBeenCalledTimes(2);
    retrySpy.mockRestore();

    // 4. A second rejection whose S5 checkpoint never committed stays pending.
    const uncommittedId = 'task-replay-uncommitted-attempt';
    await engine.createTask(buildTaskMeta(uncommittedId, 'single-loop-test'));
    const cp2 = await env.workspaceManager.loadCheckpoint(uncommittedId);
    await env.workspaceManager.saveCheckpoint(
      uncommittedId,
      TaskCheckpointSchema.parse({
        ...cp2,
        state: 'S6_VERIFYING',
        reworkAttempt: 1,
        committedRagVerdicts: [
          {
            attempt: 1,
            candidateRef: 'refs/multiops/candidates/cand-x',
            verdict: 'rejected',
          },
        ],
      }),
    );
    await makePending(
      uncommittedId,
      'rejected',
      2,
      'refs/multiops/candidates/cand-y',
    );
    const uncommittedSpy = vi.spyOn(env.ragEngine, 'recordAntiPattern');
    await engine.replayRagWritebacks(uncommittedId);
    expect(uncommittedSpy).not.toHaveBeenCalled();
    expect((await env.workspaceManager.readOutbox(uncommittedId)).at(-1)?.status).toBe(
      'pending',
    );
    uncommittedSpy.mockRestore();
  }, 30_000);

});
