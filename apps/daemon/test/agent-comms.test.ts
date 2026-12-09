import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  RPC_METHODS,
  getDefaultDaemonConfig,
  startDaemonServer,
  type DaemonNotification,
} from '../src/index.js';

const cleanup: string[] = [];
const servers: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close().catch(() => undefined);
  for (const dir of cleanup.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => undefined);
  }
});

async function wsClient(wsUrl: string) {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const notifications: DaemonNotification[] = [];
  ws.on('message', (data) => {
    const raw = JSON.parse(data.toString()) as Record<string, unknown>;
    if (typeof raw.id === 'number') {
      const entry = pending.get(raw.id);
      pending.delete(raw.id);
      if (raw.error) entry?.reject(new Error(JSON.stringify(raw.error)));
      else entry?.resolve(raw.result);
    } else if (typeof raw.method === 'string') {
      notifications.push(raw as unknown as DaemonNotification);
    }
  });
  return {
    call: <T>(method: string, params?: unknown): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve: (v) => resolve(v as T), reject });
        ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      }),
    notifications,
    close: async () => ws.close(),
  };
}

describe('Orca-style agent communications mailbox', () => {
  it('persists automatic role messages and supports steering/reply over RPC and WS', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-comms-'));
    cleanup.push(home);
    const { server, address } = await startDaemonServer({
      config: getDefaultDaemonConfig({
        homeDir: home,
        host: '127.0.0.1',
        port: 0,
        toolchainMode: 'mock',
        demoMode: true,
        demoStepDelayMs: 0,
        npuDeviceIds: [0],
      }),
    });
    servers.push(server);
    const client = await wsClient(address.wsUrl);
    try {
      const info = await client.call<{
        detectedHarnesses: Array<{
          profileId: string;
          available: boolean;
          models: Array<{ id: string }>;
          checkedAt: string;
        }>;
      }>(RPC_METHODS.SYSTEM_INFO);
      expect(info.detectedHarnesses.length).toBeGreaterThan(0);
      expect(info.detectedHarnesses.every((entry) => entry.checkedAt.length > 0)).toBe(true);
      const refreshed = await client.call<{
        detectedHarnesses: Array<{ profileId: string }>;
      }>(RPC_METHODS.SYSTEM_REFRESH_HARNESSES);
      expect(refreshed.detectedHarnesses.length).toBe(info.detectedHarnesses.length);

      await client.call(RPC_METHODS.TASK_CREATE, {
        taskId: 'task-comms-mailbox',
        operatorName: 'RmsNorm',
        requirementPrompt: 'Implement RmsNorm for mailbox integration.',
        stage2StrategyId: 'leader-subagent-dual-loop',
        budgetLimit: { maxEvals: 8, maxBranchesK: 2, maxWallClockMs: 60_000 },
      });
      await client.call(RPC_METHODS.SUBSCRIBE_TASK, {
        taskId: 'task-comms-mailbox',
        afterSeq: 0,
      });
      await client.call(RPC_METHODS.TASK_STAGE1_RUN, { taskId: 'task-comms-mailbox' });
      await client.call(RPC_METHODS.TASK_STAGE1_FREEZE, { taskId: 'task-comms-mailbox' });
      await client.call(RPC_METHODS.TASK_RUN, { taskId: 'task-comms-mailbox' });
      let taskState = '';
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const snap = await client.call<{ checkpoint: { state: string } }>(
          RPC_METHODS.TASK_GET,
          { taskId: 'task-comms-mailbox' },
        );
        taskState = snap.checkpoint.state;
        if (taskState === 'S7_DELIVERED' || taskState === 'S4_INTERRUPTED') break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(taskState).toBe('S7_DELIVERED');

      const listed = await client.call<{
        messages: Array<{ kind: string; fromRole: string; toRole: string; seq: number }>;
      }>(RPC_METHODS.TASK_COMMS_LIST, { taskId: 'task-comms-mailbox' });
      expect(listed.messages.map((m) => m.kind)).toEqual(
        expect.arrayContaining(['handoff', 'brief', 'verdict']),
      );
      expect(listed.messages.map((m) => `${m.fromRole}->${m.toRole}`)).toEqual(
        expect.arrayContaining([
          'stage1_design->coordinator',
          'coordinator->stage2_leader',
          'stage2_leader->stage3_verify',
          'stage3_verify->coordinator',
        ]),
      );
      expect(listed.messages.every((m) => m.seq > 0)).toBe(true);
      const onDisk = await fs.readFile(
        path.join(home, 'tasks', 'task-comms-mailbox', 'agent_messages.jsonl'),
        'utf8',
      );
      expect(onDisk.trim().split('\n').length).toBeGreaterThanOrEqual(listed.messages.length);

      const sent = await client.call<{
        message: { messageId: string; seq: number; kind: string; toRole: string; fromRole: string };
      }>(RPC_METHODS.TASK_COMMS_SEND, {
        taskId: 'task-comms-mailbox',
        toRole: 'stage2_leader',
        kind: 'steering',
        subject: 'Focus on the tail block',
        body: 'Prioritize the 33x4099 tail block before tuning the main tile.',
      });
      expect(sent.message).toMatchObject({
        fromRole: 'user',
        toRole: 'stage2_leader',
        kind: 'steering',
      });
      const reply = await client.call<{ message: { replyToId?: string } }>(
        RPC_METHODS.TASK_COMMS_SEND,
        {
          taskId: 'task-comms-mailbox',
          toRole: 'stage1_design',
          kind: 'reply',
          subject: 'Re: Focus on the tail block',
          body: 'Acknowledged.',
          replyToId: sent.message.messageId,
        },
      );
      expect(reply.message.replyToId).toBe(sent.message.messageId);

      const withAfter = await client.call<{ messages: Array<{ seq: number }> }>(
        RPC_METHODS.TASK_COMMS_LIST,
        { taskId: 'task-comms-mailbox', afterSeq: sent.message.seq ?? listed.messages.length },
      );
      expect(withAfter.messages.length).toBeGreaterThan(0);
      expect(
        client.notifications.some((n) => n.method === 'event.agent_message'),
      ).toBe(true);
    } finally {
      await client.close();
    }
  }, 60_000);

  it('forces mock toolchain when serve --demo omits --toolchain despite config ssh-cann', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-demo-cli-'));
    cleanup.push(home);
    await fs.writeFile(
      path.join(home, 'config.json'),
      JSON.stringify({
        homeDir: home,
        toolchainMode: 'ssh-cann',
        sshCannOptions: { sshTarget: 'must-not-connect@example.invalid' },
        demoMode: false,
      }),
      'utf8',
    );
    const child = spawn(
      process.execPath,
      [
        path.resolve('apps/daemon/dist/cli.js'),
        'serve',
        '--demo',
        '--host',
        '127.0.0.1',
        '--port',
        '0',
        '--home',
        home,
      ],
      { cwd: path.resolve('.'), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const deadline = setTimeout(() => reject(new Error(`CLI start timeout: ${stderr}`)), 20_000);
        const timer = setInterval(() => {
          if (stdout.includes('"event": "daemon.started"')) {
            clearInterval(timer);
            clearTimeout(deadline);
            resolve();
          }
        }, 50);
        child.once('exit', (code) => {
          clearInterval(timer);
          clearTimeout(deadline);
          reject(new Error(`CLI exited ${code}: ${stderr}`));
        });
      });
      const started = JSON.parse(stdout.slice(stdout.indexOf('{'))) as {
        toolchainMode?: string;
        demoMode?: boolean;
      };
      expect(started.toolchainMode).toBe('mock');
      expect(started.demoMode).toBe(true);
    } finally {
      child.kill('SIGKILL');
      await new Promise((resolve) => child.once('close', resolve));
    }
  }, 30_000);
});
