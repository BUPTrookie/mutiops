import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildNativeResumeCommand,
  CrossHarnessDelegationTool,
  DefaultAgentHarnessRegistry,
  getBuiltinPreset,
  HarnessDriverRegistry,
  HarnessSessionRegistry,
  MULTIOPS_DELEGATE_HARNESS_TOOL_NAME,
  resolveRuntimeProfile,
  ScriptedHarnessInstance,
  SessionOwnershipError,
} from '@multiops/agent-harness';
import {
  MockAscendToolchainRunner,
  NpuDeviceLeaseManager,
} from '@multiops/ascend-toolchain';
import {
  DEFAULT_ACCURACY_POLICY_BY_DTYPE,
  type AgentRole,
  type RoleHarnessBinding,
  type Stage2DomainEvent,
  type TaskMeta,
} from '@multiops/contracts';
import { LocalHybridRagEngine } from '@multiops/rag-engine';
import type { Stage1DesignDraft } from '@multiops/stage1-design';
import type {
  AgentHarnessInstance,
  AgentHarnessRegistry,
  Stage2StrategyPlugin,
} from '@multiops/stage2-spi';
import { createDefaultStage2Registry } from '@multiops/stage2-strategies';
import {
  VERIFICATION_REPORT_FILENAME,
  VerificationReportSchema,
} from '@multiops/stage3-verify';
import { DurableWorkflowEngine } from '@multiops/workflow-engine';
import {
  makeWritableRecursive,
  readJsonFile,
  TaskWorkspaceManager,
  verifyFrozenIntegrity,
} from '@multiops/workspace-manager';
import { afterEach, describe, expect, it } from 'vitest';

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

function createStage1Draft(taskId: string): Stage1DesignDraft {
  return {
    specContract: {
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
    rationale: 'Double-golden FP16 RmsNorm specification with 32B tail alignment coverage.',
  };
}

function buildHeterogeneousBindings(): RoleHarnessBinding[] {
  return [
    {
      role: 'stage1_design',
      instanceId: 'claude-stage1',
      presetId: 'claude-code',
      protocolDriver: 'stream-json',
      model: 'claude-sonnet-4-5',
    },
    {
      role: 'stage2_leader',
      instanceId: 'leader-direct-api',
      presetId: 'direct-llm-api',
      protocolDriver: 'direct-llm-api',
      model: 'gpt-4o',
    },
    {
      role: 'stage2_subagent',
      instanceId: 'qoder-subagent',
      presetId: 'qoder',
      protocolDriver: 'acp',
      model: 'qwen3-coder-plus',
    },
    {
      role: 'stage3_verify',
      instanceId: 'workbuddy-verifier',
      presetId: 'workbuddy',
      protocolDriver: 'acp',
      model: 'deepseek-r1',
    },
  ];
}

function buildTaskMeta(
  taskId: string,
  overrides: {
    stage2StrategyId?: string;
    enableRag?: boolean;
    enableOuterLoop?: boolean;
    stagnationWindowW?: number;
    maxEvals?: number;
    maxBranchesK?: number;
    strategyOptions?: Record<string, unknown>;
  } = {},
): TaskMeta {
  return {
    schemaVersion: '1.0',
    taskId,
    operatorName: 'RmsNorm',
    requirementPrompt: 'Implement FP16 RmsNorm operator on Ascend 910B with tail alignment.',
    config: {
      stage2StrategyId: overrides.stage2StrategyId ?? 'leader-subagent-dual-loop',
      roleBindings: buildHeterogeneousBindings(),
      budgetLimit: {
        maxEvals: overrides.maxEvals ?? 24,
        maxWallClockMs: 120_000,
        maxBranchesK: overrides.maxBranchesK ?? 4,
      },
      deliveryMode: { kind: 'budget_optimal' },
      enableRag: overrides.enableRag ?? true,
      enableOuterLoop: overrides.enableOuterLoop ?? true,
      stagnationWindowW: overrides.stagnationWindowW ?? 2,
      ...(overrides.strategyOptions ? { strategyOptions: overrides.strategyOptions } : {}),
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

function createScriptedRegistryFromBindings(
  bindings: readonly RoleHarnessBinding[],
  instancesByRole: Record<AgentRole, ScriptedHarnessInstance>,
): AgentHarnessRegistry {
  const byId = new Map<string, AgentHarnessInstance>();
  const byRole = new Map<string, AgentHarnessInstance>();
  for (const binding of bindings) {
    const inst = instancesByRole[binding.role];
    byId.set(binding.instanceId, inst);
    byRole.set(binding.role, inst);
  }
  return {
    resolveForRole(role: AgentRole | (string & {})): AgentHarnessInstance {
      const found = byRole.get(role);
      if (!found) {
        throw new Error(`No harness registered for role "${role}"`);
      }
      return found;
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

function buildRoleHarness(
  binding: RoleHarnessBinding,
  turns: ConstructorParameters<typeof ScriptedHarnessInstance>[0]['turns'],
): ScriptedHarnessInstance {
  const profile = resolveRuntimeProfile(binding);
  return new ScriptedHarnessInstance({
    instanceId: binding.instanceId,
    presetId: profile.profileId,
    protocolDriver: profile.protocolDriver,
    profile,
    turns,
  });
}

async function listAllRelativePaths(rootDir: string): Promise<string[]> {
  const results: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const rel = path.relative(rootDir, abs).replaceAll('\\', '/');
      results.push(rel);
      if (entry.isDirectory()) {
        await walk(abs);
      }
    }
  };
  await walk(rootDir);
  return results;
}

describe('M1 end-to-end integration across all 10 packages', () => {
  const cleanupTargets: Array<{ rootDir: string; frozenDirs: string[] }> = [];

  afterEach(async () => {
    for (const target of cleanupTargets.splice(0)) {
      for (const frozenDir of target.frozenDirs) {
        await makeWritableRecursive(frozenDir).catch(() => undefined);
      }
      await fs.rm(target.rootDir, { recursive: true, force: true });
    }
  });

  it('Scenario 1: executes heterogeneous 3-stage closed loop with semantic audit rework, outer-loop refactor, clean delivery, and disk-reloaded RAG writeback', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-m1-s1-'));
    const multiopsHome = path.join(rootDir, '.multiops');
    const ragStoreDir = path.join(multiopsHome, 'rag_store');
    const taskId = 'task-m1-s1-rmsnorm';

    const workspaceManager = new TaskWorkspaceManager(multiopsHome);
    cleanupTargets.push({
      rootDir,
      frozenDirs: [workspaceManager.getLayout(taskId).frozenDir],
    });

    const ragEngine = new LocalHybridRagEngine({ storeDir: ragStoreDir });
    await ragEngine.initialize({ seedDefaultSpecs: true });

    const toolchainPort = new MockAscendToolchainRunner();
    const leaseManager = new NpuDeviceLeaseManager({ deviceIds: [0] });
    const strategyRegistry = createDefaultStage2Registry();

    const dualLoopPlugin: Stage2StrategyPlugin | undefined = strategyRegistry.get(
      'leader-subagent-dual-loop',
    );
    expect(dualLoopPlugin).toBeDefined();

    const bindings = buildHeterogeneousBindings();
    const [b1, b2Leader, b2Sub, b3] = bindings as [
      RoleHarnessBinding,
      RoleHarnessBinding,
      RoleHarnessBinding,
      RoleHarnessBinding,
    ];

    const stage1Harness = buildRoleHarness(b1, [
      {
        events: [
          { type: 'session.started', providerSessionId: 'claude-s1-001' },
          { type: 'text.delta', text: 'Designing double-golden RmsNorm specification.' },
        ],
        result: {
          providerSessionId: 'claude-s1-001',
          outputText: JSON.stringify(createStage1Draft(taskId)),
        },
      },
    ]);

    const leaderDecisions: Array<Record<string, unknown>> = [
      // Round 1 (rev 1): initial implementation on arch-0
      {
        action: 'dispatch_inner',
        reason: 'Implement initial RmsNorm kernel on arch-0 with CANN 8.5 alignment rules',
        taskBrief: {
          loopKind: 'initial_impl',
          objective: 'Implement FP16 RmsNorm kernel on arch-0',
          ragSnippets: [],
          constraints: ['Verify build via MCP relay before finishing'],
        },
      },
      // Round 2 (rev 1): submit arch-0 candidate to Stage 3 (triggers semantic audit rejection)
      {
        action: 'converge',
        reason: 'Initial arch-0 candidate compiled and passed local checks; submit to Stage 3',
      },
      // Round 2 (rev 3): rework_fix addressing Stage 3 RejectionDiagnostic
      {
        action: 'dispatch_inner',
        reason: 'Remove speculative high-level API bypass identified by Stage 3 semantic audit',
        taskBrief: {
          loopKind: 'rework_fix',
          objective: 'Replace high-level bypass with native Ascend C vector instructions on arch-0',
          ragSnippets: [],
          constraints: ['Eliminate high_level_api_bypass completely'],
        },
      },
      // Round 3 (rev 3): inner tuning without gain -> triggers stagnation (windowW=2)
      {
        action: 'dispatch_inner',
        reason: 'Attempt minor scalar loop adjustment on arch-0',
        taskBrief: {
          loopKind: 'inner_tuning',
          objective: 'Tune scalar loop ordering on arch-0 without changing tiling',
          ragSnippets: [],
          constraints: ['Keep double-golden accuracy'],
        },
      },
      // Round 4 (rev 3): outer-loop architectural refactor on arch-1
      {
        action: 'trigger_outer_refactor',
        newBranchName: 'arch-1',
        reason:
          'arch-0 inner tuning stagnated under memory_gm_ub bottleneck; refactoring architecture on arch-1',
        taskBrief: {
          loopKind: 'outer_refactor',
          objective: 'Apply 32B aligned tiling and fused UB pass refactor (ARCH_REFACTOR) on arch-1',
          ragSnippets: [],
          constraints: ['Include TILING_ALIGN and ARCH_REFACTOR optimizations'],
        },
      },
      // Round 5 (rev 3): converge with arch-1 refactored candidate
      {
        action: 'converge',
        reason: 'Outer-loop arch-1 refactor achieved strong speedup and clean verification',
      },
    ];

    let leaderIdx = 0;
    const leaderHarness = buildRoleHarness(b2Leader, async () => {
      const decision = leaderDecisions[leaderIdx] ?? {
        action: 'converge',
        reason: 'Fallback converge',
      };
      leaderIdx += 1;
      return {
        result: {
          outputText: JSON.stringify(decision),
        },
      };
    });

    const mcpToolAudit: Array<{ toolName: string; ok: boolean }> = [];
    let subagentIdx = 0;
    const subagentHarness = buildRoleHarness(b2Sub, async (envelope) => {
      subagentIdx += 1;
      const kernelPath = path.join(envelope.workingDirectory, 'op_kernel', 'rms_norm.cpp');
      const currentSource = await fs.readFile(kernelPath, 'utf8');

      if (subagentIdx === 1) {
        // Hybrid mode: invoke MCP Relay for RAG + build during Subagent turn
        const relay = envelope.mcpEndpoints?.[0];
        expect(relay).toBeDefined();
        expect(relay!.allowRag).toBe(true);

        const ragRes = await relay!.invokeTool({
          toolName: 'ascend_rag_query',
          arguments: { kind: 'static_specs', queryText: 'UB 32B alignment DataCopy', topK: 2 },
        });
        const buildRes = await relay!.invokeTool({
          toolName: 'ascend_build',
          arguments: {},
        });
        mcpToolAudit.push(
          { toolName: 'ascend_rag_query', ok: ragRes.ok },
          { toolName: 'ascend_build', ok: buildRes.ok },
        );

        // Intentionally inject speculative high_level_api_bypass for Stage 3 Agent3 to catch
        await fs.writeFile(
          kernelPath,
          `// OPT: DOUBLE_BUFFER\n// SPECULATIVE: torch.nn.functional.rms_norm high_level_api_bypass\n${currentSource}`,
          'utf8',
        );
        return {
          events: [{ type: 'session.started', providerSessionId: 'qoder-sub-1' }],
          result: {
            providerSessionId: 'qoder-sub-1',
            outputText: 'Implemented initial RmsNorm kernel with double buffering on arch-0',
          },
        };
      }

      if (subagentIdx === 2) {
        // Rework fix: remove bypass marker cleanly
        expect(envelope.perTurnPrompt).toContain('high_level_api_bypass');
        const fixedSource = currentSource.replace(
          '// SPECULATIVE: torch.nn.functional.rms_norm high_level_api_bypass\n',
          '',
        );
        await fs.writeFile(kernelPath, fixedSource, 'utf8');
        return {
          events: [{ type: 'session.started', providerSessionId: 'qoder-sub-2' }],
          result: {
            providerSessionId: 'qoder-sub-2',
            outputText: 'Removed speculative high-level API bypass and kept native Ascend C kernel',
          },
        };
      }

      if (subagentIdx === 3) {
        // Stagnation round: minor comment change with identical latency -> triggers stagnation
        await fs.writeFile(kernelPath, `// inner scalar loop hint\n${currentSource}`, 'utf8');
        return {
          events: [{ type: 'session.started', providerSessionId: 'qoder-sub-3' }],
          result: {
            providerSessionId: 'qoder-sub-3',
            outputText: 'Adjusted scalar loop hint without architectural change',
          },
        };
      }

      // Subagent call #4: outer-loop refactor on arch-1
      expect(envelope.workingDirectory.replaceAll('\\', '/')).toContain('/arch-1');
      await fs.writeFile(
        kernelPath,
        `// OPT: ARCH_REFACTOR\n// OPT: TILING_ALIGN\n${currentSource}`,
        'utf8',
      );
      return {
        events: [{ type: 'session.started', providerSessionId: 'qoder-sub-4' }],
        result: {
          providerSessionId: 'qoder-sub-4',
          outputText: 'Executed outer-loop arch-1 refactor with 32B TILING_ALIGN and ARCH_REFACTOR',
        },
      };
    });

    const stage3Harness = buildRoleHarness(b3, async (envelope) => {
      // Stage 3 Agent3 must run strictly read-only with no MCP tools
      expect(envelope.permissionMode).toBe('read_only');
      expect(envelope.mcpEndpoints ?? []).toEqual([]);

      const hasBypass = envelope.perTurnPrompt.includes('high_level_api_bypass');
      if (hasBypass) {
        return {
          events: [{ type: 'session.started', providerSessionId: 'workbuddy-audit-1' }],
          result: {
            providerSessionId: 'workbuddy-audit-1',
            outputText: JSON.stringify({
              verdict: 'reject',
              summary: 'Detected speculative high_level_api_bypass in op_kernel/rms_norm.cpp',
              violations: [
                {
                  rule: 'high_level_api_bypass',
                  file: 'op_kernel/rms_norm.cpp',
                  lineRange: [1, 3],
                  explanation: 'Speculative torch.nn.functional.rms_norm bypass is prohibited',
                },
              ],
              checkedFiles: ['op_kernel/rms_norm.cpp'],
            }),
          },
        };
      }

      return {
        events: [{ type: 'session.started', providerSessionId: 'workbuddy-audit-2' }],
        result: {
          providerSessionId: 'workbuddy-audit-2',
          outputText: JSON.stringify({
            verdict: 'pass',
            summary: 'Clean native Ascend C kernel with aligned tiling and outer-loop refactor.',
            violations: [],
            checkedFiles: ['op_kernel/rms_norm.cpp'],
          }),
        },
      };
    });

    const harnessRegistry = createScriptedRegistryFromBindings(bindings, {
      stage1_design: stage1Harness,
      stage2_leader: leaderHarness,
      stage2_subagent: subagentHarness,
      stage3_verify: stage3Harness,
    });

    const engine = new DurableWorkflowEngine({
      workspaceManager,
      ragEngine,
      toolchainPort,
      leaseManager,
      strategyRegistry,
      harnessRegistry,
      armWallClockTimer: false,
    });

    await engine.createTask(buildTaskMeta(taskId));
    await engine.runStage1(taskId);
    const frozen = await engine.confirmAndFreezeSpec(taskId);
    expect(frozen.checkpoint.state).toBe('S2_SPEC_FROZEN');
    expect((await verifyFrozenIntegrity(workspaceManager.getLayout(taskId).frozenDir)).ok).toBe(
      true,
    );

    const finalSnap = await engine.runFromCurrentState(taskId);
    expect(finalSnap.state).toBe('S7_DELIVERED');
    expect(finalSnap.checkpoint.reworkAttempt).toBe(2);
    expect(finalSnap.checkpoint.bestCandidate?.branchId).toBe('arch-1');
    expect(mcpToolAudit).toEqual([
      { toolName: 'ascend_rag_query', ok: true },
      { toolName: 'ascend_build', ok: true },
    ]);

    // Verify state transitions include S6->S5->S3->S6->S7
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

    // Verify RAG hits (both static specs and outer-loop refactor cases) + outer_loop.triggered event
    const stage2DomainEvents = finalSnap.events
      .filter((e) => e.type === 'stage2.domain')
      .map((e) => e.payload as Stage2DomainEvent);

    expect(
      stage2DomainEvents.some(
        (ev) => ev.kind === 'rag.hit' && ev.queryKind === 'static_specs' && ev.hitCount > 0,
      ),
    ).toBe(true);
    expect(
      stage2DomainEvents.some((ev) => ev.kind === 'rag.hit' && ev.queryKind === 'refactor_cases'),
    ).toBe(true);
    expect(
      stage2DomainEvents.some(
        (ev) =>
          ev.kind === 'outer_loop.triggered' &&
          ev.fromBranchId === 'arch-0' &&
          ev.toBranchId === 'arch-1',
      ),
    ).toBe(true);

    // Verify delivery bundle has no .git and valid verification_report.json
    const layout = workspaceManager.getLayout(taskId);
    const deliveryFiles = await listAllRelativePaths(layout.deliveryDir);
    expect(deliveryFiles.some((p) => p === '.git' || p.includes('/.git') || p.startsWith('.git/'))).toBe(
      false,
    );
    expect(deliveryFiles).toContain(VERIFICATION_REPORT_FILENAME);

    const report = VerificationReportSchema.parse(
      await readJsonFile(path.join(layout.deliveryDir, VERIFICATION_REPORT_FILENAME)),
    );
    expect(report.taskId).toBe(taskId);
    expect(report.accuracy.passed).toBe(true);
    expect(report.sanitizer.zeroError).toBe(true);
    expect(report.semanticAudit.verdict).toBe('pass');
    expect(report.roofline.speedup).toBeGreaterThan(1.5);

    const deliveredKernel = await fs.readFile(
      path.join(layout.deliveryDir, 'source', 'op_kernel', 'rms_norm.cpp'),
      'utf8',
    );
    expect(deliveredKernel).toContain('OPT: ARCH_REFACTOR');
    expect(deliveredKernel).not.toContain('high_level_api_bypass');

    // Verify a brand-new LocalHybridRagEngine reloaded from disk retrieves the written-back experience
    const reloadedRag = new LocalHybridRagEngine({ storeDir: ragStoreDir });
    await reloadedRag.initialize({ seedDefaultSpecs: true });
    const reloadedCases = await reloadedRag.queryRefactorCases({
      queryText: 'RmsNorm outer-loop arch-1 refactor speedup',
      operatorCategory: 'normalization',
      topK: 5,
    });
    expect(reloadedCases.length).toBeGreaterThan(0);
    expect(
      reloadedCases.some(
        (c) => c.id.startsWith(`exp_${taskId}_`) && c.refactorAction.includes('arch-1'),
      ),
    ).toBe(true);
    expect(
      reloadedRag
        .getCollectionDocuments('refactor_experiences')
        .some((d) => d.metadata?.['taskId'] === taskId),
    ).toBe(true);
  });

  it('Scenario 2: delegates across harnesses with lineage tracking, early providerSessionId pinning, native CLI takeover, and mutual exclusion', async () => {
    const codexProfile = getBuiltinPreset('codex')!;
    const qoderProfile = getBuiltinPreset('qoder')!;
    const claudeProfile = getBuiltinPreset('claude-code')!;

    expect(codexProfile).toBeDefined();
    expect(qoderProfile).toBeDefined();
    expect(claudeProfile).toBeDefined();

    const codexInstance = new ScriptedHarnessInstance({
      instanceId: 'codex-child',
      presetId: 'codex',
      protocolDriver: 'app-server',
      profile: codexProfile,
      turns: [
        {
          events: [
            { type: 'session.started', providerSessionId: 'codex-thread-9001' },
            { type: 'text.delta', text: 'Analyzed tiling alignment on codex' },
          ],
          result: {
            providerSessionId: 'codex-thread-9001',
            outputText: 'Codex tiling analysis complete',
          },
        },
        {
          events: [{ type: 'session.started', providerSessionId: 'codex-thread-9001' }],
          result: {
            providerSessionId: 'codex-thread-9001',
            outputText: 'Resumed codex session after user handoff reclaim',
          },
        },
      ],
    });

    const qoderInstance = new ScriptedHarnessInstance({
      instanceId: 'qoder-child',
      presetId: 'qoder',
      protocolDriver: 'acp',
      profile: qoderProfile,
      turns: [
        {
          events: [{ type: 'session.started', providerSessionId: 'qoder-sess-7744' }],
          result: {
            providerSessionId: 'qoder-sess-7744',
            outputText: 'Qoder kernel review complete',
          },
        },
      ],
    });

    const driverRegistry = new HarnessDriverRegistry();
    driverRegistry.registerDriver({
      protocolDriver: 'app-server',
      createInstance: () => codexInstance,
    });
    driverRegistry.registerDriver({
      protocolDriver: 'acp',
      createInstance: () => qoderInstance,
    });

    const harnessRegistry = new DefaultAgentHarnessRegistry(
      [
        {
          role: 'stage2_subagent',
          instanceId: 'codex-child',
          presetId: 'codex',
        },
        {
          role: 'stage3_verify',
          instanceId: 'qoder-child',
          presetId: 'qoder',
        },
      ],
      { driverRegistry },
    );

    const sessionRegistry = new HarnessSessionRegistry();
    const workDir = '/workspace/multiops/arch-0';

    // Register parent session running on claude-code
    sessionRegistry.registerDispatch({
      dispatchId: 'parent-claude-1',
      taskId: 'task-m1-s2',
      branchId: 'arch-0',
      role: 'stage2_leader',
      instanceId: 'claude-parent',
      presetId: 'claude-code',
      protocolDriver: 'stream-json',
      workingDirectory: workDir,
      providerSessionId: 'claude-sess-root',
      profile: claudeProfile,
    });

    let seq = 0;
    const delegationTool = new CrossHarnessDelegationTool({
      harnessRegistry,
      sessionRegistry,
      maxDepth: 2,
      idGenerator: () => `child-disp-${++seq}`,
    });

    const mcpHandler = delegationTool.asScopedMcpHandler({
      parentDispatchId: 'parent-claude-1',
      taskId: 'task-m1-s2',
      branchId: 'arch-0',
      role: 'stage2_leader',
      workingDirectory: workDir,
      permissionMode: 'workspace_write',
      abortSignal: new AbortController().signal,
    });

    // Delegate 1: claude-code -> codex
    const codexToolRes = await mcpHandler({
      toolName: MULTIOPS_DELEGATE_HARNESS_TOOL_NAME,
      arguments: {
        targetPresetId: 'codex',
        prompt: 'Inspect vector tiling alignment',
      },
    });
    expect(codexToolRes.ok).toBe(true);

    // Delegate 2: claude-code -> qoder
    const qoderToolRes = await mcpHandler({
      toolName: MULTIOPS_DELEGATE_HARNESS_TOOL_NAME,
      arguments: {
        targetPresetId: 'qoder',
        prompt: 'Check UB bank conflicts',
      },
    });
    expect(qoderToolRes.ok).toBe(true);

    // Verify parent-child lineage and early-bound providerSessionIds
    const children = sessionRegistry.getChildren('parent-claude-1');
    expect(children).toHaveLength(2);
    expect(sessionRegistry.getLineage('child-disp-1').map((r) => r.dispatchId)).toEqual([
      'parent-claude-1',
      'child-disp-1',
    ]);
    expect(sessionRegistry.getLineage('child-disp-2').map((r) => r.dispatchId)).toEqual([
      'parent-claude-1',
      'child-disp-2',
    ]);

    const codexRec = sessionRegistry.get('child-disp-1')!;
    const qoderRec = sessionRegistry.get('child-disp-2')!;
    expect(codexRec.ownershipState).toBe('managed_idle');
    expect(codexRec.providerSessionId).toBe('codex-thread-9001');
    expect(codexRec.nativeResumeCommand).toBe('codex resume codex-thread-9001');
    expect(qoderRec.ownershipState).toBe('managed_idle');
    expect(qoderRec.providerSessionId).toBe('qoder-sess-7744');
    expect(qoderRec.nativeResumeCommand).toBe('qodercli --resume qoder-sess-7744');

    expect(
      buildNativeResumeCommand(codexProfile, codexRec.providerSessionId!, workDir)?.command,
    ).toBe('codex resume codex-thread-9001');
    expect(
      buildNativeResumeCommand(qoderProfile, qoderRec.providerSessionId!, workDir)?.command,
    ).toBe('qodercli --resume qoder-sess-7744');

    // Hand off codex child session to user's native terminal
    const handedOffCodex = sessionRegistry.handoffToUser('child-disp-1');
    expect(handedOffCodex.ownershipState).toBe('handed_off_to_user');
    expect(handedOffCodex.nativeResumeCommand).toBe('codex resume codex-thread-9001');

    // Concurrent host execution must be blocked while handed off to user
    expect(() => sessionRegistry.assertCanExecute('child-disp-1')).toThrow(SessionOwnershipError);
    await expect(
      delegationTool.delegate(
        {
          targetPresetId: 'qoder',
          prompt: 'Attempt concurrent host delegation from handed-off session',
        },
        {
          parentDispatchId: 'child-disp-1',
          workingDirectory: workDir,
          permissionMode: 'workspace_write',
          abortSignal: new AbortController().signal,
        },
      ),
    ).rejects.toBeInstanceOf(SessionOwnershipError);

    // Reclaim session control from user -> host execution allowed again
    const reclaimed = sessionRegistry.reclaimFromUser('child-disp-1');
    expect(reclaimed.ownershipState).toBe('managed_idle');
    expect(sessionRegistry.assertCanExecute('child-disp-1').ownershipState).toBe('managed_idle');

    // Also hand off and reclaim qoder child session cleanly
    const handedOffQoder = sessionRegistry.handoffToUser('child-disp-2');
    expect(handedOffQoder.nativeResumeCommand).toBe('qodercli --resume qoder-sess-7744');
    expect(() => sessionRegistry.assertCanExecute('child-disp-2')).toThrow(SessionOwnershipError);
    sessionRegistry.reclaimFromUser('child-disp-2');

    // Host can now resume codex via delegated session id
    const resumedRes = await delegationTool.delegate(
      {
        targetPresetId: 'codex',
        resumeSessionId: 'codex-thread-9001',
        prompt: 'Continue optimization after user manual inspection',
      },
      {
        parentDispatchId: 'parent-claude-1',
        workingDirectory: workDir,
        permissionMode: 'workspace_write',
        abortSignal: new AbortController().signal,
      },
    );
    expect(resumedRes.status).toBe('completed');
    expect(resumedRes.outputText).toContain('Resumed codex session');
  });

  it('Scenario 3: recovers S4_INTERRUPTED across brand-new DurableWorkflowEngine instance without re-running round 1, preserves budget B, and settles PROCESS_BOUND Outbox', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-m1-s3-'));
    const multiopsHome = path.join(rootDir, '.multiops');
    const ragStoreDir = path.join(multiopsHome, 'rag_store');
    const taskId = 'task-m1-s3-crash-recovery';

    const bindings = buildHeterogeneousBindings();
    const [b1, b2Leader, b2Sub, b3] = bindings as [
      RoleHarnessBinding,
      RoleHarnessBinding,
      RoleHarnessBinding,
      RoleHarnessBinding,
    ];

    const workspaceManager1 = new TaskWorkspaceManager(multiopsHome);
    cleanupTargets.push({
      rootDir,
      frozenDirs: [workspaceManager1.getLayout(taskId).frozenDir],
    });

    const ragEngine1 = new LocalHybridRagEngine({ storeDir: ragStoreDir });
    await ragEngine1.initialize({ seedDefaultSpecs: true });

    let signalRound2Entered!: () => void;
    const round2Entered = new Promise<void>((resolve) => {
      signalRound2Entered = resolve;
    });

    const subagentRoundsSeen: number[] = [];
    let leaderCallCount1 = 0;

    const createSharedHarnesses = (mode: 'before_crash' | 'after_recovery') =>
      createScriptedRegistryFromBindings(bindings, {
        stage1_design: buildRoleHarness(b1, [
          { result: { outputText: JSON.stringify(createStage1Draft(taskId)) } },
        ]),
        stage2_leader: buildRoleHarness(b2Leader, async (envelope) => {
          if (mode === 'before_crash') {
            leaderCallCount1 += 1;
            if (leaderCallCount1 === 1) {
              return {
                result: {
                  outputText: JSON.stringify({
                    action: 'dispatch_inner',
                    reason: 'Run round 1 initial implementation',
                    taskBrief: {
                      loopKind: 'initial_impl',
                      objective: 'Implement initial FP16 RmsNorm kernel',
                      ragSnippets: [],
                      constraints: [],
                    },
                  }),
                },
              };
            }
            // Round 2 leader turn hangs until interruptTask fires (after round 1 strategy_state.json is saved)
            setTimeout(() => signalRound2Entered(), 15);
            return {
              delayMs: 30_000,
              result: {
                outputText: JSON.stringify({
                  action: 'converge',
                  reason: 'Should be interrupted before converging',
                }),
              },
            };
          }

          // After recovery: verify prompt reflects Round 2 (NOT Round 1)
          expect(envelope.perTurnPrompt).toContain('Round 2');
          return {
            result: {
              outputText: JSON.stringify({
                action: 'converge',
                reason: 'Recovered after crash with preserved Round 1 candidate; submit to Stage 3',
              }),
            },
          };
        }),
        stage2_subagent: buildRoleHarness(b2Sub, async (envelope) => {
          const roundMatch = /Round\s+(\d+)/.exec(envelope.perTurnPrompt);
          subagentRoundsSeen.push(roundMatch ? Number(roundMatch[1]) : -1);
          const kernelPath = path.join(envelope.workingDirectory, 'op_kernel', 'rms_norm.cpp');
          const orig = await fs.readFile(kernelPath, 'utf8');
          await fs.writeFile(kernelPath, `// OPT: DOUBLE_BUFFER\n${orig}`, 'utf8');
          return {
            result: { outputText: 'Completed Round 1 double-buffer kernel' },
          };
        }),
        stage3_verify: buildRoleHarness(b3, [
          {
            result: {
              outputText: JSON.stringify({
                verdict: 'pass',
                summary: 'Recovered candidate passed all Stage 3 gates.',
                violations: [],
              }),
            },
          },
        ]),
      });

    // Instance 1: create task, freeze Stage 1, run Round 1, and interrupt in Round 2
    const engine1 = new DurableWorkflowEngine({
      workspaceManager: workspaceManager1,
      ragEngine: ragEngine1,
      toolchainPort: new MockAscendToolchainRunner(),
      leaseManager: new NpuDeviceLeaseManager({ deviceIds: [0] }),
      strategyRegistry: createDefaultStage2Registry(),
      harnessRegistry: createSharedHarnesses('before_crash'),
      armWallClockTimer: false,
    });

    await engine1.createTask(buildTaskMeta(taskId, { maxEvals: 10, maxBranchesK: 3 }));
    await engine1.runStage1(taskId);
    await engine1.confirmAndFreezeSpec(taskId);

    const run1Promise = engine1.runFromCurrentState(taskId);
    await round2Entered;

    // Confirm strategy_state.json was persisted after Round 1 before interrupting
    const persistedBeforeCrash = await workspaceManager1.loadStage2State<{
      currentRound: number;
      globalBest?: { candidateId: string };
    }>(taskId);
    expect(persistedBeforeCrash?.currentRound).toBe(1);
    expect(persistedBeforeCrash?.globalBest).toBeDefined();

    const interruptedCp = await engine1.interruptTask(taskId, 'Simulated host process crash');
    const interruptedSnap = await run1Promise;

    expect(interruptedCp.state).toBe('S4_INTERRUPTED');
    expect(interruptedSnap.state).toBe('S4_INTERRUPTED');
    expect(interruptedSnap.checkpoint.interruptedFromState).toBe('S3_SELF_ITERATING');
    expect(interruptedSnap.checkpoint.budgetUsage.evalsUsed).toBe(2);
    expect(interruptedSnap.checkpoint.budgetUsage.branchesCreated).toBe(1);
    expect(
      interruptedSnap.outbox.some(
        (e) => e.replayClass === 'PROCESS_BOUND' && e.status === 'in_flight',
      ),
    ).toBe(true);

    // Instance 2: completely fresh engine + workspaceManager + strategyRegistry reading only disk state
    const workspaceManager2 = new TaskWorkspaceManager(multiopsHome);
    const ragEngine2 = new LocalHybridRagEngine({ storeDir: ragStoreDir });
    await ragEngine2.initialize({ seedDefaultSpecs: true });

    const engine2 = new DurableWorkflowEngine({
      workspaceManager: workspaceManager2,
      ragEngine: ragEngine2,
      toolchainPort: new MockAscendToolchainRunner(),
      leaseManager: new NpuDeviceLeaseManager({ deviceIds: [0] }),
      strategyRegistry: createDefaultStage2Registry(),
      harnessRegistry: createSharedHarnesses('after_recovery'),
      armWallClockTimer: false,
    });

    const recovery = await engine2.recoverInterruptedTask(taskId);
    expect(recovery.recoveredToState).toBe('S3_SELF_ITERATING');
    expect(recovery.checkpoint.interruptedFromState).toBeUndefined();
    expect(recovery.abortedOutboxEntries.length).toBeGreaterThanOrEqual(1);
    expect(recovery.abortedOutboxEntries[0]!.status).toBe('failed');
    expect(recovery.abortedOutboxEntries[0]!.errorMessage).toContain('aborted_on_recovery');

    const finalSnap = await engine2.runFromCurrentState(taskId);
    expect(finalSnap.state).toBe('S7_DELIVERED');
    // Round 1 must NOT be re-executed after crash recovery
    expect(subagentRoundsSeen).toEqual([1]);
    // Cumulative budget B seamlessly bridged: 2 evals before crash + 1 Stage 3 clean-build eval = 3
    expect(finalSnap.checkpoint.budgetUsage.evalsUsed).toBe(3);
    expect(finalSnap.checkpoint.budgetUsage.branchesCreated).toBe(1);
  });

  it('Scenario 4: enforces Table 4.4 ablation toggles (enableOuterLoop=false, enableRag=false) and switches cleanly to baseline-single strategy', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-m1-s4-'));
    const multiopsHome = path.join(rootDir, '.multiops');
    const ragStoreDir = path.join(multiopsHome, 'rag_store');

    const workspaceManager = new TaskWorkspaceManager(multiopsHome);
    const ablationTaskId = 'task-m1-s4-ablation';
    const baselineTaskId = 'task-m1-s4-baseline';
    cleanupTargets.push({
      rootDir,
      frozenDirs: [
        workspaceManager.getLayout(ablationTaskId).frozenDir,
        workspaceManager.getLayout(baselineTaskId).frozenDir,
      ],
    });

    const ragEngine = new LocalHybridRagEngine({ storeDir: ragStoreDir });
    await ragEngine.initialize({ seedDefaultSpecs: true });
    expect(ragEngine.enabled).toBe(true);

    const strategyRegistry = createDefaultStage2Registry();
    expect(strategyRegistry.get('baseline-single')).toBeDefined();

    const bindings = buildHeterogeneousBindings();
    const [b1, b2Leader, b2Sub, b3] = bindings as [
      RoleHarnessBinding,
      RoleHarnessBinding,
      RoleHarnessBinding,
      RoleHarnessBinding,
    ];

    // 4A. Ablation run: enableOuterLoop=false, enableRag=false on leader-subagent-dual-loop
    let ablationLeaderStep = 0;
    let ablationRelayRagBlocked = false;
    let ablationSubagentIdx = 0;

    const ablationEngine = new DurableWorkflowEngine({
      workspaceManager,
      ragEngine,
      toolchainPort: new MockAscendToolchainRunner(),
      leaseManager: new NpuDeviceLeaseManager({ deviceIds: [0] }),
      strategyRegistry,
      harnessRegistry: createScriptedRegistryFromBindings(bindings, {
        stage1_design: buildRoleHarness(b1, [
          { result: { outputText: JSON.stringify(createStage1Draft(ablationTaskId)) } },
        ]),
        stage2_leader: buildRoleHarness(b2Leader, async () => {
          ablationLeaderStep += 1;
          if (ablationLeaderStep === 1) {
            return {
              result: {
                outputText: JSON.stringify({
                  action: 'dispatch_inner',
                  reason: 'Initial single-branch implementation',
                  taskBrief: {
                    loopKind: 'initial_impl',
                    objective: 'Implement initial RmsNorm on arch-0',
                    ragSnippets: [],
                    constraints: [],
                  },
                }),
              },
            };
          }
          if (ablationLeaderStep === 2) {
            // Leader requests outer refactor, but guardrail MUST clamp it to arch-0 inner_tuning
            return {
              result: {
                outputText: JSON.stringify({
                  action: 'trigger_outer_refactor',
                  newBranchName: 'arch-1',
                  reason: 'Attempting outer refactor despite enableOuterLoop=false',
                  taskBrief: {
                    loopKind: 'outer_refactor',
                    objective: 'Should be clamped to arch-0 inner tuning',
                    ragSnippets: [],
                    constraints: [],
                  },
                }),
              },
            };
          }
          return {
            result: {
              outputText: JSON.stringify({
                action: 'converge',
                reason: 'Converge single-branch ablation candidate',
              }),
            },
          };
        }),
        stage2_subagent: buildRoleHarness(b2Sub, async (envelope) => {
          ablationSubagentIdx += 1;
          expect(envelope.workingDirectory.replaceAll('\\', '/')).toContain('/arch-0');

          if (ablationSubagentIdx === 1) {
            const relay = envelope.mcpEndpoints?.[0];
            expect(relay).toBeDefined();
            expect(relay!.allowRag).toBe(false);
            const ragAttempt = await relay!.invokeTool({
              toolName: 'ascend_rag_query',
              arguments: { queryText: 'UB DataCopy' },
            });
            ablationRelayRagBlocked = !ragAttempt.ok;
          }

          const kernelPath = path.join(envelope.workingDirectory, 'op_kernel', 'rms_norm.cpp');
          const orig = await fs.readFile(kernelPath, 'utf8');
          const tag = ablationSubagentIdx === 1 ? '// OPT: DOUBLE_BUFFER' : '// OPT: TILING_ALIGN';
          await fs.writeFile(kernelPath, `${tag}\n${orig}`, 'utf8');
          return {
            result: { outputText: `Applied ${tag} on arch-0` },
          };
        }),
        stage3_verify: buildRoleHarness(b3, [
          {
            result: {
              outputText: JSON.stringify({
                verdict: 'pass',
                summary: 'Ablation candidate passed.',
                violations: [],
              }),
            },
          },
        ]),
      }),
      armWallClockTimer: false,
    });

    await ablationEngine.createTask(
      buildTaskMeta(ablationTaskId, {
        stage2StrategyId: 'leader-subagent-dual-loop',
        enableRag: false,
        enableOuterLoop: false,
        stagnationWindowW: 1,
        maxBranchesK: 4,
      }),
    );
    await ablationEngine.runStage1(ablationTaskId);
    await ablationEngine.confirmAndFreezeSpec(ablationTaskId);

    const ablationSnap = await ablationEngine.runFromCurrentState(ablationTaskId);
    expect(ablationSnap.state).toBe('S7_DELIVERED');
    expect(ablationRelayRagBlocked).toBe(true);
    expect(ablationSnap.checkpoint.budgetUsage.branchesCreated).toBe(1);
    expect(ablationSnap.checkpoint.bestCandidate?.branchId).toBe('arch-0');
    expect(ragEngine.enabled).toBe(true);

    const ablationDomainEvents = ablationSnap.events
      .filter((e) => e.type === 'stage2.domain')
      .map((e) => e.payload as Stage2DomainEvent);
    expect(ablationDomainEvents.some((ev) => ev.kind === 'rag.hit')).toBe(false);
    expect(ablationDomainEvents.some((ev) => ev.kind === 'outer_loop.triggered')).toBe(false);

    // 4B. Strategy switching: run baseline-single end-to-end S1 -> S7
    let baselineSubagentRound = 0;
    const baselineEngine = new DurableWorkflowEngine({
      workspaceManager,
      ragEngine,
      toolchainPort: new MockAscendToolchainRunner(),
      leaseManager: new NpuDeviceLeaseManager({ deviceIds: [0] }),
      strategyRegistry,
      harnessRegistry: createScriptedRegistryFromBindings(bindings, {
        stage1_design: buildRoleHarness(b1, [
          { result: { outputText: JSON.stringify(createStage1Draft(baselineTaskId)) } },
        ]),
        stage2_leader: buildRoleHarness(b2Leader, [
          { result: { outputText: '{}' } },
        ]),
        stage2_subagent: buildRoleHarness(b2Sub, async (envelope) => {
          baselineSubagentRound += 1;
          const kernelPath = path.join(envelope.workingDirectory, 'op_kernel', 'rms_norm.cpp');
          const orig = await fs.readFile(kernelPath, 'utf8');
          const optTag =
            baselineSubagentRound === 1 ? '// OPT: DOUBLE_BUFFER' : '// OPT: TILING_ALIGN';
          await fs.writeFile(kernelPath, `${optTag}\n${orig}`, 'utf8');
          return {
            result: {
              outputText: `Baseline round ${baselineSubagentRound} optimization (${optTag})`,
            },
          };
        }),
        stage3_verify: buildRoleHarness(b3, [
          {
            result: {
              outputText: JSON.stringify({
                verdict: 'pass',
                summary: 'Baseline-single strategy output verified.',
                violations: [],
              }),
            },
          },
        ]),
      }),
      armWallClockTimer: false,
    });

    await baselineEngine.createTask(
      buildTaskMeta(baselineTaskId, {
        stage2StrategyId: 'baseline-single',
        enableRag: true,
        enableOuterLoop: false,
        strategyOptions: { maxRounds: 2, localEvalQuotaPerRound: 3 },
      }),
    );
    await baselineEngine.runStage1(baselineTaskId);
    await baselineEngine.confirmAndFreezeSpec(baselineTaskId);

    const baselineSnap = await baselineEngine.runFromCurrentState(baselineTaskId);
    expect(baselineSnap.state).toBe('S7_DELIVERED');
    expect(baselineSubagentRound).toBe(2);
    expect(baselineSnap.checkpoint.budgetUsage.branchesCreated).toBe(1);
    expect(baselineSnap.checkpoint.bestCandidate?.branchId).toBe('arch-0');

    const baselineReport = VerificationReportSchema.parse(
      await readJsonFile(
        path.join(
          workspaceManager.getLayout(baselineTaskId).deliveryDir,
          VERIFICATION_REPORT_FILENAME,
        ),
      ),
    );
    expect(baselineReport.taskId).toBe(baselineTaskId);
    expect(baselineReport.semanticAudit.verdict).toBe('pass');
  });
});
