import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  RPC_METHODS,
  getDefaultDaemonConfig,
  startDaemonServer,
} from '../src/index.js';

const dirs: string[] = [];
const servers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close().catch(() => undefined);
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(
      () => undefined,
    );
  }
});

describe('workspace directory RPC', () => {
  it('browses directories and persists workspaceDir in task metadata', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-workdir-home-'));
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-workdir-target-'));
    dirs.push(home, workspace);
    await fs.mkdir(path.join(workspace, 'subdir'), { recursive: true });
    await fs.mkdir(path.join(workspace, '.agents', 'skills'), { recursive: true });

    const { server } = await startDaemonServer({
      config: getDefaultDaemonConfig({
        homeDir: home,
        host: '127.0.0.1',
        port: 0,
        toolchainMode: 'mock',
        demoMode: true,
        npuDeviceIds: [0],
      }),
    });
    servers.push(server);

    const listing = (await server.invokeMethod(RPC_METHODS.SYSTEM_LIST_DIRECTORIES, {
      path: workspace,
    })) as {
      currentPath: string;
      parentPath?: string;
      roots: string[];
      directories: Array<{ name: string; path: string }>;
    };
    expect(listing.currentPath).toBe(path.resolve(workspace));
    expect(listing.roots.length).toBeGreaterThan(0);
    expect(listing.directories.map((entry) => entry.name)).toContain('subdir');
    expect(listing.parentPath).toBe(path.dirname(path.resolve(workspace)));

    const created = (await server.invokeMethod(RPC_METHODS.TASK_CREATE, {
      taskId: 'task-workdir',
      operatorName: 'RmsNorm',
      requirementPrompt: 'Implement RmsNorm in the selected workspace.',
      stage2StrategyId: 'leader-subagent-dual-loop',
      workspaceDir: workspace,
    })) as { meta: { config: { workspaceDir?: string; skillLibraryDir?: string } } };
    expect(created.meta.config.workspaceDir).toBe(path.resolve(workspace));
    expect(created.meta.config.skillLibraryDir).toBe(path.resolve(workspace));

    const fetched = (await server.invokeMethod(RPC_METHODS.TASK_GET, {
      taskId: 'task-workdir',
    })) as { meta: { config: { workspaceDir?: string } } };
    expect(fetched.meta.config.workspaceDir).toBe(path.resolve(workspace));

    const layout = server.workspaceManager.getLayout('task-workdir');
    await fs.mkdir(layout.deliveryDir, { recursive: true });
    await fs.writeFile(path.join(layout.deliveryDir, 'delivery.txt'), 'ok', 'utf8');
    const exportTarget = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-workdir-export-'));
    dirs.push(exportTarget);
    await server.invokeMethod(RPC_METHODS.TASK_DELIVERY_EXPORT, {
      taskId: 'task-workdir',
      targetDir: exportTarget,
    });
    await expect(
      fs.readFile(path.join(workspace, 'rms-norm-task-workdir', 'delivery.txt'), 'utf8'),
    ).resolves.toBe('ok');
  }, 30_000);
});
