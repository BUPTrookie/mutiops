import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  TaskMetaSchema,
  type MeshEvent,
  type StandardAgentEvent,
  type TaskMeta,
} from '@multiops/contracts';
import {
  MockAscendToolchainRunner,
  NpuDeviceLeaseManager,
} from '@multiops/ascend-toolchain';
import { LocalHybridRagEngine } from '@multiops/rag-engine';
import type {
  AgentExecutionResult,
  AgentHarnessInstance,
  AgentHarnessRegistry,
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
  buildStrategyPlaybook,
  createDefaultMeshMembers,
  resolveMeshTemplate,
  type OperatorRagEngine,
  type OperatorRuntimeOptions,
  type ResolvedMeshTemplate,
} from '../src/index.js';

type Json = Record<string, unknown>;

const tempDirs: string[] = [];
const meshes: ProjectAgentMesh[] = [];
const servers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const mesh of meshes.splice(0)) {
    try {
      mesh.close();
    } catch {
      // ignore
    }
  }
  for (const server of servers.splice(0)) {
    await server.close().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    await fs
      .rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
      .catch(() => undefined);
  }
});

function obj(value: unknown): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`expected object, got ${typeof value}`);
  }
  return value as Json;
}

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
  configOverrides?: Record<string, unknown>;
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
          instanceId: 'm4-test-coordinator',
          presetId: 'claude-code',
        },
      ],
      budgetLimit: { maxEvals: 20, maxBranchesK: 1, maxWallClockMs: 120_000 },
      deliveryMode: { kind: 'budget_optimal' },
      ...(options.configOverrides ?? {}),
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
  readonly instanceId = 'm4-self-iteration-mock-harness';
  readonly presetId = 'claude-code';
  readonly protocolDriver = 'stream-json' as const;
  readonly calls: AgentTaskEnvelope[] = [];
  readonly callsByAgent = new Map<string, AgentTaskEnvelope[]>();

  constructor(private readonly handler?: HarnessHandler) {}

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

    return {
      dispatchId: envelope.dispatchId,
      events: (async function* () {})(),
      result: resultPromise as Promise<AgentExecutionResult<T>>,
      abort: async (reason: string) => {
        abortWith(reason);
      },
    };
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
  configOverrides?: Record<string, unknown>;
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
  toolchain: MockAscendToolchainRunner;
}

async function createFixture(options: OperatorFixtureOptions = {}): Promise<OperatorFixture> {
  const projectId = options.projectId ?? 'project-m4';
  const projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-m4-'));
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
    ...(options.configOverrides ? { configOverrides: options.configOverrides } : {}),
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

  const harness = new OperatorMockHarness(options.handler);
  const toolchain = new MockAscendToolchainRunner();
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

async function createSeededRagEngine(): Promise<{ engine: LocalHybridRagEngine; storeDir: string }> {
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-m4-rag-'));
  tempDirs.push(storeDir);
  const engine = new LocalHybridRagEngine({ storeDir });
  await engine.initialize({ seedDefaultSpecs: true });
  return { engine, storeDir };
}

async function freezeSpec(
  mesh: ProjectAgentMesh,
  projectId: string,
  overrides: { mathSpec?: string; cases?: Record<string, unknown> } = {},
): Promise<Json> {
  return obj(
    await mesh.invokeTool('spec', 'op_spec_freeze', {
      contract: makeContract(projectId, overrides.mathSpec),
      goldenScriptContent: 'import numpy as np\n\ndef golden(x, y):\n    return x + y\n',
      testCasesContent: overrides.cases ?? makeTestCases(),
    }),
  );
}

function memberKernelPath(fixture: OperatorFixture, agentId = 'executor'): string {
  const member = fixture.store.getMember(agentId);
  if (!member) throw new Error(`missing member ${agentId}`);
  return path.join(member.worktreePath, 'op_kernel', 'vector_add.cpp');
}

async function readKernel(fixture: OperatorFixture, agentId = 'executor'): Promise<string> {
  return fs.readFile(memberKernelPath(fixture, agentId), 'utf8');
}

async function writeKernel(
  fixture: OperatorFixture,
  content: string,
  agentId = 'executor',
): Promise<void> {
  await fs.writeFile(memberKernelPath(fixture, agentId), content, 'utf8');
}

async function initBuildVerify(
  fixture: OperatorFixture,
  agentId = 'executor',
  args: Record<string, unknown> = {},
): Promise<Json> {
  await meshInvoke(fixture, agentId, 'op_init_workspace', {});
  await meshInvoke(fixture, agentId, 'ascend_build', {});
  return meshInvoke(fixture, agentId, 'ascend_verify', args);
}

async function meshInvoke(
  fixture: OperatorFixture,
  agentId: string,
  toolName: string,
  args: Record<string, unknown> = {},
): Promise<Json> {
  return obj(await fixture.mesh.invokeTool(agentId, toolName, args));
}

function eventsOfKind<K extends MeshEvent['kind']>(
  events: readonly MeshEvent[],
  kind: K,
): Array<Extract<MeshEvent, { kind: K }>> {
  return events.filter((event): event is Extract<MeshEvent, { kind: K }> => event.kind === kind);
}

function registryForHarness(harness: AgentHarnessInstance): AgentHarnessRegistry {
  const match = (id: string): AgentHarnessInstance | undefined =>
    id === harness.instanceId || id === harness.presetId ? harness : undefined;
  return {
    resolveForRole: () => harness,
    get: (id) => match(id),
    require: (id) => {
      const found = match(id);
      if (!found) throw new Error(`No harness "${id}"`);
      return found;
    },
    list: () => [harness],
  };
}

type DaemonModule = typeof import('@multiops/daemon');
let daemonModulePromise: Promise<DaemonModule> | undefined;
async function loadDaemonModule(): Promise<DaemonModule> {
  daemonModulePromise ??= import('@multiops/daemon');
  return daemonModulePromise;
}

interface DaemonServerFacade {
  invokeMethod(method: string, params?: unknown): Promise<unknown>;
  meshService: { getMesh(projectId: string): Promise<ProjectAgentMesh> };
  workspaceManager: TaskWorkspaceManager;
}

async function setupDaemon(options: {
  handler?: HarnessHandler;
  harnessRegistry?: AgentHarnessRegistry;
  toolchainPort?: MockAscendToolchainRunner;
} = {}): Promise<{
  home: string;
  harness: OperatorMockHarness;
  daemon: DaemonModule;
  server: DaemonServerFacade;
}> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-m4-daemon-'));
  tempDirs.push(home);
  const harness = new OperatorMockHarness(options.handler);
  const daemon = await loadDaemonModule();
  const { server } = await daemon.startDaemonServer({
    config: daemon.getDefaultDaemonConfig({
      homeDir: home,
      host: '127.0.0.1',
      port: 0,
      toolchainMode: 'mock',
      npuDeviceIds: [0],
    }),
    harnessRegistry: options.harnessRegistry ?? registryForHarness(harness),
    ...(options.toolchainPort ? { toolchainPort: options.toolchainPort } : {}),
  });
  servers.push(server);
  return {
    home,
    harness,
    daemon,
    server: server as unknown as DaemonServerFacade,
  };
}

async function createDaemonTask(
  server: DaemonServerFacade,
  daemon: DaemonModule,
  taskId: string,
): Promise<{ mesh: ProjectAgentMesh; layout: TaskWorkspaceLayout }> {
  await server.invokeMethod(daemon.RPC_METHODS.TASK_CREATE, {
    taskId,
    operatorName: 'VectorAdd',
    requirementPrompt: 'Implement VectorAdd for M4 self-iteration tests.',
    stage2StrategyId: 'leader-subagent-dual-loop',
    budgetLimit: { maxEvals: 20, maxBranchesK: 1, maxWallClockMs: 120_000 },
  });
  const mesh = await server.meshService.getMesh(taskId);
  const layout = server.workspaceManager.getLayout(taskId);
  return { mesh, layout };
}

class AlarmMarkerToolchain extends MockAscendToolchainRunner {
  override async verifyAccuracyAndMemory(
    req: Parameters<MockAscendToolchainRunner['verifyAccuracyAndMemory']>[0],
  ): Promise<Awaited<ReturnType<MockAscendToolchainRunner['verifyAccuracyAndMemory']>>> {
    const result = await super.verifyAccuracyAndMemory(req);
    if (!result.ok) return result;
    const kernelDir = path.join(req.workDir, 'op_kernel');
    const entries = await fs.readdir(kernelDir).catch(() => []);
    let alarm = false;
    for (const entry of entries) {
      if (!/\.(?:cpp|cc|c)$/.test(entry)) continue;
      const text = await fs.readFile(path.join(kernelDir, entry), 'utf8').catch(() => '');
      if (text.includes('MOCK_CORRECTNESS_ALARM')) {
        alarm = true;
        break;
      }
    }
    if (!alarm) return result;
    return {
      ...result,
      verificationEvidence: {
        ...(result.verificationEvidence ?? {}),
        forceAlarm: true,
      } as unknown as typeof result.verificationEvidence,
    };
  }
}

describe('M4 self-iteration: RAG diagnosis and auto write-back flywheel', () => {
  it('returns verify failure ragHints without auto-recording anti_patterns', async () => {
    const rag = await createSeededRagEngine();
    const fixture = await createFixture({
      projectId: 'm4-verify-rag',
      ragEngine: rag.engine,
    });
    const { mesh, projectId } = fixture;
    await freezeSpec(mesh, projectId);
    await meshInvoke(fixture, 'executor', 'op_init_workspace', {});
    await meshInvoke(fixture, 'executor', 'ascend_build', {});
    const baseSource = await readKernel(fixture);

    await writeKernel(fixture, `${baseSource}\n// MOCK_ACCURACY_FAIL: nan\n`);
    const accuracyFail = await meshInvoke(fixture, 'executor', 'ascend_verify', {
      hypothesis: 'FP16 直接累加导致精度失败',
    });
    expect(accuracyFail).toMatchObject({
      ok: false,
      verifyOk: false,
      candidateId: 'cand-executor-v1',
      failureClass: 'systematic_accuracy',
    });
    expect(obj(accuracyFail.candidate).hypothesis).toBe('FP16 直接累加导致精度失败');
    const hints = obj(accuracyFail.ragHints);
    expect(hints).toMatchObject({
      failureClass: 'systematic_accuracy',
      querySummary:
        'failureClass=systematic_accuracy; kernelLanguage=ascendc; targetSoc=Ascend950DT_9582; cannVersion=8.5.0; topK=3',
    });
    expect((hints.staticSpecs as unknown[]).length).toBeGreaterThan(0);
    expect((hints.staticSpecs as unknown[]).length).toBeLessThanOrEqual(3);
    expect((hints.antiPatterns as unknown[]).length).toBeLessThanOrEqual(3);
    expect(accuracyFail.ragRecorded).toBeUndefined();
    expect(
      rag.engine
        .getCollectionDocuments('anti_patterns')
        .filter((doc) => doc.operationId === `mesh|anti|${projectId}|cand-executor-v1|systematic_accuracy`),
    ).toHaveLength(0);
    expect(eventsOfKind(fixture.events, 'gate.rag_recorded')).toHaveLength(0);

    const accuracyReplay = await meshInvoke(fixture, 'executor', 'ascend_verify', {
      candidateId: 'cand-executor-v1',
      hypothesis: 'FP16 直接累加导致精度失败',
    });
    expect(accuracyReplay.ragRecorded).toBeUndefined();
    expect(obj(accuracyReplay.ragHints).failureClass).toBe('systematic_accuracy');
    expect(eventsOfKind(fixture.events, 'gate.rag_recorded')).toHaveLength(0);

    await writeKernel(fixture, `${baseSource}\n// MOCK_SANITIZER_FAIL: illegal_write\n`);
    const memoryFail = await meshInvoke(fixture, 'executor', 'ascend_verify', {
      hypothesis: '尾块越界写入相邻缓冲',
    });
    expect(memoryFail).toMatchObject({
      ok: false,
      verifyOk: false,
      failureClass: 'memory_violation',
    });
    expect(obj(memoryFail.ragHints).querySummary).toContain(
      'failureClass=memory_violation; kernelLanguage=ascendc;',
    );
    expect(memoryFail.ragRecorded).toBeUndefined();
    expect(
      rag.engine
        .getCollectionDocuments('anti_patterns')
        .filter((doc) => doc.operationId === `mesh|anti|${projectId}|cand-executor-v1-r2|memory_violation`),
    ).toHaveLength(0);
    expect(eventsOfKind(fixture.events, 'gate.rag_recorded')).toHaveLength(0);
    const snapshot = mesh.snapshot();
    expect(snapshot.recentRagEvents).toHaveLength(0);
  });

  it('returns profile hints with mechanisms, skips intermediate profile writes, and records high-value delivery after quality gate', async () => {
    const rag = await createSeededRagEngine();
    const fixture = await createFixture({
      projectId: 'm4-profile-rag',
      ragEngine: rag.engine,
    });
    const { mesh, projectId } = fixture;
    const hypothesis =
      '使用 TQue 双缓冲与 DataCopy 分块掩盖 MTE2 搬运延迟并减少流水空泡';
    await freezeSpec(mesh, projectId);
    await meshInvoke(fixture, 'executor', 'op_init_workspace', {});
    await meshInvoke(fixture, 'executor', 'ascend_build', {});
    const baseSource = await readKernel(fixture);
    const verified = await meshInvoke(fixture, 'executor', 'ascend_verify', {});
    expect(verified).toMatchObject({ ok: true, verifyOk: true });

    const profile1 = await meshInvoke(fixture, 'executor', 'ascend_profile', {
      hypothesis,
      iterationLayer: 'm1_tune',
    });
    expect(profile1).toMatchObject({ ok: true, candidateId: 'cand-executor-v1' });
    expect(profile1.ragRecorded).toBeUndefined();
    const hints1 = obj(profile1.ragHints);
    expect(String(hints1.querySummary)).toContain('kernelLanguage=ascendc');
    expect(String(hints1.querySummary)).toContain('operator=VectorAdd');
    expect(String(hints1.querySummary)).toContain('targetSoc=Ascend950DT_9582');
    expect(String(hints1.querySummary)).toContain('topK=2');
    expect((hints1.hwMechanisms as unknown[]).length).toBe(2);
    expect((hints1.refactorCases as unknown[]).length).toBeLessThanOrEqual(2);
    expect(obj(profile1.candidate)).toMatchObject({
      candidateId: 'cand-executor-v1',
      agentId: 'executor',
      specVersion: 1,
      fidelityTier: 'r2_full',
      iterationLayer: 'm1_tune',
    });
    expect(obj(profile1.candidate).hypothesis).toBeUndefined();

    await writeKernel(fixture, `${baseSource}\n// OPT: DOUBLE_BUFFER\n`);
    const reverified = await meshInvoke(fixture, 'executor', 'ascend_verify', {
      candidateId: 'cand-executor-v1',
    });
    expect(reverified).toMatchObject({ ok: true, verifyOk: true });
    expect(obj(reverified.candidate).hypothesis).toBe(hypothesis);

    const profile2 = await meshInvoke(fixture, 'executor', 'ascend_profile', {
      candidateId: 'cand-executor-v1',
    });
    const speedup2 = Number(profile2.speedupVsBase);
    expect(profile2.ok).toBe(true);
    expect(speedup2).toBeGreaterThanOrEqual(1.1);
    expect(profile2.ragRecorded).toBeUndefined();
    expect(
      rag.engine
        .getCollectionDocuments('refactor_experiences')
        .filter((doc) => doc.operationId === `mesh|refactor|${projectId}|cand-executor-v1|profile_speedup`),
    ).toHaveLength(0);
    expect(
      eventsOfKind(fixture.events, 'gate.rag_recorded').map((event) => event.reason),
    ).not.toContain('profile_speedup');

    const profile3 = await meshInvoke(fixture, 'executor', 'ascend_profile', {
      candidateId: 'cand-executor-v1',
    });
    expect(obj(profile3.ragHints)).toMatchObject({ deduplicated: true });
    expect(profile3.ragRecorded).toBeUndefined();

    const delivered = await meshInvoke(fixture, 'spec', 'op_deliver', {
      candidateId: 'cand-executor-v1',
    });
    expect(delivered).toMatchObject({
      ok: true,
      delivered: true,
      candidateId: 'cand-executor-v1',
    });
    expect(delivered.ragSkipped).toBeUndefined();
    const deliverRecord = obj(delivered.ragRecorded);
    expect(deliverRecord).toMatchObject({
      collection: 'refactor_experiences',
      operationId: `mesh|refactor|${projectId}|cand-executor-v1|deliver`,
      eventEmitted: true,
    });
    const deliverDocId = String(deliverRecord.docId);
    expect(
      rag.engine
        .getCollectionDocuments('refactor_experiences')
        .filter((doc) => doc.operationId === deliverRecord.operationId),
    ).toHaveLength(1);

    const deliveredAgain = await meshInvoke(fixture, 'spec', 'op_deliver', {
      candidateId: 'cand-executor-v1',
    });
    expect(deliveredAgain.ragRecorded).toMatchObject({
      docId: deliverDocId,
      operationId: deliverRecord.operationId,
      eventEmitted: false,
    });
    expect(
      rag.engine
        .getCollectionDocuments('refactor_experiences')
        .filter((doc) => doc.operationId === deliverRecord.operationId),
    ).toHaveLength(1);

    const ragEvents = eventsOfKind(fixture.events, 'gate.rag_recorded');
    expect(ragEvents.map((event) => event.reason)).toEqual(['delivery']);
    const snapshot = mesh.snapshot();
    expect(snapshot.recentRagEvents.map((event) => event.reason)).toEqual(['delivery']);
  });

  it('prefers explicit op_deliver refactorSummary for RAG refactor_experiences delivery records', async () => {
    const rag = await createSeededRagEngine();
    const fixture = await createFixture({
      projectId: 'm4-deliver-explicit-summary',
      ragEngine: rag.engine,
    });
    const { mesh, projectId } = fixture;
    const vagueHypothesis = 'confirm device ~24us';
    const explicitSummary =
      'TQue 双缓冲 + DataCopy 分块流水掩盖 MTE2 搬运并消除尾块流水空泡';
    await freezeSpec(mesh, projectId);
    await initBuildVerify(fixture, 'executor', { hypothesis: vagueHypothesis });
    const baseSource = await readKernel(fixture);
    const baseline = await meshInvoke(fixture, 'executor', 'ascend_profile', {
      candidateId: 'cand-executor-v1',
    });
    expect(baseline.ok).toBe(true);
    await writeKernel(fixture, `${baseSource}\n// OPT: DOUBLE_BUFFER\n`);
    await meshInvoke(fixture, 'executor', 'ascend_verify', {
      candidateId: 'cand-executor-v1',
    });
    const profiled = await meshInvoke(fixture, 'executor', 'ascend_profile', {
      candidateId: 'cand-executor-v1',
    });
    expect(profiled.ok).toBe(true);
    const delivered = await meshInvoke(fixture, 'spec', 'op_deliver', {
      candidateId: 'cand-executor-v1',
      refactorSummary: explicitSummary,
    });
    expect(delivered).toMatchObject({ ok: true, delivered: true });
    const deliverRecord = obj(delivered.ragRecorded);
    expect(deliverRecord).toMatchObject({
      collection: 'refactor_experiences',
      operationId: `mesh|refactor|${projectId}|cand-executor-v1|deliver`,
    });
    const docs = rag.engine
      .getCollectionDocuments('refactor_experiences')
      .filter((doc) => doc.operationId === deliverRecord.operationId);
    expect(docs).toHaveLength(1);
    const doc = docs[0]!;
    expect(doc.metadata?.refactorAction).toBe(explicitSummary);
    expect(String(doc.metadata?.architectureSummary)).toContain(explicitSummary);
    expect(doc.content).toContain(`重构动作: ${explicitSummary}`);
    expect(doc.content).not.toContain(`重构动作: ${vagueHypothesis}`);
  });

  it('falls back to candidate hypothesis plus hardware summary when refactorSummary is omitted', async () => {
    const rag = await createSeededRagEngine();
    const fixture = await createFixture({
      projectId: 'm4-deliver-fallback-summary',
      ragEngine: rag.engine,
    });
    const { mesh, projectId } = fixture;
    const hypothesis = '双缓冲流水掩盖 MTE2 搬运延迟并减少流水空泡';
    await freezeSpec(mesh, projectId);
    await initBuildVerify(fixture, 'executor', { hypothesis });
    const baseSource = await readKernel(fixture);
    const baseline = await meshInvoke(fixture, 'executor', 'ascend_profile', {
      candidateId: 'cand-executor-v1',
    });
    expect(baseline.ok).toBe(true);
    await writeKernel(fixture, `${baseSource}\n// OPT: DOUBLE_BUFFER\n`);
    await meshInvoke(fixture, 'executor', 'ascend_verify', {
      candidateId: 'cand-executor-v1',
    });
    await meshInvoke(fixture, 'executor', 'ascend_profile', {
      candidateId: 'cand-executor-v1',
    });
    const delivered = await meshInvoke(fixture, 'spec', 'op_deliver', {
      candidateId: 'cand-executor-v1',
    });
    expect(delivered).toMatchObject({ ok: true, delivered: true });
    const deliverRecord = obj(delivered.ragRecorded);
    const docs = rag.engine
      .getCollectionDocuments('refactor_experiences')
      .filter((doc) => doc.operationId === deliverRecord.operationId);
    expect(docs).toHaveLength(1);
    const action = String(docs[0]!.metadata?.refactorAction);
    expect(action).toContain(hypothesis);
    expect(action).toContain('deviceTask=');
  });

  it('skips low-value delivery RAG writes with ragSkipped while delivery still succeeds', async () => {
    const rag = await createSeededRagEngine();
    const fixture = await createFixture({
      projectId: 'm4-deliver-rag-skip',
      ragEngine: rag.engine,
    });
    const { mesh, projectId } = fixture;
    await freezeSpec(mesh, projectId);
    await initBuildVerify(fixture, 'executor', { hypothesis: '只用小分块' });
    const profiled = await meshInvoke(fixture, 'executor', 'ascend_profile', {
      candidateId: 'cand-executor-v1',
    });
    expect(profiled.ok).toBe(true);

    const delivered = await meshInvoke(fixture, 'spec', 'op_deliver', {
      candidateId: 'cand-executor-v1',
    });
    expect(delivered).toMatchObject({
      ok: true,
      delivered: true,
      candidateId: 'cand-executor-v1',
    });
    expect(delivered.ragRecorded).toBeUndefined();
    expect(delivered.ragSkipped).toMatchObject({ code: 'insufficient_impact' });
    expect(
      rag.engine
        .getCollectionDocuments('refactor_experiences')
        .filter((doc) => doc.operationId === `mesh|refactor|${projectId}|cand-executor-v1|deliver`),
    ).toHaveLength(0);
    expect(
      eventsOfKind(fixture.events, 'gate.rag_recorded').filter(
        (event) => event.reason === 'delivery',
      ),
    ).toHaveLength(0);
  });

  it('supports manual op_rag_record with auto-filled metadata and respects disable flags', async () => {
    const rag = await createSeededRagEngine();
    const fixture = await createFixture({
      projectId: 'm4-manual-rag',
      ragEngine: rag.engine,
    });
    const { mesh, projectId } = fixture;
    await freezeSpec(mesh, projectId);

    const manualArgs = {
      kind: 'refactor_experience',
      reason: 'manual_knowledge',
      draft: {
        initialBottleneck: 'memory_gm_ub',
        hypothesis: '使用 TQue 双缓冲流水与 128 元素分块隐藏 GM 搬运延迟并减少空泡',
        architectureSummary:
          '通过 TQue 双缓冲与 DataCopy 分块将 Vector 计算和 GM 搬运重叠，消除 MTE2 等待',
        inputShapeSummary: 'x:FP16[1024] y:FP16[1024]',
        speedupVsBase: 1.25,
        tags: ['manual-extra'],
      },
    };
    const recorded = await meshInvoke(fixture, 'spec', 'op_rag_record', manualArgs);
    expect(recorded).toMatchObject({
      ok: true,
      recorded: true,
      kind: 'refactor_experience',
      collection: 'refactor_experiences',
      eventEmitted: true,
    });
    const operationId = String(recorded.operationId);
    expect(operationId).toMatch(
      new RegExp(`^mesh\\|manual\\|${projectId}\\|refactor_experience\\|[0-9a-f]{16}$`),
    );
    const doc = obj(recorded.doc);
    expect(doc.taskId).toBe(projectId);
    expect(doc.tags).toEqual(expect.arrayContaining(['manual-extra', 'manual', 'ascendc']));
    expect(obj(doc.metadata)).toMatchObject({
      kernelLanguage: 'ascendc',
      targetSoc: 'Ascend950DT_9582',
      cannVersion: '8.5.0',
    });
    const docId = String(recorded.docId);
    const recordedAgain = await meshInvoke(fixture, 'spec', 'op_rag_record', manualArgs);
    expect(recordedAgain).toMatchObject({
      operationId,
      docId,
      eventEmitted: false,
    });
    expect(
      rag.engine
        .getCollectionDocuments('refactor_experiences')
        .filter((entry) => entry.operationId === operationId),
    ).toHaveLength(1);
    expect(eventsOfKind(fixture.events, 'gate.rag_recorded')).toHaveLength(1);

    const manualAnti = await meshInvoke(fixture, 'coordinator', 'op_rag_record', {
      kind: 'anti_pattern',
      reason: 'manual_anti',
      draft: {
        failureClass: 'memory_violation',
        symptom: '尾块未加 mask 导致越界写并触发 msSanitizer illegal_write',
        attemptedChange: '整块按对齐长度搬运覆盖尾块，未按有效长度截断并启用 masked copy',
        rootCause: '尾块剩余有效元素个数未计算，DataCopy 按对齐块读取越界踩踏相邻 UB 缓冲',
        remediation: '按有效长度截断并改用 DataCopyPad 或 masked copy',
      },
    });
    expect(manualAnti).toMatchObject({
      ok: true,
      recorded: true,
      kind: 'anti_pattern',
      collection: 'anti_patterns',
      eventEmitted: true,
    });
    expect(String(manualAnti.operationId)).toMatch(
      new RegExp(`^mesh\\|manual\\|${projectId}\\|anti_pattern\\|[0-9a-f]{16}$`),
    );
    expect(obj(obj(manualAnti.doc).metadata).kernelLanguage).toBe('ascendc');
    const manualAntiReplay = await meshInvoke(fixture, 'coordinator', 'op_rag_record', {
      kind: 'anti_pattern',
      reason: 'manual_anti',
      draft: {
        failureClass: 'memory_violation',
        symptom: '尾块未加 mask 导致越界写并触发 msSanitizer illegal_write',
        attemptedChange: '整块按对齐长度搬运覆盖尾块，未按有效长度截断并启用 masked copy',
        rootCause: '尾块剩余有效元素个数未计算，DataCopy 按对齐块读取越界踩踏相邻 UB 缓冲',
        remediation: '按有效长度截断并改用 DataCopyPad 或 masked copy',
      },
    });
    expect(manualAntiReplay).toMatchObject({
      docId: manualAnti.docId,
      operationId: manualAnti.operationId,
      eventEmitted: false,
    });
    expect(eventsOfKind(fixture.events, 'gate.rag_recorded')).toHaveLength(2);

    const rejectedRefactor = await meshInvoke(fixture, 'spec', 'op_rag_record', {
      kind: 'refactor_experience',
      reason: 'manual_knowledge',
      draft: {
        initialBottleneck: 'memory_gm_ub',
        hypothesis: '使用 TQue 双缓冲流水与 128 元素分块隐藏 GM 搬运延迟并减少空泡',
        architectureSummary:
          '通过 TQue 双缓冲与 DataCopy 分块将 Vector 计算和 GM 搬运重叠，消除 MTE2 等待',
        speedupVsBase: 1.05,
      },
    });
    expect(rejectedRefactor).toMatchObject({
      ok: false,
      recorded: false,
      rejectedByQualityGate: true,
      kind: 'refactor_experience',
      code: 'insufficient_impact',
    });

    const rejectedNoise = await meshInvoke(fixture, 'coordinator', 'op_rag_record', {
      kind: 'anti_pattern',
      reason: 'manual_anti',
      draft: {
        symptom: 'build failed: No space left on device',
        attemptedChange: 'increase tileLength to 128 and rerun compile step',
        rootCause: 'disk full on the build host while writing object files',
      },
    });
    expect(rejectedNoise).toMatchObject({
      ok: false,
      recorded: false,
      rejectedByQualityGate: true,
      kind: 'anti_pattern',
      code: 'infra_or_tool_noise',
    });

    const rejectedLowInfo = await meshInvoke(fixture, 'coordinator', 'op_rag_record', {
      kind: 'anti_pattern',
      reason: 'manual_anti',
      draft: {
        symptom: '尾块越界写入相邻 UB 缓冲',
        attemptedChange: '提交候选 c-1 至 ascend_verify',
        rootCause: '尾块剩余有效元素个数未计算，DataCopy 按对齐块读取越界',
      },
    });
    expect(rejectedLowInfo).toMatchObject({
      ok: false,
      recorded: false,
      rejectedByQualityGate: true,
      kind: 'anti_pattern',
      code: 'low_information',
    });
    expect(eventsOfKind(fixture.events, 'gate.rag_recorded')).toHaveLength(2);
    expect(
      rag.engine
        .getCollectionDocuments('anti_patterns')
        .some((doc) => String(doc.content).includes('No space left on device')),
    ).toBe(false);

    const disabledByConfigRag = await createSeededRagEngine();
    const disabledByConfig = await createFixture({
      projectId: 'm4-rag-disable-config',
      ragEngine: disabledByConfigRag.engine,
      configOverrides: { enableRag: false },
    });
    await freezeSpec(disabledByConfig.mesh, disabledByConfig.projectId);
    const refactorCountBeforeDisabledWrite =
      disabledByConfigRag.engine.getCollectionDocuments('refactor_experiences').length;
    const disabledConfigResult = await meshInvoke(
      disabledByConfig,
      'spec',
      'op_rag_record',
      manualArgs,
    );
    expect(disabledConfigResult).toMatchObject({
      ok: false,
      recorded: false,
      disabled: true,
      collection: 'refactor_experiences',
      reason: 'rag_disabled',
    });
    expect(
      disabledByConfigRag.engine.getCollectionDocuments('refactor_experiences'),
    ).toHaveLength(refactorCountBeforeDisabledWrite);

    const disabledEngine: OperatorRagEngine = { enabled: false };
    const disabledByEngine = await createFixture({
      projectId: 'm4-rag-disable-engine',
      ragEngine: disabledEngine,
    });
    const disabledEngineResult = await meshInvoke(
      disabledByEngine,
      'coordinator',
      'op_rag_record',
      {
        kind: 'anti_pattern',
        draft: {
          symptom: '禁用引擎下不得写入',
          attemptedChange: '尝试写入',
          rootCause: 'RAG 引擎关闭',
        },
      },
    );
    expect(disabledEngineResult).toMatchObject({
      ok: false,
      recorded: false,
      disabled: true,
      collection: 'anti_patterns',
      reason: 'rag_disabled',
    });

    await freezeSpec(disabledByEngine.mesh, disabledByEngine.projectId);
    await meshInvoke(disabledByEngine, 'executor', 'op_init_workspace', {});
    await meshInvoke(disabledByEngine, 'executor', 'ascend_build', {});
    const disabledBase = await readKernel(disabledByEngine);
    await writeKernel(disabledByEngine, `${disabledBase}\n// MOCK_ACCURACY_FAIL: nan\n`);
    const disabledVerify = await meshInvoke(disabledByEngine, 'executor', 'ascend_verify', {});
    expect(disabledVerify).toMatchObject({
      ok: false,
      failureClass: 'systematic_accuracy',
    });
    expect(disabledVerify.ragHints).toBeUndefined();
    expect(disabledVerify.ragRecorded).toBeUndefined();
    expect(
      eventsOfKind(disabledByEngine.events, 'gate.rag_recorded'),
    ).toHaveLength(0);
  });
});

describe('M4 strategy toolbox, multi-fidelity, progress resets, and playbook', () => {
  it('tracks leaderboard stagnation, lineates dead ends with auto anti-patterns, and recommends sealing', async () => {
    const rag = await createSeededRagEngine();
    const fixture = await createFixture({
      projectId: 'm4-strategy-ledger',
      ragEngine: rag.engine,
    });
    const { mesh, projectId, store } = fixture;
    await freezeSpec(mesh, projectId);
    await meshInvoke(fixture, 'executor', 'op_init_workspace', {});
    await meshInvoke(fixture, 'executor', 'ascend_build', {});
    const baseSource = await readKernel(fixture);

    const verifyAndProfile = async (
      candidateId: string,
      latencyUs: number,
      hypothesis: string,
    ): Promise<void> => {
      await writeKernel(
        fixture,
        `${baseSource}\n// MOCK_LATENCY_US: ${latencyUs}\n// HYPOTHESIS: ${hypothesis}\n`,
      );
      const verify = await meshInvoke(fixture, 'executor', 'ascend_verify', {
        candidateId,
        hypothesis,
      });
      expect(verify).toMatchObject({ ok: true, verifyOk: true, candidateId });
      const profile = await meshInvoke(fixture, 'executor', 'ascend_profile', { candidateId });
      expect(profile.ok).toBe(true);
      expect(profile.medianLatencyUs).toBe(latencyUs);
    };

    await verifyAndProfile('cand-c1', 1200, 'baseline tiling');
    const initialBoard = await meshInvoke(fixture, 'executor', 'op_leaderboard', {});
    expect(initialBoard.stagnation).toMatchObject({
      totalVerified: 1,
      bestCandidateId: 'cand-c1',
      roundsWithoutGain: 0,
      stagnated: false,
      recommendedAction: 'continue_tune',
    });

    await verifyAndProfile('cand-c2', 1100, 'double buffer tiling');
    await verifyAndProfile('cand-c3', 1150, 'aligned tail path');
    await verifyAndProfile('cand-c4', 1160, 'extra synchronization');
    const midBoard = await meshInvoke(fixture, 'coordinator', 'op_leaderboard', {});
    expect(midBoard.stagnation).toMatchObject({
      totalVerified: 4,
      bestCandidateId: 'cand-c2',
      bestLatencyUs: 902,
      latencyBasis: 'device',
      roundsWithoutGain: 2,
      stagnated: false,
      recommendedAction: 'continue_tune',
    });
    expect(midBoard.latencyBasis).toBe('device');
    expect(
      (midBoard.leaderboard as Json[]).map((row) => row.candidateId),
    ).toEqual(['cand-c2', 'cand-c3', 'cand-c4', 'cand-c1']);
    expect(obj((midBoard.leaderboard as Json[])[0])).toMatchObject({
      isBest: true,
      deviceLatencyUs: 902,
      medianLatencyUs: 1100,
      hostEventMedianUs: 1100,
      latencyMetricLabel: 'device_task_duration_us',
    });

    await verifyAndProfile('cand-c5', 1170, 'aggressive unroll');
    const board = await meshInvoke(fixture, 'coordinator', 'op_leaderboard', {});
    expect(board.stagnation).toMatchObject({
      totalVerified: 5,
      bestCandidateId: 'cand-c2',
      bestLatencyUs: 902,
      latencyBasis: 'device',
      roundsWithoutGain: 3,
      stagnationWindowW: 3,
      stagnated: true,
      recommendedAction: 'outer_loop_refactor',
    });
    expect(board.counts).toEqual({ total: 5, verified: 5, falsified: 0, deadEnd: 0 });

    const widerWindow = await meshInvoke(fixture, 'coordinator', 'op_leaderboard', {
      stagnationWindowW: 5,
    });
    expect(widerWindow.stagnation).toMatchObject({
      roundsWithoutGain: 3,
      stagnationWindowW: 5,
      stagnated: false,
      recommendedAction: 'continue_tune',
    });

    await expect(
      meshInvoke(fixture, 'executor', 'op_experiment_annotate', { candidateId: 'cand-c5' }),
    ).rejects.toThrow(/provide at least one/);
    await expect(
      meshInvoke(fixture, 'executor', 'op_experiment_annotate', {
        candidateId: 'cand-c5',
        statusTag: 'invalid_status',
      }),
    ).rejects.toThrow(/statusTag must be one of/);

    const deadEndHypothesis = '激进循环展开 8 次并移除尾块判断以减少分支指令';
    const deadEndNotes =
      '展开后寄存器压力升高导致 UB 溢出并回退到单缓冲，实测延迟从 1100us 恶化到 1170us';
    const annotated = await meshInvoke(fixture, 'executor', 'op_experiment_annotate', {
      candidateId: 'cand-c5',
      parentCandidateId: 'cand-c2',
      hypothesis: deadEndHypothesis,
      iterationLayer: 'm1_tune',
      statusTag: 'dead_end',
      notes: deadEndNotes,
    });
    expect(annotated.ok).toBe(true);
    expect(annotated.candidate).toMatchObject({
      candidateId: 'cand-c5',
      parentCandidateId: 'cand-c2',
      hypothesis: deadEndHypothesis,
      iterationLayer: 'm1_tune',
      statusTag: 'dead_end',
      notes: deadEndNotes,
    });
    const deadEndRecord = obj(annotated.ragRecorded);
    expect(deadEndRecord).toMatchObject({
      collection: 'anti_patterns',
      operationId: `mesh|anti-deadend|${projectId}|cand-c5`,
      eventEmitted: true,
    });
    const deadEndDoc = obj(annotated.ragDocument);
    const deadEndMeta = obj(deadEndDoc.metadata);
    expect(deadEndDoc.candidateRef).toBe('cand-c5');
    expect(deadEndMeta).toMatchObject({
      failureClass: 'perf_regression',
      kernelLanguage: 'ascendc',
    });
    expect(deadEndDoc.tags).toEqual(expect.arrayContaining(['dead_end', 'experiment_annotate']));
    expect(
      rag.engine
        .getCollectionDocuments('anti_patterns')
        .filter((doc) => doc.operationId === deadEndRecord.operationId),
    ).toHaveLength(1);
    expect(
      eventsOfKind(fixture.events, 'gate.rag_recorded').some(
        (event) => event.reason === 'dead_end' && event.candidateId === 'cand-c5',
      ),
    ).toBe(true);

    const deadEndBoard = await meshInvoke(fixture, 'spec', 'op_leaderboard', {});
    expect(deadEndBoard.counts).toEqual({ total: 5, verified: 5, falsified: 1, deadEnd: 1 });
    const deadEndEntry = obj((deadEndBoard.deadEnds as Json[])[0]);
    expect(deadEndEntry).toMatchObject({
      candidateId: 'cand-c5',
      statusTag: 'dead_end',
      lineage: {
        parentCandidateId: 'cand-c2',
        hypothesis: deadEndHypothesis,
        iterationLayer: 'm1_tune',
      },
    });
    expect((deadEndBoard.falsified as Json[])[0]).toEqual(deadEndEntry);

    const sealed = await meshInvoke(fixture, 'spec', 'op_seal_baseline', {
      candidateId: 'cand-c2',
      genId: 'gen-c2',
    });
    expect(sealed).toMatchObject({ ok: true, genId: 'gen-c2' });
    expect(store.getCandidate('cand-c2')?.sealedGenId).toBe('gen-c2');

    const sealedBoard = await meshInvoke(fixture, 'spec', 'op_leaderboard', {});
    expect(sealedBoard.stagnation).toMatchObject({
      bestCandidateId: 'cand-c2',
      roundsWithoutGain: 3,
      stagnated: true,
      recommendedAction: 'seal_and_promote',
    });
    const snapshot = mesh.snapshot();
    expect(snapshot.stagnation).toMatchObject({
      bestCandidateId: 'cand-c2',
      stagnated: true,
      recommendedAction: 'seal_and_promote',
    });
    expect(snapshot.recentRagEvents.map((event) => event.reason)).toContain('dead_end');
  });

  it('marks low-information dead ends without writing anti_patterns and returns ragSkipped', async () => {
    const rag = await createSeededRagEngine();
    const fixture = await createFixture({
      projectId: 'm4-deadend-rag-skip',
      ragEngine: rag.engine,
    });
    const { mesh, projectId } = fixture;
    await freezeSpec(mesh, projectId);
    await initBuildVerify(fixture, 'executor', { hypothesis: '只用小分块' });

    const annotated = await meshInvoke(fixture, 'executor', 'op_experiment_annotate', {
      candidateId: 'cand-executor-v1',
      hypothesis: '展开 4 次',
      statusTag: 'dead_end',
      notes: '寄存器压力大导致变慢',
    });
    expect(annotated.ok).toBe(true);
    expect(annotated.candidate).toMatchObject({
      candidateId: 'cand-executor-v1',
      hypothesis: '展开 4 次',
      statusTag: 'dead_end',
      notes: '寄存器压力大导致变慢',
    });
    expect(annotated.ragRecorded).toBeUndefined();
    expect(annotated.ragSkipped).toMatchObject({ code: 'low_information' });
    expect(
      rag.engine
        .getCollectionDocuments('anti_patterns')
        .filter((doc) => doc.operationId === `mesh|anti-deadend|${projectId}|cand-executor-v1`),
    ).toHaveLength(0);
    expect(
      eventsOfKind(fixture.events, 'gate.rag_recorded').filter(
        (event) => event.reason === 'dead_end',
      ),
    ).toHaveLength(0);
  });

  it('produces standard source diffs and keeps forgekernel-blackbox diffs source-free', async () => {
    const standard = await createFixture({ projectId: 'm4-diff-standard' });
    await freezeSpec(standard.mesh, standard.projectId);
    await meshInvoke(standard, 'executor', 'op_init_workspace', {});
    const baseSource = await readKernel(standard);
    await writeKernel(standard, `${baseSource}\n// BASE_VARIANT_A\n`);
    await meshInvoke(standard, 'executor', 'ascend_build', {});
    expect(
      await meshInvoke(standard, 'executor', 'ascend_verify', {
        candidateId: 'cand-a',
        hypothesis: 'baseline variant',
        iterationLayer: 'm0_arch',
      }),
    ).toMatchObject({ ok: true, verifyOk: true });
    expect(
      (await meshInvoke(standard, 'executor', 'ascend_profile', { candidateId: 'cand-a' })).ok,
    ).toBe(true);

    const spawned = await meshInvoke(standard, 'coordinator', 'team_spawn', {
      agentId: 'coder-2',
      displayName: 'Coder 2',
      roleSummary: '第二实现分支',
      harnessPresetId: 'claude-code',
      branchId: 'mesh/m4-diff-standard/coder-2',
      brief: '创建第二优化分支',
    });
    expect(obj(spawned.member).agentId).toBe('coder-2');
    await standard.mesh.waitForIdle(15_000);
    await meshInvoke(standard, 'coder-2', 'op_init_workspace', {});
    await writeKernel(
      standard,
      `${baseSource}\n// VARIANT_B_OPT\n// OPT: DOUBLE_BUFFER\n// OPT: TILING_ALIGN\n`,
      'coder-2',
    );
    await meshInvoke(standard, 'coder-2', 'ascend_build', {});
    expect(
      await meshInvoke(standard, 'coder-2', 'ascend_verify', {
        candidateId: 'cand-b',
        hypothesis: '双缓冲与对齐优化',
        parentCandidateId: 'cand-a',
        iterationLayer: 'm0_arch',
      }),
    ).toMatchObject({ ok: true, verifyOk: true });
    const profileB = await meshInvoke(standard, 'coder-2', 'ascend_profile', {
      candidateId: 'cand-b',
    });
    expect(profileB.ok).toBe(true);

    const diff = await meshInvoke(standard, 'coordinator', 'op_candidate_diff', {
      candidateA: 'cand-a',
      candidateB: 'cand-b',
    });
    expect(diff).toMatchObject({
      ok: true,
      diffScope: 'metrics_disasm_source',
    });
    expect(diff.candidateB).toMatchObject({
      candidateId: 'cand-b',
      parentCandidateId: 'cand-a',
      hypothesis: '双缓冲与对齐优化',
      iterationLayer: 'm0_arch',
    });
    const metrics = obj(diff.metrics);
    expect(Number(metrics.latencyDeltaUs)).toBeLessThan(0);
    expect(Number(metrics.speedupRatio)).toBeGreaterThan(1);
    const sourceDiff = obj(diff.sourceDiff);
    expect(sourceDiff).toMatchObject({
      included: true,
      templateId: 'standard-operator',
    });
    const files = sourceDiff.files as Json[];
    const kernelDiff = files.find((file) => file.path === 'op_kernel/vector_add.cpp');
    expect(kernelDiff).toMatchObject({
      change: 'modified',
    });
    expect(Number(kernelDiff?.linesAdded)).toBeGreaterThanOrEqual(1);
    expect(String(kernelDiff?.excerpt)).toContain('BASE_VARIANT_A');
    expect(String(kernelDiff?.excerpt)).toContain('VARIANT_B_OPT');

    const autoDiff = await meshInvoke(standard, 'executor', 'op_candidate_diff', {
      candidateA: 'cand-a',
    });
    expect(obj(autoDiff.candidateB)).toMatchObject({ candidateId: 'cand-b' });

    const blackbox = await createFixture({
      projectId: 'm4-diff-blackbox',
      templateId: 'forgekernel-blackbox',
      referenceMode: 'blackbox',
    });
    await freezeSpec(blackbox.mesh, blackbox.projectId);
    await meshInvoke(blackbox, 'executor', 'op_init_workspace', {});
    const blackboxBase = await readKernel(blackbox);
    await writeKernel(blackbox, `${blackboxBase}\n// ISOLATED_SECRET_TOKEN_XYZ\n`);
    await meshInvoke(blackbox, 'executor', 'ascend_build', {});
    expect(
      await meshInvoke(blackbox, 'executor', 'ascend_verify', {
        candidateId: 'cand-base',
      }),
    ).toMatchObject({ ok: true, verifyOk: true });
    expect(
      (await meshInvoke(blackbox, 'executor', 'ascend_profile', { candidateId: 'cand-base' })).ok,
    ).toBe(true);

    await writeKernel(
      blackbox,
      `${blackboxBase}\n// ISOLATED_SECRET_TOKEN_XYZ\n// OPT: DOUBLE_BUFFER\n`,
    );
    expect(
      await meshInvoke(blackbox, 'executor', 'ascend_verify', {
        candidateId: 'cand-opt',
      }),
    ).toMatchObject({ ok: true, verifyOk: true });
    expect(
      (await meshInvoke(blackbox, 'executor', 'ascend_profile', { candidateId: 'cand-opt' })).ok,
    ).toBe(true);
    await meshInvoke(blackbox, 'executor', 'op_experiment_annotate', {
      candidateId: 'cand-opt',
      parentCandidateId: 'cand-base',
      hypothesis: 'blackbox secret hypothesis',
      iterationLayer: 'm0_arch',
      statusTag: 'promising',
    });

    const isolatedDiff = await meshInvoke(blackbox, 'executor', 'op_candidate_diff', {
      candidateA: 'cand-base',
      candidateB: 'cand-opt',
    });
    expect(isolatedDiff).toMatchObject({
      ok: true,
      diffScope: 'metrics_and_disasm_only',
      isolated: true,
    });
    const blackboxSourceDiff = obj(isolatedDiff.sourceDiff);
    expect(blackboxSourceDiff).toEqual({
      included: false,
      templateId: 'forgekernel-blackbox',
      files: [],
      summary: 'forgekernel-blackbox 隔离：仅返回指标与无源码反汇编画像对比，不返回源码 diff。',
      reason: 'isolated_member_blackbox',
    });
    const summaryB = obj(isolatedDiff.candidateB);
    expect(summaryB.candidateId).toBe('cand-opt');
    expect(summaryB).not.toHaveProperty('hypothesis');
    expect(summaryB).not.toHaveProperty('parentCandidateId');
    expect(summaryB).not.toHaveProperty('iterationLayer');
    expect(summaryB).not.toHaveProperty('fidelityTier');
    expect(summaryB).not.toHaveProperty('statusTag');
    expect(Number(obj(isolatedDiff.metrics).speedupRatio)).toBeGreaterThan(1);
    expect(obj(isolatedDiff.metrics).latencyBasis).toBe('device');
    expect(obj(summaryB).hostEventMedianUs).toBe(summaryB.medianLatencyUs);
    expect(typeof summaryB.deviceLatencyUs).toBe('number');
    expect(typeof obj(obj(isolatedDiff.metrics).deviceLatencyUs).a).toBe('number');
    expect(typeof obj(obj(isolatedDiff.metrics).deviceLatencyUs).b).toBe('number');
    const serialized = JSON.stringify(isolatedDiff);
    expect(serialized).not.toContain('ISOLATED_SECRET_TOKEN_XYZ');
    expect(serialized).not.toContain('blackbox secret hypothesis');
    expect(serialized).not.toContain('op_kernel/');
  });

  it('enforces multi-fidelity delivery gating while preserving lineage on r2_full re-verification', async () => {
    const fixture = await createFixture({ projectId: 'm4-fidelity' });
    const { mesh, projectId } = fixture;
    await freezeSpec(mesh, projectId);
    await meshInvoke(fixture, 'executor', 'op_init_workspace', {});
    await meshInvoke(fixture, 'executor', 'ascend_build', {});

    const r0 = await meshInvoke(fixture, 'executor', 'ascend_verify', {
      candidateId: 'cand-r0',
      fidelityTier: 'r0_smoke',
      hypothesis: '快速冒烟验证',
      iterationLayer: 'm0_arch',
      parentCandidateId: 'cand-parent',
    });
    expect(r0).toMatchObject({ ok: true, verifyOk: true, candidateId: 'cand-r0' });
    expect(obj(r0.candidate)).toMatchObject({
      fidelityTier: 'r0_smoke',
      hypothesis: '快速冒烟验证',
      iterationLayer: 'm0_arch',
      parentCandidateId: 'cand-parent',
    });
    await expect(
      meshInvoke(fixture, 'spec', 'op_deliver', { candidateId: 'cand-r0' }),
    ).rejects.toThrow(/fidelityTier=r0_smoke and is not deliverable/);
    await expect(
      meshInvoke(fixture, 'executor', 'ascend_verify', {
        candidateId: 'cand-r0',
        fidelityTier: 'r9_invalid',
      }),
    ).rejects.toThrow(/fidelityTier must be one of r0_smoke\|r1_fast\|r2_full/);

    const r1 = await meshInvoke(fixture, 'executor', 'ascend_verify', {
      candidateId: 'cand-r1',
      fidelityTier: 'r1_fast',
      hypothesis: '快速筛选',
      iterationLayer: 'm1_tune',
    });
    expect(r1).toMatchObject({ ok: true, verifyOk: true, candidateId: 'cand-r1' });
    expect(obj(r1.candidate)).toMatchObject({ fidelityTier: 'r1_fast' });
    await expect(
      meshInvoke(fixture, 'spec', 'op_deliver', { candidateId: 'cand-r1' }),
    ).rejects.toThrow(/fidelityTier=r1_fast and is not deliverable/);

    const upgraded = await meshInvoke(fixture, 'executor', 'ascend_verify', {
      candidateId: 'cand-r0',
      fidelityTier: 'r2_full',
    });
    expect(upgraded).toMatchObject({ ok: true, verifyOk: true, candidateId: 'cand-r0' });
    expect(obj(upgraded.candidate)).toMatchObject({
      fidelityTier: 'r2_full',
      hypothesis: '快速冒烟验证',
      iterationLayer: 'm0_arch',
      parentCandidateId: 'cand-parent',
    });
    const profiled = await meshInvoke(fixture, 'executor', 'ascend_profile', {
      candidateId: 'cand-r0',
    });
    expect(profiled.ok).toBe(true);
    expect(obj(profiled.candidate).fidelityTier).toBe('r2_full');
    const delivered = await meshInvoke(fixture, 'spec', 'op_deliver', {
      candidateId: 'cand-r0',
    });
    expect(delivered).toMatchObject({
      ok: true,
      delivered: true,
      candidateId: 'cand-r0',
    });
    expect(obj(delivered.candidate).fidelityTier).toBe('r2_full');
  });

  it('emits automatic router.progress_reset events on freeze, first valid candidate, profile gain, and seal', async () => {
    const fixture = await createFixture({ projectId: 'm4-progress-auto' });
    const { mesh, projectId, events } = fixture;
    await freezeSpec(mesh, projectId);
    await meshInvoke(fixture, 'executor', 'op_init_workspace', {});
    await meshInvoke(fixture, 'executor', 'ascend_build', {});
    expect(
      await meshInvoke(fixture, 'executor', 'ascend_verify', {
        candidateId: 'cand-first',
      }),
    ).toMatchObject({ ok: true, verifyOk: true });
    expect(
      await meshInvoke(fixture, 'executor', 'ascend_verify', {
        candidateId: 'cand-second',
      }),
    ).toMatchObject({ ok: true, verifyOk: true });
    expect(
      await meshInvoke(fixture, 'executor', 'ascend_profile', { candidateId: 'cand-first' }),
    ).toMatchObject({ ok: true });
    expect(
      await meshInvoke(fixture, 'spec', 'op_seal_baseline', { candidateId: 'cand-first' }),
    ).toMatchObject({ ok: true });

    const resets = eventsOfKind(events, 'router.progress_reset');
    expect(resets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: 'spec_freeze:v1', agentId: 'spec' }),
        expect.objectContaining({
          reason: 'verify_first_valid:cand-first',
          agentId: 'executor',
        }),
        expect.objectContaining({
          reason: 'profile_new_best:cand-first',
          agentId: 'executor',
        }),
        expect.objectContaining({
          reason: 'seal_baseline:gen-cand-first',
          agentId: 'spec',
        }),
      ]),
    );
    expect(
      resets.filter((event) => event.reason.startsWith('verify_first_valid:')),
    ).toHaveLength(1);
  });

  it('fuses idle chatter at maxAutoHops and resets hops via agent-specific progress', async () => {
    let meshRef!: ProjectAgentMesh;
    const turns: string[] = [];
    const idle = await createFixture({
      projectId: 'm4-hop-fuse',
      handler: async (_envelope, context) => {
        turns.push(`${context.agentId}#${context.agentCallIndex}`);
        if (context.agentId === 'coordinator') {
          await meshRef.invokeTool('coordinator', 'team_post', {
            body: '@spec 请开始本轮实现',
            subject: 'coordinator-dispatch',
          });
        } else if (context.agentId === 'spec') {
          await meshRef.invokeTool('spec', 'team_post', {
            body: '@coordinator 本轮无新进展，仅同步闲聊',
            subject: 'idle-chatter',
          });
        }
        return {
          status: 'completed',
          outputText: `${context.agentId} ok`,
          providerSessionId: `sess-${context.agentId}-${context.agentCallIndex}`,
        };
      },
    });
    meshRef = idle.mesh;
    idle.store.updateRouterLimits({ maxAutoHops: 2, maxConcurrentAgents: 4 });
    idle.mesh.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@coordinator 开始',
    });
    await idle.mesh.waitForIdle(15_000);
    expect(turns).toEqual(['coordinator#1', 'spec#1']);
    const fuseEvents = eventsOfKind(idle.events, 'router.hop_limit_reached');
    expect(fuseEvents).toHaveLength(1);
    expect(fuseEvents[0]).toMatchObject({
      fromAgentId: 'spec',
      toAgentIds: ['coordinator'],
      hopCount: 2,
    });
    const board = idle.store.listMessages({ channel: 'board', limit: 50 });
    expect(
      board.some(
        (message) =>
          message.fromAgentId === 'system' &&
          message.subject === '自动唤醒跳数熔断' &&
          message.body.includes('@user') &&
          message.body.includes('2 跳') &&
          message.requiresHumanReply === true,
      ),
    ).toBe(true);
    expect(idle.harness.callsByAgent.get('coordinator')).toHaveLength(1);

    let resetMeshRef!: ProjectAgentMesh;
    const hops: Array<{ agentId: string; call: number; hop: number | undefined }> = [];
    const reset = await createFixture({
      projectId: 'm4-hop-reset-agent',
      handler: async (_envelope, context) => {
        hops.push({
          agentId: context.agentId,
          call: context.agentCallIndex,
          hop: resetMeshRef.getOutboundHop(context.agentId),
        });
        if (context.agentId === 'coordinator' && context.agentCallIndex === 1) {
          await resetMeshRef.invokeTool('coordinator', 'team_post', {
            body: '@spec 请处理并反馈',
            subject: 'dispatch',
          });
        } else if (context.agentId === 'spec' && context.agentCallIndex === 1) {
          resetMeshRef.noteProgress('spec_progress', 'spec');
          await resetMeshRef.invokeTool('spec', 'team_post', {
            body: '@coordinator 已产出实质进展',
            subject: 'progress',
          });
        } else if (context.agentId === 'coordinator' && context.agentCallIndex === 2) {
          await resetMeshRef.invokeTool('coordinator', 'team_post', {
            body: '@user 全部完成',
            subject: 'done',
          });
        }
        return {
          status: 'completed',
          outputText: `${context.agentId} ok`,
          providerSessionId: `sess-${context.agentId}-${context.agentCallIndex}`,
        };
      },
    });
    resetMeshRef = reset.mesh;
    reset.store.updateRouterLimits({ maxAutoHops: 2, maxConcurrentAgents: 4 });
    reset.mesh.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@coordinator 开始',
    });
    await reset.mesh.waitForIdle(15_000);
    expect(hops).toEqual([
      { agentId: 'coordinator', call: 1, hop: 1 },
      { agentId: 'spec', call: 1, hop: 2 },
      { agentId: 'coordinator', call: 2, hop: 2 },
    ]);
    const resetBoard = reset.store.listMessages({ channel: 'board', limit: 50 });
    const progressMessage = resetBoard.find(
      (message) => message.fromAgentId === 'spec' && message.subject === 'progress',
    );
    expect(progressMessage?.hopCount).toBe(1);
    expect(
      reset.events.some(
        (event) =>
          event.kind === 'router.progress_reset' &&
          event.agentId === 'spec' &&
          event.reason === 'spec_progress',
      ),
    ).toBe(true);
    expect(eventsOfKind(reset.events, 'router.hop_limit_reached')).toHaveLength(0);
  });

  it('uses a one-shot global progress reset and still fuses subsequent idle chatter', async () => {
    let meshRef!: ProjectAgentMesh;
    const hops: Array<{ agentId: string; call: number; hop: number | undefined }> = [];
    const fixture = await createFixture({
      projectId: 'm4-hop-reset-global',
      handler: async (_envelope, context) => {
        hops.push({
          agentId: context.agentId,
          call: context.agentCallIndex,
          hop: meshRef.getOutboundHop(context.agentId),
        });
        if (context.agentId === 'coordinator' && context.agentCallIndex === 1) {
          await meshRef.invokeTool('coordinator', 'team_post', {
            body: '@spec 请启动实验',
            subject: 'dispatch',
          });
        } else if (context.agentId === 'spec' && context.agentCallIndex === 1) {
          meshRef.noteProgress('global_gain');
          await meshRef.invokeTool('spec', 'team_post', {
            body: '@coordinator 全局进展已就绪',
            subject: 'global-progress',
          });
        } else if (context.agentId === 'coordinator' && context.agentCallIndex === 2) {
          await meshRef.invokeTool('coordinator', 'team_post', {
            body: '@spec 请继续下一轮',
            subject: 'follow-up',
          });
        } else if (context.agentId === 'spec' && context.agentCallIndex === 2) {
          await meshRef.invokeTool('spec', 'team_post', {
            body: '@coordinator 后续只是空转闲聊',
            subject: 'post-progress-idle',
          });
        }
        return {
          status: 'completed',
          outputText: `${context.agentId} ok`,
          providerSessionId: `sess-${context.agentId}-${context.agentCallIndex}`,
        };
      },
    });
    meshRef = fixture.mesh;
    fixture.store.updateRouterLimits({ maxAutoHops: 2, maxConcurrentAgents: 4 });
    fixture.mesh.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@coordinator 开始',
    });
    await fixture.mesh.waitForIdle(15_000);

    expect(hops).toEqual([
      { agentId: 'coordinator', call: 1, hop: 1 },
      { agentId: 'spec', call: 1, hop: 2 },
      { agentId: 'coordinator', call: 2, hop: 1 },
      { agentId: 'spec', call: 2, hop: 2 },
    ]);
    const resetEvents = eventsOfKind(fixture.events, 'router.progress_reset');
    expect(resetEvents).toHaveLength(1);
    expect(resetEvents[0]).toMatchObject({ reason: 'global_gain' });
    expect('agentId' in (resetEvents[0] as unknown as Json)).toBe(false);
    const fuseEvents = eventsOfKind(fixture.events, 'router.hop_limit_reached');
    expect(fuseEvents).toHaveLength(1);
    expect(fuseEvents[0]).toMatchObject({
      fromAgentId: 'spec',
      toAgentIds: ['coordinator'],
      hopCount: 2,
    });
    expect(fixture.harness.callsByAgent.get('coordinator')).toHaveLength(2);
    expect(fixture.harness.callsByAgent.get('spec')).toHaveLength(2);
  });

  it('appends the TileLang strategy playbook to the coder static brief', async () => {
    const fixture = await createFixture({
      projectId: 'm4-playbook-tilelang',
      kernelLanguage: 'tilelang',
    });
    fixture.mesh.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@executor 请按策略开始 TileLang 实验',
    });
    await fixture.mesh.waitForIdle(15_000);
    const envelope = fixture.harness.callsByAgent.get('executor')?.[0];
    expect(envelope).toBeDefined();
    const brief = envelope!.staticBriefMarkdown;
    expect(brief).toContain('# MultiOps Agent Mesh 成员简报');
    expect(brief).toContain('## 自迭代策略 Playbook');
    expect(brief.indexOf('## 自迭代策略 Playbook')).toBeGreaterThan(
      brief.indexOf('# MultiOps Agent Mesh 成员简报'),
    );
    for (const snippet of [
      'op_context(action="leaderboard")',
      'op_context(action="annotate")',
      'op_context(action="diff")',
      'op_context(action="rag_record")',
      'fidelityTier=r0_smoke|r1_fast|r2_full',
      'op_deliver',
      'ragHints',
      'gate.rag_recorded',
      'T.Kernel',
      'T.alloc_shared',
      'T.alloc_fragment',
      'T.copy',
      'T.gemm',
      'T.Pipelined',
      'torch_npu',
      'aclnn',
      'Coder 职责',
      '跨分支经验迁移',
      'MFU / MBU Roofline 上限与对照',
      't_compute_floor',
      't_mem_floor',
      't_floor_us',
      'MFU%',
      'MBU%',
    ]) {
      expect(brief).toContain(snippet);
    }

    const coordinatorPlaybook = buildStrategyPlaybook({
      templateId: 'standard-operator',
      kernelLanguage: 'tilelang',
      agentId: 'coordinator',
      roleSummary: '总控',
    });
    expect(coordinatorPlaybook).toContain('## 自迭代策略 Playbook');
    expect(coordinatorPlaybook).toContain('Coordinator 职责');
    expect(coordinatorPlaybook).toContain('T.Pipelined');
    expect(coordinatorPlaybook).toContain('MFU / MBU Roofline 上限');
    expect(coordinatorPlaybook).toContain('@leader');
    expect(coordinatorPlaybook).toContain('默认收敛门槛');

    const leaderPlaybook = buildStrategyPlaybook({
      templateId: 'standard-operator',
      kernelLanguage: 'ascendc',
      agentId: 'leader',
    });
    expect(leaderPlaybook).toContain('Leader 职责');
    expect(leaderPlaybook).toContain('MFU% / MBU%');
    expect(leaderPlaybook).toContain('MFU/MBU Roofline');
    expect(leaderPlaybook).toContain('msprof');
    expect(leaderPlaybook).toContain('ascend_run(action="seal_baseline")');
    expect(leaderPlaybook).toContain('op_context(action="leaderboard")');
    expect(leaderPlaybook).toContain('workspaceWrite=false');
    expect(leaderPlaybook).toContain('默认收敛门槛');
    expect(leaderPlaybook).toContain('禁止首版跑绿后直接草率交付');

    const profilerPlaybook = buildStrategyPlaybook({
      templateId: 'standard-operator',
      kernelLanguage: 'ascendc',
      agentId: 'profiler-1',
    });
    expect(profilerPlaybook).toContain('Profiler 职责');
    expect(profilerPlaybook).toContain('MFU / MBU Roofline');
    expect(profilerPlaybook).toContain('t_floor_us');

    const blackboxPlaybook = buildStrategyPlaybook({
      templateId: 'forgekernel-blackbox',
      kernelLanguage: 'ascendc',
      agentId: 'executor',
    });
    expect(blackboxPlaybook).toContain('黑盒跨分支对比');
    expect(blackboxPlaybook).toContain('跨代封存规则');
    expect(blackboxPlaybook).toContain('Coder 职责');
    expect(blackboxPlaybook).toContain('Ascend C 关键约束');
    expect(blackboxPlaybook).not.toContain('跨分支经验迁移');
  });
});

describe('M4 daemon wiring: hardware review/probe and correctness monitor gates', () => {
  it('wires independent read-only hw reviewer and controlled probe runner, quarantining without a reviewer', async () => {
    const reviewerJson = JSON.stringify({
      verdict: 'certified',
      operatorAgnostic: true,
      zeroSourceLeak: true,
      evidenceSufficient: true,
      reason: 'Operator-agnostic mechanism reviewed independently.',
    });
    const { server, harness, daemon } = await setupDaemon({
      handler: async (envelope) => {
        if (envelope.permissionMode === 'read_only') {
          return {
            status: 'completed',
            outputText: `review:\n${reviewerJson}`,
            providerSessionId: 'sess-reviewer',
          };
        }
        return {
          status: 'completed',
          outputText: 'ok',
          providerSessionId: 'sess-task',
        };
      },
    });
    const { mesh, layout } = await createDaemonTask(server, daemon, 'm4-hw-review');
    const draftBase = {
      arch: 'dav-3510',
      soc: 'Ascend950DT_9582',
      cannVersion: '8.5.0',
      title: 'UB 双缓冲流水机理',
      mechanism: '使用 ping-pong UB 缓冲让下一块数据的 MTE2 搬运与当前块 Vector 计算重叠，从而缩短流水线气泡。',
      applicability: ['Elementwise 算子', 'Vector 计算主导的融合算子'],
      triggerSymptoms: ['mteRatio 偏高且 bubbleRatio 偏高', 'msprof 显示 Vector 空等搬运'],
      minimalExample: '// 预取下一块到 ping/pong UB\n// 使用事件同步确保消费完成后再复用缓冲',
      limitations: ['UB 容量不足时需减小 tile 尺寸'],
    };

    const staticEntry = obj(
      await mesh.invokeTool('spec', 'op_hw_kb_submit', { draft: { ...draftBase } }),
    );
    expect(staticEntry).toMatchObject({ status: 'certified', lintWarnings: [] });
    const staticProbe = obj(staticEntry.probeResult);
    expect(staticProbe).toMatchObject({
      passed: true,
      command: 'no-probe (static lint + independent LLM review)',
    });
    expect(String(staticProbe.probeId)).toMatch(/-static$/);
    expect(obj(staticEntry.review).verdict).toBe('certified');
    expect(harness.calls).toHaveLength(1);
    const envelope = harness.calls[0]!;
    expect(envelope.role).toBe('stage3_verify');
    expect(envelope.permissionMode).toBe('read_only');
    expect(envelope.workingDirectory).toBe(layout.taskDir);
    expect(envelope.readOnlyPaths).toEqual([layout.frozenDir]);
    expect(envelope.staticBriefMarkdown).toBe(
      'You are an independent hardware mechanism reviewer. Return strict JSON only.',
    );
    expect(envelope.perTurnPrompt).toContain('# Independent Hardware Mechanism Review');
    expect(envelope.perTurnPrompt).toContain(`## Entry ${String(staticEntry.id)}`);
    expect(envelope.abortSignal).toBeInstanceOf(AbortSignal);

    const mockEntry = obj(
      await mesh.invokeTool('spec', 'op_hw_kb_submit', {
        draft: {
          ...draftBase,
          title: 'UB 双缓冲流水机理（mock probe）',
          probeCommand: 'mock-probe --check',
        },
      }),
    );
    expect(mockEntry).toMatchObject({ status: 'certified' });
    const mockProbe = obj(mockEntry.probeResult);
    expect(mockProbe).toMatchObject({
      passed: true,
      command: 'mock-probe --check',
    });
    expect(String(mockProbe.probeId)).toMatch(/-mock$/);
    expect(harness.calls).toHaveLength(2);

    const rejectedEntry = obj(
      await mesh.invokeTool('spec', 'op_hw_kb_submit', {
        draft: {
          ...draftBase,
          title: 'UB 双缓冲流水机理（rejected probe）',
          probeCommand: 'echo ok && rm -rf /',
        },
      }),
    );
    expect(rejectedEntry.status).toBe('quarantined');
    expect(rejectedEntry.review).toBeUndefined();
    const rejectedProbe = obj(rejectedEntry.probeResult);
    expect(rejectedProbe).toMatchObject({
      passed: false,
      metrics: { rejected: 1 },
    });
    expect(String(rejectedProbe.probeId)).toMatch(/-rejected$/);
    expect(harness.calls).toHaveLength(2);

    const emptyRegistry = {
      resolveForRole: () => {
        throw new Error('no harness available');
      },
      get: () => undefined,
      require: () => {
        throw new Error('no harness available');
      },
      list: () => [],
    } as unknown as AgentHarnessRegistry;
    const noHarness = await setupDaemon({ harnessRegistry: emptyRegistry });
    const noReviewerTask = await createDaemonTask(
      noHarness.server,
      noHarness.daemon,
      'm4-hw-no-reviewer',
    );
    const noReviewerEntry = obj(
      await noReviewerTask.mesh.invokeTool('spec', 'op_hw_kb_submit', {
        draft: {
          ...draftBase,
          title: 'UB 双缓冲流水机理（无独立评审）',
        },
      }),
    );
    expect(noReviewerEntry.status).toBe('quarantined');
    expect(obj(noReviewerEntry.probeResult).passed).toBe(true);
    expect(obj(noReviewerEntry.review)).toMatchObject({
      reviewer: 'llm',
      verdict: 'quarantined',
      operatorAgnostic: false,
      zeroSourceLeak: false,
      evidenceSufficient: false,
    });
    expect(String(obj(noReviewerEntry.review).reason)).toContain(
      'no independent reviewer harness is available',
    );
    expect(noHarness.harness.calls).toHaveLength(0);
  });

  it('runs the independent CorrectnessMonitor on delivery and blocks Alarm with no delivery report', async () => {
    const okDaemon = await setupDaemon();
    const okTask = await createDaemonTask(okDaemon.server, okDaemon.daemon, 'm4-correctness-ok');
    await freezeSpec(okTask.mesh, 'm4-correctness-ok');
    await okTask.mesh.invokeTool('executor', 'op_init_workspace', {});
    await okTask.mesh.invokeTool('executor', 'ascend_build', {});
    expect(
      await okTask.mesh.invokeTool('executor', 'ascend_verify', {
        candidateId: 'cand-executor-v1',
      }),
    ).toMatchObject({ ok: true, verifyOk: true });
    const delivered = obj(
      await okTask.mesh.invokeTool('spec', 'op_deliver', {
        candidateId: 'cand-executor-v1',
      }),
    );
    expect(delivered).toMatchObject({
      ok: true,
      delivered: true,
      candidateId: 'cand-executor-v1',
    });
    const correctness = obj(delivered.correctness);
    expect(correctness.verdict).toBe('Info');
    expect(correctness.checkedProfiles).toEqual([
      'base',
      'repeat',
      'seed1',
      'seed2',
      'tiny_amp',
      'spikes',
      'zero_block',
      'const_rows',
    ]);
    expect(correctness.alarms).toEqual([]);
    const okReport = JSON.parse(
      await fs.readFile(path.join(okTask.layout.deliveryDir, 'verification_report.json'), 'utf8'),
    ) as Json;
    expect(obj(okReport.correctness)).toMatchObject({ verdict: 'Info' });
    const okLogRaw = await fs.readFile(
      path.join(okTask.layout.taskDir, 'stage2', 'correctness_monitor.jsonl'),
      'utf8',
    );
    const okLogLines = okLogRaw
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as Json);
    expect(okLogLines.some((line) => line.verdict === 'Info')).toBe(true);

    const alarmToolchain = new AlarmMarkerToolchain();
    const alarmDaemon = await setupDaemon({ toolchainPort: alarmToolchain });
    const alarmTask = await createDaemonTask(
      alarmDaemon.server,
      alarmDaemon.daemon,
      'm4-correctness-alarm',
    );
    await freezeSpec(alarmTask.mesh, 'm4-correctness-alarm');
    await alarmTask.mesh.invokeTool('executor', 'op_init_workspace', {});
    const coder = alarmTask.mesh.getMember('executor');
    expect(coder).toBeDefined();
    const kernelPath = path.join(coder!.worktreePath, 'op_kernel', 'vector_add.cpp');
    const originalSource = await fs.readFile(kernelPath, 'utf8');
    await fs.writeFile(kernelPath, `// MOCK_CORRECTNESS_ALARM\n${originalSource}`, 'utf8');
    await alarmTask.mesh.invokeTool('executor', 'ascend_build', {});
    const alarmVerify = obj(
      await alarmTask.mesh.invokeTool('executor', 'ascend_verify', {
        candidateId: 'cand-executor-v1',
      }),
    );
    expect(alarmVerify).toMatchObject({ ok: true, verifyOk: true });
    const storedCandidate = alarmTask.mesh.snapshot().candidates.find(
      (candidate) => candidate.candidateId === 'cand-executor-v1',
    );
    expect(storedCandidate).toBeDefined();
    expect((storedCandidate!.verificationEvidence as Json | undefined)?.forceAlarm).toBe(true);

    let deliveryError: unknown;
    try {
      await alarmTask.mesh.invokeTool('spec', 'op_deliver', {
        candidateId: 'cand-executor-v1',
      });
    } catch (err) {
      deliveryError = err;
    }
    expect(deliveryError).toBeInstanceOf(Error);
    const message = (deliveryError as Error).message;
    expect(message).toContain('independent correctness monitor raised Alarm');
    expect(message).toContain('explicit alarm flag in verification evidence');
    const alarmCandidate = alarmTask.mesh.snapshot().candidates.find(
      (candidate) => candidate.candidateId === 'cand-executor-v1',
    );
    expect(alarmCandidate?.statusTag).not.toBe('delivered');
    await expect(
      fs.stat(path.join(alarmTask.layout.deliveryDir, 'verification_report.json')),
    ).rejects.toThrow();
    const alarmLog = await fs.readFile(
      path.join(alarmTask.layout.taskDir, 'stage2', 'correctness_monitor.jsonl'),
      'utf8',
    );
    expect(alarmLog).toContain('"verdict":"Alarm"');
    expect(alarmLog).toContain('explicit alarm flag in verification evidence');
  });
});
