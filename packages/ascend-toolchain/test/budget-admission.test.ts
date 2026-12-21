import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_ACCURACY_POLICY_BY_DTYPE, type FrozenSpecContract } from '@multiops/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BudgetTracker,
  MeteredToolchainService,
  MockAscendToolchainRunner,
  NpuDeviceLeaseManager,
  type AscendToolchainPort,
  type BuildRequest,
  type CleanBuildVerifyRequest,
  type InitProjectRequest,
  type ProfileRequest,
  type VerifyRequest,
} from '../src/index.js';

function makeSampleContract(overrides: Partial<FrozenSpecContract> = {}): FrozenSpecContract {
  return {
    schemaVersion: '1.0',
    taskId: 'task-budget-001',
    operatorName: 'VectorAdd',
    operatorCategory: 'elementwise',
    mathSpec: 'z = x + y',
    inputs: [
      { name: 'x', dtype: 'FP16', format: 'ND', targetShapes: [[1024]] },
      { name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [[1024]] },
    ],
    outputs: [{ name: 'z', dtype: 'FP16', format: 'ND', targetShapes: [[1024]] }],
    attributes: {},
    theoreticalCost: { ops: 1024, minBytes: 6144, dominantUnit: 'vector' },
    accuracyPolicy: DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP16,
    deliveryMode: { kind: 'budget_optimal' },
    frozenFiles: {
      goldenScriptRelPath: 'golden_reference.py',
      testCasesRelPath: 'test_cases.json',
      manifestSha256: 'abc123def456',
    },
    ...overrides,
  };
}

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function setupBudget(maxEvals: number, devices = 1) {
  const workDir = await tempDir('multiops-budget-admission-');
  const contract = makeSampleContract();
  const inner = new MockAscendToolchainRunner();
  const init = await inner.initOperatorProject({ workDir, contract });
  const leaseManager = new NpuDeviceLeaseManager({
    deviceIds: Array.from({ length: devices }, (_v, i) => i),
  });
  const budget = new BudgetTracker({ maxEvals, maxWallClockMs: 60_000, maxBranchesK: 4 });
  return { workDir, contract, inner, init, leaseManager, budget };
}

class SlowProxy implements AscendToolchainPort {
  readonly kind = 'mock' as const;
  verifyCalls = 0;
  constructor(
    private readonly inner: AscendToolchainPort,
    private readonly delayMs = 30,
  ) {}
  initOperatorProject(req: InitProjectRequest) {
    return this.inner.initOperatorProject(req);
  }
  build(req: BuildRequest) {
    return this.inner.build(req);
  }
  async verifyAccuracyAndMemory(req: VerifyRequest) {
    this.verifyCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    return this.inner.verifyAccuracyAndMemory(req);
  }
  benchmarkAndProfile(req: ProfileRequest) {
    return this.inner.benchmarkAndProfile(req);
  }
  runCleanBuildVerification(req: CleanBuildVerifyRequest) {
    return this.inner.runCleanBuildVerification(req);
  }
}

describe('budget reservation and admission', () => {
  it('charges only started operations and never overcommits concurrent admissions', async () => {
    const env = await setupBudget(2, 1);
    const proxy = new SlowProxy(env.inner);
    const metered = new MeteredToolchainService({
      port: proxy,
      leaseManager: env.leaseManager,
      budget: env.budget,
    });

    const first = metered.verifyAccuracyAndMemory({
      workDir: env.workDir,
      contract: env.contract,
    });
    const second = metered.verifyAccuracyAndMemory({
      workDir: env.workDir,
      contract: env.contract,
    });
    const settled = await Promise.allSettled([first, second]);
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    expect(env.budget.getSnapshot().usedEvals).toBe(2);
    expect(proxy.verifyCalls).toBe(2);
    env.budget.dispose();
  });

  it('releases a queued reservation at zero charge when cancelled', async () => {
    const env = await setupBudget(2, 1);
    const metered = new MeteredToolchainService({
      port: env.inner,
      leaseManager: env.leaseManager,
      budget: env.budget,
    });
    const holder = await env.leaseManager.acquire('holder');
    const controller = new AbortController();
    const waiting = metered
      .verifyAccuracyAndMemory({
        workDir: env.workDir,
        contract: env.contract,
        signal: controller.signal,
      })
      .catch((err) => err);
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort('cancel while queued');
    const err = await waiting;
    expect(err).toBeInstanceOf(Error);
    expect(env.budget.getSnapshot().usedEvals).toBe(0);
    holder.release();
    env.budget.dispose();
  });

  it('counts admissions past the advisory ceiling without rejecting work', async () => {
    const env = await setupBudget(1, 1);
    const metered = new MeteredToolchainService({
      port: env.inner,
      leaseManager: env.leaseManager,
      budget: env.budget,
    });
    const first = metered.verifyAccuracyAndMemory({
      workDir: env.workDir,
      contract: env.contract,
    });
    const second = metered.verifyAccuracyAndMemory({
      workDir: env.workDir,
      contract: env.contract,
    });
    await expect(first).resolves.toMatchObject({ ok: true });
    await expect(second).resolves.toMatchObject({ ok: true });
    expect(env.budget.getSnapshot().usedEvals).toBe(2);
    expect(env.budget.getSnapshot().exhausted).toBe(false);
    env.budget.dispose();
  });

  it('tracks holds and reservations for Stage 3 without blocking admission', () => {
    const budget = new BudgetTracker({ maxEvals: 3, maxWallClockMs: 60_000, maxBranchesK: 2 });
    budget.holdEval('stage3-clean-build', 1);
    expect(budget.hasEvalBudget(3)).toBe(true);
    expect(budget.getAvailableEvals()).toBe(2);
    const first = budget.reserve('op-1');
    const second = budget.reserve('op-2');
    expect(budget.getAvailableEvals()).toBe(0);
    expect(budget.hasEvalBudget(1)).toBe(true);
    second.cancel();
    first.start();
    expect(budget.getSnapshot().usedEvals).toBe(1);
    expect(budget.getAvailableEvals()).toBe(1);
    budget.dispose();
  });
});

  it('uses globally unique operation ids across service generations', async () => {
    const env = await setupBudget(4, 1);
    const startedIds: string[] = [];
    const ledger = {
      started: async (record: { operationId: string }) => {
        startedIds.push(record.operationId);
      },
      settled: async () => undefined,
    };
    const serviceA = new MeteredToolchainService({
      port: env.inner,
      leaseManager: env.leaseManager,
      budget: env.budget,
      evalLedger: ledger,
    });
    const serviceB = new MeteredToolchainService({
      port: env.inner,
      leaseManager: env.leaseManager,
      budget: env.budget,
      evalLedger: ledger,
    });
    await serviceA.verifyAccuracyAndMemory({ workDir: env.workDir, contract: env.contract });
    await serviceB.verifyAccuracyAndMemory({ workDir: env.workDir, contract: env.contract });
    expect(startedIds).toHaveLength(2);
    expect(new Set(startedIds).size).toBe(2);
    expect(env.budget.getSnapshot().usedEvals).toBe(2);
    env.budget.dispose();
  });

  it('atomically claims an explicit operation id so concurrent duplicates run once', async () => {
    const env = await setupBudget(4, 2);
    const claimed = new Set<string>();
    const started: string[] = [];
    const ledger = {
      claimStarted: async (record: { operationId: string }) => {
        if (claimed.has(record.operationId)) {
          return false;
        }
        claimed.add(record.operationId);
        started.push(record.operationId);
        return true;
      },
      started: async () => undefined,
      settled: async () => undefined,
    };
    const proxy = new SlowProxy(env.inner, 30);
    const metered = new MeteredToolchainService({
      port: proxy,
      leaseManager: env.leaseManager,
      budget: env.budget,
      evalLedger: ledger,
    });
    const results = await Promise.allSettled([
      metered.verifyAccuracyAndMemory({
        workDir: env.workDir,
        contract: env.contract,
        operationId: 'explicit-shared-op',
      }),
      metered.verifyAccuracyAndMemory({
        workDir: env.workDir,
        contract: env.contract,
        operationId: 'explicit-shared-op',
      }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(proxy.verifyCalls).toBe(1);
    expect(env.budget.getSnapshot().usedEvals).toBe(1);
    expect(started).toEqual(['explicit-shared-op']);
    env.budget.dispose();
  });

  it('records multiple concurrent MCP evals past advisory local quota and never charges non-eval tools', async () => {
    const env = await setupBudget(4, 1);
    const proxy = new SlowProxy(env.inner, 40);
    const dispatcher = new (await import('../src/index.js')).ScopedMcpToolDispatcher({
      taskId: env.contract.taskId,
      branchId: 'arch-0',
      worktreePath: env.workDir,
      contract: env.contract,
      maxEvalQuota: 1,
      allowRag: false,
      port: proxy,
      leaseManager: env.leaseManager,
      budget: env.budget,
    });
    const results = await Promise.allSettled([
      dispatcher.invoke('ascend_verify', {}),
      dispatcher.invoke('ascend_verify', {}),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    expect(proxy.verifyCalls).toBe(2);
    expect(env.budget.getSnapshot().usedEvals).toBe(2);
    expect(dispatcher.getQuotaStatus().localEvalsUsed).toBe(2);
    expect(dispatcher.getQuotaStatus().remainingLocalQuota).toBe(0);

    const before = dispatcher.getEvalBudgetConsumed();
    expect(before).toBe(2);
    const build = await dispatcher.invoke('ascend_build', {});
    await dispatcher.invoke('ascend_rag_query', { queryText: 'UB alignment' }).catch(() => undefined);
    expect(build).toBeDefined();
    expect(dispatcher.getEvalBudgetConsumed()).toBe(before);
    expect(
      dispatcher.getAuditLog().find((entry) => entry.toolName === 'ascend_build')?.budgetConsumed,
    ).toBe(0);
    env.budget.dispose();
  });

class IdentitySwapProxy extends SlowProxy {
  private identityCalls = 0;
  override async verifyAccuracyAndMemory(req: VerifyRequest) {
    this.identityCalls += 1;
    const res = await super.verifyAccuracyAndMemory(req);
    const accuracy = res.verificationEvidence?.accuracy;
    if (res.verificationEvidence === undefined || accuracy === undefined) {
      return res;
    }
    return {
      ...res,
      verificationEvidence: {
        ...res.verificationEvidence,
        accuracy: { ...accuracy, artifactSha256: this.identityCalls === 1 ? 'aaa' : 'bbb' },
      },
    };
  }
}

describe('multi-fidelity verification admission', () => {
  it('runs R1 + R2 under one charge past advisory maxEvals without aborting', async () => {
    const env = await setupBudget(1, 1);
    const proxy = new SlowProxy(env.inner, 1);
    const metered = new MeteredToolchainService({
      port: proxy,
      leaseManager: env.leaseManager,
      budget: env.budget,
    });
    const result = await metered.verifyWithFidelity(
      { workDir: env.workDir, contract: env.contract },
      { enableMultiFidelity: true },
    );
    expect(result.ok).toBe(true);
    expect(result.evalsConsumed).toBe(1);
    expect(proxy.verifyCalls).toBe(2);
    expect(env.budget.getSnapshot().usedEvals).toBe(1);
    expect(env.budget.getSnapshot().exhausted).toBe(false);
    expect(env.budget.getSnapshot().exhaustedReason).toBeUndefined();
    // Advisory usage must not cancel this chain.
    expect(env.budget.signal.aborted).toBe(false);
    env.budget.dispose();
  });

  it('charges one eval and stops after a failed R1', async () => {
    const env = await setupBudget(2, 1);
    const kernel = path.join(env.workDir, env.init.kernelSourceRelPath);
    const source = await fs.readFile(kernel, 'utf8');
    await fs.writeFile(kernel, `// MOCK_ACCURACY_FAIL: nan\n${source}`, 'utf8');
    const proxy = new SlowProxy(env.inner, 1);
    const metered = new MeteredToolchainService({
      port: proxy,
      leaseManager: env.leaseManager,
      budget: env.budget,
    });
    const result = await metered.verifyWithFidelity(
      { workDir: env.workDir, contract: env.contract },
      { enableMultiFidelity: true },
    );
    expect(result.ok).toBe(false);
    expect(result.achievedRung).toBe('rung1_smoke');
    expect(result.evalsConsumed).toBe(1);
    expect(proxy.verifyCalls).toBe(1);
    expect(env.budget.getSnapshot().usedEvals).toBe(1);
    env.budget.dispose();
  });
  it('rejects a fidelity chain whose R2 artifact identity differs from R1', async () => {
    const env = await setupBudget(2, 1);
    const metered = new MeteredToolchainService({
      port: new IdentitySwapProxy(env.inner, 1),
      leaseManager: env.leaseManager,
      budget: env.budget,
    });
    const result = await metered.verifyWithFidelity(
      { workDir: env.workDir, contract: env.contract },
      { enableMultiFidelity: true },
    );
    expect(result.ok).toBe(false);
    expect(result.evalsConsumed).toBe(1);
    expect(env.budget.getSnapshot().usedEvals).toBe(1);
    env.budget.dispose();
  });

});
