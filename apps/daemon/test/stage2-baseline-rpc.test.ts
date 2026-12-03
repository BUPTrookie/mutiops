import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_ACCURACY_POLICY_BY_DTYPE,
  TaskCheckpointSchema,
  TaskMetaSchema,
  type FrozenSpecContract,
} from '@multiops/contracts';
import {
  MockAscendToolchainRunner,
  type AscendToolchainPort,
  type ProfileRequest,
  type ProfileResult,
  type CleanBuildVerifyRequest,
  type CleanBuildVerifyResult,
} from '@multiops/ascend-toolchain';
import type {
  AgentExecutionResult,
  AgentHarnessInstance,
  AgentHarnessRegistry,
  AgentSessionHandle,
  AgentTaskEnvelope,
  HarnessCapabilities,
} from '@multiops/stage2-spi';
import { createDefaultStage2Registry } from '@multiops/stage2-strategies';
import { freezeSpecDirectory, TaskWorkspaceManager } from '@multiops/workspace-manager';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  MultiOpsDaemonServer,
  RPC_METHODS,
} from '../src/index.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => undefined);
  }
});

const GOLDEN = `import torch

def compute_golden(x: torch.Tensor, weight: torch.Tensor, eps: float = 1e-6) -> torch.Tensor:
    xf = x.to(torch.float64)
    wf = weight.to(torch.float64)
    rms = torch.sqrt(torch.mean(xf * xf, dim=-1, keepdim=True) + eps)
    return (xf / rms) * wf
`;

function contract(taskId: string): FrozenSpecContract {
  return {
    schemaVersion: '1.0',
    taskId,
    operatorName: 'RmsNorm',
    operatorCategory: 'normalization',
    mathSpec: 'y = x * rsqrt(mean(x^2, -1) + eps) * weight',
    inputs: [
      { name: 'x', dtype: 'FP16', format: 'ND', targetShapes: [[128, 4096]] },
      { name: 'weight', dtype: 'FP16', format: 'ND', targetShapes: [[4096]] },
    ],
    outputs: [{ name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [[128, 4096]] }],
    attributes: { eps: 1e-6 },
    theoreticalCost: { ops: 2.5e7, minBytes: 4e6, dominantUnit: 'vector' },
    accuracyPolicy: DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP16,
    deliveryMode: { kind: 'budget_optimal' },
    frozenFiles: {
      goldenScriptRelPath: 'golden_reference.py',
      testCasesRelPath: 'test_cases.json',
      manifestSha256: 'placeholder',
    },
  };
}

class ScriptedHarness implements AgentHarnessInstance {
  readonly instanceId: string;
  readonly presetId = 'direct-llm-api';
  readonly protocolDriver = 'direct-llm-api' as const;
  readonly envelopes: AgentTaskEnvelope[] = [];
  constructor(
    instanceId: string,
    private readonly responder: (env: AgentTaskEnvelope) => AgentExecutionResult | Promise<AgentExecutionResult>,
  ) {
    this.instanceId = instanceId;
  }
  getCapabilities(): HarnessCapabilities {
    return {
      supportsStreaming: false,
      supportsStructuredOutput: true,
      supportsSessionResume: false,
      supportsLiveSteering: false,
      supportsMcpInjection: false,
      supportsReadOnlyMode: true,
      maxContextTokens: 128000,
    };
  }
  async execute<TOutput = unknown>(envelope: AgentTaskEnvelope): Promise<AgentSessionHandle<TOutput>> {
    this.envelopes.push(envelope);
    const result = Promise.resolve().then(async () => (await this.responder(envelope)) as AgentExecutionResult<TOutput>);
    return {
      dispatchId: envelope.dispatchId,
      events: (async function* () {})() as AsyncIterable<never>,
      result,
      abort: async () => {},
    };
  }
  async healthCheck() {
    return { ok: true, version: 'test' };
  }
}

function harnessRegistry(leaderDelay: (env: AgentTaskEnvelope) => number, order: 'forward' | 'reverse') {
  const leader = new ScriptedHarness('leader', (env) => {
    const decision = env.perTurnPrompt.includes('## Global Best Candidate')
      ? { action: 'converge', reason: 'Converged.' }
      : {
          action: 'dispatch_inner',
          reason: 'Dispatch wave.',
          taskBrief: {
            loopKind: 'initial_impl',
            objective: 'Implement RmsNorm.',
            ragSnippets: [],
            constraints: [],
          },
        };
    return { status: 'completed', outputText: JSON.stringify(decision), structuredOutput: decision };
  });
  const subagent = new ScriptedHarness('subagent', async (env) => {
    const delay = leaderDelay(env);
    await new Promise((resolve) => setTimeout(resolve, delay));
    return { status: 'completed', outputText: 'kernel updated' };
  });
  const stage3 = new ScriptedHarness('stage3', () => ({
    status: 'completed',
    outputText: JSON.stringify({ verdict: 'pass', summary: 'ok', violations: [] }),
    structuredOutput: { verdict: 'pass', summary: 'ok', violations: [] },
  }));
  const map = new Map<string, AgentHarnessInstance>([
    ['stage2_leader', leader],
    ['stage2_subagent', subagent],
    ['stage3_verify', stage3],
  ]);
  const registry: AgentHarnessRegistry = {
    resolveForRole(role) {
      const found = map.get(String(role));
      if (!found) throw new Error(`No harness for ${String(role)}`);
      return found;
    },
    get(id) {
      return map.get(id);
    },
    require(id) {
      const found = map.get(id);
      if (!found) throw new Error(`No harness ${id}`);
      return found;
    },
    list() {
      return [...map.values()];
    },
  };
  return registry;
}

class BranchLatencyPort implements AscendToolchainPort {
  readonly kind = 'mock' as const;
  constructor(private readonly inner: MockAscendToolchainRunner) {}
  initOperatorProject(req: Parameters<AscendToolchainPort['initOperatorProject']>[0]) {
    return this.inner.initOperatorProject(req);
  }
  build(req: Parameters<AscendToolchainPort['build']>[0]) {
    return this.inner.build(req);
  }
  verifyAccuracyAndMemory(req: Parameters<AscendToolchainPort['verifyAccuracyAndMemory']>[0]) {
    return this.inner.verifyAccuracyAndMemory(req);
  }
  async benchmarkAndProfile(req: ProfileRequest): Promise<ProfileResult> {
    const base = await this.inner.benchmarkAndProfile(req);
    const branchLatency = req.workDir.includes('arch-0')
      ? 10
      : req.workDir.includes('arch-1')
        ? 5
        : undefined;
    const latency = branchLatency ?? 5;
    const baseline = req.baselineLatencyUs ?? latency;
    return {
      ...base,
      profiling: { ...base.profiling, medianLatencyUs: latency },
      roofline: { ...base.roofline, speedup: baseline / latency, gainOpt: baseline / latency },
    };
  }
  async runCleanBuildVerification(req: CleanBuildVerifyRequest): Promise<CleanBuildVerifyResult> {
    const base = await this.inner.runCleanBuildVerification(req);
    const latency = 5;
    const baseline = req.baselineLatencyUs ?? latency;
    return {
      ...base,
      ...(base.profile !== undefined
        ? {
            profile: {
              ...base.profile,
              profiling: { ...base.profile.profiling, medianLatencyUs: latency },
              roofline: {
                ...base.profile.roofline,
                speedup: baseline / latency,
                gainOpt: baseline / latency,
              },
            },
          }
        : {}),
    };
  }
}

async function connectWs(url: string) {
  const ws = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  let nextId = 1;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
  ws.on('message', (data) => {
    const msg = JSON.parse(String(data)) as Record<string, unknown>;
    if (typeof msg.id === 'number') {
      const waiter = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) waiter?.reject(new Error(JSON.stringify(msg.error)));
      else waiter?.resolve(msg.result);
    }
  });
  return {
    call: <T>(method: string, params?: unknown): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
        ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      }),
    close: async () => {
      ws.close();
    },
  };
}

async function runScenario(order: 'forward' | 'reverse') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `multiops-rpc-baseline-${order}-`));
  dirs.push(root);
  const homeDir = path.join(root, '.multiops');
  const mock = new MockAscendToolchainRunner();
  const server = new MultiOpsDaemonServer({
    config: {
      homeDir,
      host: '127.0.0.1',
      port: 0,
      toolchainMode: 'mock',
      npuDeviceIds: [0, 1],
    },
    toolchainPort: new BranchLatencyPort(mock),
    strategyRegistry: createDefaultStage2Registry(),
    harnessRegistry: harnessRegistry(
      (env) => {
        const isArch0 = env.workingDirectory.includes('arch-0');
        // forward: arch-0 finishes first; reverse: arch-1 finishes first.
        if (order === 'forward') return isArch0 ? 5 : 30;
        return isArch0 ? 30 : 5;
      },
      order,
    ),
  });
  const address = await server.start({ host: '127.0.0.1', port: 0 });
  try {
    const taskId = `task-rpc-baseline-${order}`;
    const frozenDir = path.join(server.workspaceManager.getLayout(taskId).taskDir, 'frozen');
    const taskMeta = TaskMetaSchema.parse({
      schemaVersion: '1.0',
      taskId,
      operatorName: 'RmsNorm',
      requirementPrompt: 'Implement FP16 RmsNorm.',
      config: {
        stage2StrategyId: 'leader-subagent-dual-loop',
        roleBindings: [
          { role: 'stage2_leader', instanceId: 'leader', presetId: 'direct-llm-api' },
          { role: 'stage2_subagent', instanceId: 'subagent', presetId: 'direct-llm-api' },
          { role: 'stage3_verify', instanceId: 'stage3', presetId: 'direct-llm-api' },
        ],
        budgetLimit: { maxEvals: 20, maxWallClockMs: 120000, maxBranchesK: 4 },
        deliveryMode: { kind: 'budget_optimal' },
        enableRag: false,
        parallelBranches: 2,
        enableMultiFidelity: true,
      },
      environment: {
        osPlatform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        cannVersion: '8.5.0',
        npuDeviceName: 'Ascend910B',
        pPeakOpsPerSec: 3.2e14,
        bPeakBytesPerSec: 1.6e12,
        isMockToolchain: true,
      },
      createdAt: new Date().toISOString(),
    });
    await server.engine.createTask(taskMeta);
    const freeze = await freezeSpecDirectory(frozenDir, {
      specContract: contract(taskId),
      goldenScriptContent: GOLDEN,
      testCasesContent: {
        randomSeed: 7,
        cases: [
          { caseId: 'normal', category: 'normal', inputShapes: { x: [128, 4096], weight: [4096] } },
          { caseId: 'tail', category: 'tail', inputShapes: { x: [33, 4099], weight: [4099] } },
        ],
      },
    });
    const cp = await server.workspaceManager.loadCheckpoint(taskId);
    await server.workspaceManager.saveCheckpoint(
      taskId,
      TaskCheckpointSchema.parse({
        ...cp,
        state: 'S2_SPEC_FROZEN',
        frozenManifestSha256: freeze.manifestSha256,
        updatedAt: new Date().toISOString(),
      }),
    );
    const finalSnap = await server.engine.runFromCurrentState(taskId);
    expect(finalSnap.state).toBe('S7_DELIVERED');

    const client = await connectWs(address.wsUrl);
    try {
      const branches = await client.call<{
        branches: Array<{
          branchId: string;
          candidates: Array<{
            candidateRef: string;
            metrics?: {
              speedupVsBase?: number;
              gainVsFirst?: number;
              roofline?: { speedup?: number; gainOpt?: number };
            };
          }>;
        }>;
      }>(RPC_METHODS.TASK_STAGE2_BRANCHES, { taskId });
      const winners = branches.branches.flatMap((branch) =>
        branch.candidates.filter((candidate) => candidate.metrics?.roofline?.speedup === 2),
      );
      expect(winners).toHaveLength(1);
      const winner = winners[0]!;
      expect(winner.metrics?.speedupVsBase).toBe(2);
      expect(winner.metrics?.gainVsFirst).toBe(2);
      expect(winner.metrics?.roofline?.speedup).toBe(2);
      expect(winner.metrics?.roofline?.gainOpt).toBe(2);
      const winnerRows = branches.branches.flatMap((branch) =>
        branch.candidates.filter((candidate) => candidate.candidateRef === winner.candidateRef),
      );
      expect(winnerRows).toHaveLength(1);

      const events = await server.workspaceManager.readEvents(taskId);
      const finalCandidateEvent = [...events]
        .reverse()
        .find(
          (event) =>
            event.type === 'stage2.domain' &&
            (event.payload as { kind?: string }).kind === 'candidate.committed' &&
            (event.payload as { candidateRef?: string }).candidateRef === winner.candidateRef,
        );
      expect(
        (finalCandidateEvent?.payload as { metrics?: { speedupVsBase?: number } }).metrics
          ?.speedupVsBase,
      ).toBe(2);
      const roundSummary = [...events]
        .reverse()
        .find((event) => event.type === 'stage2.domain' && (event.payload as { kind?: string }).kind === 'dispatch.completed');
      expect(
        (roundSummary?.payload as { summary?: { metrics?: { speedupVsBase?: number; gainVsFirst?: number } } })
          .summary?.metrics?.speedupVsBase,
      ).toBe(2);
      const report = JSON.parse(
        await fs.readFile(path.join(server.workspaceManager.getLayout(taskId).deliveryDir, 'verification_report.json'), 'utf8'),
      ) as { roofline?: { speedup?: number; gainOpt?: number } };
      expect(report.roofline?.speedup).toBe(2);
      expect(report.roofline?.gainOpt).toBe(2);
    } finally {
      await client.close();
    }
  } finally {
    await server.close().catch(() => undefined);
  }
}

describe('real host + daemon RPC baseline ratios', () => {
  it('publishes 2x candidate metrics for forward completion order', async () => {
    await runScenario('forward');
  }, 120_000);

  it('publishes 2x candidate metrics for reverse completion order', async () => {
    await runScenario('reverse');
  }, 120_000);
});
