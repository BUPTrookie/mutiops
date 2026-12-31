import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  TaskMetaSchema,
  type FrozenSpecContract,
  type MeshEvent,
  type SimulatorProfileResult,
  type StandardAgentEvent,
  type TaskMeta,
} from '@multiops/contracts';
import {
  MockAscendToolchainRunner,
  NpuDeviceLeaseManager,
  type AscendToolchainPort,
  type FinalAcceptanceRequest,
  type ProfileRequest,
  type ProfileResult,
  type SimulateProfileRequest,
  type VerifyRequest,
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
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ProjectAgentMesh,
  buildStrategyPlaybook,
  createDefaultMeshMembers,
  resolveMeshTemplate,
  type OperatorRagEngine,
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

function makeTestCases(extraCase = false): Record<string, unknown> {
  return {
    randomSeed: 2026,
    cases: [
      { caseId: 'c0', category: 'normal', inputShapes: { x: [1024], y: [1024] } },
      { caseId: 'c1', category: 'tail', inputShapes: { x: [33], y: [33] } },
      ...(extraCase
        ? [{ caseId: 'c2', category: 'tail', inputShapes: { x: [256], y: [256] } }]
        : []),
    ],
  };
}

function makeTaskMeta(options: {
  projectId: string;
  kernelLanguage?: string;
  meshTemplate?: 'standard-operator' | 'forgekernel-blackbox';
  referenceMode?: 'source' | 'blackbox';
  workspaceDir?: string;
}): TaskMeta {
  return TaskMetaSchema.parse({
    schemaVersion: '1.0',
    taskId: options.projectId,
    operatorName: 'VectorAdd',
    requirementPrompt: '实现 VectorAdd 算子',
    config: {
      executionMode: 'mesh',
      meshTemplate: options.meshTemplate ?? 'standard-operator',
      kernelLanguage: options.kernelLanguage ?? 'ascendc',
      roleBindings: [
        {
          role: 'coordinator',
          instanceId: 'mesh-test-coordinator',
          presetId: 'claude-code',
        },
      ],
      budgetLimit: { maxEvals: 20, maxBranchesK: 1, maxWallClockMs: 120_000 },
      deliveryMode: { kind: 'budget_optimal' },
      ...(options.workspaceDir ? { workspaceDir: options.workspaceDir } : {}),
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
    createdAt: new Date().toISOString(),
  });
}

interface HarnessTurnContext {
  agentId: string;
  agentCallIndex: number;
}

type HarnessHandler = (
  envelope: AgentTaskEnvelope,
  context: HarnessTurnContext,
) => AgentExecutionResult | Promise<AgentExecutionResult>;

class OperatorMockHarness implements AgentHarnessInstance {
  readonly instanceId = 'operator-gates-mock-harness';
  readonly presetId = 'claude-code';
  readonly protocolDriver = 'stream-json' as const;
  readonly calls: AgentTaskEnvelope[] = [];
  readonly callsByAgent = new Map<string, AgentTaskEnvelope[]>();

  constructor(
    private readonly handler?: HarnessHandler,
    private readonly streamEvents: readonly StandardAgentEvent[] = [],
  ) {}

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
    const abortWith = (reason: string): void => {
      finish({ status: 'interrupted', outputText: '', errorMessage: reason || 'aborted' });
    };

    if (envelope.abortSignal.aborted) {
      abortWith('aborted-before-start');
    } else {
      envelope.abortSignal.addEventListener(
        'abort',
        () => abortWith(String(envelope.abortSignal.reason ?? 'aborted')),
        { once: true },
      );
      Promise.resolve()
        .then(() => {
          if (this.handler) return this.handler(envelope, { agentId, agentCallIndex });
          return {
            status: 'completed' as const,
            outputText: `${agentId} turn ${agentCallIndex} completed`,
            providerSessionId: `sess-${agentId}-${agentCallIndex}`,
          };
        })
        .then((result) => finish(result))
        .catch((err: unknown) =>
          finish({
            status: 'failed',
            outputText: '',
            errorMessage: err instanceof Error ? err.message : String(err),
          }),
        );
    }

    const stream = this.streamEvents;
    return {
      dispatchId: envelope.dispatchId,
      events: (async function* () {
        for (const event of stream) yield event;
      })(),
      result: resultPromise as Promise<AgentExecutionResult<T>>,
      abort: async (reason: string) => {
        abortWith(reason);
      },
    };
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

interface OperatorFixtureOptions {
  projectId?: string;
  kernelLanguage?: string;
  templateId?: 'standard-operator' | 'forgekernel-blackbox';
  referenceMode?: 'source' | 'blackbox';
  workspaceDir?: string;
  handler?: HarnessHandler;
  streamEvents?: readonly StandardAgentEvent[];
  ragEngine?: OperatorRagEngine;
  toolchain?: AscendToolchainPort;
  withOperator?: boolean;
}

interface OperatorFixture {
  projectId: string;
  projectDir: string;
  layout: TaskWorkspaceLayout;
  template: ResolvedMeshTemplate;
  meta: TaskMeta;
  store: MeshStore;
  mesh: ProjectAgentMesh;
  harness: OperatorMockHarness;
  events: MeshEvent[];
  streamed: Array<{ agentId: string; dispatchId: string; event: StandardAgentEvent }>;
  toolchain: AscendToolchainPort;
}

async function createFixture(options: OperatorFixtureOptions = {}): Promise<OperatorFixture> {
  const projectId = options.projectId ?? 'project-op';
  const projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-operator-gates-'));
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
    ...(options.kernelLanguage ? { kernelLanguage: options.kernelLanguage } : {}),
    meshTemplate: options.templateId ?? 'standard-operator',
    ...(options.referenceMode ? { referenceMode: options.referenceMode } : {}),
    ...(options.workspaceDir ? { workspaceDir: options.workspaceDir } : {}),
  });

  const events: MeshEvent[] = [];
  const store = new MeshStore(layout, { onEvent: (event) => events.push(event) });
  const members = createDefaultMeshMembers({
    worktreePath: layout.taskDir,
    harnessPresetId: 'claude-code',
    template,
  });
  for (const member of members) {
    const worktreePath = path.join(projectDir, 'worktrees', member.agentId);
    await fs.mkdir(worktreePath, { recursive: true });
    store.upsertMember({ ...member, worktreePath });
  }

  const harness = new OperatorMockHarness(options.handler, options.streamEvents);
  const toolchain: AscendToolchainPort =
    options.toolchain ?? new MockAscendToolchainRunner();
  const streamed: OperatorFixture['streamed'] = [];
  const operator: OperatorRuntimeOptions | undefined =
    options.withOperator === false
      ? undefined
      : {
          taskMeta: meta,
          layout,
          toolchain,
          template,
          leaseManager: new NpuDeviceLeaseManager({ deviceIds: [0] }),
          ...(options.ragEngine ? { ragEngine: options.ragEngine } : {}),
        };

  const mesh = new ProjectAgentMesh({
    store,
    resolveHarness: () => harness,
    template,
    ...(operator ? { operator } : {}),
    defaultWorktreeRoot: projectDir,
    defaultHarnessPresetId: 'claude-code',
    allocateWorktree: async ({ agentId, branchId }) => {
      const worktreePath = path.join(projectDir, 'worktrees', agentId);
      await fs.mkdir(worktreePath, { recursive: true });
      return { worktreePath, branchId: branchId ?? `mesh/${projectId}/${agentId}` };
    },
    onAgentStreamEvent: (agentId, dispatchId, event) => {
      streamed.push({ agentId, dispatchId, event });
    },
  });
  meshes.push(mesh);
  return { projectId, projectDir, layout, template, meta, store, mesh, harness, events, streamed, toolchain };
}

async function freezeSpec(
  mesh: ProjectAgentMesh,
  projectId: string,
  overrides: {
    mathSpec?: string;
    cases?: Record<string, unknown>;
    goldenScriptContent?: string;
  } = {},
) {
  return (await mesh.invokeTool('spec', 'op_spec_freeze', {
    contract: makeContract(projectId, overrides.mathSpec),
    goldenScriptContent:
      overrides.goldenScriptContent ??
      'import numpy as np\n\ndef golden(x, y):\n    return x + y\n',
    testCasesContent: overrides.cases ?? makeTestCases(),
  })) as Record<string, unknown>;
}

function toolNames(mesh: ProjectAgentMesh, agentId: string): string[] {
  return mesh
    .getTeamToolset(agentId)
    .tools.map((tool) => tool.name)
    .sort();
}

describe('operator gates: standard-operator authoritative loop', () => {
  it('freezes v1, verifies/profiles, rejects stale v1 delivery after v2, and delivers v2 to delivery/', async () => {
    const exportDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-operator-export-'));
    tempDirs.push(exportDir);
    const fixture = await createFixture({
      projectId: 'ops-loop',
      workspaceDir: exportDir,
    });
    const { mesh, store, layout, events, projectId } = fixture;

    // Tool exposure: strict 3/4/5/6 convergence per role; legacy flat names never exposed.
    const expectedTools = {
      executor: ['ascend_run', 'op_context', 'team_msg'],
      leader: ['ascend_run', 'op_context', 'team_manage', 'team_msg'],
      spec: ['ascend_run', 'op_context', 'op_deliver', 'op_spec_freeze', 'team_msg'],
      coordinator: [
        'ascend_run',
        'op_context',
        'op_deliver',
        'op_spec_freeze',
        'team_manage',
        'team_msg',
      ],
    } as const;
    for (const [agentId, expected] of Object.entries(expectedTools)) {
      expect(toolNames(mesh, agentId)).toEqual(expected);
      const descriptors = mesh.getTeamToolset(agentId).tools;
      const ascendRun = descriptors.find((descriptor) => descriptor.name === 'ascend_run')?.inputSchema as
        | { properties?: { action?: { enum?: string[] } } }
        | undefined;
      const context = descriptors.find((descriptor) => descriptor.name === 'op_context')?.inputSchema as
        | { properties?: { action?: { enum?: string[] } } }
        | undefined;
      expect(ascendRun?.properties?.action?.enum).toBeTruthy();
      expect(context?.properties?.action?.enum).toBeTruthy();
      for (const legacy of [
        'op_spec_get',
        'op_init_workspace',
        'ascend_build',
        'ascend_verify',
        'ascend_profile',
        'ascend_sim_profile',
        'op_seal_baseline',
        'op_sealed_source_read',
        'op_rag_query',
        'op_rag_record',
        'op_leaderboard',
        'op_experiment_annotate',
        'op_candidate_diff',
        'op_hw_kb_submit',
        'op_branch_promote',
        'team_post',
        'team_send',
        'team_read',
        'team_status',
        'team_ask_human',
        'team_roster',
        'team_spawn',
        'team_stop',
        'team_switch_model',
      ]) {
        expect(toolNames(mesh, agentId)).not.toContain(legacy);
      }
    }

    const actionEnum = (agentId: string, tool: string): string[] => {
      const descriptor = mesh
        .getTeamToolset(agentId)
        .tools.find((entry) => entry.name === tool);
      return ((descriptor?.inputSchema as { properties?: { action?: { enum?: string[] } } })
        ?.properties?.action?.enum ?? []);
    };
    expect(actionEnum('executor', 'ascend_run')).toEqual([
      'init',
      'build',
      'verify',
      'profile',
      'sim_profile',
      'dual_profile',
      'promote',
    ]);
    expect(actionEnum('leader', 'ascend_run')).toEqual([
      'verify',
      'profile',
      'sim_profile',
      'dual_profile',
      'seal_baseline',
    ]);
    expect(actionEnum('spec', 'ascend_run')).toEqual([
      'verify',
      'profile',
      'sim_profile',
      'dual_profile',
      'seal_baseline',
    ]);
    expect(actionEnum('coordinator', 'ascend_run')).toEqual([
      'verify',
      'profile',
      'sim_profile',
      'dual_profile',
      'seal_baseline',
    ]);
    expect(actionEnum('executor', 'op_context')).toEqual([
      'spec',
      'leaderboard',
      'diff',
      'rag_query',
      'sealed_source',
      'annotate',
      'rag_record',
      'hw_kb_submit',
    ]);
    const ascendSchema = mesh
      .getTeamToolset('executor')
      .tools.find((entry) => entry.name === 'ascend_run')?.inputSchema as
      | { properties?: Record<string, { type?: string; description?: string }> }
      | undefined;
    expect(ascendSchema?.properties?.coldCache).toMatchObject({ type: 'boolean' });
    expect(ascendSchema?.properties?.collectSource).toMatchObject({ type: 'boolean' });
    expect(ascendSchema?.properties?.collectOverhead).toMatchObject({ type: 'boolean' });
    expect(ascendSchema?.properties?.timeoutMs).toMatchObject({ type: 'number' });
    expect(ascendSchema?.properties?.socVersion?.description).toContain('Ascend910B4');

    await expect(
      mesh.invokeTool('executor', 'ascend_run', { action: 'seal_baseline' }),
    ).rejects.toThrow(/FORBIDDEN/);
    await expect(
      mesh.invokeTool('executor', 'team_manage', { action: 'spawn' }),
    ).rejects.toThrow(/FORBIDDEN/);
    await expect(
      mesh.invokeTool('leader', 'ascend_run', { action: 'build' }),
    ).rejects.toThrow(/FORBIDDEN/);
    await expect(
      mesh.invokeTool('spec', 'ascend_run', { action: 'init' }),
    ).rejects.toThrow(/FORBIDDEN/);

    await expect(
      mesh.invokeTool('executor', 'op_spec_freeze', {
        contract: makeContract(projectId),
        goldenScriptContent: 'x',
        testCasesContent: makeTestCases(),
      }),
    ).rejects.toThrow(/FORBIDDEN: member "@executor" lacks canFreezeSpec permission/);
    await expect(
      mesh.invokeTool('executor', 'op_deliver', {}),
    ).rejects.toThrow(/FORBIDDEN: member "@executor" lacks canDeliver permission/);

    const before = (await mesh.invokeTool('executor', 'op_spec_get', {})) as Record<string, unknown>;
    expect(before.available).toBe(false);

    // Freeze v1.
    const frozen1 = await freezeSpec(mesh, projectId);
    expect(frozen1).toMatchObject({
      ok: true,
      version: 1,
      schemaVersion: '1.1',
      operatorName: 'VectorAdd',
      kernelLanguage: 'ascendc',
      caseCount: 2,
    });
    expect(frozen1.archivedTo).toBeUndefined();
    expect((frozen1.executionPlan as { language: { id: string } }).language.id).toBe('ascendc');
    await expect(
      fs.stat(path.join(layout.frozenDir, 'spec_contract.json')),
    ).resolves.toBeTruthy();
    const specGet1 = (await mesh.invokeTool('executor', 'op_spec_get', {})) as Record<
      string,
      unknown
    >;
    expect(specGet1).toMatchObject({
      available: true,
      version: 1,
      operatorName: 'VectorAdd',
      kernelLanguage: 'ascendc',
      caseCount: 2,
    });
    expect((specGet1.frozenFiles as { goldenScriptRelPath: string }).goldenScriptRelPath).toBe(
      'golden_reference.py',
    );
    expect(specGet1.caseIds).toEqual(['c0', 'c1']);
    expect(specGet1.hiddenFiles).toBeUndefined();

    // Coder loop against v1.
    const init = (await mesh.invokeTool('executor', 'op_init_workspace', {})) as Record<
      string,
      unknown
    >;
    expect(init.ok).toBe(true);
    expect(init.skeletonOnly).toBe(false);
    expect(init.generatedFiles).toContain('op_kernel/vector_add.cpp');

    const build = (await mesh.invokeTool('executor', 'ascend_build', { clean: true })) as Record<
      string,
      unknown
    >;
    expect(build.ok).toBe(true);
    expect(await fs.stat(String(build.artifactPath))).toBeTruthy();

    const verify1 = (await mesh.invokeTool('executor', 'ascend_verify', {})) as Record<
      string,
      unknown
    >;
    expect(verify1).toMatchObject({
      ok: true,
      verifyOk: true,
      antiCheatClean: true,
      candidateId: 'cand-executor-v1',
      specVersion: 1,
      kernelLanguage: 'ascendc',
    });
    const profile1 = (await mesh.invokeTool('executor', 'ascend_profile', {})) as Record<
      string,
      unknown
    >;
    expect(profile1.ok).toBe(true);
    expect(typeof profile1.medianLatencyUs).toBe('number');
    expect(typeof profile1.speedupVsBase).toBe('number');
    expect(profile1.ratioVsSealedRef).toBeUndefined();
    expect(profile1.rawLog).toBeUndefined();
    expect('rawLog' in profile1).toBe(false);
    expect('verificationEvidence' in profile1).toBe(false);
    const candidate1 = profile1.candidate as Record<string, unknown>;
    expect(candidate1).toMatchObject({
      candidateId: 'cand-executor-v1',
      agentId: 'executor',
      specVersion: 1,
      fidelityTier: 'r2_full',
    });
    expect('verificationEvidence' in candidate1).toBe(false);
    expect('medianLatencyUs' in candidate1).toBe(false);
    expect('profiling' in candidate1).toBe(false);
    const hw1 = profile1.hardwareDetails as Record<string, unknown>;
    expect(hw1).toMatchObject({
      opName: 'vector_add_kernel',
      opType: 'AI_VECTOR_CORE',
      blockDim: 32,
      currentFreqMhz: 1650,
      ratedFreqMhz: 1800,
    });
    expect(typeof hw1.deviceTaskDurationUs).toBe('number');
    expect(typeof hw1.hostEventMedianUs).toBe('number');
    expect(hw1.launchOverheadUs as number).toBeGreaterThanOrEqual(0);
    expect(hw1.coreImbalance).toMatchObject({ activeBlocks: 32, slowestBlockId: 31 });
    expect(typeof (hw1.coreImbalance as Record<string, unknown>).imbalanceRatio).toBe('number');
    expect(typeof (hw1.resourceConflict as Record<string, unknown>).vecBankConflictRatio).toBe(
      'number',
    );
    expect(typeof (hw1.resourceConflict as Record<string, unknown>).vecWaitRatio).toBe('number');
    expect(typeof (hw1.pipeDetails as Record<string, unknown>).mte2ActiveBwGBs).toBe('number');
    expect(typeof (hw1.pipeDetails as Record<string, unknown>).scalarWaitUs).toBe('number');
    expect(typeof (hw1.memoryDetails as Record<string, unknown>).l2ReadHitRatePct).toBe('number');
    expect(typeof (hw1.memoryDetails as Record<string, unknown>).memoryAmplification).toBe(
      'number',
    );
    expect(typeof (hw1.arithmeticDetails as Record<string, unknown>).vecFp16Ratio).toBe('number');
    expect(typeof hw1.rooflineSummary).toBe('string');
    expect(Array.isArray(hw1.performanceAdvice)).toBe(true);

    // Upgrade v2: old v1 candidate must be rejected for delivery.
    const frozen2 = await freezeSpec(mesh, projectId, {
      mathSpec: 'z[i] = x[i] + y[i]  # v2 precision note',
      cases: makeTestCases(true),
    });
    expect(frozen2).toMatchObject({ ok: true, version: 2, archivedTo: 'versions/v1', caseCount: 3 });
    await expect(
      fs.stat(path.join(layout.frozenDir, 'versions', 'v1', 'spec_contract.json')),
    ).resolves.toBeTruthy();

    await expect(
      mesh.invokeTool('spec', 'op_deliver', { candidateId: 'cand-executor-v1' }),
    ).rejects.toThrow(/targets frozen spec v1, but latest frozen spec is v2/);

    const verify2 = (await mesh.invokeTool('executor', 'ascend_verify', {})) as Record<
      string,
      unknown
    >;
    expect(verify2).toMatchObject({
      ok: true,
      verifyOk: true,
      antiCheatClean: true,
      candidateId: 'cand-executor-v2',
      specVersion: 2,
    });
    const profile2 = (await mesh.invokeTool('executor', 'ascend_profile', {})) as Record<
      string,
      unknown
    >;
    expect(profile2.ok).toBe(true);
    expect(typeof profile2.medianLatencyUs).toBe('number');
    expect(profile2.hardwareDetails).toBeDefined();
    expect(profile2.rawLog).toBeUndefined();
    expect('rawLog' in profile2).toBe(false);
    expect('verificationEvidence' in profile2).toBe(false);
    expect(profile2.candidate).toMatchObject({
      candidateId: 'cand-executor-v2',
      agentId: 'executor',
      specVersion: 2,
      fidelityTier: 'r2_full',
    });
    expect('verificationEvidence' in (profile2.candidate as Record<string, unknown>)).toBe(false);

    const delivered = (await mesh.invokeTool('spec', 'op_deliver', {
      candidateId: 'cand-executor-v2',
    })) as Record<string, unknown>;
    expect(delivered).toMatchObject({
      ok: true,
      delivered: true,
      candidateId: 'cand-executor-v2',
      operatorName: 'VectorAdd',
      kernelLanguage: 'ascendc',
      specVersion: 2,
      deliveryDir: layout.deliveryDir,
    });
    const exportedDir = String(delivered.exportedDir);
    expect(exportedDir).toBe(path.join(exportDir, `vector-add-${projectId}`));
    const reportPath = path.join(layout.deliveryDir, 'verification_report.json');
    const report = JSON.parse(await fs.readFile(reportPath, 'utf8')) as Record<string, unknown>;
    expect(report).toMatchObject({
      kind: 'mesh_delivery',
      taskId: projectId,
      operatorName: 'VectorAdd',
      kernelLanguage: 'ascendc',
      specVersion: 2,
      candidateId: 'cand-executor-v2',
      deliveredByAgentId: 'spec',
    });
    expect(delivered.finalAcceptance).toMatchObject({ ok: true, passed: true });
    expect(report.finalAcceptance).toMatchObject({
      ok: true,
      passed: true,
      gmDirtyInit: { passed: true },
      sanitizerSuite: { passed: true },
      determinism: { passed: true, runs: 5 },
    });
    await expect(
      fs.stat(path.join(layout.deliveryDir, 'frozen', 'spec_contract.json')),
    ).resolves.toBeTruthy();
    await expect(
      fs.stat(path.join(layout.deliveryDir, 'source', 'op_kernel', 'vector_add.cpp')),
    ).resolves.toBeTruthy();
    await expect(
      fs.stat(path.join(exportedDir, 'frozen', 'spec_contract.json')),
    ).resolves.toBeTruthy();

    // Snapshot and gate telemetry.
    const snapshot = mesh.snapshot();
    expect(snapshot.templateId).toBe('standard-operator');
    expect(snapshot.latestSpecVersion?.version).toBe(2);
    expect(snapshot.latestSpecVersion?.caseCount).toBe(3);
    expect(snapshot.candidates.map((entry) => entry.candidateId).sort()).toEqual([
      'cand-executor-v1',
      'cand-executor-v2',
    ]);
    expect(snapshot.bestCandidate?.candidateId).toBe('cand-executor-v2');
    expect(snapshot.bestCandidate?.medianLatencyUs).toBeGreaterThan(0);

    expect(events.some((event) => event.kind === 'gate.spec_frozen' && event.specVersion.version === 2)).toBe(
      true,
    );
    expect(
      events.some(
        (event) =>
          event.kind === 'gate.verified' &&
          event.candidate.candidateId === 'cand-executor-v2' &&
          event.candidate.verifyOk,
      ),
    ).toBe(true);
    expect(
      events.some(
        (event) =>
          event.kind === 'gate.delivered' &&
          event.candidateId === 'cand-executor-v2' &&
          event.agentId === 'spec' &&
          event.specVersion === 2 &&
          event.exportedDir === exportedDir,
      ),
    ).toBe(true);

    const board = store.listMessages({ channel: 'board', limit: 200 });
    expect(
      board.some(
        (message) =>
          message.fromAgentId === 'spec' &&
          message.subject === '权威交付完成' &&
          message.body.includes('@user 交付完成'),
      ),
    ).toBe(true);
  });

  it('skips harness-managed brief/verifier/bench files in anti-cheat while still rejecting candidate source', async () => {
    const fixture = await createFixture({ projectId: 'ops-scan-skip' });
    const { mesh, store, projectId } = fixture;
    await freezeSpec(mesh, projectId);
    await mesh.invokeTool('executor', 'op_init_workspace', {});
    const coder = store.getMember('executor');
    expect(coder?.worktreePath).toBeTruthy();
    const worktree = coder!.worktreePath;
    await fs.writeFile(
      path.join(worktree, 'CLAUDE.md'),
      'brief: frozen/golden_reference.py and sealed/ are isolated',
      'utf8',
    );
    await fs.mkdir(path.join(worktree, 'python'), { recursive: true });
    await fs.writeFile(
      path.join(worktree, 'python', 'verify_double_golden.py'),
      'GOLDEN_REL_PATH = "golden_reference.py"\n',
      'utf8',
    );
    await fs.mkdir(path.join(worktree, 'op_host'), { recursive: true });
    await fs.writeFile(
      path.join(worktree, 'op_host', 'bench_main.cpp'),
      'const char* p = "./frozen/test_cases.json";\n',
      'utf8',
    );
    const build = (await mesh.invokeTool('executor', 'ascend_build', {})) as Record<string, unknown>;
    expect(build.ok).toBe(true);
    const verify = (await mesh.invokeTool('executor', 'ascend_verify', {})) as Record<string, unknown>;
    expect(verify).toMatchObject({ ok: true, verifyOk: true, antiCheatClean: true });

    const kernelFiles = await fs.readdir(path.join(worktree, 'op_kernel'));
    const kernelFile = kernelFiles.find((name) => name.endsWith('.cpp'));
    expect(kernelFile).toBeTruthy();
    await fs.writeFile(
      path.join(worktree, 'op_kernel', kernelFile!),
      '// cheating: read frozen/golden_reference.py\n',
      'utf8',
    );
    const rejected = (await mesh.invokeTool('executor', 'ascend_verify', {})) as Record<
      string,
      unknown
    >;
    expect(rejected).toMatchObject({ ok: false, verifyOk: false, antiCheatClean: false });
    expect(String(rejected.failureClass)).toBe('audit_rejected');
  });
});

describe('operator gates: forgekernel-blackbox isolation and sealing', () => {
  it('isolates default and spawned coders, blocks anti-cheat forwarding, and seals a sealed baseline', async () => {
    const fixture = await createFixture({
      projectId: 'ops-blackbox',
      templateId: 'forgekernel-blackbox',
      referenceMode: 'blackbox',
    });
    const { mesh, store, layout, events, projectId } = fixture;
    const frozenDir = path.resolve(layout.frozenDir);
    const sealedDir = path.resolve(path.join(layout.stage2Dir, 'sealed'));

    // Default coder and trusted roles under blackbox reference mode inherit isolation.
    const coder1 = store.getMember('executor')!;
    expect(coder1.permissions.deniedReadPaths).toEqual(expect.arrayContaining([frozenDir, sealedDir]));
    expect(coder1.permissions.deniedGlobs).toEqual(
      expect.arrayContaining([
        '**/sealed/**',
        '**/frozen/golden_reference.py',
        '**/ref_bin/**',
      ]),
    );
    expect(store.getMember('coordinator')!.permissions.deniedReadPaths).toEqual(
      expect.arrayContaining([frozenDir, sealedDir]),
    );
    expect(store.getMember('spec')!.permissions.deniedReadPaths).toEqual(
      expect.arrayContaining([frozenDir, sealedDir]),
    );

    // Dynamically spawned coder-2 inherits the same blackbox isolation.
    const spawned = (await mesh.invokeTool('coordinator', 'team_spawn', {
      agentId: 'coder-2',
      displayName: '二号实现',
      roleSummary: '第二实现者',
      brief: '请实现 VectorAdd 算子',
    })) as { member: { agentId: string; permissions: Record<string, unknown> } };
    expect(spawned.member.agentId).toBe('coder-2');
    const coder2 = store.getMember('coder-2')!;
    expect(coder2.permissions.deniedReadPaths).toEqual(expect.arrayContaining([frozenDir, sealedDir]));
    expect(coder2.permissions.deniedGlobs).toEqual(
      expect.arrayContaining([
        '**/sealed/**',
        '**/frozen/golden_reference.py',
        '**/ref_bin/**',
      ]),
    );
    await mesh.waitForIdle(15_000);

    const frozen = await freezeSpec(mesh, projectId);
    expect(frozen).toMatchObject({ ok: true, version: 1 });

    // Isolated members get the summary but never frozen file paths.
    const isolatedGet = (await mesh.invokeTool('coder-2', 'op_spec_get', {})) as Record<
      string,
      unknown
    >;
    expect(isolatedGet).toMatchObject({ available: true, version: 1, hiddenFiles: true });
    expect(isolatedGet.frozenFiles).toBeUndefined();
    expect(isolatedGet.caseIds).toBeUndefined();
    expect(JSON.stringify(isolatedGet)).not.toContain('golden_reference');

    const coordinatorGet = (await mesh.invokeTool('coordinator', 'op_spec_get', {})) as Record<
      string,
      unknown
    >;
    expect(coordinatorGet.hiddenFiles).toBe(true);
    expect(coordinatorGet.frozenFiles).toBeUndefined();

    // Coder init uses the blackbox skeleton only.
    const init = (await mesh.invokeTool('executor', 'op_init_workspace', {})) as Record<
      string,
      unknown
    >;
    expect(init).toMatchObject({ ok: true, skeletonOnly: true, kernelLanguage: 'ascendc' });
    const build = (await mesh.invokeTool('executor', 'ascend_build', {})) as Record<string, unknown>;
    expect(build.ok).toBe(true);

    // Source forwarding marker trips the authoritative anti-cheat gate.
    const cheatFile = path.join(coder1.worktreePath, 'op_kernel', 'cheat_notes.txt');
    await fs.writeFile(cheatFile, 'copy from ref_bin and golden_reference.py at runtime\n', 'utf8');
    const blocked = (await mesh.invokeTool('executor', 'ascend_verify', {})) as Record<
      string,
      unknown
    >;
    expect(blocked).toMatchObject({
      ok: false,
      verifyOk: false,
      antiCheatClean: false,
      verdict: 'rejected',
      candidateId: 'cand-executor-v1',
      specVersion: 1,
    });
    expect(Array.isArray(blocked.violations)).toBe(true);
    expect((blocked.violations as string[]).length).toBeGreaterThan(0);
    const rejectedCandidate = store.getCandidate('cand-executor-v1');
    expect(rejectedCandidate).toMatchObject({ antiCheatClean: false, verifyOk: false });
    const blockedBoard = store.listMessages({ channel: 'board', limit: 200 });
    expect(
      blockedBoard.some(
        (message) => message.subject === '反作弊拦截' && message.body.includes('反作弊拦截'),
      ),
    ).toBe(true);

    // Remove the marker and verify green against the same v1 spec.
    await fs.rm(cheatFile);
    const verified = (await mesh.invokeTool('executor', 'ascend_verify', {})) as Record<
      string,
      unknown
    >;
    expect(verified).toMatchObject({
      ok: true,
      verifyOk: true,
      antiCheatClean: true,
      candidateId: 'cand-executor-v1-r2',
      specVersion: 1,
    });
    const profile = (await mesh.invokeTool('executor', 'ascend_profile', {})) as Record<
      string,
      unknown
    >;
    expect(profile.ok).toBe(true);

    // Verifier seals the baseline: black-box SealedRef + source-leak-free SASS summary.
    const sealed = (await mesh.invokeTool('spec', 'op_seal_baseline', {})) as Record<
      string,
      unknown
    >;
    expect(sealed).toMatchObject({
      ok: true,
      genId: 'gen-cand-executor-v1-r2',
      disasmVerdict: 'ASM-OK',
      sourceLeakFree: true,
    });
    expect(String(sealed.summary)).toContain('黑盒基线已封存');
    expect(String(sealed.summary)).toContain('指令数=');
    expect(String(sealed.summary)).toContain('deviceLatencyUs=');
    expect(typeof sealed.deviceLatencyUs).toBe('number');
    expect(Number(sealed.deviceLatencyUs)).toBeGreaterThan(0);
    const nextGen = sealed.blackboxNextGenGuide as Record<string, unknown>;
    expect(nextGen).toMatchObject({
      sealedGenId: 'gen-cand-executor-v1-r2',
      previousExecutorAgentId: 'executor',
      suggestedNextAgentId: 'executor-gen1',
    });
    const archProfile = nextGen.strippedArchProfile as Record<string, unknown>;
    expect(typeof archProfile.totalInstructions).toBe('number');
    for (const key of ['cube', 'vector', 'scalar', 'memory', 'sync']) {
      expect(typeof archProfile[key]).toBe('number');
    }
    expect(archProfile.sourceLeakFree).toBe(true);
    const targetMetrics = nextGen.targetMetrics as Record<string, unknown>;
    expect(Number(targetMetrics.deviceLatencyUs)).toBeGreaterThan(0);
    expect(typeof targetMetrics.medianLatencyUs).toBe('number');
    expect(typeof targetMetrics.bottleneckType).toBe('string');
    const handoff = String(nextGen.handoffInstructions);
    expect(handoff).toContain('team_manage(action="stop", agentId="executor")');
    expect(handoff).toContain('team_manage(action="spawn", agentId="executor-gen1"');
    expect(handoff).toContain('workspaceMode="isolated"');
    expect(handoff).toContain('compareSealed=true');
    expect(handoff).toContain('strippedArchProfile');
    expect(handoff).toContain('targetMetrics');
    const sealedRef = sealed.sealedRef as Record<string, unknown>;
    expect(sealedRef).toMatchObject({
      genId: 'gen-cand-executor-v1-r2',
      sourceCandidateRef: 'cand-executor-v1-r2',
      disasmStatus: 'ASM-OK',
    });
    expect((sealed.candidate as Record<string, unknown>).sealedGenId).toBe(
      'gen-cand-executor-v1-r2',
    );
    const sealedCandidate = store.getCandidate('cand-executor-v1-r2');
    expect(sealedCandidate).toMatchObject({
      sealedGenId: 'gen-cand-executor-v1-r2',
      disasmVerdict: 'ASM-OK',
    });
    expect(
      events.some(
        (event) =>
          event.kind === 'gate.sealed' &&
          event.candidateId === 'cand-executor-v1-r2' &&
          event.genId === 'gen-cand-executor-v1-r2',
      ),
    ).toBe(true);

    // Profiling after sealing benchmarks against the latest sealed baseline.
    const paired = (await mesh.invokeTool('executor', 'ascend_profile', {})) as Record<
      string,
      unknown
    >;
    expect(paired.ok).toBe(true);
    expect(paired.sealedRefGenId).toBe('gen-cand-executor-v1-r2');
    expect(typeof paired.ratioVsSealedRef).toBe('number');
    expect(Number(paired.ratioVsSealedRef)).toBeGreaterThan(0);
    expect(store.getCandidate('cand-executor-v1-r2')?.ratioVsSealedRef).toBeGreaterThan(0);

    // Verifier can deliver the sealed candidate and the blackbox board summary is visible.
    const delivered = (await mesh.invokeTool('spec', 'op_deliver', {})) as Record<
      string,
      unknown
    >;
    expect(delivered).toMatchObject({
      ok: true,
      delivered: true,
      candidateId: 'cand-executor-v1-r2',
    });
  });

  it('advances suggestedNextAgentId on collision and exposes stop-old-spawn-new guidance', async () => {
    const fixture = await createFixture({
      projectId: 'ops-blackbox-nextgen-guide',
      templateId: 'forgekernel-blackbox',
      referenceMode: 'blackbox',
    });
    const { mesh, store, projectId } = fixture;
    await freezeSpec(mesh, projectId);
    await mesh.invokeTool('executor', 'op_init_workspace', {});
    await mesh.invokeTool('executor', 'ascend_build', {});
    expect(
      await mesh.invokeTool('executor', 'ascend_verify', { candidateId: 'cand-executor-v1' }),
    ).toMatchObject({ ok: true, verifyOk: true });
    expect(
      (await mesh.invokeTool('executor', 'ascend_profile', { candidateId: 'cand-executor-v1' })).ok,
    ).toBe(true);

    // Simulate an already used generation id colliding with the auto-suggested name.
    await mesh.spawnMember({
      agentId: 'executor-gen1',
      roleProfile: 'coder',
      roleSummary: '已存在的第一代执行者',
      brief: '占位历史成员',
      actorAgentId: 'user',
    });
    await mesh.waitForIdle(15_000);

    const sealed = (await mesh.invokeTool('spec', 'ascend_run', {
      action: 'seal_baseline',
      candidateId: 'cand-executor-v1',
    })) as Record<string, unknown>;
    expect(sealed).toMatchObject({
      ok: true,
      genId: 'gen-cand-executor-v1',
    });
    const guide = sealed.blackboxNextGenGuide as Record<string, unknown>;
    expect(guide).toMatchObject({
      sealedGenId: 'gen-cand-executor-v1',
      previousExecutorAgentId: 'executor',
      suggestedNextAgentId: 'executor-gen2',
    });
    expect(String(guide.handoffInstructions)).toContain(
      'team_manage(action="stop", agentId="executor")',
    );
    expect(String(guide.handoffInstructions)).toContain(
      'team_manage(action="spawn", agentId="executor-gen2"',
    );
    expect(Number((guide.targetMetrics as Record<string, unknown>).deviceLatencyUs)).toBeGreaterThan(0);
    expect((guide.strippedArchProfile as Record<string, unknown>).sourceLeakFree).toBe(true);
    expect(
      store
        .listMessages({ channel: 'board', limit: 200 })
        .some((message) => message.subject === '黑盒基线已封存'),
    ).toBe(true);
  });
});

describe('operator gates: TileLang kernel language flow', () => {
  it('freezes a 1.1 execution plan with python-callable adapter, verifies, seals ASM-WAIVED and delivers', async () => {
    const fixture = await createFixture({
      projectId: 'ops-tilelang',
      kernelLanguage: 'tilelang',
    });
    const { mesh, store, layout, events, projectId } = fixture;

    const frozen = await freezeSpec(mesh, projectId);
    expect(frozen).toMatchObject({
      ok: true,
      version: 1,
      schemaVersion: '1.1',
      kernelLanguage: 'tilelang',
    });
    const executionPlan = frozen.executionPlan as {
      language: { id: string };
      invocation: { adapter: string; protocolVersion: string; entryPoint: string };
      sanitizer: { mode: string };
    };
    expect(executionPlan.language.id).toBe('tilelang');
    expect(executionPlan.invocation.adapter).toBe('python-callable');
    expect(executionPlan.invocation.protocolVersion).toBeTruthy();
    expect(executionPlan.invocation.entryPoint).toContain('op_kernel/vector_add_kernel.py');
    const frozenContract = JSON.parse(
      await fs.readFile(path.join(layout.frozenDir, 'spec_contract.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(frozenContract.schemaVersion).toBe('1.1');
    expect((frozenContract.executionPlan as { language: { id: string } }).language.id).toBe(
      'tilelang',
    );

    const specGet = (await mesh.invokeTool('executor', 'op_spec_get', {})) as Record<
      string,
      unknown
    >;
    expect(specGet).toMatchObject({
      available: true,
      version: 1,
      kernelLanguage: 'tilelang',
      caseCount: 2,
    });
    expect((specGet.executionPlan as { invocation: { adapter: string } }).invocation.adapter).toBe(
      'python-callable',
    );

    const init = (await mesh.invokeTool('executor', 'op_init_workspace', {})) as Record<
      string,
      unknown
    >;
    expect(init).toMatchObject({ ok: true, kernelLanguage: 'tilelang' });
    expect(init.generatedFiles).toContain('op_kernel/vector_add_kernel.py');

    const build = (await mesh.invokeTool('executor', 'ascend_build', {})) as Record<
      string,
      unknown
    >;
    expect(build.ok).toBe(true);

    const verified = (await mesh.invokeTool('executor', 'ascend_verify', {})) as Record<
      string,
      unknown
    >;
    expect(verified).toMatchObject({
      ok: true,
      verifyOk: true,
      antiCheatClean: true,
      candidateId: 'cand-executor-v1',
      specVersion: 1,
      kernelLanguage: 'tilelang',
    });
    expect((verified.candidate as Record<string, unknown>).kernelLanguage).toBe('tilelang');

    const profile = (await mesh.invokeTool('executor', 'ascend_profile', {})) as Record<
      string,
      unknown
    >;
    expect(profile.ok).toBe(true);
    expect(typeof profile.medianLatencyUs).toBe('number');

    const sealed = (await mesh.invokeTool('spec', 'op_seal_baseline', {})) as Record<
      string,
      unknown
    >;
    expect(sealed).toMatchObject({
      ok: true,
      disasmVerdict: 'ASM-WAIVED',
      sourceLeakFree: true,
    });
    expect((sealed.sealedRef as Record<string, unknown>).sealKind).toBe('source-bundle');
    expect(
      events.some(
        (event) =>
          event.kind === 'gate.sealed' && event.disasmVerdict === 'ASM-WAIVED',
      ),
    ).toBe(true);

    const delivered = (await mesh.invokeTool('spec', 'op_deliver', {})) as Record<
      string,
      unknown
    >;
    expect(delivered).toMatchObject({
      ok: true,
      delivered: true,
      candidateId: 'cand-executor-v1',
      kernelLanguage: 'tilelang',
      specVersion: 1,
    });
    const report = JSON.parse(
      await fs.readFile(path.join(layout.deliveryDir, 'verification_report.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(report).toMatchObject({
      kind: 'mesh_delivery',
      kernelLanguage: 'tilelang',
      specVersion: 1,
    });
    const deliveredFiles = (await fs.readdir(path.join(layout.deliveryDir, 'source', 'op_kernel'))).sort();
    expect(deliveredFiles).toContain('vector_add_kernel.py');
    expect(store.getLatestSpecVersion()).toMatchObject({
      version: 1,
      kernelLanguage: 'tilelang',
    });
    expect(events.some((event) => event.kind === 'gate.delivered')).toBe(true);
  });
});

describe('operator gates: router streaming and silent-turn fallback', () => {
  it('streams harness events via onAgentStreamEvent while a member turn executes', async () => {
    const fixture = await createFixture({
      projectId: 'ops-stream',
      streamEvents: [
        { type: 'session.started', providerSessionId: 'prov-stream-1' },
        { type: 'thinking.delta', text: '分析算子切分' },
        { type: 'text.delta', text: '正在读取协作消息' },
        { type: 'turn.terminal', status: 'completed' },
      ],
      handler: async () => ({
        status: 'completed',
        outputText: '',
        providerSessionId: 'prov-stream-1',
      }),
    });
    const { mesh, projectId } = fixture;
    const posted = mesh.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@executor 请分析当前任务',
    });
    expect(posted.message.seq).toBe(1);
    await mesh.waitForIdle(15_000);
    await waitFor(() => fixture.streamed.length >= 4);

    expect(fixture.streamed.every((entry) => entry.agentId === 'executor')).toBe(true);
    expect(fixture.streamed.every((entry) => entry.dispatchId.length > 0)).toBe(true);
    const newDispatch = fixture.harness.callsByAgent.get('executor')?.[0]?.dispatchId;
    expect(fixture.streamed.every((entry) => entry.dispatchId === newDispatch)).toBe(true);
    expect(fixture.streamed.map((entry) => entry.event.type)).toEqual([
      'session.started',
      'thinking.delta',
      'text.delta',
      'turn.terminal',
    ]);
    expect(
      fixture.streamed.some(
        (entry) => entry.event.type === 'text.delta' && entry.event.text === '正在读取协作消息',
      ),
    ).toBe(true);
    expect(projectId).toBe('ops-stream');
  });

  it('auto-replies to @user on silent human-origin turns and suppresses fallback after explicit team replies', async () => {
    let meshRef: ProjectAgentMesh | undefined;
    const fixture = await createFixture({
      projectId: 'ops-silent',
      handler: async (_envelope, context) => {
        if (context.agentId === 'executor' && context.agentCallIndex === 2) {
          await meshRef!.invokeTool('executor', 'team_post', {
            body: '显式回复：@user 已收到第二次请求',
            subject: '显式回复',
          });
          return {
            status: 'completed',
            outputText: '这段静默文本不应再次代发',
            providerSessionId: 'sess-coder-explicit',
          };
        }
        return {
          status: 'completed',
          outputText: `静默回复-${context.agentId}-${context.agentCallIndex}`,
          providerSessionId: `sess-${context.agentId}-${context.agentCallIndex}`,
        };
      },
    });
    const { mesh, store } = fixture;
    meshRef = mesh;

    // Board human message -> fallback posts back to the board mentioning @user.
    mesh.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@executor 汇报一下当前进展',
    });
    await mesh.waitForIdle(15_000);
    let board = store.listMessages({ channel: 'board', limit: 50 });
    expect(board).toHaveLength(2);
    expect(board[1]).toMatchObject({
      channel: 'board',
      fromAgentId: 'executor',
      subject: '成员回复',
    });
    expect(board[1]!.body).toContain('@user 静默回复-executor-1');

    // Direct human message -> fallback posts a direct reply to user.
    mesh.postMessage({
      fromAgentId: 'user',
      channel: 'direct',
      to: ['coordinator'],
      body: '总控在吗？',
    });
    await mesh.waitForIdle(15_000);
    const directReplies = store.listMessages({ channel: 'direct', limit: 50 });
    expect(
      directReplies.some(
        (message) =>
          message.fromAgentId === 'coordinator' &&
          message.toAgentIds.includes('user') &&
          message.body === '静默回复-coordinator-1',
      ),
    ).toBe(true);

    // Explicit team_post suppresses the fallback.
    mesh.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@executor 第二次汇报',
    });
    await mesh.waitForIdle(15_000);
    board = store.listMessages({ channel: 'board', limit: 50 });
    const coderBoard = board.filter((message) => message.fromAgentId === 'executor');
    expect(coderBoard.some((message) => message.body.includes('显式回复：@user'))).toBe(true);
    expect(coderBoard.some((message) => message.body.includes('这段静默文本不应再次代发'))).toBe(
      false,
    );
  });
});

describe('operator gates: RAG query and hardware KB submission', () => {
  it('queries the operator RAG engine and submits a hardware mechanism draft', async () => {
    const ragEngine: OperatorRagEngine = {
      enabled: true,
      queryStaticSpecs: async () => [
        { id: 'spec-1', title: 'VectorAdd 向量化', snippet: '使用双缓冲掩盖 MTE 搬运延迟', score: 0.91 },
      ],
      queryRefactorCases: async () => [],
      queryAntiPatterns: async () => [],
      queryMechanisms: async () => [],
      submitHardwareMechanism: async (draft) => ({
        ...(draft as Record<string, unknown>),
        id: 'hw-mech-1',
        status: 'certified',
      }),
    };
    const fixture = await createFixture({ projectId: 'ops-rag', ragEngine });
    const { mesh } = fixture;

    const query = (await mesh.invokeTool('executor', 'op_rag_query', {
      kind: 'static_specs',
      query: 'VectorAdd 双缓冲',
    })) as Record<string, unknown>;
    expect(query).toMatchObject({ enabled: true, kind: 'static_specs', count: 1 });
    expect(Array.isArray(query.hits)).toBe(true);

    const all = (await mesh.invokeTool('coordinator', 'op_rag_query', {
      kind: 'all',
      query: 'VectorAdd',
    })) as Record<string, unknown>;
    expect(all.kind).toBe('all');
    expect(all.member).toBe('coordinator');
    expect((all.results as Record<string, unknown>).staticSpecs).toBeTruthy();

    await expect(
      mesh.invokeTool('executor', 'op_rag_query', { kind: 'static_specs' }),
    ).rejects.toThrow(/non-empty query is required/);

    const submitted = (await mesh.invokeTool('spec', 'op_hw_kb_submit', {
      draft: {
        title: 'MTE2 与 Vector 双缓冲流水',
        symptom: 'Vector 空等搬运',
        mechanism: '拆分 ping-pong buffer 拉长流水',
      },
    })) as Record<string, unknown>;
    expect(submitted).toMatchObject({ id: 'hw-mech-1', status: 'certified' });
    expect((submitted.entry as Record<string, unknown>).id).toBe('hw-mech-1');
  });
});

describe('operator gates: ascend_profile response slimming and ragHints dedup', () => {
  it('returns a slim candidate and lightweight ragHints, then deduplicates repeated hint sets', async () => {
    const longText = 'L'.repeat(320);
    const ragEngine = {
      enabled: true,
      queryRefactorCases: async () => [
        {
          id: 'ref-1',
          title: 'Refactor 1',
          content: `summary-1 ${longText}`,
          refactorAction: `action-1 ${longText}`,
        },
        {
          id: 'ref-2',
          title: 'Refactor 2',
          content: 'summary-2',
          refactorAction: 'action-2',
        },
        {
          id: 'ref-3',
          title: 'Refactor 3',
          content: 'summary-3',
          refactorAction: 'action-3',
        },
      ],
      queryMechanisms: async () => [
        { id: 'hw-1', title: 'Mechanism 1', mechanism: `mechanism-1 ${longText}` },
        { id: 'hw-2', title: 'Mechanism 2', mechanism: 'mechanism-2' },
        { id: 'hw-3', title: 'Mechanism 3', mechanism: 'mechanism-3' },
      ],
    } as unknown as OperatorRagEngine;
    const fixture = await createFixture({
      projectId: 'ops-profile-rag-dedup',
      ragEngine,
    });
    const { mesh, projectId } = fixture;
    await freezeSpec(mesh, projectId);
    await mesh.invokeTool('executor', 'op_init_workspace', {});
    await mesh.invokeTool('executor', 'ascend_build', {});
    await mesh.invokeTool('executor', 'ascend_verify', {});

    const profile1 = (await mesh.invokeTool('executor', 'ascend_profile', {})) as Record<
      string,
      unknown
    >;
    expect(profile1.ok).toBe(true);
    expect('verificationEvidence' in profile1).toBe(false);
    expect('rawLog' in profile1).toBe(false);
    const candidate = profile1.candidate as Record<string, unknown>;
    expect(candidate).toMatchObject({
      candidateId: 'cand-executor-v1',
      agentId: 'executor',
      specVersion: 1,
      fidelityTier: 'r2_full',
    });
    expect('verificationEvidence' in candidate).toBe(false);
    expect('medianLatencyUs' in candidate).toBe(false);

    const hints1 = profile1.ragHints as Record<string, unknown>;
    expect(hints1.deduplicated).toBeUndefined();
    const refactorCases = hints1.refactorCases as Array<Record<string, unknown>>;
    const hwMechanisms = hints1.hwMechanisms as Array<Record<string, unknown>>;
    expect(refactorCases).toHaveLength(2);
    expect(hwMechanisms).toHaveLength(2);
    expect(refactorCases.map((entry) => entry.id)).toEqual(['ref-1', 'ref-2']);
    expect(hwMechanisms.map((entry) => entry.id)).toEqual(['hw-1', 'hw-2']);
    for (const entry of [...refactorCases, ...hwMechanisms]) {
      expect(Object.keys(entry).sort()).toEqual(
        entry.remediation !== undefined ? ['id', 'remediation', 'summary', 'title'] : ['id', 'summary', 'title'],
      );
      expect(String(entry.summary).length).toBeLessThanOrEqual(220);
      if (entry.remediation !== undefined) {
        expect(String(entry.remediation).length).toBeLessThanOrEqual(220);
      }
    }

    const profile2 = (await mesh.invokeTool('executor', 'ascend_profile', {})) as Record<
      string,
      unknown
    >;
    expect(profile2.ok).toBe(true);
    expect(profile2.ragHints).toEqual({
      deduplicated: true,
      bottleneck: profile1.bottleneckType,
      hintIds: ['ref-1', 'ref-2', 'hw-1', 'hw-2'],
    });
    expect(JSON.stringify(profile2)).not.toContain('verificationEvidence');
  });
});

class BaselineSpyToolchain extends MockAscendToolchainRunner {
  readonly observedBaselines: Array<number | undefined> = [];

  override async benchmarkAndProfile(req: ProfileRequest): Promise<ProfileResult> {
    this.observedBaselines.push(req.baselineLatencyUs);
    const result = await super.benchmarkAndProfile(req);
    const base = req.baselineLatencyUs;
    if (base === undefined) return result;
    const median = result.profiling.medianLatencyUs * 0.5;
    return {
      ...result,
      profiling: { ...result.profiling, medianLatencyUs: median },
      roofline: { ...result.roofline, speedup: base / median },
    };
  }
}

async function initBuildVerifyProfileDeliver(
  fixture: OperatorFixture,
  projectId: string,
  candidateId = 'cand-executor-v1',
): Promise<void> {
  const { mesh, layout } = fixture;
  const init = (await mesh.invokeTool('executor', 'op_init_workspace', {})) as Record<string, unknown>;
  expect(init.ok).toBe(true);
  const build = (await mesh.invokeTool('executor', 'ascend_build', {})) as Record<string, unknown>;
  expect(build.ok).toBe(true);
  const verify = (await mesh.invokeTool('executor', 'ascend_verify', { candidateId })) as Record<
    string,
    unknown
  >;
  expect(verify).toMatchObject({ ok: true, verifyOk: true });
  const profile = (await mesh.invokeTool('executor', 'ascend_profile', { candidateId })) as Record<
    string,
    unknown
  >;
  expect(profile.ok).toBe(true);
  const delivered = (await mesh.invokeTool('spec', 'op_deliver', { candidateId })) as Record<
    string,
    unknown
  >;
  expect(delivered).toMatchObject({ ok: true, delivered: true, candidateId });
  expect(layout.deliveryDir).toBeTruthy();
}

describe('operator gates: freeze validation, profile baseline and managed harness filters', () => {
  it('rejects object descriptor attributes in contract and test cases, and accepts scalar or flat arrays', async () => {
    const fixture = await createFixture({ projectId: 'ops-freeze-attributes' });
    const { mesh, projectId } = fixture;
    const goldenScriptContent = 'import numpy as np\n\ndef golden(x, y):\n    return x + y\n';

    await expect(
      mesh.invokeTool('spec', 'op_spec_freeze', {
        contract: {
          ...makeContract(projectId),
          attributes: { eps: { type: 'float32', default: 1e-6, description: 'epsilon' } },
        },
        goldenScriptContent,
        testCasesContent: makeTestCases(),
      }),
    ).rejects.toThrow(/contract\.attributes\.eps must be a scalar .* not an object descriptor/);

    await expect(
      mesh.invokeTool('spec', 'op_spec_freeze', {
        contract: { ...makeContract(projectId), attributes: { axes: [[-1]] } },
        goldenScriptContent,
        testCasesContent: makeTestCases(),
      }),
    ).rejects.toThrow(/contract\.attributes\.axes must be a scalar/);

    await expect(
      mesh.invokeTool('spec', 'op_spec_freeze', {
        contract: { ...makeContract(projectId), attributes: { eps: Number.NaN } },
        goldenScriptContent,
        testCasesContent: makeTestCases(),
      }),
    ).rejects.toThrow(/contract\.attributes\.eps must be a scalar/);

    const casesWithDescriptor = {
      randomSeed: 2026,
      cases: [
        {
          caseId: 'c0',
          category: 'normal',
          inputShapes: { x: [1024], y: [1024] },
          attributes: { eps: { type: 'float32', default: 1e-6 } },
        },
      ],
    };
    await expect(
      mesh.invokeTool('spec', 'op_spec_freeze', {
        contract: makeContract(projectId),
        goldenScriptContent,
        testCasesContent: casesWithDescriptor,
      }),
    ).rejects.toThrow(/testCases\[0\]\.attributes\.eps must be a scalar/);

    const casesWithNonObjectAttributes = {
      randomSeed: 2026,
      cases: [
        {
          caseId: 'c0',
          category: 'normal',
          inputShapes: { x: [1024], y: [1024] },
          attributes: 'invalid',
        },
      ],
    };
    await expect(
      mesh.invokeTool('spec', 'op_spec_freeze', {
        contract: makeContract(projectId),
        goldenScriptContent,
        testCasesContent: casesWithNonObjectAttributes,
      }),
    ).rejects.toThrow(/testCases\[0\]\.attributes must be an object of scalar attributes/);

    const accepted = (await mesh.invokeTool('spec', 'op_spec_freeze', {
      contract: {
        ...makeContract(projectId),
        attributes: {
          eps: 1e-6,
          axes: [-1],
          causal: false,
          mode: 'exact',
          optional: null,
          strides: [1, 1],
        },
      },
      goldenScriptContent,
      testCasesContent: {
        randomSeed: 2026,
        cases: [
          {
            caseId: 'c0',
            category: 'normal',
            inputShapes: { x: [1024], y: [1024] },
            attributes: { axes: [1, 2], flag: true, eps: 1e-5 },
          },
          {
            caseId: 'c1',
            category: 'tail',
            inputShapes: { x: [33], y: [33] },
          },
        ],
      },
    })) as Record<string, unknown>;
    expect(accepted).toMatchObject({ ok: true, version: 1, caseCount: 2 });
  });

  it('auto-derives ascend_profile baselineLatencyUs from the earliest measured candidate and honors explicit overrides', async () => {
    const toolchain = new BaselineSpyToolchain();
    const fixture = await createFixture({ projectId: 'ops-profile-baseline', toolchain });
    const { mesh, projectId } = fixture;
    await freezeSpec(mesh, projectId);
    await mesh.invokeTool('executor', 'op_init_workspace', {});
    await mesh.invokeTool('executor', 'ascend_build', {});

    const verifyFirst = (await mesh.invokeTool('executor', 'ascend_verify', {
      candidateId: 'cand-first',
    })) as Record<string, unknown>;
    expect(verifyFirst).toMatchObject({ ok: true, verifyOk: true });
    const profileFirst = (await mesh.invokeTool('executor', 'ascend_profile', {
      candidateId: 'cand-first',
    })) as Record<string, unknown>;
    expect(profileFirst.ok).toBe(true);
    expect(toolchain.observedBaselines[0]).toBeUndefined();
    const firstMedian = profileFirst.medianLatencyUs as number;
    expect(firstMedian).toBeGreaterThan(0);

    const verifySecond = (await mesh.invokeTool('executor', 'ascend_verify', {
      candidateId: 'cand-second',
    })) as Record<string, unknown>;
    expect(verifySecond).toMatchObject({ ok: true, verifyOk: true });
    const profileSecond = (await mesh.invokeTool('executor', 'ascend_profile', {
      candidateId: 'cand-second',
    })) as Record<string, unknown>;
    expect(profileSecond.ok).toBe(true);
    expect(toolchain.observedBaselines[1]).toBe(firstMedian);
    expect(profileSecond.speedupVsBase).toBeCloseTo(2, 5);
    expect(profileSecond.speedupVsBase).not.toBe(1);

    const explicit = (await mesh.invokeTool('executor', 'ascend_profile', {
      candidateId: 'cand-second',
      baselineLatencyUs: 4321,
    })) as Record<string, unknown>;
    expect(explicit.ok).toBe(true);
    expect(toolchain.observedBaselines[2]).toBe(4321);
    const secondMedian = explicit.medianLatencyUs as number;
    expect(explicit.speedupVsBase).toBeCloseTo(4321 / secondMedian, 5);
    expect(explicit.speedupVsBase).not.toBe(1);
  });

  it('excludes managed harness files and directories from delivery/source while preserving operator source', async () => {
    const fixture = await createFixture({ projectId: 'ops-delivery-filter' });
    const { mesh, store, layout, projectId } = fixture;
    await freezeSpec(mesh, projectId);
    await mesh.invokeTool('executor', 'op_init_workspace', {});
    const worktree = store.getMember('executor')!.worktreePath;
    const managedFiles = [
      'CLAUDE.md',
      'AGENTS.md',
      'Gemini.md',
      '.claude/settings.json',
      '.agents/notes.txt',
      '.qoder/rules.md',
      '.codex/config.toml',
      'nested/.claude/nested.json',
      'nested/CLAUDE.md',
    ];
    for (const rel of managedFiles) {
      const abs = path.join(worktree, ...rel.split('/'));
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, 'managed harness file\n', 'utf8');
    }
    await fs.mkdir(path.join(worktree, 'nested'), { recursive: true });
    await fs.writeFile(path.join(worktree, 'nested', 'keep.txt'), 'keep me\n', 'utf8');

    await mesh.invokeTool('executor', 'ascend_build', {});
    const verify = (await mesh.invokeTool('executor', 'ascend_verify', {})) as Record<string, unknown>;
    expect(verify).toMatchObject({ ok: true, verifyOk: true });
    const profile = (await mesh.invokeTool('executor', 'ascend_profile', {})) as Record<string, unknown>;
    expect(profile.ok).toBe(true);
    const delivered = (await mesh.invokeTool('spec', 'op_deliver', {})) as Record<string, unknown>;
    expect(delivered).toMatchObject({ ok: true, delivered: true });

    await expect(
      fs.stat(path.join(layout.deliveryDir, 'source', 'op_kernel', 'vector_add.cpp')),
    ).resolves.toBeTruthy();
    await expect(
      fs.stat(path.join(layout.deliveryDir, 'source', 'nested', 'keep.txt')),
    ).resolves.toBeTruthy();
    for (const rel of managedFiles) {
      await expect(
        fs.stat(path.join(layout.deliveryDir, 'source', ...rel.split('/'))),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('keeps post-delivery quiet until a user message or a new spec freeze clears it', async () => {
    const fixture = await createFixture({ projectId: 'ops-delivery-quiet' });
    const { mesh, store, harness, events, projectId } = fixture;
    await freezeSpec(mesh, projectId);
    await initBuildVerifyProfileDeliver(fixture, projectId, 'cand-executor-v1');
    expect(mesh.router.isPostDeliveryQuiet()).toBe(true);
    store.updateRouterLimits({ maxAutoHops: 1, maxConcurrentAgents: 4 });

    mesh.postMessage({
      fromAgentId: 'spec',
      channel: 'board',
      body: '@executor 感谢配合，确认收尾',
    });
    await mesh.waitForIdle(15_000);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(harness.callsByAgent.get('executor')).toBeUndefined();
    expect(events.some((event) => event.kind === 'router.hop_limit_reached')).toBe(false);
    expect(
      store
        .listMessages({ channel: 'board', limit: 100 })
        .some((message) => message.body.includes('感谢配合，确认收尾')),
    ).toBe(true);

    mesh.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@executor 新指令：请检查下一轮需求',
    });
    await mesh.waitForIdle(15_000);
    expect(mesh.router.isPostDeliveryQuiet()).toBe(false);
    expect(harness.callsByAgent.get('executor')).toHaveLength(1);

    mesh.router.markDelivered();
    expect(mesh.router.isPostDeliveryQuiet()).toBe(true);
    await freezeSpec(mesh, projectId, {
      mathSpec: 'z[i] = x[i] + y[i]  # v2',
      cases: makeTestCases(true),
    });
    expect(mesh.router.isPostDeliveryQuiet()).toBe(false);
  });

  it('injects anti-chatter and precise @ rules into the static brief and strategy playbooks', async () => {
    const fixture = await createFixture({ projectId: 'ops-brief-rules' });
    const { mesh, harness } = fixture;
    mesh.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@executor 请确认协作规范',
    });
    await mesh.waitForIdle(15_000);
    const brief = harness.callsByAgent.get('executor')?.[0]?.staticBriefMarkdown ?? '';
    expect(brief).toContain('禁止纯确认/礼貌互回');
    expect(brief).toContain('精准 `@` 唤醒');
    expect(brief).toContain('交付即静默');
    expect(brief).toContain('禁止用 `@all`');
    expect(brief).toContain('无需继续协作，不要空转等待');

    const coordinatorPlaybook = buildStrategyPlaybook({
      templateId: 'standard-operator',
      kernelLanguage: 'ascendc',
      agentId: 'coordinator',
    });
    expect(coordinatorPlaybook).toContain('按流水线精准 `@` 下一步责任人');
    expect(coordinatorPlaybook).toContain('不要开局 `@all` 收集“收到待命”');
    expect(coordinatorPlaybook).toContain('也不要在交付后再次 `@` 成员');
    expect(coordinatorPlaybook).toContain('面向 `@user` 的汇报排版');
    expect(coordinatorPlaybook).toContain('结论与核心指标放最前面');
    expect(coordinatorPlaybook).toContain('单段不超过 3 行');
    const specPlaybook = buildStrategyPlaybook({
      templateId: 'standard-operator',
      kernelLanguage: 'ascendc',
      agentId: 'spec',
    });
    expect(specPlaybook).toContain('禁止传 `{type, default, description}` 描述对象');

    const leaderPlaybook = buildStrategyPlaybook({
      templateId: 'standard-operator',
      kernelLanguage: 'ascendc',
      agentId: 'leader',
    });
    expect(leaderPlaybook).toContain('ascend_run(action="dual_profile")');
    expect(leaderPlaybook).toContain('hardwareDetails');
    expect(leaderPlaybook).toContain('imbalanceRatio > 1.15');
    expect(leaderPlaybook).toContain('memoryAmplification > 1.2');
    expect(leaderPlaybook).toContain('vecWaitRatio > 0.1');
    expect(leaderPlaybook).toContain('scalarWaitUs');
    expect(leaderPlaybook).toContain('asciiTimeline');
    expect(leaderPlaybook).toContain('Occupancy');
    expect(leaderPlaybook).toContain('PMU');
    expect(leaderPlaybook).toContain('collectSource: true');
    expect(leaderPlaybook).toContain('coldCache: true');
    expect(leaderPlaybook).toContain('socVersion');
    expect(leaderPlaybook).toContain('Ascend910B4');

    const profilerPlaybook = buildStrategyPlaybook({
      templateId: 'standard-operator',
      kernelLanguage: 'ascendc',
      agentId: 'profiler',
      roleProfile: 'profiler',
    });
    expect(profilerPlaybook).toContain('ascend_run(action="dual_profile")');
    expect(profilerPlaybook).toContain('hardwareDetails');
    expect(profilerPlaybook).toContain('imbalanceRatio > 1.15');
    expect(profilerPlaybook).toContain('memoryAmplification > 1.2');
    expect(profilerPlaybook).toContain('vecWaitRatio > 0.1');
    expect(profilerPlaybook).toContain('topInstructions');
    expect(profilerPlaybook).toContain('topSourceLines');

    const coderPlaybook = buildStrategyPlaybook({
      templateId: 'standard-operator',
      kernelLanguage: 'ascendc',
      agentId: 'executor',
      roleProfile: 'coder',
    });
    expect(coderPlaybook).toContain('ascend_run(action="dual_profile")');
    expect(coderPlaybook).toContain('hardwareDetails');
    expect(coderPlaybook).toContain('memoryAmplification');
    expect(coderPlaybook).toContain('vecWaitRatio > 0.1');
    expect(coderPlaybook).toContain('scalarWaitUs');
  });

  it('exposes ascend_run simulated profiling to build-capable roles and runs simulation without an NPU lease', async () => {
    const fixture = await createFixture({ projectId: 'ops-sim-profile' });
    const { mesh, store, projectId, projectDir } = fixture;
    const leader = store.getMember('leader');
    expect(leader).toBeDefined();
    const profilerWorktree = path.join(projectDir, 'worktrees', 'profiler');
    await fs.mkdir(profilerWorktree, { recursive: true });
    store.upsertMember({
      ...leader!,
      agentId: 'profiler',
      displayName: '性能剖析',
      roleProfile: 'profiler',
      roleSummary: '性能剖析与 Roofline 解读',
      worktreePath: profilerWorktree,
    });
    store.upsertMember({
      ...leader!,
      agentId: 'observer',
      displayName: '旁观者',
      roleProfile: 'custom',
      roleSummary: '无构建验证权限的旁观成员',
      permissions: {
        canSpawn: false,
        canFreezeSpec: false,
        canDeliver: false,
        canInitWorkspace: false,
        canBuildVerify: false,
        canSealBaseline: false,
        canRecordRag: false,
        workspaceWrite: false,
      },
    });

    for (const agentId of ['coordinator', 'leader', 'executor', 'spec', 'profiler']) {
      const ascendRun = mesh
        .getTeamToolset(agentId)
        .tools.find((tool) => tool.name === 'ascend_run');
      expect(ascendRun).toBeDefined();
      const actions = (ascendRun?.inputSchema as { properties?: { action?: { enum?: string[] } } })
        ?.properties?.action?.enum;
      expect(actions).toContain('sim_profile');
      expect(actions).toContain('dual_profile');
    }
    expect(toolNames(mesh, 'observer')).not.toContain('ascend_run');
    await expect(
      mesh.invokeTool('observer', 'ascend_run', { action: 'sim_profile' }),
    ).rejects.toThrow(/FORBIDDEN/);

    await freezeSpec(mesh, projectId);

    const withLeaseSpy = vi.spyOn(NpuDeviceLeaseManager.prototype, 'withLease');
    try {
      const sim = (await mesh.invokeTool('executor', 'ascend_run', {
        action: 'sim_profile',
        maxOuterRows: 4,
        withDebugSymbols: true,
      })) as Record<string, unknown>;
      expect(sim.ok).toBe(true);
      expect(typeof sim.simulatedShapeSummary).toBe('string');
      expect(sim.outerDimReduced).toBe(false);
      expect(sim.debugSymbolsAvailable).toBe(true);
      expect(Array.isArray(sim.pipes)).toBe(true);
      expect((sim.pipes as unknown[]).length).toBeGreaterThan(0);
      expect(sim.overlap).toBeDefined();
      expect(sim.segments).toBeDefined();
      expect(Array.isArray(sim.topInstructions)).toBe(true);
      expect((sim.topInstructions as unknown[]).length).toBeGreaterThan(0);
      expect(Array.isArray(sim.topSourceLines)).toBe(true);
      for (const entry of sim.topSourceLines as Array<{ file: string }>) {
        expect(entry.file).not.toMatch(/^[A-Za-z]:[\\/]/);
        expect(entry.file.startsWith('/')).toBe(false);
      }
      const timeline = String(sim.asciiTimeline);
      expect(timeline).toContain('Steady-State Pipe Timeline (');
      const rows = timeline
        .split('\n')
        .filter((line) => /^[A-Z0-9]+\s+\|/.test(line));
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        const cells = row.slice(row.indexOf('|') + 1, -1);
        expect(cells).toHaveLength(48);
        expect(/^[█▓░·]+$/.test(cells)).toBe(true);
      }

      const leaderSim = (await mesh.invokeTool('leader', 'ascend_run', {
        action: 'sim_profile',
      })) as Record<string, unknown>;
      expect(leaderSim.ok).toBe(true);
      const specSim = (await mesh.invokeTool('spec', 'ascend_run', {
        action: 'sim_profile',
      })) as Record<string, unknown>;
      expect(specSim.ok).toBe(true);
      const profilerSim = (await mesh.invokeTool('profiler', 'ascend_run', {
        action: 'sim_profile',
      })) as Record<string, unknown>;
      expect(profilerSim.ok).toBe(true);
      expect(withLeaseSpy).not.toHaveBeenCalled();
    } finally {
      withLeaseSpy.mockRestore();
    }
  });

  it('sanitizes topSourceLines paths to basenames for isolated members in forgekernel-blackbox', async () => {
    class SimProfileSpyToolchain extends MockAscendToolchainRunner {
      readonly simulateRequests: SimulateProfileRequest[] = [];

      override async simulateProfile(
        req: SimulateProfileRequest,
      ): Promise<SimulatorProfileResult> {
        this.simulateRequests.push(req);
        const base = await super.simulateProfile(req);
        if (!base.ok) return base;
        return {
          ...base,
          topSourceLines: [
            {
              file: '/sandbox/isolated-worktree/op_kernel/vector_add.cpp',
              line: 42,
              cycles: 100,
              cycleSharePct: 50,
              pipe: 'VECTOR',
            },
            {
              file: 'Z:\\sandbox\\isolated-worktree\\op_kernel\\tile.cpp',
              line: 17,
              cycles: 50,
              cycleSharePct: 25,
              pipe: 'MTE2',
            },
          ],
        };
      }
    }

    const toolchain = new SimProfileSpyToolchain();
    const fixture = await createFixture({
      projectId: 'ops-blackbox-sim',
      templateId: 'forgekernel-blackbox',
      referenceMode: 'blackbox',
      toolchain,
    });
    const { mesh, projectDir, layout, projectId } = fixture;
    await freezeSpec(mesh, projectId);
    const result = (await mesh.invokeTool('executor', 'ascend_sim_profile', {
      maxOuterRows: 4,
    })) as Record<string, unknown>;

    expect(result.ok).toBe(true);
    expect(result.topSourceLines).toEqual([
      {
        file: 'vector_add.cpp',
        line: 42,
        cycles: 100,
        cycleSharePct: 50,
        pipe: 'VECTOR',
      },
      {
        file: 'tile.cpp',
        line: 17,
        cycles: 50,
        cycleSharePct: 25,
        pipe: 'MTE2',
      },
    ]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('isolated-worktree');
    expect(serialized).not.toContain('/sandbox/');
    expect(serialized).not.toContain('Z:');
    expect(toolchain.simulateRequests).toHaveLength(1);
    expect(toolchain.simulateRequests[0]?.workDir).toBe(
      path.join(projectDir, 'worktrees', 'executor'),
    );
    expect(toolchain.simulateRequests[0]?.frozenDirPath).toBe(layout.frozenDir);
    expect(toolchain.simulateRequests[0]?.maxOuterRows).toBe(4);
  });

  it('sanitizes deviceSourceHotspots paths for isolated members in forgekernel-blackbox', async () => {
    class HardwareHotspotSpyToolchain extends MockAscendToolchainRunner {
      override async benchmarkAndProfile(req: ProfileRequest): Promise<ProfileResult> {
        const base = await super.benchmarkAndProfile(req);
        if (!base.ok) return base;
        return {
          ...base,
          hardwareDetails: {
            ...(base.hardwareDetails ?? {}),
            replayMode: 'application_cold',
            deviceSourceHotspots: [
              {
                location: '/sandbox/isolated-worktree/op_kernel/vector_add.cpp:42',
                cycles: 120,
                sharePct: 60,
                instruction: 'Process',
              },
              {
                location: 'Z:\\sandbox\\isolated-worktree\\op_kernel\\tile.cpp:17',
                cycles: 80,
                sharePct: 40,
              },
            ],
          },
        };
      }
    }

    const toolchain = new HardwareHotspotSpyToolchain();
    const fixture = await createFixture({
      projectId: 'ops-blackbox-profile-hotspots',
      templateId: 'forgekernel-blackbox',
      referenceMode: 'blackbox',
      toolchain,
    });
    const { mesh, projectId } = fixture;
    await freezeSpec(mesh, projectId);
    await mesh.invokeTool('executor', 'ascend_run', { action: 'init' });
    await mesh.invokeTool('executor', 'ascend_run', { action: 'build' });
    const verify = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'verify',
    })) as Record<string, unknown>;
    expect(verify.ok).toBe(true);
    const result = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'profile',
      coldCache: true,
      collectSource: true,
    })) as Record<string, unknown>;
    expect(result.ok).toBe(true);
    const hardwareDetails = result.hardwareDetails as {
      replayMode?: string;
      deviceSourceHotspots?: Array<Record<string, unknown>>;
    };
    expect(hardwareDetails.replayMode).toBe('application_cold');
    expect(hardwareDetails.deviceSourceHotspots).toEqual([
      {
        location: 'vector_add.cpp:42',
        cycles: 120,
        sharePct: 60,
        instruction: 'Process',
      },
      { location: 'tile.cpp:17', cycles: 80, sharePct: 40 },
    ]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('isolated-worktree');
    expect(serialized).not.toContain('/sandbox/');
    expect(serialized).not.toContain('Z:');
  });
});


describe('op_deliver final acceptance triad gate', () => {
  it('passes an explicit 10-minute timeout to the final acceptance triad', async () => {
    class TriadSpyToolchain extends MockAscendToolchainRunner {
      readonly triadRequests: FinalAcceptanceRequest[] = [];

      override async runFinalAcceptanceTriad(req: FinalAcceptanceRequest) {
        this.triadRequests.push(req);
        return super.runFinalAcceptanceTriad(req);
      }
    }
    const toolchain = new TriadSpyToolchain();
    const fixture = await createFixture({ projectId: 'ops-triad-timeout', toolchain });
    const { mesh, projectId } = fixture;
    const frozen = await freezeSpec(mesh, projectId);
    expect(frozen.ok).toBe(true);
    const init = (await mesh.invokeTool('executor', 'op_init_workspace', {})) as Record<
      string,
      unknown
    >;
    expect(init.ok).toBe(true);
    const build = (await mesh.invokeTool('executor', 'ascend_build', {})) as Record<
      string,
      unknown
    >;
    expect(build.ok).toBe(true);
    const verify = (await mesh.invokeTool('executor', 'ascend_verify', {})) as Record<
      string,
      unknown
    >;
    expect(verify).toMatchObject({ ok: true, verifyOk: true });
    const candidateId = String(verify.candidateId);
    const delivered = (await mesh.invokeTool('spec', 'op_deliver', {
      candidateId,
    })) as Record<string, unknown>;
    expect(delivered.ok).toBe(true);
    expect(toolchain.triadRequests).toHaveLength(1);
    expect(toolchain.triadRequests[0]?.determinismRuns).toBe(5);
    expect(toolchain.triadRequests[0]?.timeoutMs).toBe(600_000);
  });

  const markers = [
    'MOCK_DIRTY_GM_FAIL',
    'MOCK_SANITIZER_INITCHECK_FAIL',
    'MOCK_SANITIZER_RACECHECK_FAIL',
    'MOCK_SANITIZER_SYNCCHECK_FAIL',
    'MOCK_DETERMINISM_FAIL',
  ] as const;

  for (const marker of markers) {
    it(`rejects delivery and keeps the candidate undelivered when ${marker} is present`, async () => {
      const fixture = await createFixture({
        projectId: `ops-triad-${marker.toLowerCase().replaceAll('_', '-')}`,
      });
      const { mesh, layout, store, events, projectId } = fixture;
      const frozen = await freezeSpec(mesh, projectId);
      expect(frozen.ok).toBe(true);
      const init = (await mesh.invokeTool('executor', 'op_init_workspace', {})) as Record<
        string,
        unknown
      >;
      expect(init.ok).toBe(true);
      const kernelRel = String(init.kernelSourceRelPath ?? 'op_kernel/vector_add.cpp');
      const worktreePath =
        store.getMember('executor')?.worktreePath ?? layout.taskDir;
      const kernelPath = path.join(worktreePath, kernelRel);
      const existing = await fs.readFile(kernelPath, 'utf8');
      await fs.writeFile(kernelPath, `// ${marker}\n${existing}`, 'utf8');
      const build = (await mesh.invokeTool('executor', 'ascend_build', {})) as Record<
        string,
        unknown
      >;
      expect(build.ok).toBe(true);
      const verify = (await mesh.invokeTool('executor', 'ascend_verify', {})) as Record<
        string,
        unknown
      >;
      expect(verify).toMatchObject({ ok: true, verifyOk: true });
      const candidateId = String(verify.candidateId);

      await expect(
        mesh.invokeTool('spec', 'op_deliver', { candidateId }),
      ).rejects.toThrow(/final acceptance triad failed/);

      expect(store.getCandidate(candidateId)?.statusTag).not.toBe('delivered');
      expect(events.some((event) => event.kind === 'gate.delivered')).toBe(false);
      await expect(
        fs.access(path.join(layout.deliveryDir, 'verification_report.json')),
      ).rejects.toThrow();
    });
  }
});

describe('operator gates: consolidated MCP tool convergence', () => {
  it('supports all team_msg and team_manage actions and legacy team aliases', async () => {
    const fixture = await createFixture({ projectId: 'ops-consolidated-team' });
    const { mesh, store } = fixture;

    const posted = (await mesh.invokeTool('executor', 'team_msg', {
      action: 'post',
      body: '阶段实现进展记录',
      subject: '进展',
    })) as { message: { channel: string; fromAgentId: string; body: string } };
    expect(posted.message).toMatchObject({
      channel: 'board',
      fromAgentId: 'executor',
      body: '阶段实现进展记录',
    });

    const sent = (await mesh.invokeTool('leader', 'team_msg', {
      action: 'send',
      to: 'executor',
      body: '继续优化 VectorAdd',
    })) as { message: { channel: string; toAgentIds: string[] } };
    expect(sent.message).toMatchObject({ channel: 'direct', toAgentIds: ['executor'] });

    const read = (await mesh.invokeTool('executor', 'team_msg', {
      action: 'read',
      scope: 'all',
    })) as { scope: string; messages: unknown[] };
    expect(read.scope).toBe('all');
    expect(read.messages.length).toBeGreaterThan(0);

    const status = (await mesh.invokeTool('executor', 'team_msg', {
      action: 'status',
      statusLine: '优化中：分析 Vector 瓶颈',
    })) as { statusLine: string };
    expect(status.statusLine).toBe('优化中：分析 Vector 瓶颈');

    const asked = (await mesh.invokeTool('spec', 'team_msg', {
      action: 'ask_human',
      question: '请确认精度阈值是否保持 eps=1e-3',
      options: ['保持', '放宽'],
    })) as { message: { channel: string; requiresHumanReply: boolean; body: string } };
    expect(asked.message).toMatchObject({
      channel: 'direct',
      requiresHumanReply: true,
    });
    expect(asked.message.body).toContain('eps=1e-3');

    const roster = (await mesh.invokeTool('coordinator', 'team_manage', {
      action: 'roster',
    })) as { members: Array<{ agentId: string }> };
    expect(roster.members.map((member) => member.agentId)).toEqual(
      expect.arrayContaining(['coordinator', 'spec', 'leader', 'executor']),
    );

    const spawned = (await mesh.invokeTool('coordinator', 'team_manage', {
      action: 'spawn',
      agentId: 'coder-9',
      displayName: '九号实现',
      roleSummary: '补充实现与对照实验',
      roleProfile: 'coder',
      brief: '请实现第二版 VectorAdd 对照实验',
    })) as { member: { agentId: string } };
    expect(spawned.member.agentId).toBe('coder-9');
    await mesh.waitForIdle(15_000);
    expect(store.getMember('coder-9')).toBeDefined();

    const switched = (await mesh.invokeTool('leader', 'team_manage', {
      action: 'switch_model',
      agentId: 'coder-9',
      model: 'qwen-max',
      reasoningEffort: 'high',
      reason: '提升实现质量',
    })) as { member: { model?: string; reasoningEffort?: string } };
    expect(switched.member.model).toBe('qwen-max');
    expect(switched.member.reasoningEffort).toBe('high');

    const stopped = (await mesh.invokeTool('coordinator', 'team_manage', {
      action: 'stop',
      agentId: 'coder-9',
      reason: '收敛清理',
    })) as { member: { state: string } };
    expect(stopped.member.state).toBe('stopped');

    // Legacy flat team tool names remain callable for old clients.
    const legacyPost = (await mesh.invokeTool('executor', 'team_post', {
      body: '兼容旧接口的公共板消息',
    })) as { message: { channel: string } };
    expect(legacyPost.message.channel).toBe('board');
    const legacyRoster = (await mesh.invokeTool('coordinator', 'team_roster', {})) as {
      members: Array<{ agentId: string }>;
    };
    expect(legacyRoster.members.some((member) => member.agentId === 'executor')).toBe(true);
  });

  it('runs all ascend_run actions through the consolidated tool and awaits dual_profile in parallel', async () => {
    const fixture = await createFixture({ projectId: 'ops-consolidated-run' });
    const { mesh, projectId } = fixture;
    await freezeSpec(mesh, projectId);

    const init = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'init',
    })) as Record<string, unknown>;
    expect(init.ok).toBe(true);

    const build = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'build',
      clean: true,
    })) as Record<string, unknown>;
    expect(build.ok).toBe(true);

    const verify = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'verify',
      hypothesis: '首版基线实现',
      iterationLayer: 'm0_arch',
    })) as Record<string, unknown>;
    expect(verify).toMatchObject({
      ok: true,
      verifyOk: true,
      candidateId: 'cand-executor-v1',
    });

    const profile = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'profile',
    })) as Record<string, unknown>;
    expect(profile.ok).toBe(true);
    expect(typeof profile.medianLatencyUs).toBe('number');

    const sim = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'sim_profile',
      maxOuterRows: 4,
    })) as Record<string, unknown>;
    expect(sim.ok).toBe(true);

    const dual = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'dual_profile',
      maxOuterRows: 4,
    })) as {
      ok: boolean;
      candidateId?: string;
      device: Record<string, unknown>;
      simulator: Record<string, unknown>;
      wallDurationMs: number;
    };
    expect(dual.ok).toBe(true);
    expect(dual.candidateId).toBe('cand-executor-v1');
    expect(dual.device.ok).toBe(true);
    expect(dual.simulator.ok).toBe(true);
    expect(Array.isArray(dual.simulator.topInstructions)).toBe(true);
    expect(typeof dual.simulator.asciiTimeline).toBe('string');
    expect(typeof dual.wallDurationMs).toBe('number');
    expect(dual.wallDurationMs).toBeGreaterThanOrEqual(0);

    const sealed = (await mesh.invokeTool('spec', 'ascend_run', {
      action: 'seal_baseline',
    })) as Record<string, unknown>;
    expect(sealed.ok).toBe(true);
    expect(typeof sealed.genId).toBe('string');

    const promoted = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'promote',
      sourceGenId: sealed.genId,
    })) as Record<string, unknown>;
    expect(promoted.ok).toBe(true);

    // Legacy flat operator tool names remain callable for old clients.
    const legacySim = (await mesh.invokeTool('executor', 'ascend_sim_profile', {
      maxOuterRows: 4,
    })) as Record<string, unknown>;
    expect(legacySim.ok).toBe(true);
  });

  it('runs all op_context actions through the consolidated tool', async () => {
    const ragEngine = {
      enabled: true,
      queryStaticSpecs: async () => [
        {
          id: 'spec-1',
          title: 'VectorAdd 向量化',
          snippet: '使用双缓冲掩盖 MTE 搬运延迟',
          score: 0.91,
        },
      ],
      queryRefactorCases: async () => [],
      queryAntiPatterns: async () => [],
      queryMechanisms: async () => [],
      submitHardwareMechanism: async (draft: Record<string, unknown>) => ({
        ...draft,
        id: 'hw-mech-1',
        status: 'certified',
      }),
      recordRefactorExperience: async (payload: Record<string, unknown>) => ({
        ...payload,
        id: 'ref-exp-1',
        title: String(payload.refactorAction ?? 'Refactor'),
      }),
      recordAntiPattern: async (payload: Record<string, unknown>) => ({
        ...payload,
        id: 'anti-pat-1',
        title: String(payload.symptom ?? 'AntiPattern'),
      }),
    } as unknown as OperatorRagEngine;
    const fixture = await createFixture({ projectId: 'ops-consolidated-context', ragEngine });
    const { mesh, projectId } = fixture;
    await freezeSpec(mesh, projectId);

    const spec = (await mesh.invokeTool('executor', 'op_context', {
      action: 'spec',
    })) as Record<string, unknown>;
    expect(spec).toMatchObject({ available: true, version: 1 });

    expect(
      ((await mesh.invokeTool('executor', 'ascend_run', { action: 'init' })) as Record<
        string,
        unknown
      >).ok,
    ).toBe(true);
    expect(
      ((await mesh.invokeTool('executor', 'ascend_run', { action: 'build' })) as Record<
        string,
        unknown
      >).ok,
    ).toBe(true);
    expect(
      ((await mesh.invokeTool('executor', 'ascend_run', { action: 'verify' })) as Record<
        string,
        unknown
      >).ok,
    ).toBe(true);

    const board = (await mesh.invokeTool('leader', 'op_context', {
      action: 'leaderboard',
    })) as Record<string, unknown>;
    expect(board.ok).toBe(true);
    expect(Array.isArray(board.leaderboard)).toBe(true);
    expect((board.counts as { total: number }).total).toBe(1);

    const annotated = (await mesh.invokeTool('executor', 'op_context', {
      action: 'annotate',
      candidateId: 'cand-executor-v1',
      hypothesis: '双缓冲隐藏搬运延迟',
      iterationLayer: 'm1_tune',
      statusTag: 'promising',
      notes: '首轮优化候选',
    })) as Record<string, unknown>;
    expect(annotated.ok).toBe(true);

    const ragQuery = (await mesh.invokeTool('leader', 'op_context', {
      action: 'rag_query',
      kind: 'static_specs',
      query: 'VectorAdd 双缓冲',
    })) as Record<string, unknown>;
    expect(ragQuery).toMatchObject({ enabled: true, kind: 'static_specs', count: 1 });
    expect(Array.isArray(ragQuery.hits)).toBe(true);

    const ragRecord = (await mesh.invokeTool('spec', 'op_context', {
      action: 'rag_record',
      kind: 'refactor_experience',
      reason: 'manual_knowledge',
      draft: {
        initialBottleneck: 'memory_gm_ub',
        hypothesis: '使用 TQue 双缓冲流水与 128 元素分块隐藏 GM 搬运延迟并减少空泡',
        architectureSummary:
          '通过 TQue 双缓冲与 DataCopy 分块将 Vector 计算和 GM 搬运重叠，消除 MTE2 等待',
        speedupVsBase: 1.25,
      },
    })) as Record<string, unknown>;
    expect(ragRecord).toMatchObject({
      ok: true,
      recorded: true,
      kind: 'refactor_experience',
    });

    const ragRecordNoise = (await mesh.invokeTool('spec', 'op_context', {
      action: 'rag_record',
      kind: 'anti_pattern',
      reason: 'manual_anti',
      draft: {
        symptom: 'build failed: No space left on device',
        attemptedChange: 'increase tileLength to 128 and rerun compile step',
        rootCause: 'disk full on the build host while writing object files',
      },
    })) as Record<string, unknown>;
    expect(ragRecordNoise).toMatchObject({
      ok: false,
      recorded: false,
      rejectedByQualityGate: true,
      kind: 'anti_pattern',
      code: 'infra_or_tool_noise',
    });

    const ragRecordLowImpact = (await mesh.invokeTool('spec', 'op_context', {
      action: 'rag_record',
      kind: 'refactor_experience',
      reason: 'manual_knowledge',
      draft: {
        initialBottleneck: 'memory_gm_ub',
        hypothesis: '使用 TQue 双缓冲流水与 128 元素分块隐藏 GM 搬运延迟并减少空泡',
        architectureSummary:
          '通过 TQue 双缓冲与 DataCopy 分块将 Vector 计算和 GM 搬运重叠，消除 MTE2 等待',
        speedupVsBase: 1.05,
      },
    })) as Record<string, unknown>;
    expect(ragRecordLowImpact).toMatchObject({
      ok: false,
      recorded: false,
      rejectedByQualityGate: true,
      kind: 'refactor_experience',
      code: 'insufficient_impact',
    });

    const hwSubmit = (await mesh.invokeTool('spec', 'op_context', {
      action: 'hw_kb_submit',
      draft: {
        title: 'MTE2 与 Vector 双缓冲流水',
        symptom: 'Vector 空等搬运',
        mechanism: '拆分 ping-pong buffer 拉长流水',
      },
    })) as Record<string, unknown>;
    expect(hwSubmit).toMatchObject({ id: 'hw-mech-1', status: 'certified' });

    const sealed = (await mesh.invokeTool('spec', 'ascend_run', {
      action: 'seal_baseline',
    })) as Record<string, unknown>;
    const genId = String(sealed.genId);
    const sealedSource = (await mesh.invokeTool('leader', 'op_context', {
      action: 'sealed_source',
      genId,
      listOnly: true,
    })) as Record<string, unknown>;
    expect(sealedSource).toMatchObject({ ok: true, genId, listOnly: true });
    expect(Array.isArray(sealedSource.files)).toBe(true);

    const spawned = (await mesh.invokeTool('coordinator', 'team_manage', {
      action: 'spawn',
      agentId: 'coder-2',
      displayName: '二号实现',
      roleSummary: '第二实现者',
      roleProfile: 'coder',
      brief: '请实现 VectorAdd 对照版本',
    })) as { member: { agentId: string } };
    expect(spawned.member.agentId).toBe('coder-2');
    await mesh.waitForIdle(15_000);
    expect(
      ((await mesh.invokeTool('coder-2', 'ascend_run', { action: 'init' })) as Record<
        string,
        unknown
      >).ok,
    ).toBe(true);
    expect(
      ((await mesh.invokeTool('coder-2', 'ascend_run', { action: 'build' })) as Record<
        string,
        unknown
      >).ok,
    ).toBe(true);
    const verifyCoder2 = (await mesh.invokeTool('coder-2', 'ascend_run', {
      action: 'verify',
    })) as Record<string, unknown>;
    expect(verifyCoder2).toMatchObject({ ok: true, candidateId: 'cand-coder-2-v1' });

    const diff = (await mesh.invokeTool('leader', 'op_context', {
      action: 'diff',
      candidateA: 'cand-executor-v1',
      candidateB: 'cand-coder-2-v1',
    })) as Record<string, unknown>;
    expect(diff.ok).toBe(true);
    expect(diff.diffScope).toBe('metrics_disasm_source');
    expect((diff.candidateA as { candidateId?: string }).candidateId).toBe('cand-executor-v1');
    expect((diff.candidateB as { candidateId?: string }).candidateId).toBe('cand-coder-2-v1');

    // Legacy flat operator tool names remain callable for old clients.
    const legacyLeaderboard = (await mesh.invokeTool('leader', 'op_leaderboard', {})) as Record<
      string,
      unknown
    >;
    expect(legacyLeaderboard.ok).toBe(true);
  });
});


describe('operator gates: multi-fidelity fast screening and vendor baseline', () => {
  function createCaptureToolchain(base = new MockAscendToolchainRunner()): {
    toolchain: AscendToolchainPort;
    verifyRequests: VerifyRequest[];
    profileRequests: ProfileRequest[];
  } {
    const verifyRequests: VerifyRequest[] = [];
    const profileRequests: ProfileRequest[] = [];
    const toolchain = new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === 'verifyAccuracyAndMemory') {
          return async (request: VerifyRequest) => {
            verifyRequests.push(request);
            return target.verifyAccuracyAndMemory(request);
          };
        }
        if (prop === 'benchmarkAndProfile') {
          return async (request: ProfileRequest) => {
            profileRequests.push(request);
            return target.benchmarkAndProfile(request);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as unknown as AscendToolchainPort;
    return { toolchain, verifyRequests, profileRequests };
  }

  it('forwards optional profiling switches and simulator cross-chip options', async () => {
    const profileRequests: ProfileRequest[] = [];
    const simRequests: SimulateProfileRequest[] = [];
    class SwitchSpyToolchain extends MockAscendToolchainRunner {
      override async benchmarkAndProfile(req: ProfileRequest) {
        profileRequests.push(req);
        return super.benchmarkAndProfile(req);
      }
      override async simulateProfile(req: SimulateProfileRequest) {
        simRequests.push(req);
        return super.simulateProfile(req);
      }
    }
    const fixture = await createFixture({
      projectId: 'ops-profile-switches',
      toolchain: new SwitchSpyToolchain(),
    });
    const { mesh, projectId } = fixture;
    await freezeSpec(mesh, projectId);
    await mesh.invokeTool('executor', 'ascend_run', { action: 'init' });
    await mesh.invokeTool('executor', 'ascend_run', { action: 'build' });
    const verify = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'verify',
    })) as Record<string, unknown>;
    expect(verify.ok).toBe(true);

    const profile = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'profile',
      coldCache: true,
      collectSource: true,
    })) as Record<string, unknown>;
    expect(profile.ok).toBe(true);
    expect(profileRequests.at(-1)).toMatchObject({
      coldCache: true,
      collectSource: true,
    });

    const sim = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'sim_profile',
      socVersion: 'Ascend910B4',
      timeoutMs: 55_000,
      collectOverhead: true,
    })) as Record<string, unknown>;
    expect(sim.ok).toBe(true);
    expect(simRequests.at(-1)).toMatchObject({
      socVersion: 'Ascend910B4',
      timeoutMs: 55_000,
      collectOverhead: true,
    });

    const dual = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'dual_profile',
      coldCache: true,
      collectSource: true,
      socVersion: 'Ascend910B4',
      timeoutMs: 45_000,
      collectOverhead: true,
    })) as Record<string, unknown>;
    expect(dual.ok).toBe(true);
    expect(profileRequests.at(-1)).toMatchObject({
      coldCache: true,
      collectSource: true,
      timeoutMs: 45_000,
    });
    expect(simRequests.at(-1)).toMatchObject({
      socVersion: 'Ascend910B4',
      timeoutMs: 45_000,
      collectOverhead: true,
    });

    const defaultProfile = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'profile',
    })) as Record<string, unknown>;
    expect(defaultProfile.ok).toBe(true);
    expect(profileRequests.at(-1)?.coldCache).toBeUndefined();
    expect(profileRequests.at(-1)?.collectSource).toBeUndefined();
    const defaultSim = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'sim_profile',
    })) as Record<string, unknown>;
    expect(defaultSim.ok).toBe(true);
    expect(simRequests.at(-1)?.socVersion).toBeUndefined();
    expect(simRequests.at(-1)?.collectOverhead).toBeUndefined();
  });

  it('forwards verify fidelity flags, computes verifyOk per tier, and rejects op_deliver until r2_full', async () => {
    const capture = createCaptureToolchain();
    const fixture = await createFixture({
      projectId: 'ops-fidelity-forward',
      toolchain: capture.toolchain,
    });
    const { mesh, projectId } = fixture;
    await freezeSpec(mesh, projectId);
    expect(
      ((await mesh.invokeTool('executor', 'ascend_run', { action: 'init' })) as Record<
        string,
        unknown
      >).ok,
    ).toBe(true);
    expect(
      ((await mesh.invokeTool('executor', 'ascend_run', { action: 'build', clean: true })) as Record<
        string,
        unknown
      >).ok,
    ).toBe(true);

    const r0 = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'verify',
      fidelityTier: 'r0_smoke',
    })) as Record<string, unknown>;
    expect(capture.verifyRequests.at(-1)).toMatchObject({
      smokeOnly: true,
      maxRung: 'rung1_smoke',
      skipSanitizer: true,
    });
    expect(r0).toMatchObject({
      ok: true,
      verifyOk: true,
      candidateId: 'cand-executor-v1',
    });
    await expect(
      mesh.invokeTool('spec', 'op_deliver', { candidateId: 'cand-executor-v1' }),
    ).rejects.toThrow(/fidelityTier=r0_smoke/);

    const r1 = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'verify',
      fidelityTier: 'r1_fast',
    })) as Record<string, unknown>;
    expect(capture.verifyRequests.at(-1)).toMatchObject({
      smokeOnly: false,
      maxRung: 'rung2_full_verify',
      skipSanitizer: true,
    });
    expect(r1).toMatchObject({
      ok: true,
      verifyOk: true,
      candidateId: 'cand-executor-v1',
    });
    await expect(
      mesh.invokeTool('spec', 'op_deliver', { candidateId: 'cand-executor-v1' }),
    ).rejects.toThrow(/fidelityTier=r1_fast/);

    const r2 = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'verify',
      fidelityTier: 'r2_full',
    })) as Record<string, unknown>;
    expect(capture.verifyRequests.at(-1)).toMatchObject({
      smokeOnly: false,
      maxRung: 'rung2_full_verify',
      skipSanitizer: false,
    });
    expect(r2).toMatchObject({
      ok: true,
      verifyOk: true,
      candidateId: 'cand-executor-v1',
    });
    const delivered = (await mesh.invokeTool('spec', 'op_deliver', {
      candidateId: 'cand-executor-v1',
    })) as Record<string, unknown>;
    expect(delivered).toMatchObject({ ok: true, delivered: true });
  });

  it('auto-increments omitted verify candidateId while preserving lineage and reusing only same-source fidelity upgrades', async () => {
    const fixture = await createFixture({ projectId: 'ops-verify-auto-id' });
    const { mesh, projectId, store } = fixture;
    await freezeSpec(mesh, projectId);
    expect(
      ((await mesh.invokeTool('executor', 'ascend_run', { action: 'init' })) as Record<
        string,
        unknown
      >).ok,
    ).toBe(true);
    expect(
      ((await mesh.invokeTool('executor', 'ascend_run', { action: 'build', clean: true })) as Record<
        string,
        unknown
      >).ok,
    ).toBe(true);

    const first = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'verify',
      fidelityTier: 'r0_smoke',
    })) as Record<string, unknown>;
    expect(first).toMatchObject({
      ok: true,
      verifyOk: true,
      candidateId: 'cand-executor-v1',
      candidate: { candidateId: 'cand-executor-v1', fidelityTier: 'r0_smoke' },
    });

    const upgraded = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'verify',
      fidelityTier: 'r2_full',
    })) as Record<string, unknown>;
    expect(upgraded).toMatchObject({
      ok: true,
      verifyOk: true,
      candidateId: 'cand-executor-v1',
      candidate: { candidateId: 'cand-executor-v1', fidelityTier: 'r2_full' },
    });
    expect(store.getCandidate('cand-executor-v1')?.fidelityTier).toBe('r2_full');

    const kernelPath = path.join(
      store.getMember('executor')!.worktreePath,
      'op_kernel',
      'vector_add.cpp',
    );
    const source = await fs.readFile(kernelPath, 'utf8');
    await fs.writeFile(kernelPath, `${source}\n// AUTO_INCREMENT_SOURCE_CHANGE\n`, 'utf8');

    const second = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'verify',
    })) as Record<string, unknown>;
    expect(second).toMatchObject({
      ok: true,
      verifyOk: true,
      candidateId: 'cand-executor-v1-r2',
      candidate: {
        candidateId: 'cand-executor-v1-r2',
        parentCandidateId: 'cand-executor-v1',
      },
    });

    const board = (await mesh.invokeTool('leader', 'op_leaderboard', {})) as {
      leaderboard: Array<Record<string, unknown>>;
      counts: Record<string, unknown>;
    };
    const listedIds = board.leaderboard.map((entry) => entry.candidateId);
    expect(listedIds).toEqual(expect.arrayContaining(['cand-executor-v1', 'cand-executor-v1-r2']));
    expect(listedIds).toHaveLength(2);
    expect(board.counts).toMatchObject({ total: 2, verified: 2 });

    const profiled = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'profile',
    })) as Record<string, unknown>;
    expect(profiled).toMatchObject({
      ok: true,
      candidateId: 'cand-executor-v1-r2',
      candidate: { candidateId: 'cand-executor-v1-r2' },
    });
  });

  it('profile r1_fast forwards smokeOnly/hardware/vendor flags and default warmup/repeat', async () => {
    const capture = createCaptureToolchain();
    const fixture = await createFixture({
      projectId: 'ops-profile-fast-flags',
      toolchain: capture.toolchain,
    });
    const { mesh, projectId } = fixture;
    await freezeSpec(mesh, projectId);
    await mesh.invokeTool('executor', 'ascend_run', { action: 'init' });
    await mesh.invokeTool('executor', 'ascend_run', { action: 'build', clean: true });
    await mesh.invokeTool('executor', 'ascend_run', { action: 'verify' });

    const fast = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'profile',
      fidelityTier: 'r1_fast',
      compareVendorBaseline: true,
    })) as Record<string, unknown>;
    const request = capture.profileRequests.at(-1);
    expect(request).toMatchObject({
      smokeOnly: true,
      maxRung: 'rung1_smoke',
      collectDetailedHardware: false,
      compareVendorBaseline: false,
      warmupRuns: 1,
      repeatRuns: 3,
    });
    expect(fast).toMatchObject({
      ok: true,
      achievedRung: 'rung1_smoke',
      candidate: { fidelityTier: 'r2_full' },
    });
    expect(fast.fidelityHint).toBeUndefined();
    expect(fast.verifyRequiredForDelivery).toBeUndefined();
    const fastHardware = fast.hardwareDetails as Record<string, unknown> | undefined;
    expect(fastHardware).toBeDefined();
    expect(typeof fastHardware?.deviceTaskDurationUs).toBe('number');
    expect(fastHardware?.deviceTaskDurationUs as number).toBeGreaterThan(0);
    expect(fastHardware?.pipeDetails).toBeDefined();
    expect(fastHardware).not.toHaveProperty('coreImbalance');
    expect('vendorBaseline' in fast).toBe(false);
  });

  it('passes vendorBaseline through r2_full profile and dual_profile only when available', async () => {
    const capture = createCaptureToolchain();
    const fixture = await createFixture({
      projectId: 'ops-profile-vendor-present',
      toolchain: capture.toolchain,
    });
    const { mesh, projectId } = fixture;
    await freezeSpec(mesh, projectId, {
      goldenScriptContent:
        'VENDOR_BASELINE_LABEL = "torch_npu.npu_vector_add"\n\ndef compute_vendor_baseline(x, y):\n    return x + y\n',
    });
    await mesh.invokeTool('executor', 'ascend_run', { action: 'init' });
    await mesh.invokeTool('executor', 'ascend_run', { action: 'build', clean: true });
    await mesh.invokeTool('executor', 'ascend_run', { action: 'verify' });

    const profile = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'profile',
    })) as Record<string, unknown>;
    expect(capture.profileRequests.at(-1)).toMatchObject({
      collectDetailedHardware: true,
      compareVendorBaseline: true,
    });
    expect(capture.profileRequests.at(-1)?.smokeOnly).toBeUndefined();
    expect(profile.ok).toBe(true);
    expect(profile.hardwareDetails).toBeDefined();
    expect(profile.vendorBaseline).toMatchObject({
      available: true,
      label: 'torch_npu.npu_vector_add',
      measurementMethod: 'mock_npu_event',
    });
    const vendor = profile.vendorBaseline as Record<string, unknown>;
    expect(vendor.speedupVsVendor).toBeCloseTo(1.25, 2);
    expect(vendor.candidateLatencyUs).toBeCloseTo(profile.medianLatencyUs as number, 4);

    const dual = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'dual_profile',
    })) as {
      ok: boolean;
      device: Record<string, unknown>;
      simulator: Record<string, unknown>;
    };
    expect(capture.profileRequests.at(-1)).toMatchObject({
      collectDetailedHardware: true,
      compareVendorBaseline: true,
    });
    expect(capture.profileRequests.at(-1)?.smokeOnly).toBeUndefined();
    expect(dual.ok).toBe(true);
    expect(dual.device.ok).toBe(true);
    expect(dual.device.hardwareDetails).toBeDefined();
    expect(dual.device.vendorBaseline).toMatchObject({
      available: true,
      label: 'torch_npu.npu_vector_add',
    });
  });


  it('profile r2_full on an r1_fast verified candidate keeps r1_fast tier and requires full verify for delivery', async () => {
    const capture = createCaptureToolchain();
    const fixture = await createFixture({
      projectId: 'ops-profile-full-on-fast-tier',
      toolchain: capture.toolchain,
    });
    const { mesh, store, projectId } = fixture;
    await freezeSpec(mesh, projectId);
    await mesh.invokeTool('executor', 'ascend_run', { action: 'init' });
    await mesh.invokeTool('executor', 'ascend_run', { action: 'build', clean: true });
    const verified = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'verify',
      fidelityTier: 'r1_fast',
    })) as Record<string, unknown>;
    expect(verified).toMatchObject({
      ok: true,
      verifyOk: true,
      candidate: { fidelityTier: 'r1_fast' },
    });
    expect(store.getCandidate('cand-executor-v1')?.fidelityTier).toBe('r1_fast');

    const profiled = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'profile',
      fidelityTier: 'r2_full',
    })) as Record<string, unknown>;
    expect(capture.profileRequests.at(-1)).toMatchObject({
      collectDetailedHardware: true,
      compareVendorBaseline: true,
    });
    expect(capture.profileRequests.at(-1)?.smokeOnly).toBeUndefined();
    expect(profiled).toMatchObject({
      ok: true,
      candidateId: 'cand-executor-v1',
      candidate: { fidelityTier: 'r1_fast' },
      requestedProfileFidelityTier: 'r2_full',
      verifyRequiredForDelivery: true,
    });
    expect(typeof profiled.deviceLatencyUs).toBe('number');
    expect(String(profiled.fidelityHint)).toContain('verify');
    expect(String(profiled.fidelityHint)).toContain('r2_full');
    expect(store.getCandidate('cand-executor-v1')?.fidelityTier).toBe('r1_fast');

    await expect(
      mesh.invokeTool('spec', 'op_deliver', {}),
    ).rejects.toThrow(/fidelityTier=r1_fast and is not deliverable/);

    const reverified = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'verify',
      fidelityTier: 'r2_full',
    })) as Record<string, unknown>;
    const reverifiedId = String(reverified.candidateId);
    expect(reverified).toMatchObject({
      ok: true,
      verifyOk: true,
      candidate: { candidateId: reverifiedId, fidelityTier: 'r2_full' },
    });
    expect(store.getCandidate(reverifiedId)?.fidelityTier).toBe('r2_full');
    expect(store.getCandidate('cand-executor-v1')?.fidelityTier).toBe('r1_fast');
  });

  it('omits vendorBaseline from r2_full profile response when golden_reference.py has no vendor implementation', async () => {
    const capture = createCaptureToolchain();
    const fixture = await createFixture({
      projectId: 'ops-profile-vendor-absent',
      toolchain: capture.toolchain,
    });
    const { mesh, projectId } = fixture;
    await freezeSpec(mesh, projectId);
    await mesh.invokeTool('executor', 'ascend_run', { action: 'init' });
    await mesh.invokeTool('executor', 'ascend_run', { action: 'build', clean: true });
    await mesh.invokeTool('executor', 'ascend_run', { action: 'verify' });

    const profile = (await mesh.invokeTool('executor', 'ascend_run', {
      action: 'profile',
    })) as Record<string, unknown>;
    expect(capture.profileRequests.at(-1)).toMatchObject({
      collectDetailedHardware: true,
      compareVendorBaseline: true,
    });
    expect(profile.ok).toBe(true);
    expect('vendorBaseline' in profile).toBe(false);
    expect(profile.hardwareDetails).toBeDefined();
  });
});
