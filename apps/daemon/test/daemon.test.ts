import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ScriptedHarnessInstance } from '@multiops/agent-harness';
import type {
  AgentHarnessInstance,
  AgentHarnessRegistry,
  AgentSessionHandle,
  AgentTaskEnvelope,
  HarnessCapabilities,
} from '@multiops/contracts';
import { SshRemoteCannToolchainRunner } from '@multiops/ascend-toolchain';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  JSON_RPC_ERROR_CODES,
  MultiOpsDaemonServer,
  NOTIFICATION_METHODS,
  PathContainmentError,
  RPC_METHODS,
  buildEnvironmentFingerprint,
  createToolchainPortFromConfig,
  getDefaultDaemonConfig,
  loadDaemonConfig,
  TEAM_HTTP_MIN_TIMEOUT_MS,
  postJsonWithNodeHttp,
  resolveContainedTaskPath,
  resolveTeamHttpTimeoutMs,
  runCli,
  runTeamCommand,
  saveDaemonConfig,
  startDaemonServer,
  type DaemonNotification,
  type SessionTranscriptEntry,
} from '../src/index.js';

const cleanupDirs: string[] = [];
const serversToClose: MultiOpsDaemonServer[] = [];
const wsClientsToClose: WsRpcClient[] = [];

interface WsRpcClient {
  call<T = unknown>(method: string, params?: unknown): Promise<T>;
  notifications: DaemonNotification[];
  waitForNotification(
    predicate: (n: DaemonNotification) => boolean,
    timeoutMs?: number,
  ): Promise<DaemonNotification>;
  close(): Promise<void>;
}

async function connectWsRpcClient(wsUrl: string): Promise<WsRpcClient> {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', (err) => reject(err));
  });

  let nextId = 1;
  const pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();
  const notifications: DaemonNotification[] = [];
  const waiters: Array<{
    predicate: (n: DaemonNotification) => boolean;
    resolve: (n: DaemonNotification) => void;
  }> = [];

  ws.on('message', (data) => {
    const raw = JSON.parse(typeof data === 'string' ? data : data.toString('utf8')) as Record<
      string,
      unknown
    >;
    if ('id' in raw && raw.id !== undefined && raw.id !== null) {
      const id = raw.id as number;
      const entry = pending.get(id);
      if (entry) {
        pending.delete(id);
        if ('error' in raw && raw.error) {
          const errObj = raw.error as { code?: number; message?: string };
          entry.reject(new Error(`RPC error (${errObj.code}): ${errObj.message}`));
        } else {
          entry.resolve(raw.result);
        }
      }
      return;
    }
    if ('method' in raw && typeof raw.method === 'string') {
      const notif = raw as unknown as DaemonNotification;
      notifications.push(notif);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i]!;
        if (w.predicate(notif)) {
          waiters.splice(i, 1);
          w.resolve(notif);
        }
      }
    }
  });

  const client: WsRpcClient = {
    notifications,
    call<T = unknown>(method: string, params?: unknown): Promise<T> {
      const id = nextId++;
      return new Promise<T>((resolve, reject) => {
        pending.set(id, {
          resolve: resolve as (val: unknown) => void,
          reject,
        });
        ws.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            method,
            ...(params !== undefined ? { params } : {}),
          }),
        );
      });
    },
    waitForNotification(
      predicate: (n: DaemonNotification) => boolean,
      timeoutMs = 15_000,
    ): Promise<DaemonNotification> {
      const existing = notifications.find(predicate);
      if (existing) {
        return Promise.resolve(existing);
      }
      return new Promise<DaemonNotification>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === wrappedResolve);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for WS notification`));
        }, timeoutMs);
        const wrappedResolve = (n: DaemonNotification) => {
          clearTimeout(timer);
          resolve(n);
        };
        waiters.push({ predicate, resolve: wrappedResolve });
      });
    },
    async close(): Promise<void> {
      if (ws.readyState === WebSocket.CLOSED) return;
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
        ws.close();
      });
    },
  };
  wsClientsToClose.push(client);
  return client;
}

function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise<void>((resolve, reject) => {
    const tick = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error('waitFor timed out'));
        return;
      }
      setTimeout(tick, 15);
    };
    tick();
  });
}

function registryFor(harness: AgentHarnessInstance): AgentHarnessRegistry {
  const match = (id: string): AgentHarnessInstance | undefined =>
    id === harness.instanceId || id === harness.presetId ? harness : undefined;
  return {
    resolveForRole: () => harness,
    get: (id) => match(id),
    require: (id) => {
      const found = match(id);
      if (!found) throw new Error(`No harness "${id}"`);
      return found;
    },
    list: () => [harness],
  };
}

function scriptedCoordinatorHarness(): ScriptedHarnessInstance {
  return new ScriptedHarnessInstance({
    instanceId: 'scripted-coordinator',
    presetId: 'claude-code',
    turns: [
      {
        events: [
          { type: 'session.started', providerSessionId: 'prov-coordinator-1' },
          { type: 'thinking.delta', text: 'Planning the RmsNorm mesh run.' },
          {
            type: 'tool.started',
            callId: 'call-1',
            toolName: 'team_roster',
            argsSummary: '{}',
          },
          {
            type: 'tool.finished',
            callId: 'call-1',
            ok: true,
            resultSummary: 'roster ok',
            durationMs: 5,
          },
          { type: 'text.delta', text: 'Mesh coordinator finished the turn.' },
          { type: 'usage.updated', inputTokens: 120, outputTokens: 30, cachedTokens: 10 },
        ],
        result: {
          status: 'completed',
          outputText: 'coordinator turn completed',
          providerSessionId: 'prov-coordinator-1',
        },
      },
    ],
  });
}

class SlowHarness implements AgentHarnessInstance {
  readonly instanceId = 'slow-harness';
  readonly presetId = 'claude-code';
  readonly protocolDriver = 'custom' as const;
  private readonly delegate = new ScriptedHarnessInstance({
    instanceId: 'slow-delegate',
    presetId: 'claude-code',
    turns: [
      {
        delayMs: 5_000,
        result: { status: 'completed', outputText: 'slow turn', providerSessionId: 'prov-slow' },
      },
    ],
  });

  getCapabilities(): HarnessCapabilities {
    return this.delegate.getCapabilities();
  }

  healthCheck() {
    return this.delegate.healthCheck();
  }

  execute<T = unknown>(envelope: AgentTaskEnvelope): Promise<AgentSessionHandle<T>> {
    return this.delegate.execute<T>(envelope);
  }
}

function rawHttpRequest(
  baseUrl: string,
  options: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const target = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: options.path,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

interface TaskListEntry {
  taskId: string;
  operatorName: string;
  state: string;
  executionMode: string;
  meshTemplate: string;
  kernelLanguage: string;
  isActive: boolean;
}

afterEach(async () => {
  for (const client of wsClientsToClose.splice(0)) await client.close().catch(() => undefined);
  for (const srv of serversToClose.splice(0)) await srv.close().catch(() => undefined);
  for (const dir of cleanupDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(
      () => undefined,
    );
  }
});

async function makeHome(prefix: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(root);
  return path.join(root, '.multiops');
}

describe('@multiops/daemon pure mesh server', () => {
  it('persists and loads config.json with custom profiles', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-daemon-cfg-'));
    cleanupDirs.push(root);
    const homeDir = path.join(root, '.multiops');
    const savedPath = await saveDaemonConfig({
      homeDir,
      host: '127.0.0.1',
      port: 4321,
      toolchainMode: 'mock',
      npuDeviceIds: [0, 1],
      customProfiles: [
        {
          profileId: 'my-custom-acp',
          displayName: 'My Custom ACP CLI',
          protocolDriver: 'acp',
          executable: 'my-agent',
          fixedArgs: ['--acp'],
          blockedArgs: ['--acp'],
        },
      ],
    });

    expect(savedPath).toBe(path.join(homeDir, 'config.json'));
    const loaded = await loadDaemonConfig(homeDir);
    expect(loaded.port).toBe(4321);
    expect(loaded.npuDeviceIds).toEqual([0, 1]);
    expect(loaded).not.toHaveProperty('demoMode');
    expect(loaded.customProfiles).toHaveLength(1);
    expect(loaded.customProfiles[0]!.profileId).toBe('my-custom-acp');
  });

  it('keeps a task in task.list when a checkpoint read fails transiently', async () => {
    const homeDir = await makeHome('multiops-daemon-list-');
    const { server } = await startDaemonServer({
      config: {
        homeDir,
        host: '127.0.0.1',
        port: 0,
        toolchainMode: 'mock',
        npuDeviceIds: [0],
      },
    });
    serversToClose.push(server);

    await server.invokeMethod(RPC_METHODS.TASK_CREATE, {
      taskId: 'task-list-transient',
      operatorName: 'RmsNorm',
      requirementPrompt: 'Checkpoint read collides once with an atomic rewrite.',
    });

    const store = server.workspaceManager;
    const originalLoadCheckpoint = store.loadCheckpoint.bind(store);
    let injected = 0;
    store.loadCheckpoint = async (taskId: string) => {
      if (taskId === 'task-list-transient' && injected === 0) {
        injected += 1;
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
      return originalLoadCheckpoint(taskId);
    };

    try {
      const listed = await server.invokeMethod<{ tasks: TaskListEntry[] }>(
        RPC_METHODS.TASK_LIST,
      );
      expect(injected).toBe(1);
      const entry = listed.tasks.find((task) => task.taskId === 'task-list-transient');
      expect(entry?.state).toBe('S1_SPEC_DESIGNING');
      expect(entry?.executionMode).toBe('mesh');
      expect(entry?.meshTemplate).toBe('standard-operator');
    } finally {
      store.loadCheckpoint = originalLoadCheckpoint;
    }
  });

  it('forces mesh mode on task.create, tolerates legacy fields, reads legacy tasks and deletes tasks', async () => {
    const homeDir = await makeHome('multiops-daemon-task-crud-');
    const { server } = await startDaemonServer({
      config: {
        homeDir,
        host: '127.0.0.1',
        port: 0,
        toolchainMode: 'mock',
        npuDeviceIds: [0],
      },
    });
    serversToClose.push(server);

    const created = await server.invokeMethod<{
      taskId: string;
      meta: { config: { executionMode: string; meshTemplate: string; kernelLanguage: string } };
      checkpoint: { state: string };
    }>(RPC_METHODS.TASK_CREATE, {
      taskId: 'task-forced-mesh',
      operatorName: 'RmsNorm',
      requirementPrompt: 'Legacy client still sends workflow fields.',
      executionMode: 'workflow',
      stage2StrategyId: 'leader-subagent-dual-loop',
      deliveryMode: { kind: 'target_latency', targetLatencyUs: 50 },
      targetLatencyUs: 50,
      stagnationWindowW: 2,
      parallelBranches: 2,
      maxBranchesK: 2,
      enableOuterLoop: true,
      enableMultiFidelity: true,
      enableFailureTriage: true,
      enableCrossBranchCrossover: true,
      enableM0HardFreeze: true,
      enableM0AuditOnGreen: true,
      generationStartMode: 'incremental',
      maxGenerations: 3,
      stageSkills: { stage1: 'legacy' },
      kernelLanguage: 'tilelang',
    });
    expect(created.meta.config.executionMode).toBe('mesh');
    expect(created.meta.config.meshTemplate).toBe('standard-operator');
    expect(created.meta.config.kernelLanguage).toBe('tilelang');
    expect(created.checkpoint.state).toBe('S1_SPEC_DESIGNING');

    const snapshot = await server.invokeMethod<{ members: Array<{ agentId: string }> }>(
      RPC_METHODS.MESH_SNAPSHOT,
      { projectId: 'task-forced-mesh' },
    );
    expect(snapshot.members.map((m) => m.agentId).sort()).toEqual([
      'coordinator',
      'executor',
      'leader',
      'spec',
    ]);

    // A legacy task.json directory on disk must not break task.list / task.get.
    const legacyDir = path.join(homeDir, 'tasks', 'task-legacy-disk');
    await fs.mkdir(legacyDir, { recursive: true });
    await fs.writeFile(
      path.join(legacyDir, 'task.json'),
      JSON.stringify({
        schemaVersion: '1.0',
        taskId: 'task-legacy-disk',
        operatorName: 'LegacyRmsNorm',
        requirementPrompt: 'Legacy task created by an older daemon build.',
        config: {
          stage2StrategyId: 'leader-subagent-dual-loop',
          roleBindings: [
            {
              role: 'coordinator',
              instanceId: 'legacy-coord',
              presetId: 'codex-exec',
              protocolDriver: 'jsonl-cli',
            },
          ],
          budgetLimit: { maxEvals: 16, maxWallClockMs: 60000, maxBranchesK: 2 },
          deliveryMode: { kind: 'budget_optimal' },
          enableRag: true,
          enableOuterLoop: true,
          stagnationWindowW: 2,
        },
        environment: buildEnvironmentFingerprint(getDefaultDaemonConfig({ homeDir })),
        createdAt: '2026-11-29T10:00:00.000Z',
      }),
      'utf8',
    );

    const listed = await server.invokeMethod<{ tasks: TaskListEntry[] }>(RPC_METHODS.TASK_LIST);
    const legacyRow = listed.tasks.find((task) => task.taskId === 'task-legacy-disk');
    expect(legacyRow).toMatchObject({
      operatorName: 'LegacyRmsNorm',
      executionMode: 'mesh',
      meshTemplate: 'standard-operator',
      kernelLanguage: 'ascendc',
      state: 'S1_SPEC_DESIGNING',
    });
    expect(listed.tasks.some((task) => task.taskId === 'task-forced-mesh')).toBe(true);

    const fetchedLegacy = await server.invokeMethod<{
      meta: { operatorName: string; config: { executionMode: string } };
      tokenUsage: { totalTokens: number };
    }>(RPC_METHODS.TASK_GET, { taskId: 'task-legacy-disk' });
    expect(fetchedLegacy.meta.operatorName).toBe('LegacyRmsNorm');
    expect(fetchedLegacy.meta.config.executionMode).toBe('mesh');
    expect(fetchedLegacy.tokenUsage.totalTokens).toBe(0);

    const fetched = await server.invokeMethod<{
      meta: { taskId: string };
      checkpoint: { state: string };
      deliveryReport?: unknown;
    }>(RPC_METHODS.TASK_GET, { taskId: 'task-forced-mesh' });
    expect(fetched.meta.taskId).toBe('task-forced-mesh');
    expect(fetched.checkpoint.state).toBe('S1_SPEC_DESIGNING');
    expect(fetched.deliveryReport).toBeUndefined();

    const nestedDir = path.join(homeDir, 'tasks', 'task-forced-mesh', 'nested');
    await fs.mkdir(nestedDir, { recursive: true });
    await fs.writeFile(path.join(nestedDir, 'artifact.txt'), 'nested artifact', 'utf8');
    const deleted = await server.invokeMethod<{ taskId: string; deleted: boolean }>(
      RPC_METHODS.TASK_DELETE,
      { taskId: 'task-forced-mesh' },
    );
    expect(deleted).toEqual({ taskId: 'task-forced-mesh', deleted: true });
    await expect(
      fs.access(path.join(homeDir, 'tasks', 'task-forced-mesh')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      server.invokeMethod(RPC_METHODS.TASK_GET, { taskId: 'task-forced-mesh' }),
    ).rejects.toThrow(/ENOENT|not found/i);
    const afterDelete = await server.invokeMethod<{ tasks: Array<{ taskId: string }> }>(
      RPC_METHODS.TASK_LIST,
    );
    expect(afterDelete.tasks.some((task) => task.taskId === 'task-forced-mesh')).toBe(false);
  });

  it('serves HTTP /health & /rpc with CORS, validation and static fallbacks', async () => {
    const homeDir = await makeHome('multiops-daemon-http-');
    const { server, address } = await startDaemonServer({
      config: {
        homeDir,
        host: '127.0.0.1',
        port: 0,
        toolchainMode: 'mock',
        npuDeviceIds: [1, 0],
      },
    });
    serversToClose.push(server);

    const health = await rawHttpRequest(address.httpUrl, { path: '/health' });
    expect(health.status).toBe(200);
    const healthJson = JSON.parse(health.body) as Record<string, unknown>;
    expect(healthJson.ok).toBe(true);
    expect(healthJson.status).toBe('ready');
    expect(healthJson.toolchainMode).toBe('mock');
    expect(healthJson).not.toHaveProperty('demoMode');

    const options = await rawHttpRequest(address.httpUrl, { method: 'OPTIONS', path: '/rpc' });
    expect(options.status).toBe(204);
    expect(options.headers['access-control-allow-origin']).toBe('*');

    const info = await rawHttpRequest(address.httpUrl, {
      method: 'POST',
      path: '/rpc',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: RPC_METHODS.SYSTEM_INFO, params: {} }),
    });
    expect(info.status).toBe(200);
    const infoBody = JSON.parse(info.body) as {
      result: {
        npuDeviceIds: number[];
        npuPool: unknown;
        harnessPresets: unknown[];
        detectedHarnesses: unknown[];
        kernelLanguages: unknown[];
        ragStats: unknown;
        defaultRoleBindings: unknown[];
        defaultBudgetLimit: unknown;
      };
    };
    expect(infoBody.result.npuDeviceIds).toEqual([0, 1]);
    expect(infoBody.result.npuPool).toBeDefined();
    expect(infoBody.result.harnessPresets.length).toBeGreaterThan(0);
    expect(Array.isArray(infoBody.result.detectedHarnesses)).toBe(true);
    expect(infoBody.result.kernelLanguages.length).toBeGreaterThan(0);
    expect(infoBody.result.ragStats).toBeDefined();
    expect(infoBody.result.defaultRoleBindings.length).toBeGreaterThan(0);
    expect(infoBody.result.defaultBudgetLimit).toBeDefined();
    expect(infoBody.result).not.toHaveProperty('stage2Strategies');
    expect(infoBody.result).not.toHaveProperty('stageSkills');
    expect(infoBody.result).not.toHaveProperty('collaboration');

    const invalid = await rawHttpRequest(address.httpUrl, {
      method: 'POST',
      path: '/rpc',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: RPC_METHODS.TASK_GET,
        params: {},
      }),
    });
    const invalidBody = JSON.parse(invalid.body) as { error: { code: number } };
    expect(invalidBody.error.code).toBe(JSON_RPC_ERROR_CODES.INVALID_PARAMS);

    const missing = await rawHttpRequest(address.httpUrl, { path: '/nonexistent.txt' });
    expect(missing.status).toBe(404);
  });

  it('streams mesh session events, aggregates token usage and restores transcripts after restart', async () => {
    const homeDir = await makeHome('multiops-daemon-transcript-');
    const harness = scriptedCoordinatorHarness();
    const { server: server1, address: addr1 } = await startDaemonServer({
      config: { homeDir, host: '127.0.0.1', port: 0 },
      harnessRegistry: registryFor(harness),
    });
    serversToClose.push(server1);

    const client1 = await connectWsRpcClient(addr1.wsUrl);
    let dispatchId = '';
    let entryCount = 0;

    try {
      await client1.call(RPC_METHODS.TASK_CREATE, {
        taskId: 'task-stream-mesh',
        operatorName: 'RmsNorm',
        requirementPrompt: 'Verify mesh session stream and transcript persistence.',
      });
      await client1.call(RPC_METHODS.SUBSCRIBE_TASK, { taskId: 'task-stream-mesh', afterSeq: 0 });
      await client1.call(RPC_METHODS.MESH_POST, {
        projectId: 'task-stream-mesh',
        subject: '启动',
        body: '@coordinator 开始 RmsNorm 任务',
      });

      await client1.waitForNotification(
        (n) =>
          n.method === NOTIFICATION_METHODS.EVENT_MESH &&
          n.params.projectId === 'task-stream-mesh' &&
          n.params.event.kind === 'router.wakeup_completed',
        20_000,
      );

      const streamNotifs = client1.notifications.filter(
        (n) =>
          n.method === NOTIFICATION_METHODS.SESSION_STREAM &&
          n.params.taskId === 'task-stream-mesh',
      );
      const kinds = new Set(streamNotifs.map((n) => n.params.entry.kind));
      expect(kinds.has('user_message')).toBe(true);
      expect(kinds.has('thinking')).toBe(true);
      expect(kinds.has('tool_started')).toBe(true);
      expect(kinds.has('tool_finished')).toBe(true);
      expect(kinds.has('assistant_text')).toBe(true);
      expect(kinds.has('usage')).toBe(true);

      const listed = await client1.call<{
        sessions: Array<{ dispatchId: string; taskId?: string; ownershipState: string }>;
      }>(RPC_METHODS.SESSION_LIST, { taskId: 'task-stream-mesh' });
      const session = listed.sessions.find((s) => s.taskId === 'task-stream-mesh');
      expect(session).toBeDefined();
      expect(session!.ownershipState).toBe('managed_idle');
      dispatchId = session!.dispatchId;

      const transcript = await client1.call<{ entries: SessionTranscriptEntry[] }>(
        RPC_METHODS.SESSION_GET_TRANSCRIPT,
        { taskId: 'task-stream-mesh', dispatchId },
      );
      expect(transcript.entries.length).toBeGreaterThanOrEqual(6);
      expect(transcript.entries.some((e) => e.content?.includes('开始 RmsNorm 任务'))).toBe(true);
      expect(transcript.entries.some((e) => e.kind === 'assistant_text')).toBe(true);
      entryCount = transcript.entries.length;

      const fetched = await client1.call<{
        tokenUsage: { inputTokens: number; outputTokens: number; cachedTokens: number; totalTokens: number };
      }>(RPC_METHODS.TASK_GET, { taskId: 'task-stream-mesh' });
      expect(fetched.tokenUsage).toEqual({
        inputTokens: 120,
        outputTokens: 30,
        cachedTokens: 10,
        totalTokens: 150,
      });
    } finally {
      await client1.close();
    }

    await server1.close();

    const { server: server2, address: addr2 } = await startDaemonServer({
      config: { homeDir, host: '127.0.0.1', port: 0 },
      harnessRegistry: registryFor(scriptedCoordinatorHarness()),
    });
    serversToClose.push(server2);

    const client2 = await connectWsRpcClient(addr2.wsUrl);
    const restored = await client2.call<{
      sessions: Array<{ dispatchId: string; ownershipState: string }>;
    }>(RPC_METHODS.SESSION_LIST, { taskId: 'task-stream-mesh' });
    const restoredSession = restored.sessions.find((s) => s.dispatchId === dispatchId);
    expect(restoredSession?.ownershipState).toBe('managed_idle');

    const restoredTranscript = await client2.call<{ entries: SessionTranscriptEntry[] }>(
      RPC_METHODS.SESSION_GET_TRANSCRIPT,
      { taskId: 'task-stream-mesh', dispatchId },
    );
    expect(restoredTranscript.entries.length).toBe(entryCount);
    expect(
      restoredTranscript.entries.some(
        (e) => e.kind === 'assistant_text' && e.content?.includes('Mesh coordinator finished'),
      ),
    ).toBe(true);
  }, 60_000);

  it('supports session.abort on a running mesh session and records an aborted status entry', async () => {
    const homeDir = await makeHome('multiops-daemon-abort-');
    const harness = new SlowHarness();
    const { server, address } = await startDaemonServer({
      config: { homeDir, host: '127.0.0.1', port: 0 },
      harnessRegistry: registryFor(harness),
    });
    serversToClose.push(server);

    const client = await connectWsRpcClient(address.wsUrl);
    await client.call(RPC_METHODS.TASK_CREATE, {
      taskId: 'task-abort-test',
      operatorName: 'RmsNorm',
      requirementPrompt: 'Test session.abort on slow mesh turn',
    });
    await client.call(RPC_METHODS.MESH_POST, {
      projectId: 'task-abort-test',
      subject: '启动',
      body: '@coordinator start slow turn',
    });

    const registered = await client.waitForNotification(
      (n) =>
        n.method === NOTIFICATION_METHODS.EVENT_SESSION &&
        n.params.action === 'registered' &&
        n.params.session.taskId === 'task-abort-test',
      10_000,
    );
    const dispatchId = (
      registered as Extract<
        DaemonNotification,
        { method: typeof NOTIFICATION_METHODS.EVENT_SESSION }
      >
    ).params.session.dispatchId;

    const abortRes = await client.call<{
      aborted: boolean;
      dispatchId: string;
      session: { ownershipState: string };
    }>(RPC_METHODS.SESSION_ABORT, {
      dispatchId,
      reason: 'User cancelled slow mesh turn',
    });
    expect(abortRes.aborted).toBe(true);
    expect(abortRes.dispatchId).toBe(dispatchId);
    expect(abortRes.session.ownershipState).toBe('managed_idle');

    const transcript = await client.call<{ entries: SessionTranscriptEntry[] }>(
      RPC_METHODS.SESSION_GET_TRANSCRIPT,
      { taskId: 'task-abort-test', dispatchId },
    );
    expect(
      transcript.entries.some(
        (e) =>
          e.kind === 'status' && (e.content ?? '').includes('User cancelled slow mesh turn'),
      ),
    ).toBe(true);
  }, 30_000);

  it('enforces task path containment and symlink escape checks', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-taskfs-contain-'));
    cleanupDirs.push(tmpRoot);
    const taskDir = path.join(tmpRoot, 'task-dir');
    const outsideDir = path.join(tmpRoot, 'outside-dir');
    await fs.mkdir(path.join(taskDir, 'stage2', 'branches', 'arch-0'), { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET', 'utf8');

    const validPath = await resolveContainedTaskPath(taskDir, 'stage2/branches/arch-0/kernel.cpp');
    expect(path.basename(validPath)).toBe('kernel.cpp');

    await expect(resolveContainedTaskPath(taskDir, 'frozen/bad\0.txt')).rejects.toBeInstanceOf(
      PathContainmentError,
    );
    await expect(resolveContainedTaskPath(taskDir, '/etc/passwd')).rejects.toBeInstanceOf(
      PathContainmentError,
    );
    await expect(resolveContainedTaskPath(taskDir, 'C:\\Windows\\win.ini')).rejects.toBeInstanceOf(
      PathContainmentError,
    );
    await expect(
      resolveContainedTaskPath(taskDir, '../outside-dir/secret.txt'),
    ).rejects.toBeInstanceOf(PathContainmentError);
    await expect(
      resolveContainedTaskPath(taskDir, 'stage2/branches/../../../outside-dir/secret.txt'),
    ).rejects.toBeInstanceOf(PathContainmentError);

    const symlinkPath = path.join(taskDir, 'stage2', 'escape-link');
    let symlinkCreated = false;
    try {
      await fs.symlink(outsideDir, symlinkPath, 'dir');
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      await expect(
        resolveContainedTaskPath(taskDir, 'stage2/escape-link/secret.txt'),
      ).rejects.toBeInstanceOf(PathContainmentError);
      await expect(
        resolveContainedTaskPath(taskDir, 'stage2/escape-link/nonexistent/new.txt'),
      ).rejects.toBeInstanceOf(PathContainmentError);
    }
  });

  it('supports task.fs.{listDir,searchFiles,readFile,writeFile} with read-only guards', async () => {
    const homeDir = await makeHome('multiops-daemon-fs-');
    const { server, address } = await startDaemonServer({
      config: {
        homeDir,
        host: '127.0.0.1',
        port: 0,
        toolchainMode: 'mock',
        npuDeviceIds: [0],
      },
    });
    serversToClose.push(server);

    const taskId = 'task-fs-ide';
    await server.invokeMethod(RPC_METHODS.TASK_CREATE, {
      taskId,
      operatorName: 'RmsNorm',
      requirementPrompt: 'Verify sandboxed filesystem RPCs.',
    });
    const layout = server.workspaceManager.getLayout(taskId);
    await fs.mkdir(path.join(layout.frozenDir, 'golden'), { recursive: true });
    await fs.writeFile(
      path.join(layout.frozenDir, 'spec_contract.json'),
      JSON.stringify({ schemaVersion: '1.0', taskId }),
      'utf8',
    );
    const arch0Dir = path.join(layout.stage2Dir, 'branches', 'arch-0');
    await fs.mkdir(path.join(arch0Dir, 'build'), { recursive: true });
    await fs.writeFile(path.join(arch0Dir, 'kernel.cpp'), '// initial kernel\n', 'utf8');
    await fs.writeFile(
      path.join(arch0Dir, 'build', 'ignored_kernel.cpp'),
      '// ignored',
      'utf8',
    );
    await fs.writeFile(
      path.join(arch0Dir, 'artifact.o'),
      Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01, 0x02, 0x03]),
    );
    await fs.writeFile(path.join(arch0Dir, 'large_trace.txt'), 'A'.repeat(2048), 'utf8');

    const client = await connectWsRpcClient(address.wsUrl);
    try {
      const rootDirRes = await client.call<{
        taskId: string;
        relPath: string;
        entries: Array<{
          name: string;
          kind: 'dir' | 'file';
          readOnly: boolean;
          category: string;
        }>;
      }>(RPC_METHODS.TASK_FS_LIST_DIR, { taskId, relPath: '' });
      expect(rootDirRes.relPath).toBe('');
      const firstFileIdx = rootDirRes.entries.findIndex((e) => e.kind === 'file');
      const lastDirIdx = rootDirRes.entries.map((e) => e.kind).lastIndexOf('dir');
      expect(lastDirIdx).toBeGreaterThanOrEqual(0);
      expect(firstFileIdx).toBeGreaterThan(lastDirIdx);
      expect(rootDirRes.entries.find((e) => e.name === 'frozen')).toMatchObject({
        readOnly: true,
        category: 'frozen',
      });
      expect(rootDirRes.entries.find((e) => e.name === 'delivery')).toMatchObject({
        readOnly: true,
        category: 'delivery',
      });
      expect(rootDirRes.entries.find((e) => e.name === 'task.json')).toMatchObject({
        readOnly: true,
        category: 'meta',
      });

      await expect(
        client.call(RPC_METHODS.TASK_FS_LIST_DIR, { taskId, relPath: '../outside' }),
      ).rejects.toThrow(new RegExp(`RPC error \\(${JSON_RPC_ERROR_CODES.FORBIDDEN}\\)`));

      const searchFrozen = await client.call<{
        files: Array<{ relPath: string; category: string; readOnly: boolean }>;
      }>(RPC_METHODS.TASK_FS_SEARCH_FILES, {
        taskId,
        query: 'spec_contract',
        scope: 'frozen',
      });
      expect(searchFrozen.files.some((f) => f.relPath === 'frozen/spec_contract.json')).toBe(
        true,
      );
      expect(searchFrozen.files.every((f) => f.category === 'frozen' && f.readOnly)).toBe(true);

      const searchStage2 = await client.call<{
        files: Array<{ relPath: string; name: string; readOnly: boolean }>;
      }>(RPC_METHODS.TASK_FS_SEARCH_FILES, {
        taskId,
        query: 'kernel',
        scope: 'stage2',
      });
      expect(
        searchStage2.files.some(
          (f) => f.relPath.startsWith('stage2/branches/arch-0/') && !f.readOnly,
        ),
      ).toBe(true);
      expect(searchStage2.files.some((f) => f.relPath.includes('/build/'))).toBe(false);
      expect(searchStage2.files.some((f) => f.relPath.includes('repo.git'))).toBe(false);

      const kernelRel = 'stage2/branches/arch-0/kernel.cpp';
      const readCpp = await client.call<{
        content: string;
        isBinary: boolean;
        truncated: boolean;
        lineCount: number;
        readOnly: boolean;
        language: string;
      }>(RPC_METHODS.TASK_FS_READ_FILE, { taskId, relPath: kernelRel });
      expect(readCpp.isBinary).toBe(false);
      expect(readCpp.truncated).toBe(false);
      expect(readCpp.readOnly).toBe(false);
      expect(readCpp.language).toBe('cpp');
      expect(readCpp.lineCount).toBeGreaterThan(0);

      const readBinary = await client.call<{
        isBinary: boolean;
        content: string;
        totalBytes: number;
        truncated: boolean;
      }>(RPC_METHODS.TASK_FS_READ_FILE, {
        taskId,
        relPath: 'stage2/branches/arch-0/artifact.o',
      });
      expect(readBinary.isBinary).toBe(true);
      expect(readBinary.content).toBe('');
      expect(readBinary.totalBytes).toBe(8);
      expect(readBinary.truncated).toBe(false);

      const readTruncated = await client.call<{
        isBinary: boolean;
        truncated: boolean;
        totalBytes: number;
        content: string;
      }>(RPC_METHODS.TASK_FS_READ_FILE, {
        taskId,
        relPath: 'stage2/branches/arch-0/large_trace.txt',
        maxBytes: 512,
      });
      expect(readTruncated.isBinary).toBe(false);
      expect(readTruncated.truncated).toBe(true);
      expect(readTruncated.totalBytes).toBe(2048);
      expect(Buffer.byteLength(readTruncated.content, 'utf8')).toBe(512);

      for (const relPath of [
        'frozen/spec_contract.json',
        'delivery/verification_report.json',
        'task.json',
        'stage2/repo.git/HEAD',
      ]) {
        await expect(
          client.call(RPC_METHODS.TASK_FS_WRITE_FILE, { taskId, relPath, content: '{}' }),
        ).rejects.toThrow(new RegExp(`RPC error \\(${JSON_RPC_ERROR_CODES.FORBIDDEN}\\)`));
      }

      const updatedKernel = `${readCpp.content}// USER_EDIT: vector tile tweak\n`;
      const writeKernelRes = await client.call<{
        relPath: string;
        sizeBytes: number;
        lineCount: number;
      }>(RPC_METHODS.TASK_FS_WRITE_FILE, {
        taskId,
        relPath: kernelRel,
        content: updatedKernel,
      });
      expect(writeKernelRes.relPath).toBe(kernelRel);
      expect(writeKernelRes.sizeBytes).toBe(Buffer.byteLength(updatedKernel, 'utf8'));

      await client.call(RPC_METHODS.TASK_FS_WRITE_FILE, {
        taskId,
        relPath: 'stage2/branches/arch-0/op_kernel/custom_helper.h',
        content: '#pragma once\ninline int custom_align(int n) { return (n + 31) & ~31; }\n',
      });
      const written = await fs.readFile(
        path.join(arch0Dir, 'op_kernel', 'custom_helper.h'),
        'utf8',
      );
      expect(written).toContain('custom_align');
    } finally {
      await client.close();
    }
  }, 30_000);

  it('supports ssh-cann toolchainMode configuration and instantiates the real runner', async () => {
    const homeDir = await makeHome('multiops-daemon-ssh-');
    const server = new MultiOpsDaemonServer({
      config: {
        homeDir,
        port: 0,
        toolchainMode: 'ssh-cann',
        npuDeviceIds: [0],
        sshCannOptions: {
          sshTarget: 'user@ascend-host.example',
          npuArch: 'dav-3510',
          socVersion: 'Ascend950DT_9582',
        },
      },
    });
    serversToClose.push(server);

    expect(server.config.toolchainMode).toBe('ssh-cann');
    expect(server.toolchainPort).toBeInstanceOf(SshRemoteCannToolchainRunner);
    const sshRunner = server.toolchainPort as SshRemoteCannToolchainRunner;
    expect(sshRunner.sshTarget).toBe('user@ascend-host.example');
    expect(sshRunner.npuArch).toBe('dav-3510');
    expect(sshRunner.socVersion).toBe('Ascend950DT_9582');
    expect(sshRunner.defaultDeviceId).toBe('0');

    const address = await server.start({ host: '127.0.0.1', port: 0 });
    const healthRes = await fetch(`${address.httpUrl}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { toolchainMode: string; mcpRelayUrl?: string };
    expect(healthJson.toolchainMode).toBe('ssh-cann');
    expect(healthJson.mcpRelayUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it('uses the real DynamicTaskHarnessRegistry by default when no harness registry is injected', async () => {
    const homeDir = await makeHome('multiops-daemon-real-registry-');
    const server = new MultiOpsDaemonServer({ config: { homeDir, port: 0 } });
    serversToClose.push(server);

    const dynamic = (server as unknown as { dynamicHarnessRegistry?: unknown }).dynamicHarnessRegistry;
    expect(dynamic).toBeDefined();
    expect(dynamic).toBe(server.harnessRegistry);
    expect(typeof (server.harnessRegistry as { resolveForTaskRole?: unknown }).resolveForTaskRole).toBe(
      'function',
    );
    expect(server.config).not.toHaveProperty('demoMode');
  });

  it('rejects the removed --demo flag for serve and the removed benchmark subcommand', async () => {
    await expect(runCli(['serve', '--demo'])).rejects.toThrow(/--demo/);
    await expect(runCli(['benchmark', '--demo'])).rejects.toThrow(/Unknown subcommand "benchmark"/);
  });
});

describe('daemon environment fingerprint peaks', () => {
  it('uses Ascend910B peaks for an ssh-cann Ascend910B3 target and preserves cannVersion', () => {
    const config = getDefaultDaemonConfig({
      toolchainMode: 'ssh-cann',
      sshCannOptions: {
        sshTarget: 'user@host',
        npuArch: 'dav-c220',
        socVersion: 'Ascend910B3',
        cannVersion: '9.2.0',
      },
    });
    const environment = buildEnvironmentFingerprint(config);
    expect(environment.npuDeviceName).toBe('Ascend910B3');
    expect(environment.cannVersion).toBe('9.2.0');
    expect(environment.pPeakOpsPerSec).toBe(3.2e14);
    expect(environment.bPeakBytesPerSec).toBe(1.6e12);
  });

  it('keeps Ascend950 peaks and default cannVersion for an A5 ssh-cann target', () => {
    const config = getDefaultDaemonConfig({
      toolchainMode: 'ssh-cann',
      sshCannOptions: {
        sshTarget: 'user@host',
        npuArch: 'dav-3510',
        socVersion: 'Ascend950DT_9582',
      },
    });
    const environment = buildEnvironmentFingerprint(config);
    expect(environment.cannVersion).toBe('9.3.0');
    expect(environment.pPeakOpsPerSec).toBe(8.0e14);
    expect(environment.bPeakBytesPerSec).toBe(3.2e12);
  });
});

describe('daemon isolation configuration passthrough', () => {
  it('preserves workerIsolationCommand and legacyAbiV1 into the runner options', () => {
    const config = getDefaultDaemonConfig({
      toolchainMode: 'ssh-cann',
      sshCannOptions: {
        sshTarget: 'user@host',
        workerIsolationCommand: ['runuser', '-u', 'multiops-worker', '--'],
        legacyAbiV1: true,
      },
      cannOptions: {
        workerIsolationCommand: ['runuser', '-u', 'multiops-worker', '--'],
        legacyAbiV1: true,
      },
    });
    expect(config.sshCannOptions?.workerIsolationCommand).toEqual([
      'runuser',
      '-u',
      'multiops-worker',
      '--',
    ]);
    expect(config.sshCannOptions?.legacyAbiV1).toBe(true);
    expect(config.cannOptions?.workerIsolationCommand).toEqual([
      'runuser',
      '-u',
      'multiops-worker',
      '--',
    ]);
    const port = createToolchainPortFromConfig(config);
    expect((port as unknown as { workerIsolationCommand: string[] }).workerIsolationCommand).toEqual([
      'runuser',
      '-u',
      'multiops-worker',
      '--',
    ]);
    expect((port as unknown as { legacyAbiV1: boolean }).legacyAbiV1).toBe(true);
  });
});


describe('cli long-running team HTTP transport', () => {
  it('resolves a >=660s timeout independent of undici 300s headersTimeout', () => {
    expect(TEAM_HTTP_MIN_TIMEOUT_MS).toBeGreaterThanOrEqual(660_000);
    expect(TEAM_HTTP_MIN_TIMEOUT_MS).toBeGreaterThan(300_000);
    expect(resolveTeamHttpTimeoutMs({})).toBe(660_000);
    expect(resolveTeamHttpTimeoutMs({ args: { timeoutMs: 600_000 } })).toBe(660_000);
    expect(resolveTeamHttpTimeoutMs({ args: { timeoutMs: 720_000 } })).toBe(780_000);
    expect(resolveTeamHttpTimeoutMs({ timeout_ms: '900000' })).toBe(960_000);
    expect(resolveTeamHttpTimeoutMs({ args: { timeoutMs: 'invalid' } })).toBe(660_000);
  });

  it('posts JSON through node:http and enforces the configured long timeout', async () => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, echoed: body.action, args: body.args }));
        }, 25);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('no address');
      const url = `http://127.0.0.1:${address.port}/team-api/demo`;
      const result = await postJsonWithNodeHttp(
        url,
        { 'Content-Type': 'application/json' },
        JSON.stringify({ action: 'ascend_run', args: { timeoutMs: 720_000 } }),
        660_000,
      );
      expect(result).toEqual({
        ok: true,
        status: 200,
        data: { ok: true, echoed: 'ascend_run', args: { timeoutMs: 720_000 } },
      });

      let out = '';
      const cliResult = await runTeamCommand(['roster', '--json'], {
        env: {
          MULTIOPS_DAEMON_URL: `http://127.0.0.1:${address.port}`,
          MULTIOPS_PROJECT_ID: 'demo',
          MULTIOPS_AGENT_ID: 'coordinator',
          MULTIOPS_AGENT_TOKEN: 'token',
        },
        stdout: {
          write(chunk: string): boolean {
            out += chunk;
            return true;
          },
        },
      });
      expect(cliResult).toMatchObject({ action: 'roster', status: 200, ok: true });
      expect(out).toContain('"ok": true');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('aborts a hung daemon request when the explicit timeout elapses', async () => {
    const server = http.createServer(() => {
      // Intentionally never responds.
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('no address');
      await expect(
        postJsonWithNodeHttp(
          `http://127.0.0.1:${address.port}/team-api/hang`,
          { 'Content-Type': 'application/json' },
          '{}',
          120,
        ),
      ).rejects.toThrow(/timed out after 120ms/);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
  });
});
