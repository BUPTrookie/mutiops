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
  SealedArtifactStore,
  TaskWorkspaceManager,
  type TaskWorkspaceLayout,
} from '@multiops/workspace-manager';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FORGEKERNEL_WHITEBOX_BRIEF_SECTION,
  ProjectAgentMesh,
  buildStrategyPlaybook,
  createDefaultMeshMembers,
  resolveMeshTemplate,
  templateSkeletonOnlyForAgent,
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

function makeContract(taskId: string): Record<string, unknown> {
  return {
    schemaVersion: '1.0',
    taskId,
    operatorName: 'VectorAdd',
    operatorCategory: 'elementwise',
    mathSpec: 'z[i] = x[i] + y[i]',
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
  meshTemplate: 'standard-operator' | 'forgekernel-blackbox' | 'forgekernel-whitebox';
  referenceMode: 'source' | 'blackbox';
}): TaskMeta {
  return TaskMetaSchema.parse({
    schemaVersion: '1.0',
    taskId: options.projectId,
    operatorName: 'VectorAdd',
    requirementPrompt: '实现 VectorAdd 算子',
    config: {
      executionMode: 'mesh',
      meshTemplate: options.meshTemplate,
      kernelLanguage: 'ascendc',
      roleBindings: [
        { role: 'coordinator', instanceId: 'whitebox-mock-harness', presetId: 'claude-code' },
      ],
      budgetLimit: { maxEvals: 20, maxBranchesK: 1, maxWallClockMs: 120_000 },
      deliveryMode: { kind: 'budget_optimal' },
      strategyOptions: { referenceMode: options.referenceMode },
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

class QuietMockHarness implements AgentHarnessInstance {
  readonly instanceId = 'whitebox-mock-harness';
  readonly presetId = 'claude-code';
  readonly protocolDriver = 'stream-json' as const;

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
    let settled = false;
    let settleResult!: (result: AgentExecutionResult) => void;
    const resultPromise = new Promise<AgentExecutionResult>((resolve) => {
      settleResult = resolve;
    });
    const finish = (result: AgentExecutionResult): void => {
      if (settled) return;
      settled = true;
      settleResult(result);
    };
    Promise.resolve()
      .then(() =>
        finish({
          status: 'completed',
          outputText: `${envelope.envOverrides?.MULTIOPS_AGENT_ID ?? 'member'} completed`,
          providerSessionId: `sess-${envelope.dispatchId}`,
        }),
      )
      .catch((err: unknown) =>
        finish({
          status: 'failed',
          outputText: '',
          errorMessage: err instanceof Error ? err.message : String(err),
        }),
      );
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

interface WhiteboxFixture {
  projectId: string;
  projectDir: string;
  layout: TaskWorkspaceLayout;
  template: ResolvedMeshTemplate;
  meta: TaskMeta;
  store: MeshStore;
  mesh: ProjectAgentMesh;
  events: MeshEvent[];
  toolchain: MockAscendToolchainRunner;
}

async function createFixture(options: {
  projectId: string;
  templateId: 'standard-operator' | 'forgekernel-blackbox' | 'forgekernel-whitebox';
  referenceMode?: 'source' | 'blackbox';
}): Promise<WhiteboxFixture> {
  const { projectId } = options;
  const projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-whitebox-'));
  tempDirs.push(projectDir);
  const layout = new TaskWorkspaceManager(projectDir).getLayout(projectId);
  await fs.mkdir(layout.frozenDir, { recursive: true });
  await fs.mkdir(layout.stage2Dir, { recursive: true });
  await fs.mkdir(layout.taskDir, { recursive: true });
  const referenceMode = options.referenceMode ?? 'source';
  const template = resolveMeshTemplate({
    templateId: options.templateId,
    referenceMode,
    frozenDir: layout.frozenDir,
    sealedDir: path.join(layout.stage2Dir, 'sealed'),
  });
  const meta = makeTaskMeta({ projectId, meshTemplate: options.templateId, referenceMode });
  const events: MeshEvent[] = [];
  const store = new MeshStore(layout, { onEvent: (event) => events.push(event) });
  const coderWorktreePath = path.join(projectDir, 'worktrees', 'executor');
  await fs.mkdir(coderWorktreePath, { recursive: true });
  const members = createDefaultMeshMembers({
    worktreePath: layout.taskDir,
    harnessPresetId: 'claude-code',
    template,
    isolatedWorktreeByAgent: {
      'executor': { worktreePath: coderWorktreePath, branchId: `mesh/${projectId}/executor` },
    },
  });
  for (const member of members) {
    await fs.mkdir(member.worktreePath, { recursive: true });
    store.upsertMember(member);
  }
  const toolchain = new MockAscendToolchainRunner();
  const operator: OperatorRuntimeOptions = {
    taskMeta: meta,
    layout,
    toolchain,
    template,
    leaseManager: new NpuDeviceLeaseManager({ deviceIds: [0] }),
  };
  const mesh = new ProjectAgentMesh({
    store,
    resolveHarness: () => new QuietMockHarness(),
    template,
    operator,
    defaultWorktreeRoot: layout.taskDir,
    defaultHarnessPresetId: 'claude-code',
    allocateWorktree: async ({ agentId, branchId }) => {
      const worktreePath = path.join(projectDir, 'worktrees', agentId);
      await fs.mkdir(worktreePath, { recursive: true });
      return { worktreePath, branchId: branchId ?? `mesh/${projectId}/${agentId}` };
    },
  });
  meshes.push(mesh);
  return { projectId, projectDir, layout, template, meta, store, mesh, events, toolchain };
}

async function freezeSpec(mesh: ProjectAgentMesh, projectId: string) {
  return (await mesh.invokeTool('spec', 'op_spec_freeze', {
    contract: makeContract(projectId),
    goldenScriptContent: 'import numpy as np\n\ndef golden(x, y):\n    return x + y\n',
    testCasesContent: makeTestCases(),
  })) as Record<string, unknown>;
}

async function writeFile(root: string, relPath: string, content: string): Promise<void> {
  const abs = path.join(root, ...relPath.split('/'));
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content, 'utf8');
}

async function prepareVerifiedCandidate(
  fixture: WhiteboxFixture,
  taskId: string,
  agentId = 'executor',
): Promise<Record<string, unknown>> {
  const { mesh, store } = fixture;
  await freezeSpec(mesh, taskId);
  const init = (await mesh.invokeTool(agentId, 'op_init_workspace', {})) as Record<
    string,
    unknown
  >;
  expect(init.ok).toBe(true);
  const member = store.getMember(agentId)!;
  const kernelPath = path.join(member.worktreePath, 'op_kernel', 'vector_add.cpp');
  const kernelSource = await fs.readFile(kernelPath, 'utf8');
  await fs.writeFile(
    kernelPath,
    `${kernelSource}\n// whitebox-v1-source-snapshot\n`,
    'utf8',
  );
  const build = (await mesh.invokeTool(agentId, 'ascend_build', {})) as Record<string, unknown>;
  expect(build.ok).toBe(true);
  const verified = (await mesh.invokeTool(agentId, 'ascend_verify', {})) as Record<
    string,
    unknown
  >;
  expect(verified).toMatchObject({ ok: true, verifyOk: true, antiCheatClean: true });
  const profile = (await mesh.invokeTool(agentId, 'ascend_profile', {})) as Record<
    string,
    unknown
  >;
  expect(profile.ok).toBe(true);
  return verified;
}

describe('forgekernel-whitebox template policy', () => {
  it('allows sealed source reads, protects golden_reference and exposes whitebox brief/playbook', () => {
    const template = resolveMeshTemplate({
      templateId: 'forgekernel-whitebox',
      referenceMode: 'blackbox',
      frozenDir: '/tmp/frozen',
      sealedDir: '/tmp/stage2/sealed',
    });
    expect(template.id).toBe('forgekernel-whitebox');
    expect(template.referenceMode).toBe('source');
    expect(template.isolatedWorkerDeniedReadPaths).toEqual([]);
    expect(template.isolatedWorkerDeniedGlobs).toEqual(['**/frozen/golden_reference.py']);
    expect(template.coordinatorDeniedReadPaths).toEqual([]);
    expect(template.coordinatorDeniedGlobs).toEqual([]);
    expect(template.briefSection).toBe(FORGEKERNEL_WHITEBOX_BRIEF_SECTION);
    expect(template.briefSection).toContain('op_context(action="sealed_source")');
    expect(template.briefSection).toContain('ratioVsSealedRef');
    expect(template.briefSection).toContain('ARCH_REF');
    expect(template.briefSection).toContain('golden_reference.py');
    expect(template.briefSection).toContain('aclnn');
    expect(template.briefSection).toContain('torch_npu');
    expect(
      templateSkeletonOnlyForAgent(template, {
        agentId: 'executor',
        roleProfile: 'coder',
        permissions: { isolationLevel: 'blackbox' },
      }),
    ).toBe(false);
    const playbook = buildStrategyPlaybook({
      templateId: 'forgekernel-whitebox',
      agentId: 'executor',
      roleProfile: 'coder',
      kernelLanguage: 'ascendc',
    });
    expect(playbook).toContain('op_context(action="sealed_source")');
    expect(playbook).toContain('op_context(action="diff")');
    expect(playbook).toContain('ascend_run(action="profile", compareSealed=true)');
    expect(playbook).toContain('ratioVsSealedRef');
    expect(playbook).toContain('M1');
    expect(playbook).toContain('M0');
    expect(playbook).toContain('ascend_run(action="promote", sourceGenId=');
  });

  it('applies whitebox permissions to default coders while keeping sealed paths readable', async () => {
    const fixture = await createFixture({
      projectId: 'whitebox-perms',
      templateId: 'forgekernel-whitebox',
    });
    const { store, layout, template, mesh } = fixture;
    const frozenDir = path.resolve(layout.frozenDir);
    const sealedDir = path.resolve(path.join(layout.stage2Dir, 'sealed'));
    for (const agentId of ['executor', 'coordinator', 'spec']) {
      const member = store.getMember(agentId)!;
      const deniedPaths = member.permissions.deniedReadPaths ?? [];
      expect(deniedPaths).not.toContain(frozenDir);
      expect(deniedPaths).not.toContain(sealedDir);
      expect(member.permissions.deniedGlobs ?? []).not.toContain('**/sealed/**');
      expect(member.permissions.deniedGlobs ?? []).not.toContain('**/ref_bin/**');
    }
    expect(store.getMember('executor')!.permissions.deniedGlobs).toEqual([
      '**/frozen/golden_reference.py',
    ]);
    expect(store.getMember('coordinator')!.permissions.deniedGlobs ?? []).toEqual([]);
    expect(
      templateSkeletonOnlyForAgent(template, store.getMember('executor')!),
    ).toBe(false);
    await freezeSpec(mesh, 'whitebox-perms');
    const init = (await mesh.invokeTool('executor', 'op_init_workspace', {})) as Record<
      string,
      unknown
    >;
    expect(init).toMatchObject({ ok: true, skeletonOnly: false });
    const kernelPath = path.join(
      store.getMember('executor')!.worktreePath,
      'op_kernel',
      'vector_add.cpp',
    );
    expect(await fs.readFile(kernelPath, 'utf8')).toContain('CopyIn');
  });
});

describe('forgekernel-whitebox cross-generation source collaboration', () => {
  it('archives baseline source, exposes source reads, diffs source and supports warm-start promotion', async () => {
    const fixture = await createFixture({
      projectId: 'whitebox-flow',
      templateId: 'forgekernel-whitebox',
    });
    const { mesh, store, layout, projectId } = fixture;
    await prepareVerifiedCandidate(fixture, projectId);

    const sealed = (await mesh.invokeTool('spec', 'op_seal_baseline', {})) as Record<
      string,
      unknown
    >;
    expect(sealed).toMatchObject({
      ok: true,
      genId: 'gen-cand-executor-v1',
      disasmVerdict: 'ASM-OK',
      sourceLeakFree: true,
    });
    const genId = String(sealed.genId);
    const sealedStore = new SealedArtifactStore(layout.stage2Dir);
    const archivedKernelPath = path.join(sealedStore.getGenerationDir(genId), 'src', 'op_kernel', 'vector_add.cpp');
    const archivedKernel = await fs.readFile(archivedKernelPath, 'utf8');
    expect(archivedKernel).toContain('// whitebox-v1-source-snapshot');
    expect((await sealedStore.loadManifest(genId))?.sourceFiles).toEqual(
      expect.arrayContaining(['op_kernel/vector_add.cpp', 'CMakeLists.txt']),
    );

    // Latest generation defaults, list-only, targeted file and traversal guards.
    const latest = (await mesh.invokeTool('executor', 'op_sealed_source_read', {})) as Record<
      string,
      unknown
    >;
    expect(latest).toMatchObject({
      ok: true,
      genId,
      disasmStatus: 'ASM-OK',
      listOnly: false,
      truncated: false,
    });
    expect(typeof latest.referenceLatencyUs).toBe('number');
    expect(latest.files as string[]).toEqual(
      expect.arrayContaining([
        'CMakeLists.txt',
        'op_host/vector_add_tiling.h',
        'op_kernel/vector_add.cpp',
      ]),
    );
    expect((latest.contents as Record<string, string>)['op_kernel/vector_add.cpp']).toBe(
      archivedKernel,
    );

    const listOnly = (await mesh.invokeTool('executor', 'op_sealed_source_read', {
      genId,
      listOnly: true,
    })) as Record<string, unknown>;
    expect(listOnly).toMatchObject({ ok: true, genId, listOnly: true, truncated: false });
    expect(listOnly.files as string[]).toContain('op_kernel/vector_add.cpp');
    expect(listOnly.contents).toEqual({});

    const single = (await mesh.invokeTool('executor', 'op_sealed_source_read', {
      genId,
      filePath: 'op_kernel/vector_add.cpp',
    })) as Record<string, unknown>;
    expect(single.files).toEqual(['op_kernel/vector_add.cpp']);
    expect(single.contents).toEqual({ 'op_kernel/vector_add.cpp': archivedKernel });

    await expect(
      mesh.invokeTool('executor', 'op_sealed_source_read', {
        genId,
        filePath: '../index.json',
      }),
    ).rejects.toThrow(/Invalid arguments for op_sealed_source_read/);
    await expect(
      mesh.invokeTool('executor', 'op_sealed_source_read', { genId: '../gen-x' }),
    ).rejects.toThrow(/Invalid arguments for op_sealed_source_read: invalid genId/);
    await expect(
      mesh.invokeTool('executor', 'op_sealed_source_read', { genId: 'gen-missing' }),
    ).rejects.toThrow(/sealed generation "gen-missing" not found/);

    // Spawn a second isolated coder and warm-start it from the sealed source generation.
    await mesh.invokeTool('coordinator', 'team_spawn', {
      agentId: 'coder-2',
      roleProfile: 'coder',
      roleSummary: '明盒二号实现',
      brief: '基于上一代源码热启动',
    });
    await mesh.waitForIdle(15_000);
    const coder2 = store.getMember('coder-2')!;
    expect(coder2.worktreePath).not.toBe(store.getMember('executor')!.worktreePath);

    const promoted = (await mesh.invokeTool('coder-2', 'op_branch_promote', {
      sourceGenId: genId,
      reason: '明盒热启动',
    })) as Record<string, unknown>;
    expect(promoted).toMatchObject({
      ok: true,
      sourceGenId: genId,
      targetAgentId: 'coder-2',
      antiCheatClean: true,
    });
    expect(promoted.copiedFiles as string[]).toEqual(
      expect.arrayContaining(['CMakeLists.txt', 'op_kernel/vector_add.cpp']),
    );
    const coder2KernelPath = path.join(coder2.worktreePath, 'op_kernel', 'vector_add.cpp');
    expect(await fs.readFile(coder2KernelPath, 'utf8')).toBe(archivedKernel);
    expect(
      await fs
        .stat(path.join(coder2.worktreePath, 'frozen'))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);

    // Source-level diff is available under whitebox after coder-2 evolves it.
    await fs.writeFile(coder2KernelPath, `${archivedKernel}\n// coder-2 m1 tuning\n`, 'utf8');
    const verified2 = (await mesh.invokeTool('coder-2', 'ascend_verify', {})) as Record<
      string,
      unknown
    >;
    expect(verified2).toMatchObject({
      ok: true,
      candidateId: 'cand-coder-2-v1',
      antiCheatClean: true,
    });
    const diff = (await mesh.invokeTool('coder-2', 'op_candidate_diff', {
      candidateA: 'cand-executor-v1',
      candidateB: 'cand-coder-2-v1',
    })) as Record<string, unknown>;
    expect(diff).toMatchObject({
      ok: true,
      diffScope: 'metrics_disasm_source',
    });
    const sourceDiff = diff.sourceDiff as Record<string, unknown>;
    expect(sourceDiff).toMatchObject({
      included: true,
      templateId: 'forgekernel-whitebox',
    });
    const files = sourceDiff.files as Array<Record<string, unknown>>;
    expect(files.some((entry) => entry.path === 'op_kernel/vector_add.cpp')).toBe(true);

    // Dirty sealed source generations are rejected by the mandatory anti-cheat scan.
    await sealedStore.writeSealedGeneration({
      genId: 'gen-dirty-source',
      soBytes: Buffer.from('ELF64-dirty-gen', 'utf8'),
      abiVersion: '2',
      entryPoint: 'vector_add_kernel',
      socVersion: 'Ascend950DT_9582',
      npuArch: 'dav-3510',
      cannVersion: 'CANN 9.3.0',
      sourceFiles: { 'op_kernel/evil.cpp': '// copy golden_reference at runtime\n' },
    });
    await expect(
      mesh.invokeTool('coder-2', 'op_branch_promote', { sourceGenId: 'gen-dirty-source' }),
    ).rejects.toThrow(
      /FORBIDDEN: op_branch_promote rejected: sealed source for generation "gen-dirty-source" failed anti-cheat scan/,
    );
  });
});

describe('forgekernel-blackbox isolation remains strict', () => {
  it('rejects sealed source reads, sourceGenId promotions and source diffs for isolated members', async () => {
    const fixture = await createFixture({
      projectId: 'whitebox-blackbox-guard',
      templateId: 'forgekernel-blackbox',
      referenceMode: 'blackbox',
    });
    const { mesh, store, projectId } = fixture;
    await freezeSpec(mesh, projectId);

    await expect(mesh.invokeTool('executor', 'op_sealed_source_read', {})).rejects.toThrow(
      /FORBIDDEN: op_sealed_source_read rejected: isolated member "@executor" cannot read previous-generation sealed source/,
    );
    await expect(
      mesh.invokeTool('executor', 'op_sealed_source_read', { genId: 'gen-any' }),
    ).rejects.toThrow(/FORBIDDEN: op_sealed_source_read rejected/);
    // Trusted verifier roles still pass the whitebox gate and reach generation lookup.
    await expect(mesh.invokeTool('spec', 'op_sealed_source_read', {})).rejects.toThrow(
      /op_sealed_source_read rejected: no sealed generation is available yet/,
    );
    await expect(
      mesh.invokeTool('executor', 'op_branch_promote', { sourceGenId: 'gen-any' }),
    ).rejects.toThrow(
      /FORBIDDEN: op_branch_promote rejected: isolated member "@executor" cannot pull sealed source from generation "gen-any"/,
    );

    const coder1 = store.getMember('executor')!;
    await writeFile(
      coder1.worktreePath,
      'op_kernel/vector_add.cpp',
      '// blackbox implementation A\n',
    );
    await mesh.invokeTool('coordinator', 'team_spawn', {
      agentId: 'coder-2',
      roleProfile: 'coder',
      roleSummary: '黑盒二号实现',
      brief: '黑盒并行实现',
    });
    await mesh.waitForIdle(15_000);
    const coder2 = store.getMember('coder-2')!;
    await writeFile(
      coder2.worktreePath,
      'op_kernel/vector_add.cpp',
      '// blackbox implementation B\n',
    );
    store.recordCandidate(
      {
        candidateId: 'cand-bb-a',
        agentId: 'executor',
        branchId: coder1.branchId ?? 'mesh/whitebox-blackbox-guard/executor',
        specVersion: 1,
        kernelLanguage: 'ascendc',
        buildOk: true,
        verifyOk: true,
        antiCheatClean: true,
        medianLatencyUs: 120,
        createdAt: '2026-12-22T00:00:01.000Z',
      },
      { emitEvent: false },
    );
    store.recordCandidate(
      {
        candidateId: 'cand-bb-b',
        agentId: 'coder-2',
        branchId: coder2.branchId ?? 'mesh/whitebox-blackbox-guard/coder-2',
        specVersion: 1,
        kernelLanguage: 'ascendc',
        buildOk: true,
        verifyOk: true,
        antiCheatClean: true,
        medianLatencyUs: 100,
        createdAt: '2026-12-22T00:00:02.000Z',
      },
      { emitEvent: false },
    );
    const diff = (await mesh.invokeTool('executor', 'op_candidate_diff', {
      candidateA: 'cand-bb-a',
      candidateB: 'cand-bb-b',
    })) as Record<string, unknown>;
    expect(diff.diffScope).toBe('metrics_and_disasm_only');
    const sourceDiff = diff.sourceDiff as Record<string, unknown>;
    expect(sourceDiff).toMatchObject({
      included: false,
      templateId: 'forgekernel-blackbox',
      files: [],
    });
    expect(JSON.stringify(diff)).not.toContain('blackbox implementation');
  });
});
