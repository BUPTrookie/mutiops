import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TaskMetaSchema, type MeshEvent, type TaskMeta } from '@multiops/contracts';
import {
  MockAscendToolchainRunner,
  NpuDeviceLeaseManager,
} from '@multiops/ascend-toolchain';
import type {
  AgentExecutionResult,
  AgentHarnessInstance,
  AgentSessionHandle,
  AgentTaskEnvelope,
  HarnessCapabilities,
} from '@multiops/contracts';
import {
  MeshStore,
  TaskWorkspaceManager,
  type TaskWorkspaceLayout,
} from '@multiops/workspace-manager';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ProjectAgentMesh,
  ROLE_PROFILE_DEFAULTS,
  allocateDefaultMeshWorktree,
  buildMeshLiveStatusSection,
  buildMeshPerTurnPrompt,
  buildStrategyPlaybook,
  classifyPlaybookRole,
  createDefaultMeshMembers,
  inferRoleProfileFromAgentId,
  isIsolatedWorkerAgent,
  resolveMemberCapabilities,
  resolveMeshTemplate,
  type OperatorRuntimeOptions,
  type ResolvedMeshTemplate,
} from '../src/index.js';

const tempDirs: string[] = [];
const meshes: ProjectAgentMesh[] = [];

afterEach(async () => {
  for (const mesh of meshes.splice(0)) {
    try {
      mesh.close();
    } catch {
      // ignore
    }
  }
  for (const dir of tempDirs.splice(0)) {
    await fs
      .rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
      .catch(() => undefined);
  }
});

function accuracyPolicy() {
  return {
    tau: 1e-3,
    delta: 1e-3,
    eta: 1e-3,
    k: 2,
    kRmse: 2,
    epsRmse: 1e-3,
    epsEb: 1e-3,
    requireSanitizerZeroError: true as const,
  };
}

function makeContract(taskId: string, mathSpec = 'z[i] = x[i] + y[i]'): Record<string, unknown> {
  return {
    schemaVersion: '1.0',
    taskId,
    operatorName: 'VectorAdd',
    operatorCategory: 'elementwise',
    mathSpec,
    inputs: [
      { name: 'x', dtype: 'FP16', format: 'ND', targetShapes: [[1024]] },
      { name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [[1024]] },
    ],
    outputs: [{ name: 'z', dtype: 'FP16', format: 'ND', targetShapes: [[1024]] }],
    attributes: {},
    theoreticalCost: { ops: 2048, minBytes: 6144, dominantUnit: 'vector' },
    accuracyPolicy: accuracyPolicy(),
    deliveryMode: { kind: 'budget_optimal' },
    frozenFiles: {
      goldenScriptRelPath: 'golden_reference.py',
      testCasesRelPath: 'test_cases.json',
      manifestSha256: '0'.repeat(64),
    },
  };
}

function makeTestCases(): Record<string, unknown> {
  return {
    randomSeed: 2026,
    cases: [
      { caseId: 'c0', category: 'normal', inputShapes: { x: [1024], y: [1024] } },
      { caseId: 'c1', category: 'tail', inputShapes: { x: [33], y: [33] } },
    ],
  };
}

function makeTaskMeta(options: {
  projectId: string;
  meshTemplate?: 'standard-operator' | 'forgekernel-blackbox';
  referenceMode?: 'source' | 'blackbox';
}): TaskMeta {
  return TaskMetaSchema.parse({
    schemaVersion: '1.0',
    taskId: options.projectId,
    operatorName: 'VectorAdd',
    requirementPrompt: '实现 VectorAdd 算子',
    config: {
      executionMode: 'mesh',
      meshTemplate: options.meshTemplate ?? 'standard-operator',
      kernelLanguage: 'ascendc',
      roleBindings: [
        { role: 'coordinator', instanceId: 'm5-mock-harness', presetId: 'claude-code' },
      ],
      budgetLimit: { maxEvals: 20, maxBranchesK: 1, maxWallClockMs: 120_000 },
      deliveryMode: { kind: 'budget_optimal' },
      ...(options.referenceMode
        ? { strategyOptions: { referenceMode: options.referenceMode } }
        : {}),
    },
    environment: {
      osPlatform: 'linux',
      arch: 'x64',
      nodeVersion: 'v20.18.0',
      cannVersion: '8.5.0',
      npuDeviceName: 'Ascend950DT_9582',
      pPeakOpsPerSec: 1e13,
      bPeakBytesPerSec: 1e12,
      isMockToolchain: true,
    },
    createdAt: '2026-12-22T00:00:00.000Z',
  });
}

class M5MockHarness implements AgentHarnessInstance {
  readonly instanceId = 'm5-mock-harness';
  readonly presetId = 'claude-code';
  readonly protocolDriver = 'stream-json' as const;
  readonly calls: AgentTaskEnvelope[] = [];
  readonly callsByAgent = new Map<string, AgentTaskEnvelope[]>();

  getCapabilities(): HarnessCapabilities {
    return {
      supportsSessionResume: true,
      supportsActiveSteering: false,
      supportsStructuredOutput: false,
      supportsMcpInjection: true,
      supportsToolApprovalHooks: false,
      maxContextTokens: 128000,
    };
  }

  async healthCheck() {
    return { ok: true, version: 'test' };
  }

  async execute<T = unknown>(envelope: AgentTaskEnvelope): Promise<AgentSessionHandle<T>> {
    const agentId = envelope.envOverrides?.MULTIOPS_AGENT_ID ?? 'unknown';
    this.calls.push(envelope);
    const agentCalls = this.callsByAgent.get(agentId) ?? [];
    agentCalls.push(envelope);
    this.callsByAgent.set(agentId, agentCalls);
    const agentCallIndex = agentCalls.length;

    let settleResult!: (result: AgentExecutionResult) => void;
    const resultPromise = new Promise<AgentExecutionResult>((resolve) => {
      settleResult = resolve;
    });
    let settled = false;
    const finish = (result: AgentExecutionResult): void => {
      if (settled) return;
      settled = true;
      settleResult(result);
    };
    if (envelope.abortSignal.aborted) {
      finish({ status: 'interrupted', outputText: '', errorMessage: 'aborted-before-start' });
    } else {
      envelope.abortSignal.addEventListener(
        'abort',
        () => finish({ status: 'interrupted', outputText: '', errorMessage: 'aborted' }),
        { once: true },
      );
      Promise.resolve()
        .then(() =>
          finish({
            status: 'completed',
            outputText: `${agentId} turn ${agentCallIndex} completed`,
            providerSessionId: `sess-${agentId}-${agentCallIndex}`,
          }),
        )
        .catch((err: unknown) =>
          finish({
            status: 'failed',
            outputText: '',
            errorMessage: err instanceof Error ? err.message : String(err),
          }),
        );
    }

    return {
      dispatchId: envelope.dispatchId,
      events: (async function* () {})(),
      result: resultPromise as Promise<AgentExecutionResult<T>>,
      abort: async (reason: string) => {
        finish({ status: 'interrupted', outputText: '', errorMessage: reason || 'aborted' });
      },
    };
  }
}

interface M5FixtureOptions {
  projectId: string;
  templateId?: 'standard-operator' | 'forgekernel-blackbox';
  referenceMode?: 'source' | 'blackbox';
  withOperator?: boolean;
  extraIsolatedMembers?: string[];
}

interface M5Fixture {
  projectId: string;
  projectDir: string;
  layout: TaskWorkspaceLayout;
  template: ResolvedMeshTemplate;
  meta: TaskMeta;
  store: MeshStore;
  mesh: ProjectAgentMesh;
  harness: M5MockHarness;
  events: MeshEvent[];
  toolchain: MockAscendToolchainRunner;
}

async function createFixture(options: M5FixtureOptions): Promise<M5Fixture> {
  const projectId = options.projectId;
  const projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-flex-m5-'));
  tempDirs.push(projectDir);
  const layout = new TaskWorkspaceManager(projectDir).getLayout(projectId);
  await fs.mkdir(layout.frozenDir, { recursive: true });
  await fs.mkdir(layout.stage2Dir, { recursive: true });
  await fs.mkdir(layout.taskDir, { recursive: true });

  const template = resolveMeshTemplate({
    templateId: options.templateId ?? 'standard-operator',
    referenceMode: options.referenceMode ?? 'source',
    frozenDir: layout.frozenDir,
    sealedDir: path.join(layout.stage2Dir, 'sealed'),
  });
  const meta = makeTaskMeta({
    projectId,
    meshTemplate: options.templateId ?? 'standard-operator',
    ...(options.referenceMode ? { referenceMode: options.referenceMode } : {}),
  });

  const events: MeshEvent[] = [];
  const store = new MeshStore(layout, { onEvent: (event) => events.push(event) });
  const coderIsolatedPath = path.join(projectDir, 'worktrees', 'executor');
  await fs.mkdir(coderIsolatedPath, { recursive: true });
  const members = createDefaultMeshMembers({
    worktreePath: layout.taskDir,
    harnessPresetId: 'claude-code',
    template,
    isolatedWorktreeByAgent: {
      'executor': {
        worktreePath: coderIsolatedPath,
        branchId: `mesh/${projectId}/executor`,
      },
    },
  });
  for (const member of members) {
    await fs.mkdir(member.worktreePath, { recursive: true });
    store.upsertMember(member);
  }
  const executorTemplate = members.find((member) => member.agentId === 'executor');
  for (const extraAgentId of options.extraIsolatedMembers ?? []) {
    const worktreePath = path.join(projectDir, 'worktrees', extraAgentId);
    await fs.mkdir(worktreePath, { recursive: true });
    store.upsertMember({
      ...executorTemplate!,
      agentId: extraAgentId,
      displayName: extraAgentId,
      roleSummary: `${extraAgentId} isolated generation`,
      worktreePath,
      branchId: `mesh/${projectId}/${extraAgentId}`,
      state: 'waiting',
      statusLine: '待命',
    });
  }

  const harness = new M5MockHarness();
  const toolchain = new MockAscendToolchainRunner();
  const operator: OperatorRuntimeOptions | undefined =
    options.withOperator === false
      ? undefined
      : {
          taskMeta: meta,
          layout,
          toolchain,
          template,
          leaseManager: new NpuDeviceLeaseManager({ deviceIds: [0] }),
        };

  const mesh = new ProjectAgentMesh({
    store,
    resolveHarness: () => harness,
    template,
    ...(operator ? { operator } : {}),
    defaultWorktreeRoot: layout.taskDir,
    defaultHarnessPresetId: 'claude-code',
    allocateWorktree: async ({ agentId, branchId, fresh }) => {
      const worktreePath = path.join(projectDir, 'worktrees', agentId);
      if (fresh) {
        await fs.rm(worktreePath, { recursive: true, force: true });
      }
      await fs.mkdir(worktreePath, { recursive: true });
      return { worktreePath, branchId: branchId ?? `mesh/${projectId}/${agentId}` };
    },
  });
  meshes.push(mesh);
  return { projectId, projectDir, layout, template, meta, store, mesh, harness, events, toolchain };
}

async function freezeSpec(mesh: ProjectAgentMesh, projectId: string) {
  return (await mesh.invokeTool('spec', 'op_spec_freeze', {
    contract: makeContract(projectId),
    goldenScriptContent: 'import numpy as np\n\ndef golden(x, y):\n    return x + y\n',
    testCasesContent: makeTestCases(),
  })) as Record<string, unknown>;
}

function toolNames(mesh: ProjectAgentMesh, agentId: string): string[] {
  return mesh
    .getTeamToolset(agentId)
    .tools.map((tool) => tool.name)
    .sort();
}

async function writeFile(root: string, relPath: string, content: string): Promise<void> {
  const abs = path.join(root, ...relPath.split('/'));
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content, 'utf8');
}

describe('M5 flexibility: role profiles, isolation and permission modes', () => {
  it('decouples capabilities from agentId prefixes and drives permissionMode from workspaceWrite', async () => {
    const { mesh, store, layout, harness, events, projectDir } = await createFixture({
      projectId: 'm5-profiles',
    });

    const coder1 = store.getMember('executor')!;
    expect(coder1).toMatchObject({
      roleProfile: 'coder',
      workspaceMode: 'isolated',
      branchId: 'mesh/m5-profiles/executor',
      worktreePath: path.join(projectDir, 'worktrees', 'executor'),
      permissions: {
        canInitWorkspace: true,
        canBuildVerify: true,
        canRecordRag: true,
        workspaceWrite: true,
        isolationLevel: 'blackbox',
      },
    });
    expect(coder1.worktreePath).not.toBe(layout.taskDir);
    expect(store.getMember('coordinator')).toMatchObject({
      roleProfile: 'coordinator',
      workspaceMode: 'inherit',
      worktreePath: layout.taskDir,
      permissions: {
        canSpawn: true,
        canFreezeSpec: true,
        canDeliver: true,
        canInitWorkspace: true,
        canBuildVerify: true,
        canSealBaseline: true,
        canRecordRag: true,
        workspaceWrite: false,
        isolationLevel: 'trusted',
      },
    });
    expect(store.getMember('spec')).toMatchObject({
      roleProfile: 'spec',
      permissions: {
        canFreezeSpec: true,
        canDeliver: true,
        canBuildVerify: true,
        canSealBaseline: true,
        canRecordRag: true,
        workspaceWrite: false,
        isolationLevel: 'trusted',
      },
    });
    expect(store.getMember('leader')).toMatchObject({
      roleProfile: 'leader',
      workspaceMode: 'inherit',
      worktreePath: layout.taskDir,
      permissions: { canSpawn: true, canBuildVerify: true, workspaceWrite: false },
    });

    for (const [agentId, body] of [
      ['coordinator', '@coordinator 统筹本轮'],
      ['spec', '@spec 准备冻结'],
      ['leader', '@leader 优化调度'],
      ['executor', '@executor 实现算子'],
    ] as const) {
      mesh.postMessage({ fromAgentId: 'user', channel: 'board', body });
    }
    await mesh.waitForIdle(15_000);

    const turnOf = (agentId: string) => harness.callsByAgent.get(agentId)?.[0];
    expect(turnOf('coordinator')?.permissionMode).toBe('read_only');
    expect(turnOf('coordinator')?.workingDirectory).toBe(layout.taskDir);
    expect(turnOf('spec')?.permissionMode).toBe('read_only');
    expect(turnOf('spec')?.workingDirectory).toBe(layout.taskDir);
    expect(turnOf('leader')?.permissionMode).toBe('read_only');
    expect(turnOf('leader')?.workingDirectory).toBe(layout.taskDir);
    expect(turnOf('executor')?.permissionMode).toBe('workspace_write');
    expect(turnOf('executor')?.workingDirectory).toBe(coder1.worktreePath);

    // Arbitrary agentId with explicit roleProfile: profiler-a behaves like a profiler.
    const profilerSpawned = await mesh.spawnMember({
      agentId: 'profiler-a',
      roleProfile: 'profiler',
      roleSummary: '性能剖析',
      brief: '分析当前算子瓶颈',
      actorAgentId: 'user',
    });
    expect(profilerSpawned.member).toMatchObject({
      agentId: 'profiler-a',
      roleProfile: 'profiler',
      workspaceMode: 'inherit',
      worktreePath: layout.taskDir,
      permissions: {
        canSpawn: false,
        canFreezeSpec: false,
        canDeliver: false,
        canInitWorkspace: false,
        canBuildVerify: true,
        canSealBaseline: true,
        canRecordRag: true,
        workspaceWrite: false,
        isolationLevel: 'trusted',
      },
    });
    await mesh.waitForIdle(15_000);

    const profilerTools = toolNames(mesh, 'profiler-a');
    expect(profilerTools).toEqual(['ascend_run', 'op_context', 'team_msg']);
    const profilerToolset = mesh.getTeamToolset('profiler-a');
    const profilerActionEnum = (tool: string): string[] => {
      const descriptor = profilerToolset.tools.find((entry) => entry.name === tool);
      return ((descriptor?.inputSchema as { properties?: { action?: { enum?: string[] } } })
        ?.properties?.action?.enum ?? []);
    };
    expect(profilerActionEnum('ascend_run')).toEqual([
      'verify',
      'profile',
      'sim_profile',
      'dual_profile',
      'seal_baseline',
    ]);
    expect(profilerActionEnum('op_context')).toEqual([
      'spec',
      'leaderboard',
      'diff',
      'rag_query',
      'sealed_source',
      'annotate',
      'rag_record',
      'hw_kb_submit',
    ]);
    await expect(
      mesh.invokeTool('profiler-a', 'op_spec_freeze', {
        contract: makeContract('m5-profiles'),
        goldenScriptContent: 'x',
        testCasesContent: makeTestCases(),
      }),
    ).rejects.toThrow(/FORBIDDEN: member "@profiler-a" lacks canFreezeSpec permission/);
    const leaderboard = (await mesh.invokeTool('profiler-a', 'op_leaderboard', {})) as Record<
      string,
      unknown
    >;
    expect(leaderboard.ok).toBe(true);
    const profilerFirst = harness.callsByAgent.get('profiler-a')?.[0];
    expect(profilerFirst?.permissionMode).toBe('read_only');
    expect(profilerFirst?.workingDirectory).toBe(layout.taskDir);

    // Arbitrary agentId with explicit profile + permissions + isolation.
    const tilingSpawned = await mesh.spawnMember({
      agentId: 'tiling-guru',
      roleProfile: 'custom',
      workspaceMode: 'isolated',
      roleSummary: '自定义分块专家',
      brief: '在隔离 worktree 中探索 tiling 方案',
      permissions: {
        canInitWorkspace: true,
        canBuildVerify: true,
        canRecordRag: true,
        workspaceWrite: true,
        isolationLevel: 'blackbox',
      },
      actorAgentId: 'user',
    });
    expect(tilingSpawned.member).toMatchObject({
      agentId: 'tiling-guru',
      roleProfile: 'custom',
      workspaceMode: 'isolated',
      branchId: 'mesh/m5-profiles/tiling-guru',
      permissions: {
        canSpawn: false,
        canFreezeSpec: false,
        canDeliver: false,
        canInitWorkspace: true,
        canBuildVerify: true,
        canSealBaseline: false,
        canRecordRag: true,
        workspaceWrite: true,
        isolationLevel: 'blackbox',
      },
    });
    expect(tilingSpawned.member.worktreePath).toBe(
      path.join(projectDir, 'worktrees', 'tiling-guru'),
    );
    await mesh.waitForIdle(15_000);

    const tilingTools = toolNames(mesh, 'tiling-guru');
    expect(tilingTools).toEqual(['ascend_run', 'op_context', 'team_msg']);
    const tilingToolset = mesh.getTeamToolset('tiling-guru');
    const tilingActionEnum = (tool: string): string[] => {
      const descriptor = tilingToolset.tools.find((entry) => entry.name === tool);
      return ((descriptor?.inputSchema as { properties?: { action?: { enum?: string[] } } })
        ?.properties?.action?.enum ?? []);
    };
    expect(tilingActionEnum('ascend_run')).toEqual([
      'init',
      'build',
      'verify',
      'profile',
      'sim_profile',
      'dual_profile',
      'promote',
    ]);
    expect(tilingActionEnum('op_context')).toEqual([
      'spec',
      'leaderboard',
      'diff',
      'rag_query',
      'sealed_source',
      'annotate',
      'rag_record',
      'hw_kb_submit',
    ]);
    const tilingFirst = harness.callsByAgent.get('tiling-guru')?.[0];
    expect(tilingFirst?.permissionMode).toBe('workspace_write');
    expect(tilingFirst?.workingDirectory).toBe(tilingSpawned.member.worktreePath);
    expect(
      events.some(
        (event) =>
          event.kind === 'member.added' &&
          (event.member.agentId === 'profiler-a' || event.member.agentId === 'tiling-guru'),
      ),
    ).toBe(true);

    // Explicit-isolation helpers & legacy fallbacks.
    expect(isIsolatedWorkerAgent(store.getMember('profiler-a')!)).toBe(false);
    expect(isIsolatedWorkerAgent(store.getMember('tiling-guru')!)).toBe(true);
    expect(isIsolatedWorkerAgent('profiler-a')).toBe(false);
    expect(isIsolatedWorkerAgent('tiling-guru')).toBe(true);
    expect(isIsolatedWorkerAgent('coder-x', 'profiler')).toBe(false);
    expect(isIsolatedWorkerAgent({ agentId: 'tiling-guru', roleProfile: 'profiler' })).toBe(false);
    expect(
      isIsolatedWorkerAgent({
        agentId: 'tiling-guru',
        roleProfile: 'profiler',
        permissions: { isolationLevel: 'blackbox' },
      }),
    ).toBe(true);

    const legacyWorker = resolveMemberCapabilities({
      agentId: 'tiling-guru',
      permissions: { canSpawn: false, canFreezeSpec: false, canDeliver: false },
    });
    expect(legacyWorker).toMatchObject({
      roleProfile: 'custom',
      workspaceMode: 'isolated',
      isolationLevel: 'blackbox',
      workspaceWrite: true,
      canInitWorkspace: false,
      canBuildVerify: false,
    });
    const legacyCoordinator = resolveMemberCapabilities({
      agentId: 'coordinator',
      permissions: { canSpawn: true, canFreezeSpec: true, canDeliver: true },
    });
    expect(legacyCoordinator).toMatchObject({
      roleProfile: 'coordinator',
      isolationLevel: 'trusted',
      workspaceWrite: false,
      canInitWorkspace: true,
      canBuildVerify: true,
      canSealBaseline: true,
      canRecordRag: true,
    });
    expect(ROLE_PROFILE_DEFAULTS.profiler).toMatchObject({
      canBuildVerify: true,
      canSealBaseline: true,
      workspaceWrite: false,
      isolationLevel: 'trusted',
    });
    expect(ROLE_PROFILE_DEFAULTS.leader).toMatchObject({
      roleProfile: 'leader',
      workspaceMode: 'inherit',
      isolationLevel: 'trusted',
      canSpawn: true,
      canFreezeSpec: false,
      canDeliver: false,
      canInitWorkspace: false,
      canBuildVerify: true,
      canSealBaseline: true,
      canRecordRag: true,
      workspaceWrite: false,
    });

    expect(inferRoleProfileFromAgentId('leader')).toBe('leader');
    expect(inferRoleProfileFromAgentId('leader-2')).toBe('leader');
    expect(inferRoleProfileFromAgentId('executor')).toBe('coder');
    expect(inferRoleProfileFromAgentId('executor-3')).toBe('coder');
    expect(inferRoleProfileFromAgentId('coder-1')).toBe('coder');
    expect(classifyPlaybookRole('leader')).toBe('leader');
    expect(classifyPlaybookRole('leader-2')).toBe('leader');
    expect(classifyPlaybookRole('executor-1')).toBe('coder');
    expect(classifyPlaybookRole('coder-1')).toBe('coder');
    expect(isIsolatedWorkerAgent('leader')).toBe(false);
    expect(isIsolatedWorkerAgent('executor')).toBe(true);
    expect(isIsolatedWorkerAgent('coder-1')).toBe(true);

    const defaultMembers = createDefaultMeshMembers({
      worktreePath: '/tmp/m5-default-roster',
      harnessPresetId: 'claude-code',
    });
    expect(defaultMembers.map((member) => member.agentId)).toEqual([
      'coordinator',
      'spec',
      'leader',
      'executor',
    ]);
    expect(defaultMembers.find((member) => member.agentId === 'spec')).toMatchObject({
      displayName: '规格与验收',
      roleProfile: 'spec',
      workspaceMode: 'inherit',
      permissions: {
        canSpawn: false,
        canFreezeSpec: true,
        canDeliver: true,
        canInitWorkspace: false,
        canBuildVerify: true,
        canSealBaseline: true,
        canRecordRag: true,
        workspaceWrite: false,
        isolationLevel: 'trusted',
      },
    });
    expect(defaultMembers.find((member) => member.agentId === 'leader')).toMatchObject({
      displayName: '优化主控',
      roleProfile: 'leader',
      workspaceMode: 'inherit',
      permissions: {
        canSpawn: true,
        canFreezeSpec: false,
        canDeliver: false,
        canInitWorkspace: false,
        canBuildVerify: true,
        canSealBaseline: true,
        canRecordRag: true,
        workspaceWrite: false,
        isolationLevel: 'trusted',
      },
    });
    expect(defaultMembers.find((member) => member.agentId === 'executor')).toMatchObject({
      displayName: '算子执行',
      roleProfile: 'coder',
      workspaceMode: 'isolated',
      permissions: {
        canSpawn: false,
        canFreezeSpec: false,
        canDeliver: false,
        workspaceWrite: true,
        isolationLevel: 'blackbox',
      },
    });

    expect(classifyPlaybookRole('tiling-guru', 'profiler')).toBe('profiler');
    expect(classifyPlaybookRole('tiling-guru')).toBe('member');
    const playbook = buildStrategyPlaybook({
      templateId: 'standard-operator',
      agentId: 'tiling-guru',
      roleProfile: 'profiler',
    });
    expect(playbook).toContain('Profiler 职责');
  });

  it('promotes clean candidate files in standard mode and skips excluded directories', async () => {
    const { mesh, store, projectId } = await createFixture({ projectId: 'm5-promote-std' });
    await freezeSpec(mesh, projectId);
    const coder1 = store.getMember('executor')!;
    await mesh.spawnMember({
      agentId: 'coder-2',
      roleProfile: 'coder',
      roleSummary: '第二实现',
      brief: '在隔离分支并行实现',
      actorAgentId: 'user',
    });
    await mesh.waitForIdle(15_000);
    const coder2 = store.getMember('coder-2')!;
    expect(coder2.worktreePath).not.toBe(coder1.worktreePath);
    expect(coder2.branchId).toBe('mesh/m5-promote-std/coder-2');

    store.recordCandidate(
      {
        candidateId: 'cand-coder1-v1',
        agentId: 'executor',
        branchId: coder1.branchId ?? 'mesh/m5-promote-std/executor',
        specVersion: 1,
        kernelLanguage: 'ascendc',
        buildOk: true,
        verifyOk: true,
        antiCheatClean: true,
        medianLatencyUs: 120,
        speedupVsBase: 2.1,
        createdAt: '2026-12-22T00:00:01.000Z',
      },
      { emitEvent: false },
    );

    await writeFile(coder1.worktreePath, 'op_kernel/vector_add.cpp', '// m5 impl\n');
    await writeFile(coder1.worktreePath, 'op_kernel/tiling.h', '#pragma once\n');
    await writeFile(coder1.worktreePath, 'scripts/helper.py', 'print("helper")\n');
    const excluded = [
      '.git/config',
      'node_modules/pkg/index.js',
      'build/out.o',
      'dist/app.js',
      'stage2/foo.txt',
      'frozen/golden_reference.py',
      'sealed/base.bin',
      'ref_bin/ref.o',
      'delivery/manifest.json',
      'mesh/messages.json',
      '.multiops-runner/trace.log',
    ];
    for (const rel of excluded) {
      await writeFile(coder1.worktreePath, rel, 'excluded');
    }

    const promoted = (await mesh.invokeTool('coder-2', 'op_branch_promote', {
      sourceCandidateId: 'cand-coder1-v1',
      reason: '复用已验证实现',
    })) as Record<string, unknown>;
    expect(promoted).toMatchObject({
      ok: true,
      sourceAgentId: 'executor',
      sourceCandidateId: 'cand-coder1-v1',
      targetAgentId: 'coder-2',
      copiedFiles: ['op_kernel/tiling.h', 'op_kernel/vector_add.cpp', 'scripts/helper.py'],
    });
    expect(Number(promoted.skippedCount)).toBeGreaterThanOrEqual(excluded.length);
    expect(
      await fs.readFile(path.join(coder2.worktreePath, 'op_kernel', 'vector_add.cpp'), 'utf8'),
    ).toBe('// m5 impl\n');
    await expect(fs.stat(path.join(coder2.worktreePath, 'frozen'))).rejects.toThrow();
    await expect(fs.stat(path.join(coder2.worktreePath, '.git'))).rejects.toThrow();
    const summary = store
      .listMessages({ channel: 'board', limit: 200 })
      .find((message) => message.subject === '分支迁移完成');
    expect(summary?.fromAgentId).toBe('system');
    expect(summary?.body).toContain('@coder-2');
    expect(summary?.body).toContain('@executor');
    expect(summary?.body).toContain('cand-coder1-v1');
    expect(summary?.body).toContain('3 个文件');

    await expect(
      mesh.invokeTool('coder-2', 'op_branch_promote', {
        sourceAgentId: 'executor',
        files: ['../escape.cpp'],
      }),
    ).rejects.toThrow(/escapes|outside/);
    const skippedExplicit = (await mesh.invokeTool('coder-2', 'op_branch_promote', {
      sourceAgentId: 'executor',
      files: ['node_modules/pkg/index.js'],
    })) as Record<string, unknown>;
    expect(skippedExplicit.copiedFiles).toEqual([]);
    expect(Number(skippedExplicit.skippedCount)).toBeGreaterThanOrEqual(1);
  });

  it('blocks cross-member source promote and enforces isolation boundaries in blackbox mode', async () => {
    const { mesh, store, projectId } = await createFixture({
      projectId: 'm5-promote-bb',
      templateId: 'forgekernel-blackbox',
      referenceMode: 'blackbox',
    });
    await freezeSpec(mesh, projectId);
    const coder1 = store.getMember('executor')!;
    await mesh.spawnMember({
      agentId: 'coder-2',
      roleProfile: 'coder',
      roleSummary: '隔离实现',
      brief: '黑盒场景下实现算子',
      actorAgentId: 'user',
    });
    await mesh.waitForIdle(15_000);
    const coder2 = store.getMember('coder-2')!;

    store.recordCandidate(
      {
        candidateId: 'cand-clean',
        agentId: 'executor',
        branchId: coder1.branchId ?? 'mesh/m5-promote-bb/executor',
        specVersion: 1,
        kernelLanguage: 'ascendc',
        buildOk: true,
        verifyOk: true,
        antiCheatClean: true,
        medianLatencyUs: 100,
        createdAt: '2026-12-22T00:00:01.000Z',
      },
      { emitEvent: false },
    );
    store.recordCandidate(
      {
        candidateId: 'cand-dirty',
        agentId: 'executor',
        branchId: coder1.branchId ?? 'mesh/m5-promote-bb/executor',
        specVersion: 1,
        kernelLanguage: 'ascendc',
        buildOk: true,
        verifyOk: false,
        antiCheatClean: false,
        createdAt: '2026-12-22T00:00:02.000Z',
      },
      { emitEvent: false },
    );
    await writeFile(coder1.worktreePath, 'op_kernel/vector_add.cpp', '// blackbox clean impl\n');

    // Any isolated blackbox member is forbidden from pulling source from another member,
    // whether addressed by sourceCandidateId or sourceAgentId.
    await expect(
      mesh.invokeTool('coder-2', 'op_branch_promote', {
        sourceCandidateId: 'cand-clean',
        reason: '黑盒跨成员白名单迁移',
      }),
    ).rejects.toThrow(
      /FORBIDDEN: op_branch_promote rejected: isolated member "@coder-2" cannot pull source from another member "@executor" under forgekernel-blackbox/,
    );
    await expect(
      mesh.invokeTool('coder-2', 'op_branch_promote', {
        sourceAgentId: 'executor',
        files: ['op_kernel/vector_add.cpp'],
      }),
    ).rejects.toThrow(
      /FORBIDDEN: op_branch_promote rejected: isolated member "@coder-2" cannot pull source from another member "@executor" under forgekernel-blackbox/,
    );
    await expect(
      mesh.invokeTool('coder-2', 'op_branch_promote', {
        sourceCandidateId: 'cand-dirty',
      }),
    ).rejects.toThrow(
      /FORBIDDEN: op_branch_promote rejected: isolated member "@coder-2" cannot pull source from another member "@executor" under forgekernel-blackbox/,
    );
    await expect(
      mesh.invokeTool('coder-2', 'op_branch_promote', {
        sourceGenId: 'gen0',
      }),
    ).rejects.toThrow(
      /FORBIDDEN: op_branch_promote rejected: isolated member "@coder-2" cannot pull sealed source from generation "gen0" under forgekernel-blackbox/,
    );
    await expect(
      fs.stat(path.join(coder2.worktreePath, 'op_kernel', 'vector_add.cpp')),
    ).rejects.toThrow();
    expect(
      store
        .listMessages({ channel: 'board', limit: 200 })
        .some((message) => message.subject === '分支迁移完成'),
    ).toBe(false);
  });

  it('isolates blackbox isolated worktrees bidirectionally and spawns generations into clean directories', async () => {
    const { mesh, store, projectDir } = await createFixture({
      projectId: 'm5-blackbox-worktree-isolation',
      templateId: 'forgekernel-blackbox',
      referenceMode: 'blackbox',
      extraIsolatedMembers: ['executor-gen0'],
    });
    const executor = store.getMember('executor')!;
    const gen0 = store.getMember('executor-gen0')!;
    const executorRoot = path.resolve(executor.worktreePath);
    const gen0Root = path.resolve(gen0.worktreePath);

    // Constructor sync applies mutual worktree denials to pre-existing isolated members.
    expect(executor.permissions.deniedReadPaths).toEqual(
      expect.arrayContaining([gen0Root]),
    );
    expect(gen0.permissions.deniedReadPaths).toEqual(
      expect.arrayContaining([executorRoot]),
    );

    // Seed stale/source files in the next generation directory and in the previous worktree.
    await writeFile(projectDir, 'worktrees/executor-gen1/op_kernel/stale.cpp', '// stale gen copy\n');
    await writeFile(executor.worktreePath, 'op_kernel/vector_add.cpp', '// gen0 impl\n');

    const spawned = await mesh.spawnMember({
      agentId: 'executor-gen1',
      roleProfile: 'coder',
      roleSummary: '黑盒新一代执行者',
      brief: `白页重构，请勿读取 ${executor.worktreePath} 或 ${gen0.worktreePath} 的源码`,
      actorAgentId: 'user',
    });
    await mesh.waitForIdle(15_000);
    const gen1 = store.getMember('executor-gen1')!;
    const gen1Root = path.resolve(gen1.worktreePath);

    expect(gen1).toMatchObject({
      roleProfile: 'coder',
      workspaceMode: 'isolated',
      statusLine: '黑盒新一代执行者（零源码隔离），等待启动',
    });
    expect(gen1Root).not.toBe(executorRoot);
    expect(gen1Root).not.toBe(gen0Root);
    // New generation gets a clean directory with no copied predecessors' source.
    expect(await fs.readdir(gen1.worktreePath)).toEqual([]);
    await expect(
      fs.stat(path.join(gen1.worktreePath, 'op_kernel', 'stale.cpp')),
    ).rejects.toThrow();
    await expect(
      fs.stat(path.join(gen1.worktreePath, 'op_kernel', 'vector_add.cpp')),
    ).rejects.toThrow();

    // New member denies both older worktrees; older members now deny the new worktree (bidirectional).
    expect(gen1.permissions.deniedReadPaths).toEqual(
      expect.arrayContaining([executorRoot, gen0Root]),
    );
    const executorAfter = store.getMember('executor')!;
    const gen0After = store.getMember('executor-gen0')!;
    expect(executorAfter.permissions.deniedReadPaths).toEqual(
      expect.arrayContaining([gen0Root, gen1Root]),
    );
    expect(gen0After.permissions.deniedReadPaths).toEqual(
      expect.arrayContaining([executorRoot, gen1Root]),
    );
    // Denials are deduped.
    expect(new Set(gen1.permissions.deniedReadPaths).size).toBe(
      gen1.permissions.deniedReadPaths!.length,
    );

    // Brief is sanitized: no previous-generation worktree paths leak to the fresh executor.
    expect(spawned.message.body).toContain('[隔离工作区]');
    expect(spawned.message.body).not.toContain(executor.worktreePath);
    expect(spawned.message.body).not.toContain(gen0.worktreePath);

    // Default allocator under `fresh` removes any pre-existing source snapshot.
    const allocRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-fresh-alloc-'));
    tempDirs.push(allocRoot);
    const staleFresh = path.join(allocRoot, '.multiops-mesh', 'worktrees', 'executor-gen2');
    await fs.mkdir(path.join(staleFresh, 'op_kernel'), { recursive: true });
    await fs.writeFile(path.join(staleFresh, 'op_kernel', 'old.cpp'), '// old\n', 'utf8');
    const allocated = await allocateDefaultMeshWorktree({
      projectRoot: allocRoot,
      agentId: 'executor-gen2',
      branchId: 'mesh/fresh/executor-gen2',
      fresh: true,
    });
    expect(allocated.worktreePath).toBe(staleFresh);
    expect(allocated.branchId).toBe('mesh/fresh/executor-gen2');
    expect(await fs.readdir(allocated.worktreePath)).toEqual([]);
  });
});

describe('M5 flexibility: dynamic control and live status', () => {
  it('switches model/harness via team_switch_model and enforces updateMemberConfig rules', async () => {
    const { mesh, store } = await createFixture({
      projectId: 'm5-control',
      withOperator: false,
    });
    store.updateMemberState('executor', 'waiting', { providerSessionId: 'sess-old', model: 'old-model' });

    const userUpdated = mesh.updateMemberConfig(
      'executor',
      { model: 'qwen-max', reasoningEffort: 'high' },
      'user',
    );
    expect(userUpdated).toMatchObject({
      harnessPresetId: 'claude-code',
      model: 'qwen-max',
      reasoningEffort: 'high',
      providerSessionId: 'sess-old',
    });

    const switched = (await mesh.invokeTool('coordinator', 'team_switch_model', {
      agentId: 'executor',
      model: 'deepseek-v3',
      reasoningEffort: 'low',
      reason: '切换模型验证',
    })) as { member: Record<string, unknown> };
    expect(switched.member).toMatchObject({
      agentId: 'executor',
      harnessPresetId: 'claude-code',
      model: 'deepseek-v3',
      reasoningEffort: 'low',
      providerSessionId: 'sess-old',
    });

    const selfSwitched = (await mesh.invokeTool('executor', 'team_switch_model', {
      agentId: 'executor',
      model: 'self-model',
    })) as { member: Record<string, unknown> };
    expect(selfSwitched.member).toMatchObject({
      model: 'self-model',
      providerSessionId: 'sess-old',
    });
    await expect(
      mesh.invokeTool('executor', 'team_switch_model', {
        agentId: 'coordinator',
        model: 'forbidden-model',
      }),
    ).rejects.toThrow(/FORBIDDEN: member "@executor" lacks canSpawn permission/);

    const reharnessed = (await mesh.invokeTool('coordinator', 'team_switch_model', {
      agentId: 'executor',
      harnessPresetId: 'qoder',
      model: null,
      reasoningEffort: null,
    })) as { member: Record<string, unknown> };
    expect(reharnessed.member).toMatchObject({ harnessPresetId: 'qoder' });
    expect(reharnessed.member.model).toBeUndefined();
    expect(reharnessed.member.reasoningEffort).toBeUndefined();
    expect(reharnessed.member.providerSessionId).toBeUndefined();

    // Same harness keeps the new session across another update.
    store.updateMemberState('executor', 'waiting', { providerSessionId: 'sess-keep' });
    const sameHarness = mesh.updateMemberConfig(
      'executor',
      { harnessPresetId: 'qoder', model: 'qwen-plus' },
      'user',
    );
    expect(sameHarness.providerSessionId).toBe('sess-keep');
    expect(sameHarness.model).toBe('qwen-plus');

    // Working conflict blocks config changes.
    store.updateMemberState('executor', 'working');
    expect(() => mesh.updateMemberConfig('executor', { model: 'blocked' }, 'user')).toThrow(
      /is working/,
    );
    await expect(
      mesh.invokeTool('coordinator', 'team_switch_model', {
        agentId: 'executor',
        model: 'blocked',
      }),
    ).rejects.toThrow(/is working/);
    store.updateMemberState('executor', 'waiting');

    // Self-escalation and non-spawner updates are forbidden.
    expect(() =>
      mesh.updateMemberConfig('executor', { roleProfile: 'coordinator' }, 'executor'),
    ).toThrow(/FORBIDDEN: member "@executor" cannot change its own/);
    expect(() => mesh.updateMemberConfig('spec', { model: 'nope' }, 'executor')).toThrow(
      /FORBIDDEN: member "@executor" lacks canSpawn permission/,
    );

    // Switching roleProfile without explicit permissions re-derives defaults but keeps denials.
    mesh.updateMemberConfig(
      'executor',
      { permissions: { deniedGlobs: ['**/secret/**'] } },
      'user',
    );
    store.updateMemberState('executor', 'waiting', { providerSessionId: 'sess-role' });
    const profiled = mesh.updateMemberConfig('executor', { roleProfile: 'profiler' }, 'user');
    expect(profiled).toMatchObject({
      roleProfile: 'profiler',
      providerSessionId: 'sess-role',
      permissions: {
        canSpawn: false,
        canFreezeSpec: false,
        canDeliver: false,
        canInitWorkspace: false,
        canBuildVerify: true,
        canSealBaseline: true,
        canRecordRag: true,
        workspaceWrite: false,
        isolationLevel: 'trusted',
        deniedGlobs: ['**/secret/**'],
      },
    });
  });

  it('extends auto-hop budget, clears the fuse and immediately re-wakes unread members', async () => {
    const { mesh, store, harness, events } = await createFixture({
      projectId: 'm5-extend',
      withOperator: false,
    });
    store.updateRouterLimits({ maxAutoHops: 2 });

    mesh.postMessage({
      fromAgentId: 'spec',
      channel: 'direct',
      to: ['executor'],
      body: '接力实现下一轮',
      hopCount: 2,
    });
    expect(
      store
        .listMessages({ channel: 'board', limit: 200 })
        .some((message) => message.subject === '自动唤醒跳数熔断'),
    ).toBe(true);
    expect(store.getMember('executor')?.unreadCount).toBe(1);
    expect(events.some((event) => event.kind === 'router.hop_limit_reached')).toBe(true);
    expect(harness.callsByAgent.get('executor')).toBeUndefined();

    await mesh.pauseAll('等待人工确认');
    mesh.postMessage({
      fromAgentId: 'user',
      channel: 'direct',
      to: ['spec'],
      body: '请准备恢复工作',
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(store.getRouterState().paused).toBe(true);
    expect(store.getMember('spec')?.unreadCount).toBe(1);
    expect(harness.callsByAgent.get('spec')).toBeUndefined();

    const extended = mesh.extendHops({ additionalHops: 8, reason: '用户点击继续' });
    expect(extended.routerState).toEqual({
      paused: false,
      maxConcurrentAgents: 4,
      maxAutoHops: 10,
    });
    expect([...extended.awakenedAgentIds].sort()).toEqual(['executor', 'spec']);
    expect(
      events.some(
        (event) =>
          event.kind === 'router.progress_reset' && event.reason === '用户点击继续',
      ),
    ).toBe(true);
    const recovery = store
      .listMessages({ channel: 'board', limit: 200 })
      .find((message) => message.subject === '自动唤醒已恢复');
    expect(recovery?.fromAgentId).toBe('system');
    expect(recovery?.body).toContain('用户点击继续');
    expect(recovery?.body).toContain('新增 8 跳预算');

    await mesh.waitForIdle(15_000);
    expect(harness.callsByAgent.get('executor')).toHaveLength(1);
    expect(harness.callsByAgent.get('spec')).toHaveLength(1);
    expect(harness.callsByAgent.get('executor')?.[0]?.perTurnPrompt).toContain('接力实现下一轮');
    expect(harness.callsByAgent.get('spec')?.[0]?.perTurnPrompt).toContain('请准备恢复工作');
    expect(store.getMember('executor')?.unreadCount).toBe(0);
    expect(store.getMember('spec')?.unreadCount).toBe(0);
  });

  it('injects live project status into buildMeshPerTurnPrompt from MeshStore', async () => {
    const { mesh, store, harness } = await createFixture({
      projectId: 'm5-status',
      withOperator: false,
    });

    const emptyPrompt = buildMeshPerTurnPrompt(store.listMembers(), [], store);
    expect(emptyPrompt).toContain('## 当前项目实时状态');
    expect(emptyPrompt).toContain('- 冻结规格：尚未冻结');
    expect(emptyPrompt).toContain('- 最佳候选：无');
    expect(emptyPrompt).toContain('- Top-3 榜单：暂无候选');
    expect(emptyPrompt).toContain('- 已证伪 dead_end 方向：无');
    expect(emptyPrompt).toContain('- 近期 RAG 沉淀：0 条');

    store.recordSpecVersion({
      operatorName: 'VectorAdd',
      kernelLanguage: 'ascendc',
      frozenByAgentId: 'spec',
      contractSha256: 'a'.repeat(64),
      caseCount: 2,
    });
    store.recordCandidate(
      {
        candidateId: 'cand-best',
        agentId: 'executor',
        branchId: 'mesh/m5-status/executor',
        specVersion: 1,
        kernelLanguage: 'ascendc',
        buildOk: true,
        verifyOk: true,
        antiCheatClean: true,
        medianLatencyUs: 100,
        speedupVsBase: 2.5,
        bottleneckType: 'compute_vector',
        createdAt: '2026-12-22T00:00:01.000Z',
      },
      { emitEvent: false },
    );
    for (const [index, latency] of [120, 130, 140].entries()) {
      store.recordCandidate(
        {
          candidateId: index === 2 ? 'cand-dead' : `cand-slow-${index + 1}`,
          agentId: 'executor',
          branchId: 'mesh/m5-status/executor',
          specVersion: 1,
          kernelLanguage: 'ascendc',
          buildOk: true,
          verifyOk: true,
          antiCheatClean: true,
          medianLatencyUs: latency,
          ...(index === 2
            ? {
                hypothesis: '错误方向：全量搬运',
                notes: '带宽瓶颈已证伪',
                statusTag: 'dead_end' as const,
              }
            : {}),
          createdAt: `2026-12-22T00:00:0${index + 2}.000Z`,
        },
        { emitEvent: false },
      );
    }
    store.appendEvent({
      kind: 'gate.rag_recorded',
      collection: 'refactor_experiences',
      docId: 'doc-m5-1',
      title: '双缓冲流水案例',
      reason: 'profile_speedup',
      agentId: 'executor',
    });

    const statusLines = buildMeshLiveStatusSection(store);
    const statusText = statusLines.join('\n');
    expect(statusLines[0]).toBe('## 当前项目实时状态');
    expect(statusText).toContain('- 冻结规格：v1 · VectorAdd（ascendc，2 用例）');
    expect(statusText).toContain('cand-best / @executor / 延迟 100us / 加速比 2.50x');
    expect(statusText).toContain('- Top-1：cand-best');
    expect(statusText).toContain('- Top-3：cand-slow-2');
    expect(statusText).toContain('停滞诊断：roundsWithoutGain=3/3');
    expect(statusText).toContain('recommendedAction=outer_loop_refactor');
    expect(statusText).toContain('已停滞');
    expect(statusText).toContain('- 已证伪 dead_end 方向（最多 3 条）：');
    expect(statusText).toContain('cand-dead');
    expect(statusText).toContain('错误方向：全量搬运');
    expect(statusText).toContain('- 近期 RAG 沉淀：1 条（最近：《双缓冲流水案例》）');

    const prompt = buildMeshPerTurnPrompt(store.listMembers(), [], store);
    expect(prompt).toContain('## 当前项目实时状态');
    expect(prompt).toContain('最佳候选：cand-best');
    expect(prompt).toContain('近期 RAG 沉淀：1 条');
    expect(prompt.indexOf('## 当前项目实时状态')).toBeLessThan(
      prompt.indexOf('## 最新成员花名册'),
    );

    mesh.postMessage({
      fromAgentId: 'user',
      channel: 'direct',
      to: ['executor'],
      body: '读取实时状态并调整优化方向',
    });
    await mesh.waitForIdle(15_000);
    const promptDelivered = harness.callsByAgent.get('executor')?.[0]?.perTurnPrompt ?? '';
    expect(promptDelivered).toContain('## 当前项目实时状态');
    expect(promptDelivered).toContain('最佳候选：cand-best');
    expect(promptDelivered).toContain('已证伪 dead_end 方向');
    expect(promptDelivered).toContain('读取实时状态并调整优化方向');
  });
});
