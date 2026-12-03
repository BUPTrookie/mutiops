import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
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
});
