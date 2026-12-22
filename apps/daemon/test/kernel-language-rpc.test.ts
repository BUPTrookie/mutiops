import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TaskMeta } from '@multiops/contracts';
import { loadFrozenSpec, makeWritableRecursive } from '@multiops/workspace-manager';
import { afterEach, describe, expect, it } from 'vitest';
import { createScriptedTestHarnessRegistry } from './helpers/scripted-harness-stub.js';
import {
  MultiOpsDaemonServer,
  RPC_METHODS,
  TaskCreateParamsSchema,
} from '../src/index.js';

const tempDirs: string[] = [];
const servers: MultiOpsDaemonServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    await makeWritableRecursive(path.join(dir, 'tasks')).catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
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
    const server = new MultiOpsDaemonServer({
    });
    servers.push(server);

    const info = (await server.invokeMethod(RPC_METHODS.SYSTEM_INFO, {})) as {
      kernelLanguages: Array<{ id: string; invocationAdapter: string; isDefault: boolean }>;
    };
    const byId = Object.fromEntries(info.kernelLanguages.map((l) => [l.id, l]));
    expect(byId.ascendc?.invocationAdapter).toBe('abi-so');
    expect(byId.ascendc?.isDefault).toBe(true);
    expect(byId.tilelang?.invocationAdapter).toBe('python-callable');
  }, 60_000);

  it('freezes a tilelang task with a python-callable execution plan', async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-daemon-lang-'));
    tempDirs.push(homeDir);
    const server = new MultiOpsDaemonServer({
      config: { homeDir, port: 0 },
      harnessRegistry: createScriptedTestHarnessRegistry(),
    });
    servers.push(server);

    const created = (await server.invokeMethod(RPC_METHODS.TASK_CREATE, {
      taskId: 'task-lang-tilelang',
      operatorName: 'VectorAdd',
      requirementPrompt: 'FP16 vector add via tilelang',
      kernelLanguage: 'tilelang',
    })) as { meta: TaskMeta };
    expect(created.meta.config.kernelLanguage).toBe('tilelang');

    await server.invokeMethod(RPC_METHODS.TASK_STAGE1_RUN, { taskId: 'task-lang-tilelang' });
    await server.invokeMethod(RPC_METHODS.TASK_STAGE1_FREEZE, { taskId: 'task-lang-tilelang' });

    const spec = await loadFrozenSpec(
      path.join(homeDir, 'tasks', 'task-lang-tilelang', 'frozen'),
    );
    expect(spec.schemaVersion).toBe('1.1');
    expect(spec.executionPlan?.language.id).toBe('tilelang');
    expect(spec.executionPlan?.invocation.adapter).toBe('python-callable');
    expect(spec.executionPlan?.sealing.mode).toBe('source-bundle');
  }, 60_000);

  it('rejects an unknown kernel language with invalid params', async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-daemon-badlang-'));
    tempDirs.push(homeDir);
    const server = new MultiOpsDaemonServer({
    });
    servers.push(server);

    await expect(
      server.invokeMethod(RPC_METHODS.TASK_CREATE, {
        taskId: 'task-lang-bad',
        operatorName: 'VectorAdd',
        kernelLanguage: 'triton-x',
      }),
    ).rejects.toThrow(/Unknown kernel language "triton-x"/);
  }, 60_000);
});
