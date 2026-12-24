import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  RPC_METHODS,
  buildWindowsFolderPickerScript,
  decodePickerOutput,
  encodePowerShellCommand,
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
    })) as { meta: { config: { workspaceDir?: string; executionMode: string } } };
    expect(created.meta.config.workspaceDir).toBe(path.resolve(workspace));
    expect(created.meta.config.executionMode).toBe('mesh');

    const fetched = (await server.invokeMethod(RPC_METHODS.TASK_GET, {
      taskId: 'task-workdir',
    })) as { meta: { config: { workspaceDir?: string } } };
    expect(fetched.meta.config.workspaceDir).toBe(path.resolve(workspace));
  }, 30_000);

  it('updates a task role binding model and reasoning effort', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-role-binding-'));
    dirs.push(home);
    const { server } = await startDaemonServer({
      config: getDefaultDaemonConfig({
        homeDir: home,
        host: '127.0.0.1',
        port: 0,
        toolchainMode: 'mock',
        npuDeviceIds: [0],
      }),
    });
    servers.push(server);

    await server.invokeMethod(RPC_METHODS.TASK_CREATE, {
      taskId: 'task-role-binding',
      operatorName: 'RmsNorm',
    });
    const updated = (await server.invokeMethod(RPC_METHODS.TASK_UPDATE_ROLE_BINDING, {
      taskId: 'task-role-binding',
      role: 'coordinator',
      model: 'volcengine/deepseek-v4.1-flash',
      reasoningEffort: 'high',
    })) as {
      meta: {
        config: {
          roleBindings: Array<{ role: string; model?: string; reasoningEffort?: string }>;
        };
      };
    };
    const coordinator = updated.meta.config.roleBindings.find(
      (binding) => binding.role === 'coordinator',
    );
    expect(coordinator).toMatchObject({
      model: 'volcengine/deepseek-v4.1-flash',
      reasoningEffort: 'high',
    });

    const cleared = (await server.invokeMethod(RPC_METHODS.TASK_UPDATE_ROLE_BINDING, {
      taskId: 'task-role-binding',
      role: 'coordinator',
      model: '',
      reasoningEffort: '',
    })) as {
      meta: { config: { roleBindings: Array<{ role: string; model?: string }> } };
    };
    const clearedCoordinator = cleared.meta.config.roleBindings.find(
      (binding) => binding.role === 'coordinator',
    );
    expect(clearedCoordinator?.model).toBeUndefined();
  }, 30_000);

  it('decodes non-ASCII picker output and exposes the picker RPC through a mock', async () => {
    const chinesePath = 'D:\\代码\\昇腾算子\\测试目录';
    const base64 = Buffer.from(chinesePath, 'utf8').toString('base64');
    expect(decodePickerOutput(`${base64}\r\n`)).toBe(chinesePath);
    expect(decodePickerOutput('')).toBeNull();

    const script = buildWindowsFolderPickerScript({
      initialPath: chinesePath,
      title: '选择工作目录',
    });
    expect(script).toContain(chinesePath);
    expect(script).toContain('FOS_PICKFOLDERS');
    expect(script).toContain('IFileOpenDialog');
    expect(script).toContain('[Convert]::ToBase64String');
    const encoded = encodePowerShellCommand(script);
    expect(Buffer.from(encoded, 'base64').toString('utf16le')).toBe(script);

    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-picker-rpc-'));
    dirs.push(home);
    const selected = path.join(home, '代码', '昇腾算子', '测试目录');
    const calls: Array<{ initialPath?: string; title?: string }> = [];
    const { server } = await startDaemonServer({
      config: getDefaultDaemonConfig({
        homeDir: home,
        host: '127.0.0.1',
        port: 0,
        toolchainMode: 'mock',
        npuDeviceIds: [0],
      }),
      folderPicker: async (params) => {
        calls.push(params ?? {});
        if (params?.title === '取消') {
          return { path: null, cancelled: true };
        }
        return { path: selected, cancelled: false };
      },
    });
    servers.push(server);

    const picked = (await server.invokeMethod(RPC_METHODS.SYSTEM_PICK_DIRECTORY, {
      initialPath: home,
      title: '选择工作目录',
    })) as { path: string | null; cancelled: boolean };
    expect(picked).toEqual({ path: path.resolve(selected), cancelled: false });
    expect(calls[0]).toEqual({ initialPath: home, title: '选择工作目录' });

    const cancelled = (await server.invokeMethod(RPC_METHODS.SYSTEM_PICK_DIRECTORY, {
      title: '取消',
    })) as { path: string | null; cancelled: boolean };
    expect(cancelled).toEqual({ path: null, cancelled: true });
  }, 30_000);
});
