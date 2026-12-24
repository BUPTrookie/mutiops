import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  TaskMetaSchema,
  type FrozenSpecContract,
  type MeshEvent,
  type StandardAgentEvent,
  type TaskMeta,
} from '@multiops/contracts';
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

async function freezeSpec(
  mesh: ProjectAgentMesh,
  projectId: string,
  overrides: { mathSpec?: string; cases?: Record<string, unknown> } = {},
) {
  return (await mesh.invokeTool('spec', 'op_spec_freeze', {
    contract: makeContract(projectId, overrides.mathSpec),
    goldenScriptContent: 'import numpy as np\n\ndef golden(x, y):\n    return x + y\n',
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

    // Tool exposure: coordinator gets full operator set; coder lacks privileged gates.
    const coordinatorTools = toolNames(mesh, 'coordinator');
    for (const name of [
      'op_spec_get',
      'op_spec_freeze',
      'op_init_workspace',
      'ascend_build',
      'ascend_verify',
      'ascend_profile',
      'op_seal_baseline',
      'op_rag_query',
      'op_hw_kb_submit',
      'op_deliver',
      'team_post',
      'team_spawn',
    ]) {
      expect(coordinatorTools).toContain(name);
    }
    const coderTools = toolNames(mesh, 'executor');
    expect(coderTools).toContain('op_init_workspace');
    expect(coderTools).toContain('ascend_verify');
    expect(coderTools).not.toContain('op_spec_freeze');
    expect(coderTools).not.toContain('op_deliver');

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
      mesh.invokeTool('verifier', 'op_deliver', { candidateId: 'cand-executor-v1' }),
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

    const delivered = (await mesh.invokeTool('verifier', 'op_deliver', {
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
      deliveredByAgentId: 'verifier',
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
          event.agentId === 'verifier' &&
          event.specVersion === 2 &&
          event.exportedDir === exportedDir,
      ),
    ).toBe(true);

    const board = store.listMessages({ channel: 'board', limit: 200 });
    expect(
      board.some(
        (message) =>
          message.fromAgentId === 'verifier' &&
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
      candidateId: 'cand-executor-v1',
      specVersion: 1,
    });
    const profile = (await mesh.invokeTool('executor', 'ascend_profile', {})) as Record<
      string,
      unknown
    >;
    expect(profile.ok).toBe(true);

    // Verifier seals the baseline: black-box SealedRef + source-leak-free SASS summary.
    const sealed = (await mesh.invokeTool('verifier', 'op_seal_baseline', {})) as Record<
      string,
      unknown
    >;
    expect(sealed).toMatchObject({
      ok: true,
      genId: 'gen-cand-executor-v1',
      disasmVerdict: 'ASM-OK',
      sourceLeakFree: true,
    });
    expect(String(sealed.summary)).toContain('黑盒基线已封存');
    expect(String(sealed.summary)).toContain('指令数=');
    const sealedRef = sealed.sealedRef as Record<string, unknown>;
    expect(sealedRef).toMatchObject({
      genId: 'gen-cand-executor-v1',
      sourceCandidateRef: 'cand-executor-v1',
      disasmStatus: 'ASM-OK',
    });
    expect((sealed.candidate as Record<string, unknown>).sealedGenId).toBe(
      'gen-cand-executor-v1',
    );
    const sealedCandidate = store.getCandidate('cand-executor-v1');
    expect(sealedCandidate).toMatchObject({
      sealedGenId: 'gen-cand-executor-v1',
      disasmVerdict: 'ASM-OK',
    });
    expect(
      events.some(
        (event) =>
          event.kind === 'gate.sealed' &&
          event.candidateId === 'cand-executor-v1' &&
          event.genId === 'gen-cand-executor-v1',
      ),
    ).toBe(true);

    // Profiling after sealing benchmarks against the latest sealed baseline.
    const paired = (await mesh.invokeTool('executor', 'ascend_profile', {})) as Record<
      string,
      unknown
    >;
    expect(paired.ok).toBe(true);
    expect(paired.sealedRefGenId).toBe('gen-cand-executor-v1');
    expect(typeof paired.ratioVsSealedRef).toBe('number');
    expect(Number(paired.ratioVsSealedRef)).toBeGreaterThan(0);
    expect(store.getCandidate('cand-executor-v1')?.ratioVsSealedRef).toBeGreaterThan(0);

    // Verifier can deliver the sealed candidate and the blackbox board summary is visible.
    const delivered = (await mesh.invokeTool('verifier', 'op_deliver', {})) as Record<
      string,
      unknown
    >;
    expect(delivered).toMatchObject({
      ok: true,
      delivered: true,
      candidateId: 'cand-executor-v1',
    });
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

    const sealed = (await mesh.invokeTool('verifier', 'op_seal_baseline', {})) as Record<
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

    const delivered = (await mesh.invokeTool('verifier', 'op_deliver', {})) as Record<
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

    const submitted = (await mesh.invokeTool('verifier', 'op_hw_kb_submit', {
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
