import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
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
  GitWorkspaceError,
  loadFrozenSpec,
  makeWritableRecursive,
  MANIFEST_FILENAME,
  readJsonFile,
  readJsonlFile,
  SPEC_CONTRACT_FILENAME,
  Stage2GitWorkspace,
  TaskWorkspaceManager,
  verifyFrozenIntegrity,
  writeFileAtomic,
  writeJsonAtomic,
} from '../src/index.js';

const execFileAsync = promisify(execFile);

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

describe('Stage2GitWorkspace', () => {
  it('manages worktree branches, hidden candidate refs, fast rollback, diffs, and clean Stage 3 export', async () => {
    const baseDir = await makeTempDir('wm-git-');
    const manager = new TaskWorkspaceManager(baseDir);
    const taskId = 'task-git-001';
    const layout = await manager.createTaskWorkspace(
      createSampleTaskMeta(taskId),
      createInitialCheckpoint(taskId),
    );

    const gitWs = new Stage2GitWorkspace(layout.stage2RepoDir, layout.stage2BranchesDir);
    const initRes = await gitWs.initRepo();
    expect(initRes.initialCommitSha).toMatch(/^[0-9a-f]{40}$/);

    const branch0 = await gitWs.createBranch('arch-0');
    expect(branch0.branchId).toBe('arch-0');
    expect(branch0.worktreePath).toBe(path.join(layout.stage2BranchesDir, 'arch-0'));

    await fs.mkdir(path.join(branch0.worktreePath, 'op_kernel'), { recursive: true });
    await fs.writeFile(
      path.join(branch0.worktreePath, 'op_kernel', 'rms_norm.cpp'),
      '// v1 baseline kernel\nint version = 1;\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(branch0.worktreePath, 'CMakeLists.txt'),
      'cmake_minimum_required(VERSION 3.16)\n',
      'utf8',
    );

    const cand1 = await gitWs.commitCandidate('arch-0', {
      candidateId: 'cand-001',
      summary: 'Initial working Ascend C baseline',
      tags: ['baseline', 'verified'],
    });
    expect(cand1.candidateRef).toBe('refs/multiops/candidates/cand-001');
    expect(cand1.branchId).toBe('arch-0');

    // Verify hidden candidate ref does NOT pollute `git branch` output
    const { stdout: branchListOut } = await execFileAsync('git', [
      '--git-dir',
      layout.stage2RepoDir,
      'branch',
      '--list',
    ]);
    expect(branchListOut).not.toContain('cand-001');
    expect(branchListOut).toContain('arch-0');

    // Corrupt working tree + plant untracked garbage, then verify sub-second rollback
    await fs.writeFile(
      path.join(branch0.worktreePath, 'op_kernel', 'rms_norm.cpp'),
      '// BROKEN regression\n#error broken\n',
      'utf8',
    );
    await fs.writeFile(path.join(branch0.worktreePath, 'untracked_junk.cpp'), 'bad', 'utf8');
    await fs.mkdir(path.join(branch0.worktreePath, 'junk_dir'), { recursive: true });
    await fs.writeFile(path.join(branch0.worktreePath, 'junk_dir', 'a.o'), 'obj', 'utf8');

    const t0 = performance.now();
    await gitWs.rollbackBranch('arch-0', cand1.candidateRef);
    const rollbackMs = performance.now() - t0;

    expect(rollbackMs).toBeLessThan(1500);
    expect(
      await fs.readFile(path.join(branch0.worktreePath, 'op_kernel', 'rms_norm.cpp'), 'utf8'),
    ).toBe('// v1 baseline kernel\nint version = 1;\n');
    await expect(
      fs.access(path.join(branch0.worktreePath, 'untracked_junk.cpp')),
    ).rejects.toThrow();
    await expect(fs.access(path.join(branch0.worktreePath, 'junk_dir'))).rejects.toThrow();

    // Fork a new branch from cand-001 and commit an optimization cand-002
    const branch1 = await gitWs.createBranch('arch-1', cand1.candidateRef);
    expect(branch1.baseCandidateRef).toBe(cand1.candidateRef);
    expect(await gitWs.listBranches().then((b) => b.map((x) => x.branchId))).toEqual([
      'arch-0',
      'arch-1',
    ]);

    await fs.writeFile(
      path.join(branch1.worktreePath, 'op_kernel', 'rms_norm.cpp'),
      '// v2 double-buffer kernel\nint version = 2;\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(branch1.worktreePath, 'op_kernel', 'tiling.h'),
      '#pragma once\nconstexpr int TILE_K = 64;\n',
      'utf8',
    );

    const cand2 = await gitWs.commitCandidate('arch-1', {
      candidateId: 'cand-002',
      summary: 'Enable UB double buffering and add tiling header',
    });

    // Duplicate candidateId must be rejected
    await expect(
      gitWs.commitCandidate('arch-1', {
        candidateId: 'cand-002',
        summary: 'duplicate',
      }),
    ).rejects.toThrow(GitWorkspaceError);

    // Diff between cand-001 and cand-002
    const diff = await gitWs.diffCandidates(cand1.candidateRef, cand2.candidateRef);
    expect(diff.changedFiles).toEqual(['op_kernel/rms_norm.cpp', 'op_kernel/tiling.h']);
    expect(diff.unifiedDiff).toContain('-int version = 1;');
    expect(diff.unifiedDiff).toContain('+int version = 2;');
    expect(diff.unifiedDiff).toContain('+constexpr int TILE_K = 64;');

    // Leave untracked Stage 2 cache inside branch1 worktree to confirm it is NOT exported to Stage 3
    await fs.writeFile(path.join(branch1.worktreePath, 'stage2_build_cache.bin'), 'cache', 'utf8');

    // Export cand-002 to Stage 3 clean-build directory
    const cleanBuildDir = await manager.createCleanBuildDir(taskId, 1);
    await gitWs.checkoutCandidateToCleanDir(cand2.candidateRef, cleanBuildDir);

    const cleanRootEntries = await fs.readdir(cleanBuildDir);
    expect(cleanRootEntries.sort()).toEqual(['CMakeLists.txt', 'op_kernel']);
    expect(cleanRootEntries).not.toContain('.git');
    expect(cleanRootEntries).not.toContain('stage2_build_cache.bin');
    expect(
      await fs.readFile(path.join(cleanBuildDir, 'op_kernel', 'rms_norm.cpp'), 'utf8'),
    ).toBe('// v2 double-buffer kernel\nint version = 2;\n');
    expect(
      await fs.readFile(path.join(cleanBuildDir, 'op_kernel', 'tiling.h'), 'utf8'),
    ).toBe('#pragma once\nconstexpr int TILE_K = 64;\n');
  });
});

describe('loader mount hygiene in Stage 2 git workspaces', () => {
  it('ignores and unstages loader-owned paths while committing ordinary candidate sources', async () => {
    const root = await makeTempDir('multiops-git-mounts-');
    const repoDir = path.join(root, 'stage2', 'repo.git');
    const branchesDir = path.join(root, 'stage2', 'branches');
    const gitWs = new Stage2GitWorkspace(repoDir, branchesDir);
    await gitWs.initRepo();
    const branch = await gitWs.createBranch('arch-0');

    const mountRel = '.agents/skills/demo-skill';
    await fs.mkdir(path.join(branch.worktreePath, mountRel), { recursive: true });
    await fs.writeFile(path.join(branch.worktreePath, mountRel, 'SKILL.md'), '# skill\n', 'utf8');
    await fs.writeFile(
      path.join(branch.worktreePath, '.multiops-stage-skills.json'),
      JSON.stringify({
        schemaVersion: '1.0',
        skills: [
          { id: 'demo-skill', scope: 'stage2_shared', targetRelPath: mountRel },
        ],
        updatedAt: new Date().toISOString(),
      }),
      'utf8',
    );
    await gitWs.addInfoExcludes([mountRel, '.multiops-stage-skills.json']);

    const { stdout: ignored } = await execFileAsync('git', [
      '-C',
      branch.worktreePath,
      'check-ignore',
      mountRel,
    ]);
    expect(ignored).toContain(mountRel);

    await fs.mkdir(path.join(branch.worktreePath, 'op_kernel'), { recursive: true });
    await fs.writeFile(
      path.join(branch.worktreePath, 'op_kernel', 'vector_add.cpp'),
      '// candidate kernel\n',
      'utf8',
    );
    const snap = await gitWs.commitCandidate('arch-0', {
      candidateId: 'cand-mounts',
      summary: 'mount hygiene',
    });
    const { stdout: tree } = await execFileAsync('git', [
      '--git-dir',
      repoDir,
      'ls-tree',
      '-r',
      '--name-only',
      snap.candidateRef,
    ]);
    expect(tree).toContain('op_kernel/vector_add.cpp');
    expect(tree).not.toContain(mountRel);
    expect(tree).not.toContain('.multiops-stage-skills.json');
  });
});

describe('candidate commit recovery helpers', () => {
  it('finds a trailer-only commit and can rebuild the hidden candidate ref', async () => {
    const root = await makeTempDir('multiops-candidate-recovery-');
    const repoDir = path.join(root, 'stage2', 'repo.git');
    const branchesDir = path.join(root, 'stage2', 'branches');
    const gitWs = new Stage2GitWorkspace(repoDir, branchesDir);
    await gitWs.initRepo();
    const branch = await gitWs.createBranch('arch-0');
    await fs.writeFile(path.join(branch.worktreePath, 'op_kernel.cpp'), '// k\n', 'utf8');
    await execFileAsync('git', ['-C', branch.worktreePath, 'add', '-A']);
    await execFileAsync('git', [
      '-C',
      branch.worktreePath,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@local',
      'commit',
      '-m',
      'crash between commit and ref',
      '-m',
      'MultiOps-Candidate-Id: cand-crash-1',
      '-m',
      'MultiOps-Operation-Id: task:branch:cand-crash-1',
    ]);

    const sha = await gitWs.findCandidateCommit('arch-0', 'cand-crash-1');
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    const ref = 'refs/multiops/candidates/cand-crash-1';
    expect(await gitWs.hasCandidateRef(ref)).toBe(false);
    await gitWs.createCandidateRef(ref, sha!);
    expect(await gitWs.hasCandidateRef(ref)).toBe(true);
  });

  it('always records candidate and operation trailers when committing normally', async () => {
    const root = await makeTempDir('multiops-candidate-trailer-');
    const repoDir = path.join(root, 'stage2', 'repo.git');
    const gitWs = new Stage2GitWorkspace(repoDir, path.join(root, 'stage2', 'branches'));
    await gitWs.initRepo();
    const branch = await gitWs.createBranch('arch-0');
    await fs.writeFile(path.join(branch.worktreePath, 'op_kernel.cpp'), '// k\n', 'utf8');
    const snap = await gitWs.commitCandidate('arch-0', {
      candidateId: 'cand-trailer-1',
      summary: 'normal commit',
      operationId: 'task:branch:cand-trailer-1',
    });
    const { stdout } = await execFileAsync('git', [
      '--git-dir',
      repoDir,
      'log',
      '-1',
      '--format=%B',
      snap.commitSha,
    ]);
    expect(stdout).toContain('MultiOps-Candidate-Id: cand-trailer-1');
    expect(stdout).toContain('MultiOps-Operation-Id: task:branch:cand-trailer-1');
    expect(await gitWs.findCandidateCommit('arch-0', 'cand-trailer-1')).toBe(snap.commitSha);
  });

describe('atomic Stage 2 snapshot sequence', () => {
  it('increments snapshotSeq atomically and keeps legacy bare state readable', async () => {
    const root = await makeTempDir('multiops-snapshot-seq-');
    const manager = new TaskWorkspaceManager(root);
    const taskId = 'task-snapshot-seq';
    await manager.createTaskWorkspace(taskMetaFor(taskId), checkpointFor(taskId));
    const first = await manager.saveStage2Snapshot(taskId, { round: 1 }, 2);
    const second = await manager.saveStage2Snapshot(taskId, { round: 2 }, 3);
    expect(first).toEqual({ snapshotSeq: 1, stageRevision: 2 });
    expect(second).toEqual({ snapshotSeq: 2, stageRevision: 3 });
    const snapshot = await manager.loadStage2Snapshot<{ round: number }>(taskId);
    expect(snapshot).toMatchObject({ state: { round: 2 }, snapshotSeq: 2, stageRevision: 3 });
    expect(await manager.loadStage2State(taskId)).toEqual({ round: 2 });

    const legacyId = 'task-snapshot-legacy';
    await manager.createTaskWorkspace(taskMetaFor(legacyId), checkpointFor(legacyId));
    await fs.writeFile(
      manager.getLayout(legacyId).stage2StateFile,
      JSON.stringify({ legacy: true }),
      'utf8',
    );
    const legacy = await manager.loadStage2Snapshot<{ legacy: boolean }>(legacyId);
    expect(legacy?.state).toEqual({ legacy: true });
    expect(legacy?.snapshotSeq).toBeUndefined();

    await manager.createTaskWorkspace(taskMetaFor('task-snapshot-concurrent'), checkpointFor('task-snapshot-concurrent'));
    const concurrent = await Promise.all([
      manager.saveStage2Snapshot('task-snapshot-concurrent', { n: 1 }, 1),
      manager.saveStage2Snapshot('task-snapshot-concurrent', { n: 2 }, 1),
    ]);
    expect(concurrent.map((entry) => entry.snapshotSeq).sort((a, b) => a - b)).toEqual([1, 2]);
    expect((await manager.loadStage2Snapshot('task-snapshot-concurrent'))?.snapshotSeq).toBe(2);
  });
});

});
