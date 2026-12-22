import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createScriptedTestHarnessRegistry } from './helpers/scripted-harness-stub.js';
import { DurableWorkflowEngine } from '@multiops/workflow-engine';
import { TaskWorkspaceManager } from '@multiops/workspace-manager';
import { runBenchmarkSuite } from '../src/benchmark-runner.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => undefined);
  }
});

describe('benchmark report evidence', () => {
  it('records requested/effective config, duration and per-task evidence in JSON and Markdown', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-bench-report-'));
    dirs.push(root);
    const jsonPath = path.join(root, 'report with space.json');
    const report = await runBenchmarkSuite({
      suite: {
        suiteName: 'report-evidence',
        tasks: [
          {
            taskId: 'bench-rmsnorm-evidence',
            operatorName: 'RmsNorm',
            requirementPrompt: 'Implement RmsNorm.',
          },
        ],
      },
      outPath: jsonPath,
      homeDir: path.join(root, 'home'),
      toolchainMode: 'mock',
      harnessRegistry: createScriptedTestHarnessRegistry(),
      enableRag: false,
      concurrency: 1,
      budgetLimit: { maxEvals: 12, maxWallClockMs: 120_000, maxBranchesK: 2 },
    });

    expect(report.results).toHaveLength(1);
    const result = report.results[0]!;
    expect(result.finalState).toBe('S7_DELIVERED');
    expect(result.requestedConfig).toBeDefined();
    expect(result.effectiveConfig).toBeDefined();
    expect(result.durationMs).toBeGreaterThan(0);
    expect(result.manifestSha256).toHaveLength(64);
    expect(result.timing?.method).toBeDefined();
    expect(result.device).toBeTruthy();
    expect(result.rungDurationsMs).toBeDefined();
    expect(result.rungDurationsMs?.r0BuildMs).toBeGreaterThan(0);
    expect(result.rungDurationsMs?.r2FullMs).toBeGreaterThan(0);
    // R1 is a real smoke phase in mock mode; R3 profiles separately.
    expect(result.rungDurationsMs?.r3ProfileMs).toBeGreaterThan(0);

    const json = JSON.parse(await fs.readFile(jsonPath, 'utf8')) as {
      results: Array<{ requestedConfig?: unknown; effectiveConfig?: unknown; durationMs?: number }>;
    };
    expect(json.results[0]?.requestedConfig).toBeDefined();
    expect(json.results[0]?.effectiveConfig).toBeDefined();
    expect(json.results[0]?.durationMs).toBeGreaterThan(0);

    const markdown = await fs.readFile(report.markdownReportPath!, 'utf8');
    expect(markdown).toContain('## Per-Task Evidence');
    expect(markdown).toContain('Requested');
    expect(markdown).toContain('Effective');
    expect(markdown).toContain('bench-rmsnorm-evidence');
    expect(markdown).toContain('R0/R1/R2/R3');
    const rungRow = markdown
      .split('\n')
      .find((line) => line.includes('bench-rmsnorm-evidence') && line.includes('mock_'))!;
    expect(rungRow).toContain('/');
  }, 120_000);

  it('reports consumed evals/checkpoint evidence on ERROR rows instead of hardcoded zeros', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-bench-error-'));
    dirs.push(root);
    const original = DurableWorkflowEngine.prototype.runFromCurrentState;
    let injectedTaskId: string | undefined;
    const spy = vi
      .spyOn(DurableWorkflowEngine.prototype, 'runFromCurrentState')
      .mockImplementation(async function (this: DurableWorkflowEngine, taskId: string) {
        injectedTaskId = taskId;
        await original.call(this, taskId);
        throw new Error('injected post-eval failure');
      });
    let report;
    try {
      report = await runBenchmarkSuite({
        suite: {
          suiteName: 'error-evidence',
          tasks: [
            {
              taskId: 'bench-error-row',
              operatorName: 'RmsNorm',
              requirementPrompt: 'Implement RmsNorm.',
            },
          ],
        },
        outPath: path.join(root, 'report.json'),
        homeDir: path.join(root, 'home'),
        toolchainMode: 'mock',
        harnessRegistry: createScriptedTestHarnessRegistry(),
        enableRag: false,
        concurrency: 1,
        budgetLimit: { maxEvals: 8, maxWallClockMs: 60_000, maxBranchesK: 2 },
      });
    } finally {
      spy.mockRestore();
    }

    const result = report.results[0]!;
    expect(result.finalState).toBe('ERROR');
    expect(result.errorMessage).toContain('injected post-eval failure');
    expect(result.evalsUsed).toBeGreaterThan(0);
    expect(result.branchesCreated).toBeGreaterThan(0);

    const checkpoint = JSON.parse(
      await fs.readFile(
        path.join(root, 'home', 'tasks', injectedTaskId!, 'checkpoint.json'),
        'utf8',
      ),
    ) as { budgetUsage: { evalsUsed: number; branchesCreated: number } };
    expect(result.evalsUsed).toBe(checkpoint.budgetUsage.evalsUsed);
    expect(result.branchesCreated).toBe(checkpoint.budgetUsage.branchesCreated);

    const json = JSON.parse(await fs.readFile(path.join(root, 'report.json'), 'utf8')) as {
      results: Array<{ evalsUsed: number; branchesCreated: number }>;
    };
    expect(json.results[0]?.evalsUsed).toBe(checkpoint.budgetUsage.evalsUsed);
    const markdown = await fs.readFile(report.markdownReportPath!, 'utf8');
    const row = markdown
      .split('\n')
      .find((line) => line.includes(result.taskId) && line.includes('ERROR'))!;
    expect(row).toContain(`| ${checkpoint.budgetUsage.evalsUsed} |`);
    expect(row).toContain(`| ${checkpoint.budgetUsage.branchesCreated} |`);
  }, 120_000);

  it('reconciles outbox-started evals when the S6 checkpoint save fails', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-bench-s6-error-'));
    dirs.push(root);
    const originalSave = TaskWorkspaceManager.prototype.saveCheckpoint;
    let injected = false;
    const spy = vi
      .spyOn(TaskWorkspaceManager.prototype, 'saveCheckpoint')
      .mockImplementation(async function (
        this: TaskWorkspaceManager,
        taskId: string,
        checkpoint: Parameters<TaskWorkspaceManager['saveCheckpoint']>[1],
      ) {
        if (!injected && checkpoint.state === 'S6_VERIFYING') {
          injected = true;
          throw new Error('injected S6 checkpoint save failure');
        }
        return originalSave.call(this, taskId, checkpoint);
      });
    let report;
    try {
      report = await runBenchmarkSuite({
        suite: {
          suiteName: 's6-error-evidence',
          tasks: [
            {
              taskId: 'bench-s6-error',
              operatorName: 'RmsNorm',
              requirementPrompt: 'Implement RmsNorm.',
            },
          ],
        },
        outPath: path.join(root, 'report.json'),
        homeDir: path.join(root, 'home'),
        strategyId: 'leader-subagent-dual-loop',
        toolchainMode: 'mock',
        harnessRegistry: createScriptedTestHarnessRegistry(),
        enableRag: false,
        concurrency: 1,
        budgetLimit: { maxEvals: 8, maxWallClockMs: 60_000, maxBranchesK: 2 },
      });
    } finally {
      spy.mockRestore();
    }
    const result = report.results[0]!;
    expect(result.finalState).toBe('ERROR');
    expect(result.errorMessage).toContain('injected S6 checkpoint save failure');
    expect(injected).toBe(true);
    expect(result.evalsUsed).toBeGreaterThan(0);
    const outboxLines = (await fs.readFile(
      path.join(root, 'home', 'tasks', result.taskId, 'outbox.jsonl'),
      'utf8',
    ))
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as {
        actionType: string;
        payload?: { operationId?: string; startedAt?: string };
      });
    const startedOperationIds = new Set(
      outboxLines
        .filter(
          (entry) =>
            entry.actionType === 'eval.execute' &&
            typeof entry.payload?.operationId === 'string' &&
            typeof entry.payload?.startedAt === 'string',
        )
        .map((entry) => entry.payload!.operationId!),
    );
    expect(result.evalsUsed).toBe(startedOperationIds.size);
    const checkpointOnDisk = JSON.parse(
      await fs.readFile(
        path.join(root, 'home', 'tasks', result.taskId, 'checkpoint.json'),
        'utf8',
      ),
    ) as { budgetUsage: { evalsUsed: number } };
    expect(result.evalsUsed).toBeGreaterThanOrEqual(checkpointOnDisk.budgetUsage.evalsUsed);

    const json = JSON.parse(await fs.readFile(path.join(root, 'report.json'), 'utf8')) as {
      results: Array<{ evalsUsed: number }>;
    };
    expect(json.results[0]?.evalsUsed).toBe(result.evalsUsed);
    const markdown = await fs.readFile(report.markdownReportPath!, 'utf8');
    const row = markdown
      .split('\n')
      .find((line) => line.includes(result.taskId) && line.includes('ERROR'))!;
    expect(row).toContain(`| ${result.evalsUsed} |`);
  }, 120_000);

  it('keeps per-task strategyOptions when global flags are omitted and explicit overrides agree', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-bench-optional-globals-'));
    dirs.push(root);
    const nestedOptions = {
      enableRag: false,
      enableOuterLoop: false,
      stagnationWindowW: 9,
    };
    const run = async (
      label: string,
      globals: {
        enableRag?: boolean;
        enableOuterLoop?: boolean;
        stagnationWindowW?: number;
      },
    ) => {
      const home = path.join(root, `${label}-home`);
      const report = await runBenchmarkSuite({
        suite: {
          suiteName: `optional-globals-${label}`,
          tasks: [
            {
              taskId: `bench-optional-${label}`,
              operatorName: 'RmsNorm',
              requirementPrompt: 'Implement RmsNorm.',
              strategyOptions: nestedOptions,
            },
          ],
        },
        outPath: path.join(root, `${label}.json`),
        homeDir: home,
        toolchainMode: 'mock',
        harnessRegistry: createScriptedTestHarnessRegistry(),
        concurrency: 1,
        budgetLimit: { maxEvals: 6, maxWallClockMs: 60_000, maxBranchesK: 2 },
        ...globals,
      });
      const result = report.results[0]!;
      expect(result.finalState).toBe('S7_DELIVERED');
      const taskJson = JSON.parse(
        await fs.readFile(
          path.join(home, 'tasks', result.taskId, 'task.json'),
          'utf8',
        ),
      ) as {
        config: {
          enableRag: boolean;
          enableOuterLoop: boolean;
          stagnationWindowW: number;
          strategyOptions?: Record<string, unknown>;
        };
      };
      const pick = (value: Record<string, unknown> | undefined) => ({
        enableRag: value?.['enableRag'],
        enableOuterLoop: value?.['enableOuterLoop'],
        stagnationWindowW: value?.['stagnationWindowW'],
      });
      return {
        requested: pick(result.requestedConfig),
        effective: pick(result.effectiveConfig),
        config: {
          enableRag: taskJson.config.enableRag,
          enableOuterLoop: taskJson.config.enableOuterLoop,
          stagnationWindowW: taskJson.config.stagnationWindowW,
        },
        strategyOptions: pick(taskJson.config.strategyOptions),
      };
    };

    const omitted = await run('omitted', {});
    const explicit = await run('explicit', { ...nestedOptions });
    for (const observed of [omitted, explicit]) {
      expect(observed.requested).toEqual(nestedOptions);
      expect(observed.effective).toEqual(nestedOptions);
      expect(observed.config).toEqual(nestedOptions);
      expect(observed.strategyOptions).toEqual(nestedOptions);
    }
    expect(omitted).toEqual(explicit);
  }, 120_000);

  it('excludes invalid tasks from RAG initialization and reports the effective ablation', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-bench-rag-preflight-'));
    dirs.push(root);
    const home = path.join(root, 'home');
    const report = await runBenchmarkSuite({
      suite: {
        suiteName: 'rag-preflight',
        tasks: [
          {
            taskId: 'bench-rag-valid',
            operatorName: 'RmsNorm',
            requirementPrompt: 'Implement RmsNorm.',
            strategyOptions: { enableRag: false },
          },
          {
            taskId: 'bench-rag-invalid',
            operatorName: 'RmsNorm',
            requirementPrompt: 'Invalid config probe.',
            strategyOptions: { enableRag: false, maxTotalRounds: 0 },
          },
        ],
      },
      outPath: path.join(root, 'report.json'),
      homeDir: home,
      toolchainMode: 'mock',
      harnessRegistry: createScriptedTestHarnessRegistry(),
      concurrency: 1,
      budgetLimit: { maxEvals: 6, maxWallClockMs: 60_000, maxBranchesK: 2 },
    });
    expect(report.results).toHaveLength(2);
    expect(report.results[0]?.finalState).toBe('S7_DELIVERED');
    expect(report.results[1]?.finalState).toBe('ERROR');
    expect(report.results[1]?.errorMessage).toContain('maxTotalRounds');
    expect(report.config.enableRag).toBe(false);
    const ragFiles = await fs.readdir(path.join(home, 'rag_store')).catch(() => []);
    expect(ragFiles).toEqual([]);
    const json = JSON.parse(await fs.readFile(path.join(root, 'report.json'), 'utf8')) as {
      config: { enableRag: boolean | string };
    };
    expect(json.config.enableRag).toBe(false);
  }, 120_000);

  it('renders aggregate JSON and Markdown headers from actual effective task config', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-bench-effective-header-'));
    dirs.push(root);
    const single = await runBenchmarkSuite({
      suite: {
        suiteName: 'effective-header-single',
        tasks: [
          {
            taskId: 'bench-effective-single',
            operatorName: 'RmsNorm',
            requirementPrompt: 'Implement RmsNorm.',
            strategyOptions: { enableRag: false, enableOuterLoop: false, stagnationWindowW: 9 },
          },
        ],
      },
      outPath: path.join(root, 'single.json'),
      homeDir: path.join(root, 'single-home'),
      toolchainMode: 'mock',
      harnessRegistry: createScriptedTestHarnessRegistry(),
      concurrency: 1,
      budgetLimit: { maxEvals: 6, maxWallClockMs: 60_000, maxBranchesK: 2 },
    });
    expect(single.config.enableOuterLoop).toBe(false);
    expect(single.config.stagnationWindowW).toBe(9);
    expect(single.config.enableRag).toBe(false);
    const singleMarkdown = await fs.readFile(single.markdownReportPath!, 'utf8');
    expect(singleMarkdown).toContain('enableOuterLoop=false');
    expect(singleMarkdown).toContain('enableRag=false');
    expect(singleMarkdown).toContain('stagnationWindowW=9');

    const suite = JSON.parse(
      await fs.readFile(path.resolve('scripts/suites/a5-five-operators.json'), 'utf8'),
    ) as { suiteName: string; tasks: Array<Record<string, unknown>> };
    const five = await runBenchmarkSuite({
      suite,
      outPath: path.join(root, 'five.json'),
      homeDir: path.join(root, 'five-home'),
      toolchainMode: 'mock',
      harnessRegistry: createScriptedTestHarnessRegistry(),
      concurrency: 5,
      budgetLimit: { maxEvals: 6, maxWallClockMs: 120_000, maxBranchesK: 2 },
    });
    const effectiveWindows = five.results.map(
      (result) => (result.effectiveConfig as Record<string, unknown>)['stagnationWindowW'],
    );
    expect(effectiveWindows).toEqual([3, 3, 3, 3, 3]);
    expect(five.config.stagnationWindowW).toBe(3);
    expect(five.config.enableOuterLoop).toBe(true);
    const fiveMarkdown = await fs.readFile(five.markdownReportPath!, 'utf8');
    expect(fiveMarkdown).toContain('stagnationWindowW=3');
    expect(fiveMarkdown).not.toContain('stagnationWindowW=2');
    const fiveJson = JSON.parse(await fs.readFile(path.join(root, 'five.json'), 'utf8')) as {
      config: { stagnationWindowW: number | string };
    };
    expect(fiveJson.config.stagnationWindowW).toBe(3);
  }, 180_000);

  it('lets an explicit global stagnation window override a task-level value', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-bench-window-precedence-'));
    dirs.push(root);
    const run = async (label: string, globals: { stagnationWindowW?: number }) => {
      const home = path.join(root, `${label}-home`);
      const report = await runBenchmarkSuite({
        suite: {
          suiteName: `window-precedence-${label}`,
          tasks: [
            {
              taskId: `bench-window-${label}`,
              operatorName: 'RmsNorm',
              requirementPrompt: 'Implement RmsNorm.',
              stagnationWindowW: 9,
              strategyOptions: { enableRag: false },
            },
          ],
        },
        outPath: path.join(root, `${label}.json`),
        homeDir: home,
        toolchainMode: 'mock',
        harnessRegistry: createScriptedTestHarnessRegistry(),
        concurrency: 1,
        budgetLimit: { maxEvals: 6, maxWallClockMs: 60_000, maxBranchesK: 2 },
        ...globals,
      });
      const result = report.results[0]!;
      expect(result.finalState).toBe('S7_DELIVERED');
      expect(result.requestedConfig?.['stagnationWindowW']).toBe(
        globals.stagnationWindowW ?? 9,
      );
      expect(result.effectiveConfig?.['stagnationWindowW']).toBe(
        globals.stagnationWindowW ?? 9,
      );
      expect(report.config.stagnationWindowW).toBe(globals.stagnationWindowW ?? 9);
      const json = JSON.parse(await fs.readFile(path.join(root, `${label}.json`), 'utf8')) as {
        config: { stagnationWindowW: number | string };
      };
      expect(json.config.stagnationWindowW).toBe(globals.stagnationWindowW ?? 9);
      const markdown = await fs.readFile(report.markdownReportPath!, 'utf8');
      expect(markdown).toContain(
        `stagnationWindowW=${globals.stagnationWindowW ?? 9}`,
      );
      const taskJson = JSON.parse(
        await fs.readFile(
          path.join(home, 'tasks', result.taskId, 'task.json'),
          'utf8',
        ),
      ) as { config: { stagnationWindowW: number } };
      expect(taskJson.config.stagnationWindowW).toBe(globals.stagnationWindowW ?? 9);
    };

    await run('global-wins', { stagnationWindowW: 7 });
    await run('task-only', {});
  }, 120_000);

  it('isolates an invalid task config as an ERROR row and keeps valid tasks running', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-bench-strict-'));
    dirs.push(root);
    const report = await runBenchmarkSuite({
      suite: {
        suiteName: 'strict-options',
        tasks: [
          {
            taskId: 'bench-strict-ok-1',
            operatorName: 'RmsNorm',
            requirementPrompt: 'Implement RmsNorm.',
          },
          {
            taskId: 'bench-strict-opt',
            operatorName: 'RmsNorm',
            requirementPrompt: 'Implement RmsNorm.',
            strategyOptions: { wrongOpt: true },
          },
          {
            taskId: 'bench-strict-ok-2',
            operatorName: 'RmsNorm',
            requirementPrompt: 'Implement RmsNorm.',
          },
        ],
      },
      outPath: path.join(root, 'report.json'),
      homeDir: path.join(root, 'home'),
      toolchainMode: 'mock',
      harnessRegistry: createScriptedTestHarnessRegistry(),
      enableRag: false,
      concurrency: 1,
      budgetLimit: { maxEvals: 4, maxWallClockMs: 30_000, maxBranchesK: 2 },
    });
    expect(report.results).toHaveLength(3);
    expect(report.results[0]?.finalState).toBe('S7_DELIVERED');
    expect(report.results[1]?.finalState).toBe('ERROR');
    expect(report.results[1]?.errorMessage).toContain('wrongOpt');
    expect(report.results[2]?.finalState).toBe('S7_DELIVERED');
    expect(await fs.readFile(path.join(root, 'report.json'), 'utf8')).toContain('"ERROR"');
  }, 120_000);
});
