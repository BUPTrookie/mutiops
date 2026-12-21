import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_ACCURACY_POLICY_BY_DTYPE,
  type FrozenSpecContract,
} from '@multiops/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BudgetTracker,
  McpRelayError,
  MeteredToolchainService,
  MockAscendToolchainRunner,
  NpuDeviceLeaseManager,
  ScopedMcpToolDispatcher,
} from '../src/index.js';

const tempDirs: string[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSampleContract(overrides: Partial<FrozenSpecContract> = {}): FrozenSpecContract {
  return {
    schemaVersion: '1.0',
    taskId: 'task-vector-add-001',
    operatorName: 'VectorAdd',
    operatorCategory: 'elementwise',
    mathSpec: 'z[i] = x[i] + y[i] for all elements in ND tensor',
    inputs: [
      { name: 'x', dtype: 'FP16', format: 'ND', targetShapes: [[1024, 1024]] },
      { name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [[1024, 1024]] },
    ],
    outputs: [
      { name: 'z', dtype: 'FP16', format: 'ND', targetShapes: [[1024, 1024]] },
    ],
    attributes: {},
    theoreticalCost: {
      ops: 1_048_576,
      minBytes: 6_291_456,
      dominantUnit: 'vector',
    },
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(async () => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('NpuDeviceLeaseManager', () => {
  it('enforces max concurrency <= device count across 5 concurrent tasks in FIFO order', async () => {
    const manager = new NpuDeviceLeaseManager({ deviceIds: [0, 1] });
    let activeCount = 0;
    let maxObservedActive = 0;
    const acquisitionOrder: string[] = [];

    const tasks = ['t1', 't2', 't3', 't4', 't5'].map((tag, index) =>
      manager.withLease(tag, async (lease) => {
        acquisitionOrder.push(tag);
        expect([0, 1]).toContain(lease.deviceId);
        expect(lease.env.ASCEND_RT_VISIBLE_DEVICES).toBe(String(lease.deviceId));
        activeCount += 1;
        maxObservedActive = Math.max(maxObservedActive, activeCount);
        await delay(15 + (index % 2) * 5);
        activeCount -= 1;
        return lease.deviceId;
      }),
    );

    const results = await Promise.all(tasks);
    expect(results).toHaveLength(5);
    expect(maxObservedActive).toBeLessThanOrEqual(2);
    expect(acquisitionOrder).toEqual(['t1', 't2', 't3', 't4', 't5']);
    expect(manager.getStatus()).toMatchObject({
      totalDevices: 2,
      freeDeviceIds: expect.arrayContaining([0, 1]),
      activeLeases: [],
      waitingCount: 0,
    });
  });

  it('cancels queued waiters via AbortSignal and cleans up wait queue', async () => {
    const manager = new NpuDeviceLeaseManager({ deviceIds: [0] });
    const heldLease = await manager.acquire('holder');

    const ac = new AbortController();
    const queuedPromise = manager.acquire('queued-aborted', ac.signal);
    const secondQueuedPromise = manager.acquire('queued-valid');

    expect(manager.getStatus().waitingOwners).toEqual(['queued-aborted', 'queued-valid']);

    ac.abort('cancelled by test');
    await expect(queuedPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(manager.getStatus().waitingOwners).toEqual(['queued-valid']);

    // Releasing heldLease should immediately wake queued-valid (and idempotency works)
    heldLease.release();
    heldLease.release();
    const secondLease = await secondQueuedPromise;
    expect(secondLease.ownerTag).toBe('queued-valid');
    expect(secondLease.deviceId).toBe(0);
    secondLease.release();
    expect(manager.getStatus().freeDeviceIds).toEqual([0]);
  });

  it('releases lease automatically in finally when task throws', async () => {
    const manager = new NpuDeviceLeaseManager({ deviceIds: [3] });

    await expect(
      manager.withLease('failing-task', async () => {
        expect(manager.getStatus().activeLeases).toHaveLength(1);
        throw new Error('kernel crash');
      }),
    ).rejects.toThrow('kernel crash');

    expect(manager.getStatus().activeLeases).toHaveLength(0);
    expect(manager.getStatus().freeDeviceIds).toEqual([3]);
  });
});

describe('BudgetTracker', () => {
  it('records eval usage past maxEvals as advisory telemetry without throwing or aborting', () => {
    const tracker = new BudgetTracker({
      maxEvals: 3,
      maxWallClockMs: 60_000,
      maxBranchesK: 2,
    });

    expect(tracker.hasEvalBudget(3)).toBe(true);
    expect(tracker.signal.aborted).toBe(false);

    const s1 = tracker.consumeEval(1);
    expect(s1.usedEvals).toBe(1);
    expect(s1.remainingEvals).toBe(2);
    expect(s1.exhausted).toBe(false);
    expect(tracker.signal.aborted).toBe(false);

    const s2 = tracker.consumeEval(2);
    expect(s2.usedEvals).toBe(3);
    expect(s2.remainingEvals).toBe(0);
    expect(s2.exhausted).toBe(false);
    expect(s2.exhaustedReason).toBeUndefined();
    expect(tracker.signal.aborted).toBe(false);
    expect(tracker.hasEvalBudget(1)).toBe(true);

    const s3 = tracker.consumeEval(1);
    expect(s3.usedEvals).toBe(4);
    expect(s3.remainingEvals).toBe(0);
    expect(s3.exhausted).toBe(false);
    expect(tracker.signal.aborted).toBe(false);
    tracker.dispose();
  });

  it('records branches past maxBranchesK while keeping same branchId idempotent', () => {
    const tracker = new BudgetTracker({
      maxEvals: 10,
      maxWallClockMs: 60_000,
      maxBranchesK: 2,
    });

    tracker.registerBranch('arch-0');
    tracker.registerBranch('arch-0'); // idempotent
    expect(tracker.getSnapshot().branchesCreated).toBe(1);
    expect(tracker.hasBranchBudget('arch-1')).toBe(true);

    tracker.registerBranch('arch-1');
    expect(tracker.getSnapshot().branchesCreated).toBe(2);
    expect(tracker.getSnapshot().remainingBranchesK).toBe(0);
    expect(tracker.hasBranchBudget('arch-0')).toBe(true);
    expect(tracker.hasBranchBudget('arch-2')).toBe(true);

    const over = tracker.registerBranch('arch-2');
    expect(over.branchesCreated).toBe(3);
    expect(over.remainingBranchesK).toBe(0);
    tracker.dispose();
  });

  it('tracks wall-clock usage with a custom clock without arming abort timers', () => {
    vi.useFakeTimers();
    let nowMs = 1_000;
    const tracker = new BudgetTracker(
      { maxEvals: 10, maxWallClockMs: 500, maxBranchesK: 2 },
      { now: () => nowMs },
    );

    const onAbort = vi.fn();
    tracker.signal.addEventListener('abort', onAbort);

    expect(tracker.signal.aborted).toBe(false);
    nowMs = 1_500;
    vi.advanceTimersByTime(500);

    expect(tracker.signal.aborted).toBe(false);
    expect(tracker.wallClockSignal.aborted).toBe(false);
    expect(onAbort).not.toHaveBeenCalled();
    const snapshot = tracker.getSnapshot();
    expect(snapshot.elapsedWallClockMs).toBe(500);
    expect(snapshot.remainingWallClockMs).toBe(0);
    expect(snapshot.exhausted).toBe(false);
    expect(snapshot.exhaustedReason).toBeUndefined();
    expect(tracker.consumeEval(1).usedEvals).toBe(1);
    tracker.dispose();
  });
});

describe('ScopedMcpToolDispatcher', () => {
  it('records local eval usage as advisory, supports revoke(), RAG permissions, and records auditLog', async () => {
    const workDir = await createTempDir('multiops-mcp-');
    const contract = makeSampleContract();
    const port = new MockAscendToolchainRunner();
    await port.initOperatorProject({ workDir, contract });

    const leaseManager = new NpuDeviceLeaseManager({ deviceIds: [0] });
    const budget = new BudgetTracker({
      maxEvals: 10,
      maxWallClockMs: 60_000,
      maxBranchesK: 3,
    });
    const ragSpy = vi.fn(async (args) => [{ id: 'spec-1', title: args.queryText }]);

    const dispatcher = new ScopedMcpToolDispatcher({
      taskId: contract.taskId,
      branchId: 'arch-0',
      worktreePath: workDir,
      contract,
      maxEvalQuota: 2,
      allowRag: true,
      port,
      leaseManager,
      budget,
      ragQuery: ragSpy,
    });

    // Build does not consume eval quota
    const buildRes = (await dispatcher.invoke('ascend_build', {})) as { ok: boolean };
    expect(buildRes.ok).toBe(true);
    expect(dispatcher.getQuotaStatus().localEvalsUsed).toBe(0);
    expect(budget.getSnapshot().usedEvals).toBe(0);

    // RAG allowed
    const ragRes = await dispatcher.invoke('ascend_rag_query', {
      queryText: 'UB 32B alignment',
      kind: 'static_specs',
    });
    expect(ragSpy).toHaveBeenCalledTimes(1);
    expect(Array.isArray(ragRes)).toBe(true);

    // Verify + Profile consume 2 local evals
    await dispatcher.invoke('ascend_verify', {});
    await dispatcher.invoke('ascend_profile', {});
    expect(dispatcher.getQuotaStatus().localEvalsUsed).toBe(2);
    expect(dispatcher.getQuotaStatus().remainingLocalQuota).toBe(0);
    expect(budget.getSnapshot().usedEvals).toBe(2);

    // 3rd eval is still admitted and recorded past the advisory local quota
    const thirdVerify = (await dispatcher.invoke('ascend_verify', {})) as { ok: boolean };
    expect(thirdVerify.ok).toBe(true);
    expect(dispatcher.getQuotaStatus().localEvalsUsed).toBe(3);
    expect(dispatcher.getQuotaStatus().remainingLocalQuota).toBe(0);
    expect(budget.getSnapshot().usedEvals).toBe(3);

    // Revoke blocks even non-eval tools
    dispatcher.revoke('dispatch finished');
    const revokeErr = await dispatcher.invoke('ascend_build', {}).catch((err: unknown) => err);
    expect(revokeErr).toBeInstanceOf(McpRelayError);
    expect(revokeErr).toMatchObject({ code: 'DISPATCH_REVOKED' });

    const audit = dispatcher.getAuditLog();
    expect(audit).toHaveLength(6);
    expect(audit.map((a) => [a.toolName, a.ok, a.budgetConsumed])).toEqual([
      ['ascend_build', true, 0],
      ['ascend_rag_query', true, 0],
      ['ascend_verify', true, 1],
      ['ascend_profile', true, 1],
      ['ascend_verify', true, 1],
      ['ascend_build', false, 0],
    ]);
    expect(audit[2]?.deviceId).toBe(0);
    expect(audit[3]?.deviceId).toBe(0);

    // Also test allowRag: false
    const noRagDispatcher = new ScopedMcpToolDispatcher({
      taskId: contract.taskId,
      branchId: 'arch-1',
      worktreePath: workDir,
      contract,
      maxEvalQuota: 1,
      allowRag: false,
      port,
      leaseManager,
      budget,
      ragQuery: ragSpy,
    });
    await expect(
      noRagDispatcher.invoke('ascend_rag_query', { queryText: 'anything' }),
    ).rejects.toMatchObject({ code: 'RAG_NOT_ALLOWED' });

    budget.dispose();
  });
});

describe('MockAscendToolchainRunner + MeteredToolchainService end-to-end', () => {
  it('runs init -> build fail -> fix -> accuracy/sanitizer fail -> fix -> OPT evolution -> Stage 3 Clean Build', async () => {
    const workDir = await createTempDir('multiops-e2e-work-');
    const cleanDir = await createTempDir('multiops-e2e-clean-');
    const contract = makeSampleContract({
      deliveryMode: { kind: 'explicit_target', targetSpeedup: 2.5 },
    });

    const port = new MockAscendToolchainRunner();
    const leaseManager = new NpuDeviceLeaseManager({ deviceIds: [0, 1] });
    const budget = new BudgetTracker({
      maxEvals: 16,
      maxWallClockMs: 60_000,
      maxBranchesK: 2,
    });
    const service = new MeteredToolchainService({
      port,
      leaseManager,
      budget,
    });

    // 1. Initialize operator project
    const initRes = await service.initOperatorProject({ workDir, contract });
    expect(initRes.ok).toBe(true);
    const kernelAbsPath = path.join(workDir, initRes.kernelSourceRelPath);
    const originalKernel = await fs.readFile(kernelAbsPath, 'utf8');
    expect(originalKernel).toContain('AscendC');

    // 2. Build error -> structured diagnostic -> fix -> ccache warm pass
    await fs.writeFile(
      kernelAbsPath,
      `// MOCK_BUILD_ERROR: missing semicolon in CopyIn\n${originalKernel}`,
      'utf8',
    );
    const failedBuild = await service.build({ workDir, operatorName: contract.operatorName });
    expect(failedBuild.ok).toBe(false);
    expect(failedBuild.diagnostics).toHaveLength(1);
    expect(failedBuild.diagnostics[0]).toMatchObject({
      severity: 'error',
      file: initRes.kernelSourceRelPath,
      line: 1,
      message: 'missing semicolon in CopyIn',
    });

    await fs.writeFile(kernelAbsPath, originalKernel, 'utf8');
    const firstPassBuild = await service.build({ workDir, operatorName: contract.operatorName });
    expect(firstPassBuild.ok).toBe(true);
    const secondPassBuild = await service.build({ workDir, operatorName: contract.operatorName });
    expect(secondPassBuild.ok).toBe(true);
    expect(secondPassBuild.ccacheHitRate).toBeGreaterThan(firstPassBuild.ccacheHitRate ?? 0);

    // 3. Accuracy failure (evaluated via real evaluateDoubleGolden) -> Sanitizer failure -> Fix
    await fs.writeFile(kernelAbsPath, `// MOCK_ACCURACY_FAIL\n${originalKernel}`, 'utf8');
    const accFailVerify = await service.verifyAccuracyAndMemory({ workDir, contract });
    expect(accFailVerify.ok).toBe(false);
    expect(accFailVerify.accuracy.passed).toBe(false);
    expect(accFailVerify.accuracy.failedCaseIds.length).toBeGreaterThan(0);
    expect(accFailVerify.sanitizer.zeroError).toBe(true);

    await fs.writeFile(
      kernelAbsPath,
      `// MOCK_SANITIZER_FAIL: illegal_write\n${originalKernel}`,
      'utf8',
    );
    const sanFailVerify = await service.verifyAccuracyAndMemory({ workDir, contract });
    expect(sanFailVerify.ok).toBe(false);
    expect(sanFailVerify.accuracy.passed).toBe(true);
    expect(sanFailVerify.sanitizer.zeroError).toBe(false);
    expect(sanFailVerify.sanitizer.issues[0]?.kind).toBe('illegal_write');

    await fs.writeFile(kernelAbsPath, originalKernel, 'utf8');
    const cleanVerify = await service.verifyAccuracyAndMemory({ workDir, contract });
    expect(cleanVerify.ok).toBe(true);
    expect(cleanVerify.accuracy.passed).toBe(true);
    expect(cleanVerify.sanitizer.zeroError).toBe(true);

    // 4. Optimization evolution: base -> DOUBLE_BUFFER -> TILING_ALIGN -> PIPELINE_OVERLAP -> ARCH_REFACTOR
    const baseProf = await service.benchmarkAndProfile({ workDir, contract });
    const tBaseUs = baseProf.profiling.medianLatencyUs;
    expect(baseProf.roofline.speedup).toBeCloseTo(1, 5);
    expect(baseProf.profiling.primaryBottleneck).toBe('memory_gm_ub');

    const stages = [
      '// OPT: DOUBLE_BUFFER',
      '// OPT: DOUBLE_BUFFER\n// OPT: TILING_ALIGN',
      '// OPT: DOUBLE_BUFFER\n// OPT: TILING_ALIGN\n// OPT: PIPELINE_OVERLAP',
      '// OPT: DOUBLE_BUFFER\n// OPT: TILING_ALIGN\n// OPT: PIPELINE_OVERLAP\n// OPT: ARCH_REFACTOR',
    ];

    let prevEtaHw = baseProf.roofline.etaHw;
    let prevSpeedup = baseProf.roofline.speedup;
    let prevLatency = baseProf.profiling.medianLatencyUs;

    for (const markers of stages) {
      await fs.writeFile(kernelAbsPath, `${markers}\n${originalKernel}`, 'utf8');
      const prof = await service.benchmarkAndProfile({
        workDir,
        contract,
        baselineLatencyUs: tBaseUs,
        firstCandidateLatencyUs: tBaseUs,
      });

      expect(prof.profiling.medianLatencyUs).toBeLessThan(prevLatency);
      expect(prof.roofline.speedup).toBeGreaterThan(prevSpeedup);
      expect(prof.roofline.gainOpt).toBeGreaterThan(prevSpeedup);
      expect(prof.roofline.etaHw).toBeGreaterThan(prevEtaHw);

      prevLatency = prof.profiling.medianLatencyUs;
      prevSpeedup = prof.roofline.speedup;
      prevEtaHw = prof.roofline.etaHw;
    }

    // 5. Stage 3 Clean Build verification passes all gates (including targetSpeedup >= 2.5)
    const stage3Pass = await service.runCleanBuildVerification({
      cleanDir,
      sourceDir: workDir,
      contract,
      baselineLatencyUs: tBaseUs,
      firstCandidateLatencyUs: tBaseUs,
    });
    expect(stage3Pass.passed).toBe(true);
    expect(stage3Pass.failedGates).toEqual([]);
    expect(stage3Pass.manifestVerified).toBe(true);
    expect(stage3Pass.perfTargetMet).toBe(true);
    expect(stage3Pass.build.ccacheHitRate).toBe(0);
    expect(stage3Pass.profile?.roofline.speedup).toBeGreaterThanOrEqual(2.5);

    // 6. Stage 2 scoped relay integration check
    const relay = service.issueBranchMcpRelay({
      taskId: contract.taskId,
      branchId: 'arch-0',
      worktreePath: workDir,
      contract,
      maxEvalQuota: 2,
      allowRag: false,
      baselineLatencyUs: tBaseUs,
      firstCandidateLatencyUs: tBaseUs,
    });
    const relayProfile = (await relay.invoke('ascend_profile', {})) as {
      roofline: { speedup: number };
    };
    expect(relayProfile.roofline.speedup).toBeGreaterThanOrEqual(2.5);
    expect(budget.getSnapshot().branchesCreated).toBe(1);

    budget.dispose();
  });

  it('rejects Stage 3 Clean Build when perf_target or manifest check fails', async () => {
    const workDir = await createTempDir('multiops-s3-src-');
    const cleanDir = await createTempDir('multiops-s3-clean-');
    const contract = makeSampleContract({
      deliveryMode: { kind: 'explicit_target', targetSpeedup: 3.0 },
    });

    const port = new MockAscendToolchainRunner();
    await port.initOperatorProject({ workDir, contract });

    // Unoptimized kernel fails targetSpeedup: 3.0 and mismatched manifest fails manifestVerified
    const res = await port.runCleanBuildVerification({
      cleanDir,
      sourceDir: workDir,
      contract,
      expectedManifestSha256: 'wrong-sha256',
    });

    expect(res.passed).toBe(false);
    expect(res.manifestVerified).toBe(false);
    expect(res.perfTargetMet).toBe(false);
    expect(res.failedGates).toContain('perf_target');
  });

  it('records global eval usage past advisory maxEvals and catches NaN in double-golden', async () => {
    const workDir = await createTempDir('multiops-nan-');
    const contract = makeSampleContract();
    const port = new MockAscendToolchainRunner();
    const initRes = await port.initOperatorProject({ workDir, contract });
    const kernelAbsPath = path.join(workDir, initRes.kernelSourceRelPath);
    const originalKernel = await fs.readFile(kernelAbsPath, 'utf8');

    await fs.writeFile(kernelAbsPath, `// MOCK_ACCURACY_FAIL: nan\n${originalKernel}`, 'utf8');
    const nanVerify = await port.verifyAccuracyAndMemory({ workDir, contract });
    expect(nanVerify.ok).toBe(false);
    expect(nanVerify.accuracy.passed).toBe(false);
    expect(nanVerify.accuracy.cases.some((c) => c.hasNanOrInf)).toBe(true);

    // Global budget = 1, dispatcher local quota = 5 -> 2nd eval is still recorded as advisory usage
    const leaseManager = new NpuDeviceLeaseManager({ deviceIds: [0] });
    const budget = new BudgetTracker({ maxEvals: 1, maxWallClockMs: 60_000, maxBranchesK: 2 });
    const dispatcher = new ScopedMcpToolDispatcher({
      taskId: contract.taskId,
      branchId: 'arch-0',
      worktreePath: workDir,
      contract,
      maxEvalQuota: 5,
      allowRag: false,
      port,
      leaseManager,
      budget,
    });

    await dispatcher.invoke('ascend_verify', {});
    await expect(dispatcher.invoke('ascend_profile', {})).resolves.toBeDefined();
    expect(budget.getSnapshot().usedEvals).toBe(2);
    expect(budget.getSnapshot().exhausted).toBe(false);
    const lastAudit = dispatcher.getAuditLog().at(-1);
    expect(lastAudit?.ok).toBe(true);
    expect(lastAudit?.errorCode).toBeUndefined();
    budget.dispose();
  });
});
