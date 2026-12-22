import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_ROLE_BINDINGS } from '../src/config.js';
import { createScriptedTestHarnessRegistry } from './helpers/scripted-harness-stub.js';

const execFileAsync = promisify(execFile);
const viteNodePath = path.resolve('node_modules/vite-node/vite-node.mjs');
const a5RunnerPath = path.resolve('apps/daemon/test/helpers/a5-e2e-runner.ts');
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => undefined);
  }
});

describe('A5 e2e script dry-run', () => {
  it('plans all five operators without external connections, including paths with spaces', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops a5 cli '));
    dirs.push(root);
    const outPath = path.join(root, 'plan 计划.json');
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        path.resolve('scripts/run-a5-real-e2e.mjs'),
        '--suite',
        path.resolve('scripts/suites/a5-five-operators.json'),
        '--out',
        outPath,
        '--dry-run',
      ],
      { cwd: path.resolve('.'), timeout: 60_000 },
    );
    expect(stdout).toContain('5 operators planned');
    const plan = JSON.parse(await fs.readFile(outPath, 'utf8')) as {
      mode: string;
      taskCount: number;
      externalConnections: number;
      tasks: Array<{ operatorName: string }>;
    };
    expect(plan.mode).toBe('dry-run');
    expect(plan.taskCount).toBe(5);
    expect(plan.externalConnections).toBe(0);
    expect(plan.tasks.map((t) => t.operatorName)).toEqual([
      'RmsNorm',
      'MatMul',
      'LayerNorm',
      'Softmax',
      'FlashAttention',
    ]);
  }, 60_000);

  it('fails fast for missing arguments or an invalid suite', async () => {
    await expect(
      execFileAsync(process.execPath, [path.resolve('scripts/run-a5-real-e2e.mjs')], {
        cwd: path.resolve('.'),
        timeout: 30_000,
      }),
    ).rejects.toBeTruthy();

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-a5-bad-suite-'));
    dirs.push(root);
    const badSuite = path.join(root, 'bad.json');
    await fs.writeFile(badSuite, JSON.stringify({ suiteName: 'bad', tasks: [] }), 'utf8');
    await expect(
      execFileAsync(
        process.execPath,
        [
          path.resolve('scripts/run-a5-real-e2e.mjs'),
          '--suite',
          badSuite,
          '--out',
          path.join(root, 'out.json'),
          '--dry-run',
        ],
        { cwd: path.resolve('.'), timeout: 30_000 },
      ),
    ).rejects.toBeTruthy();
  }, 60_000);

  it('rejects the same malformed tensor shapes in dry-run and benchmark mode', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-a5-bad-shape-'));
    dirs.push(root);
    const suitePath = path.join(root, 'bad-shape.json');
    await fs.writeFile(
      suitePath,
      JSON.stringify({
        suiteName: 'bad-shape',
        tasks: [
          {
            taskId: 'bad-shape-task',
            operatorName: 'MatMul',
            requirementPrompt: 'Bad shape probe.',
            initialInputs: [
              { name: 'a', dtype: 'FP32', format: 'ND', targetShapes: [[5, 0]] },
              { name: 'b', dtype: 'FP32', format: 'ND', targetShapes: [[0, 5]] },
            ],
          },
        ],
      }),
      'utf8',
    );
    await expect(
      execFileAsync(
        process.execPath,
        [
          path.resolve('scripts/run-a5-real-e2e.mjs'),
          '--suite',
          suitePath,
          '--out',
          path.join(root, 'dry.json'),
          '--dry-run',
        ],
        { cwd: path.resolve('.'), timeout: 30_000 },
      ),
    ).rejects.toBeTruthy();

    const { runBenchmarkSuite } = await import('../src/benchmark-runner.js');
    await expect(
      runBenchmarkSuite({
        suitePath,
        outPath: path.join(root, 'real.json'),
        homeDir: path.join(root, 'home'),
        toolchainMode: 'mock',
        harnessRegistry: createScriptedTestHarnessRegistry(),
        enableRag: false,
      }),
    ).rejects.toBeTruthy();
  }, 60_000);

  it('isolates an invalid task config, continues the remaining suite and aggregates ERROR', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-a5-mixed-'));
    dirs.push(root);
    const suite = JSON.parse(
      await fs.readFile(path.resolve('scripts/suites/a5-five-operators.json'), 'utf8'),
    ) as { suiteName: string; tasks: Array<Record<string, unknown>> };
    suite.tasks = [
      suite.tasks[0]!,
      {
        taskId: 'a5-wrong-option',
        operatorName: 'LayerNorm',
        requirementPrompt: 'Invalid nested option probe.',
        strategyOptions: { wrongOpt: true },
      },
      suite.tasks[1]!,
    ];
    const suitePath = path.join(root, 'mixed.json');
    await fs.writeFile(suitePath, JSON.stringify(suite), 'utf8');
    const outPath = path.join(root, 'aggregate.json');

    let exitCode = 0;
    try {
      await execFileAsync(
        process.execPath,
        [
          viteNodePath,
          '--config',
          path.resolve('vitest.config.ts'),
          a5RunnerPath,
          '--suite',
          suitePath,
          '--out',
          outPath,
        ],
        {
          cwd: path.resolve('.'),
          timeout: 180_000,
          env: {
            ...process.env,
            MULTIOPS_A5_HOME: root,
            MULTIOPS_A5_TOOLCHAIN: 'mock',
          },
        },
      );
    } catch (err) {
      exitCode = (err as { code?: number }).code ?? 1;
    }
    expect(exitCode).not.toBe(0);
    const aggregate = JSON.parse(await fs.readFile(outPath, 'utf8')) as {
      results: Array<{ finalState: string; errorMessage?: string }>;
    };
    expect(aggregate.results).toHaveLength(3);
    expect(aggregate.results[0]?.finalState).toBe('S7_DELIVERED');
    expect(aggregate.results[1]?.finalState).toBe('ERROR');
    expect(aggregate.results[1]?.errorMessage).toContain('wrongOpt');
    expect(aggregate.results[2]?.finalState).toBe('S7_DELIVERED');
  }, 180_000);

  it('preserves the root home, continues after one task failure and writes aggregate JSON', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-a5-runroot-'));
    dirs.push(root);
    const historyFile = path.join(root, 'history.json');
    await fs.writeFile(historyFile, '{"keep":true}', 'utf8');
    const suite = JSON.parse(
      await fs.readFile(path.resolve('scripts/suites/a5-five-operators.json'), 'utf8'),
    ) as { suiteName: string; tasks: Array<Record<string, unknown>> };
    suite.tasks[2] = {
      taskId: 'a5-bad-fp64',
      operatorName: 'LayerNorm',
      requirementPrompt: 'Intentional FP64 rejection probe.',
      initialInputs: [
        { name: 'x', dtype: 'FP64', format: 'ND', targetShapes: [[4, 8]] },
        { name: 'gamma', dtype: 'FP32', format: 'ND', targetShapes: [[8]] },
        { name: 'beta', dtype: 'FP32', format: 'ND', targetShapes: [[8]] },
      ],
      budgetLimit: { maxEvals: 4, maxWallClockMs: 120_000, maxBranchesK: 2 },
    };
    const suitePath = path.join(root, 'suite.json');
    await fs.writeFile(suitePath, JSON.stringify(suite), 'utf8');
    const outPath = path.join(root, 'aggregate.json');

    let exitCode = 0;
    try {
      await execFileAsync(
        process.execPath,
        [
          viteNodePath,
          '--config',
          path.resolve('vitest.config.ts'),
          a5RunnerPath,
          '--suite',
          suitePath,
          '--out',
          outPath,
        ],
        {
          cwd: path.resolve('.'),
          timeout: 180_000,
          env: {
            ...process.env,
            MULTIOPS_A5_HOME: root,
            MULTIOPS_A5_TOOLCHAIN: 'mock',
          },
        },
      );
    } catch (err) {
      exitCode = (err as { code?: number }).code ?? 1;
    }
    expect(exitCode).not.toBe(0);
    expect(await fs.readFile(historyFile, 'utf8')).toBe('{"keep":true}');
    const aggregate = JSON.parse(await fs.readFile(outPath, 'utf8')) as {
      results: Array<{ operatorName: string; finalState: string }>;
    };
    expect(aggregate.results).toHaveLength(5);
    expect(aggregate.results.filter((r) => r.finalState === 'S7_DELIVERED').length).toBeGreaterThanOrEqual(4);
  }, 180_000);

  it('passes --config roles/profiles and non-empty SSH environment overrides through dry-run and execution', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops a5 config '));
    dirs.push(root);
    const configPath = path.join(root, 'a5 config.json');
    const roleBindings = DEFAULT_ROLE_BINDINGS.map((binding) =>
      binding.role === 'stage2_subagent'
        ? { ...binding, instanceId: 'sub-custom', presetId: 'custom-claude' }
        : { ...binding },
    );
    await fs.writeFile(
      configPath,
      JSON.stringify({
        defaultRoleBindings: roleBindings,
        customProfiles: [
          {
            profileId: 'custom-claude',
            protocolDriver: 'stream-json',
            fixedArgs: [],
          },
        ],
        sshCannOptions: {
          sshTarget: 'file-user@file-host',
          remoteWorkRoot: '/file/root',
          cannEnvScript: '/file/cann.sh',
          pythonBin: '/file/python3',
          npuArch: 'dav-file',
          socVersion: 'SocFile',
        },
      }),
      'utf8',
    );
    const suitePath = path.join(root, 'suite.json');
    await fs.writeFile(
      suitePath,
      JSON.stringify({
        suiteName: 'config-passthrough',
        tasks: [
          {
            taskId: 'config-task',
            operatorName: 'RmsNorm',
            requirementPrompt: 'Config passthrough probe.',
          },
        ],
      }),
      'utf8',
    );

    const dryOut = path.join(root, 'dry plan.json');
    await execFileAsync(
      process.execPath,
      [
        path.resolve('scripts/run-a5-real-e2e.mjs'),
        '--suite',
        suitePath,
        '--out',
        dryOut,
        '--config',
        configPath,
        '--dry-run',
      ],
      {
        cwd: path.resolve('.'),
        timeout: 30_000,
        env: {
          ...process.env,
          MULTIOPS_A5_TOOLCHAIN: 'ssh-cann',
          MULTIOPS_A5_REMOTE_WORK_ROOT: '/env/remote',
          MULTIOPS_A5_CANN_ENV_SCRIPT: '/env/cann.sh',
          MULTIOPS_A5_PYTHON_BIN: '/env/python3',
        },
      },
    );
    const plan = JSON.parse(await fs.readFile(dryOut, 'utf8')) as {
      configPath: string;
      roleBindings: Array<{ role: string; instanceId: string }>;
      customProfileCount: number;
      sshCannOptions: Record<string, string>;
      externalConnections: number;
    };
    expect(plan.configPath).toBe(configPath);
    expect(plan.roleBindings).toContainEqual({
      role: 'stage2_subagent',
      instanceId: 'sub-custom',
      presetId: 'custom-claude',
    });
    expect(plan.customProfileCount).toBe(1);
    expect(plan.sshCannOptions).toMatchObject({
      sshTarget: 'file-user@file-host',
      remoteWorkRoot: '/env/remote',
      cannEnvScript: '/env/cann.sh',
      pythonBin: '/env/python3',
      npuArch: 'dav-file',
      socVersion: 'SocFile',
    });
    expect(plan.externalConnections).toBe(0);

    const realOut = path.join(root, 'real report.json');
    await execFileAsync(
      process.execPath,
      [
        viteNodePath,
        '--config',
        path.resolve('vitest.config.ts'),
        a5RunnerPath,
        '--suite',
        suitePath,
        '--out',
        realOut,
        '--config',
        configPath,
      ],
      {
        cwd: path.resolve('.'),
        timeout: 180_000,
        env: {
          ...process.env,
          MULTIOPS_A5_HOME: root,
          MULTIOPS_A5_TOOLCHAIN: 'mock',
        },
      },
    );
    const aggregate = JSON.parse(await fs.readFile(realOut, 'utf8')) as {
      results: Array<{ taskId: string; finalState: string }>;
    };
    expect(aggregate.results[0]?.finalState).toBe('S7_DELIVERED');
    const runDirs = (await fs.readdir(path.join(root, 'a5-e2e'))).sort();
    const taskJson = JSON.parse(
      await fs.readFile(
        path.join(
          root,
          'a5-e2e',
          runDirs.at(-1)!,
          'tasks',
          aggregate.results[0]!.taskId,
          'task.json',
        ),
        'utf8',
      ),
    ) as { config: { roleBindings: Array<{ role: string; instanceId: string; presetId?: string }> } };
    expect(taskJson.config.roleBindings).toContainEqual(
      expect.objectContaining({
        role: 'stage2_subagent',
        instanceId: 'sub-custom',
        presetId: 'custom-claude',
      }),
    );
  }, 180_000);

  it('fails fast when an explicit config file is missing', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-a5-missing-config-'));
    dirs.push(root);
    await expect(
      execFileAsync(
        process.execPath,
        [
          path.resolve('scripts/run-a5-real-e2e.mjs'),
          '--suite',
          path.resolve('scripts/suites/a5-five-operators.json'),
          '--out',
          path.join(root, 'plan.json'),
          '--config',
          path.join(root, 'does-not-exist.json'),
          '--dry-run',
        ],
        { cwd: path.resolve('.'), timeout: 30_000 },
      ),
    ).rejects.toBeTruthy();
  }, 60_000);

});
