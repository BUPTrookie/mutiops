import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TaskMeta } from '@multiops/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { MultiOpsDaemonServer, RPC_METHODS, TaskCreateParamsSchema } from '../src/index.js';

const tempDirs: string[] = [];
const servers: MultiOpsDaemonServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(
      () => undefined,
    );
  }
});

describe('task.create kernel language plumbing', () => {
  it('accepts a kernel language, its options and competitor baselines', () => {
    const parsed = TaskCreateParamsSchema.parse({
      operatorName: 'RmsNorm',
      kernelLanguage: 'tilelang',
      kernelLanguageOptions: { blockFactor: 128 },
      competitorBaselines: [{ label: 'vendor-cann', kind: 'recorded', latencyUs: 42 }],
    });
    expect(parsed.kernelLanguage).toBe('tilelang');
    expect(parsed.competitorBaselines?.[0]?.kind).toBe('recorded');
  });

  it('defaults to no kernel language so legacy clients keep Ascend C', () => {
    const parsed = TaskCreateParamsSchema.parse({ operatorName: 'RmsNorm' });
    expect(parsed.kernelLanguage).toBeUndefined();
  });

  it('system.info lists the registered kernel languages', async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-daemon-info-'));
    tempDirs.push(homeDir);
    const server = new MultiOpsDaemonServer({ config: { homeDir, port: 0 } });
    servers.push(server);

    const info = await server.invokeMethod<{
      kernelLanguages: Array<{ id: string; invocationAdapter: string; isDefault: boolean }>;
    }>(RPC_METHODS.SYSTEM_INFO, {});
    const byId = Object.fromEntries(info.kernelLanguages.map((l) => [l.id, l]));
    expect(byId.ascendc?.invocationAdapter).toBe('abi-so');
    expect(byId.ascendc?.isDefault).toBe(true);
    expect(byId.tilelang?.invocationAdapter).toBe('python-callable');
  }, 60_000);

  it('persists tilelang kernel options on the mesh task meta and rejects unknown languages', async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-daemon-lang-'));
    tempDirs.push(homeDir);
    const server = new MultiOpsDaemonServer({ config: { homeDir, port: 0 } });
    servers.push(server);

    const created = await server.invokeMethod<{ meta: TaskMeta }>(RPC_METHODS.TASK_CREATE, {
      taskId: 'task-lang-tilelang',
      operatorName: 'VectorAdd',
      requirementPrompt: 'FP16 vector add via tilelang',
      kernelLanguage: 'tilelang',
      kernelLanguageOptions: { blockFactor: 128 },
    });
    expect(created.meta.config.kernelLanguage).toBe('tilelang');
    expect(created.meta.config.kernelLanguageOptions).toEqual({ blockFactor: 128 });
    expect(created.meta.config.executionMode).toBe('mesh');

    const fetched = await server.invokeMethod<{ meta: TaskMeta }>(RPC_METHODS.TASK_GET, {
      taskId: 'task-lang-tilelang',
    });
    expect(fetched.meta.config.kernelLanguage).toBe('tilelang');
    expect(fetched.meta.config.kernelLanguageOptions).toEqual({ blockFactor: 128 });

    await expect(
      server.invokeMethod(RPC_METHODS.TASK_CREATE, {
        taskId: 'task-lang-bad',
        operatorName: 'VectorAdd',
        kernelLanguage: 'triton-x',
      }),
    ).rejects.toThrow(/Unknown kernel language "triton-x"/);
  }, 60_000);
});
