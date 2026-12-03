import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_ACCURACY_POLICY_BY_DTYPE, type FrozenSpecContract } from '@multiops/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BudgetExhaustedError,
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

  it('blocks new admissions at the ceiling but lets the admitted operation finish', async () => {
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
    await expect(
      metered.verifyAccuracyAndMemory({ workDir: env.workDir, contract: env.contract }),
    ).rejects.toBeInstanceOf(BudgetExhaustedError);
    await expect(first).resolves.toMatchObject({ ok: true });
    expect(env.budget.getSnapshot().usedEvals).toBe(1);
    env.budget.dispose();
  });

  it('holds quota for Stage 3 so Stage 2 cannot consume the final reservation', () => {
    const budget = new BudgetTracker({ maxEvals: 3, maxWallClockMs: 60_000, maxBranchesK: 2 });
    budget.holdEval('stage3-clean-build', 1);
    expect(budget.hasEvalBudget(3)).toBe(false);
    expect(budget.hasEvalBudget(2)).toBe(true);
    const first = budget.reserve('op-1');
    const second = budget.reserve('op-2');
    expect(budget.hasEvalBudget(1)).toBe(false);
    second.cancel();
    first.start();
    expect(budget.getSnapshot().usedEvals).toBe(1);
    expect(budget.hasEvalBudget(1)).toBe(true); // only the reserved Stage 3 eval remains
    budget.dispose();
  });
});

describe('multi-fidelity verification admission', () => {
  it('runs R1 + R2 under one charge and lets the final R2 complete', async () => {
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
    expect(env.budget.getSnapshot().exhaustedReason).toBe('evals');
    // Exhaustion must not have cancelled this chain.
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
});
