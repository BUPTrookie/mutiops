import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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
  }, 120_000);
});
