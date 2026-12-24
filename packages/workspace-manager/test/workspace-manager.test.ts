import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_ACCURACY_POLICY_BY_DTYPE,
  type FrozenSpecContract,
  type OutboxEntry,
  type TaskCheckpoint,
  type TaskMeta,
} from '@multiops/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  appendJsonlLine,
  freezeSpecDirectory,
  FrozenIntegrityError,
  loadFrozenSpec,
  makeWritableRecursive,
  MANIFEST_FILENAME,
  readJsonFile,
  readJsonlFile,
  SPEC_CONTRACT_FILENAME,
  TaskWorkspaceManager,
  verifyFrozenIntegrity,
  writeFileAtomic,
  writeJsonAtomic,
} from '../src/index.js';


function taskMetaFor(taskId: string): TaskMeta {
  return {
    schemaVersion: '1.0',
    taskId,
    operatorName: 'RmsNorm',
    requirementPrompt: 'snapshot test',
    config: {
      stage2StrategyId: 'leader-subagent-dual-loop',
      roleBindings: [{ role: 'stage1_design', instanceId: 'a', presetId: 'claude-code' }],
      budgetLimit: { maxEvals: 4, maxWallClockMs: 60_000, maxBranchesK: 2 },
      deliveryMode: { kind: 'budget_optimal' },
    },
    environment: {
      osPlatform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      cannVersion: '8.5.0',
      npuDeviceName: 'Ascend910B',
      pPeakOpsPerSec: 1,
      bPeakBytesPerSec: 1,
      isMockToolchain: true,
    },
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

function checkpointFor(taskId: string): TaskCheckpoint {
  return {
    schemaVersion: '1.0',
    taskId,
    lastSeq: 0,
    stageRevision: 0,
    state: 'S1_SPEC_DESIGNING',
    budgetUsage: { evalsUsed: 0, wallClockElapsedMs: 0, branchesCreated: 0 },
    reworkAttempt: 0,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}


const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await makeWritableRecursive(dir).catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function createSampleSpecContract(taskId = 'task-rmsnorm-001'): FrozenSpecContract {
  return {
    schemaVersion: '1.0',
    taskId,
    operatorName: 'RmsNorm',
    operatorCategory: 'normalization',
    mathSpec: 'y = x / sqrt(mean(x^2) + eps) * weight',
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
      ops: 2_097_152,
      minBytes: 2_097_152,
      dominantUnit: 'vector',
    },
    accuracyPolicy: DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP16,
    deliveryMode: { kind: 'budget_optimal' },
    frozenFiles: {
      goldenScriptRelPath: 'golden_reference.py',
      testCasesRelPath: 'test_cases.json',
      manifestSha256: 'a'.repeat(64),
    },
  };
}

function createSampleTaskMeta(taskId = 'task-rmsnorm-001'): TaskMeta {
  return {
    schemaVersion: '1.0',
    taskId,
    operatorName: 'RmsNorm',
    requirementPrompt: 'Implement FP16 RmsNorm operator on Ascend 910B.',
    config: {
      stage2StrategyId: 'leader-subagent-dual-loop',
      executionMode: 'workflow',
      meshTemplate: 'standard-operator',
      kernelLanguage: 'ascendc',
      roleBindings: [
        {
          role: 'stage1_design',
          instanceId: 'claude-local',
          presetId: 'claude-code',
          protocolDriver: 'stream-json',
          model: 'claude-sonnet-4-5',
        },
        {
          role: 'stage2_leader',
          instanceId: 'openai-leader',
          presetId: 'direct-llm-api',
          protocolDriver: 'direct-llm-api',
          model: 'gpt-5',
        },
      ],
      budgetLimit: {
        maxEvals: 20,
        maxWallClockMs: 1_800_000,
        maxBranchesK: 4,
      },
      deliveryMode: { kind: 'budget_optimal' },
      enableRag: true,
      enableOuterLoop: true,
      stagnationWindowW: 3,
    },
    environment: {
      osPlatform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      cannVersion: '8.5.0-mock',
      npuDeviceName: 'Ascend910B',
      pPeakOpsPerSec: 256e12,
      bPeakBytesPerSec: 1.6e12,
      isMockToolchain: true,
    },
    createdAt: '2026-11-28T16:00:00.000Z',
  };
}

function createInitialCheckpoint(taskId = 'task-rmsnorm-001'): TaskCheckpoint {
  return {
    schemaVersion: '1.0',
    taskId,
    lastSeq: 0,
    stageRevision: 0,
    state: 'S1_SPEC_DESIGNING',
    budgetUsage: {
      evalsUsed: 0,
      wallClockElapsedMs: 0,
      branchesCreated: 0,
    },
    reworkAttempt: 0,
    updatedAt: '2026-11-28T16:00:00.000Z',
  };
}

describe('atomic-fs', () => {
  it('writes files and JSON atomically without leaving temp files behind', async () => {
    const dir = await makeTempDir('wm-atomic-');
    const targetFile = path.join(dir, 'nested', 'state.json');

    await writeFileAtomic(path.join(dir, 'nested', 'raw.txt'), 'first');
    await writeFileAtomic(path.join(dir, 'nested', 'raw.txt'), 'second');
    expect(await fs.readFile(path.join(dir, 'nested', 'raw.txt'), 'utf8')).toBe('second');

    const schema = z.object({ count: z.number().int(), label: z.string() });
    await writeJsonAtomic(targetFile, { count: 1, label: 'init' });
    await writeJsonAtomic(targetFile, { count: 2, label: 'updated' });

    const loaded = await readJsonFile(targetFile, schema);
    expect(loaded).toEqual({ count: 2, label: 'updated' });

    const dirEntries = await fs.readdir(path.join(dir, 'nested'));
    expect(dirEntries.filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('supports JSONL append and incremental afterSeq reads', async () => {
    const dir = await makeTempDir('wm-jsonl-');
    const jsonlFile = path.join(dir, 'events.jsonl');
    const rowSchema = z.object({ seq: z.number().int().positive(), msg: z.string() });

    expect(await readJsonlFile(jsonlFile, rowSchema, { allowMissing: true })).toEqual([]);

    await Promise.all([
      appendJsonlLine(jsonlFile, { seq: 1, msg: 'e1' }),
      appendJsonlLine(jsonlFile, { seq: 2, msg: 'e2' }),
      appendJsonlLine(jsonlFile, { seq: 3, msg: 'e3' }),
    ]);

    const all = await readJsonlFile(jsonlFile, rowSchema);
    expect(all).toHaveLength(3);

    const delta = await readJsonlFile(jsonlFile, rowSchema, { afterSeq: 1 });
    expect(delta).toEqual([
      { seq: 2, msg: 'e2' },
      { seq: 3, msg: 'e3' },
    ]);
  });
});

describe('frozen-store', () => {
  it('freezes spec files with sorted manifest.sha256, locks read-only, and validates integrity', async () => {
    const dir = await makeTempDir('wm-frozen-');
    const frozenDir = path.join(dir, 'frozen');
    const specContract = createSampleSpecContract();
    const goldenScript = 'def golden_rmsnorm(x, weight, eps=1e-6):\n    return x\n';
    const testCases = JSON.stringify({ cases: [{ id: 'case-1', shape: [128, 4096] }] }, null, 2);

    const frozen = await freezeSpecDirectory(frozenDir, {
      specContract,
      goldenScriptContent: goldenScript,
      testCasesContent: testCases,
    });

    expect(frozen.entries.map((e) => e.relPath)).toEqual([
      'golden_reference.py',
      'spec_contract.json',
      'test_cases.json',
    ]);

    const manifestText = await fs.readFile(path.join(frozenDir, MANIFEST_FILENAME), 'utf8');
    const lines = manifestText.trim().split('\n');
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line).toMatch(/^[0-9a-f]{64}  \S+$/);
    }

    // Read-only permissions block direct overwrite
    await expect(
      fs.writeFile(path.join(frozenDir, SPEC_CONTRACT_FILENAME), '{}', 'utf8'),
    ).rejects.toThrow();

    const integrity = await verifyFrozenIntegrity(frozenDir, {
      expectedManifestSha256: frozen.manifestSha256,
    });
    expect(integrity.ok).toBe(true);
    expect(integrity.violations).toEqual([]);
    expect(integrity.verifiedFiles).toEqual([
      'golden_reference.py',
      'spec_contract.json',
      'test_cases.json',
    ]);

    const loaded = await loadFrozenSpec(frozenDir, {
      expectedManifestSha256: frozen.manifestSha256,
    });
    expect(loaded).toEqual(specContract);
  });

  it('intercepts byte tampering, missing files, and unexpected planted files 100%', async () => {
    const base = await makeTempDir('wm-frozen-tamper-');

    // 1. Byte tampering attack
    const dirTamper = path.join(base, 'case-tamper');
    await freezeSpecDirectory(dirTamper, {
      specContract: createSampleSpecContract('t-tamper'),
      goldenScriptContent: 'print("golden v1")\n',
      testCasesContent: '{"cases": []}\n',
    });
    await makeWritableRecursive(dirTamper);
    await fs.writeFile(path.join(dirTamper, 'golden_reference.py'), 'print("golden v2")\n', 'utf8');

    const tamperCheck = await verifyFrozenIntegrity(dirTamper);
    expect(tamperCheck.ok).toBe(false);
    expect(tamperCheck.violations.some((v) => v.kind === 'hash_mismatch' && v.relPath === 'golden_reference.py')).toBe(true);
    await expect(loadFrozenSpec(dirTamper)).rejects.toThrow(FrozenIntegrityError);

    // 2. File deletion attack
    const dirDelete = path.join(base, 'case-delete');
    await freezeSpecDirectory(dirDelete, {
      specContract: createSampleSpecContract('t-delete'),
      goldenScriptContent: 'print("golden")\n',
      testCasesContent: '{"cases": []}\n',
    });
    await makeWritableRecursive(dirDelete);
    await fs.rm(path.join(dirDelete, 'test_cases.json'));

    const deleteCheck = await verifyFrozenIntegrity(dirDelete);
    expect(deleteCheck.ok).toBe(false);
    expect(deleteCheck.violations.some((v) => v.kind === 'missing_file' && v.relPath === 'test_cases.json')).toBe(true);
    await expect(loadFrozenSpec(dirDelete)).rejects.toThrow(FrozenIntegrityError);

    // 3. Unexpected planted file attack
    const dirPlant = path.join(base, 'case-plant');
    await freezeSpecDirectory(dirPlant, {
      specContract: createSampleSpecContract('t-plant'),
      goldenScriptContent: 'print("golden")\n',
      testCasesContent: '{"cases": []}\n',
    });
    await makeWritableRecursive(dirPlant);
    await fs.writeFile(path.join(dirPlant, 'injected_bypass.py'), 'hack = True\n', 'utf8');

    const plantCheck = await verifyFrozenIntegrity(dirPlant);
    expect(plantCheck.ok).toBe(false);
    expect(plantCheck.violations.some((v) => v.kind === 'unexpected_file' && v.relPath === 'injected_bypass.py')).toBe(true);
    await expect(loadFrozenSpec(dirPlant)).rejects.toThrow(FrozenIntegrityError);
  });
});

describe('TaskWorkspaceManager', () => {
  it('creates task layout, appends monotonic events, persists checkpoints, outbox, stage2 state, and clean build dirs', async () => {
    const baseDir = await makeTempDir('wm-task-');
    const manager = new TaskWorkspaceManager(baseDir);
    const taskId = 'task-rmsnorm-001';
    const meta = createSampleTaskMeta(taskId);
    const initCp = createInitialCheckpoint(taskId);

    const layout = await manager.createTaskWorkspace(meta, initCp);

    for (const dirPath of [
      layout.taskDir,
      layout.frozenDir,
      layout.stage1Dir,
      layout.stage2Dir,
      layout.stage2BranchesDir,
      layout.stage2DispatchesDir,
      layout.stage3Dir,
      layout.deliveryDir,
    ]) {
      const stat = await fs.stat(dirPath);
      expect(stat.isDirectory()).toBe(true);
    }

    expect(await manager.loadTaskMeta(taskId)).toEqual(meta);
    expect(await manager.loadCheckpoint(taskId)).toEqual(initCp);

    const e1 = await manager.appendEvent(taskId, {
      taskId,
      stageRevision: 0,
      type: 'task.created',
      payload: { operatorName: 'RmsNorm' },
    });
    const e2 = await manager.appendEvent(taskId, {
      taskId,
      stageRevision: 0,
      type: 'spec.frozen',
      payload: { manifestSha256: 'b'.repeat(64) },
    });
    expect(e1.seq).toBe(1);
    expect(e2.seq).toBe(2);

    // Simulate process restart with a fresh TaskWorkspaceManager instance
    const restartedManager = new TaskWorkspaceManager(baseDir);
    const e3 = await restartedManager.appendEvent(taskId, {
      taskId,
      stageRevision: 1,
      type: 'state.transitioned',
      payload: { from: 'S2_SPEC_FROZEN', to: 'S3_SELF_ITERATING' },
    });
    expect(e3.seq).toBe(3);

    const incremental = await restartedManager.readEvents(taskId, 1);
    expect(incremental.map((e) => e.seq)).toEqual([2, 3]);

    const updatedCp: TaskCheckpoint = {
      ...initCp,
      lastSeq: 3,
      stageRevision: 1,
      state: 'S3_SELF_ITERATING',
      updatedAt: '2026-11-28T16:05:00.000Z',
    };
    await restartedManager.saveCheckpoint(taskId, updatedCp);
    expect(await restartedManager.loadCheckpoint(taskId)).toEqual(updatedCp);

    const outboxEntry: OutboxEntry = {
      entryId: 'out-1',
      taskId,
      stageRevision: 1,
      dispatchId: 'disp-1',
      actionType: 'dispatch_subagent',
      replayClass: 'PROCESS_BOUND',
      status: 'pending',
      payload: { branchId: 'arch-0' },
      createdAt: '2026-11-28T16:05:01.000Z',
      updatedAt: '2026-11-28T16:05:01.000Z',
    };
    await restartedManager.appendOutbox(taskId, outboxEntry);
    expect(await restartedManager.readOutbox(taskId)).toEqual([outboxEntry]);

    expect(await restartedManager.loadStage2State(taskId)).toBeUndefined();
    const stage2State = {
      activeBranchId: 'arch-0',
      stagnationWindow: [1.05, 1.01],
      antiPatterns: [{ symptom: 'UB overflow' }],
    };
    await restartedManager.saveStage2State(taskId, stage2State);
    expect(await restartedManager.loadStage2State<typeof stage2State>(taskId)).toEqual(stage2State);

    const cleanDir1 = await restartedManager.createCleanBuildDir(taskId, 1);
    expect(path.basename(cleanDir1)).toBe('clean-build-1');
    expect((await fs.readdir(cleanDir1)).length).toBe(0);
    await expect(restartedManager.createCleanBuildDir(taskId, 1)).rejects.toThrow();
  });
});
