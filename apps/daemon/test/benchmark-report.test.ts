import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DurableWorkflowEngine } from '@multiops/workflow-engine';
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
      demoMode: true,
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
        demoMode: true,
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

  it('rejects unknown explicit strategy options before running a benchmark task', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-bench-strict-'));
    dirs.push(root);
    await expect(
      runBenchmarkSuite({
        suite: {
          suiteName: 'strict-options',
          tasks: [
            {
              taskId: 'bench-strict-opt',
              operatorName: 'RmsNorm',
              requirementPrompt: 'Implement RmsNorm.',
              strategyOptions: { wrongOpt: true },
            },
          ],
        },
        outPath: path.join(root, 'report.json'),
        homeDir: path.join(root, 'home'),
        toolchainMode: 'mock',
        demoMode: true,
        enableRag: false,
        concurrency: 1,
        budgetLimit: { maxEvals: 4, maxWallClockMs: 30_000, maxBranchesK: 2 },
      }),
    ).rejects.toThrow(/wrongOpt/);
  }, 60_000);
});
