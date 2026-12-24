import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentHarnessInstance,
  AgentHarnessRegistry,
  EventSessionNotificationParams,
} from '@multiops/contracts';
import { ScriptedHarnessInstance, type ScriptedTurn } from '@multiops/agent-harness';
import {
  MultiOpsDaemonServer,
  startDaemonServer,
  type DaemonListenAddress,
} from '@multiops/daemon';
import { makeWritableRecursive } from '@multiops/workspace-manager';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  MultiOpsRpcClient,
  NOTIFICATION_METHODS,
  RpcClientError,
  type DaemonNotification,
  type EventMeshNotification,
  type MeshSnapshotResult,
  type MultiOpsRpcClientOptions,
  type SessionStreamNotification,
  type TaskCreateParams,
  type WebSocketConstructor,
} from '../src/renderer/lib/rpc-client.js';

type MeshEvent = EventMeshNotification['params']['event'];

async function unlockFrozenDirsUnder(homeDir: string): Promise<void> {
  const tasksDir = path.join(homeDir, 'tasks');
  try {
    const entries = await fs.readdir(tasksDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        await makeWritableRecursive(path.join(tasksDir, entry.name, 'frozen')).catch(
          () => undefined,
        );
      }
    }
  } catch {
    // Ignore when directory does not exist
  }
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (await predicate()) return;
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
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

function createMeshHarness(options: { slow?: boolean } = {}): ScriptedHarnessInstance {
  let richTurnIssued = false;
  return new ScriptedHarnessInstance({
    instanceId: 'desktop-e2e-harness',
    presetId: 'claude-code',
    turns: (envelope): ScriptedTurn => {
      if (options.slow) {
        return {
          delayMs: 5_000,
          result: {
            status: 'completed',
            outputText: 'slow turn',
            providerSessionId: 'prov-slow',
          },
        };
      }
      const agentId = envelope.envOverrides?.MULTIOPS_AGENT_ID ?? 'unknown';
      if (agentId === 'coordinator' && !richTurnIssued) {
        richTurnIssued = true;
        return {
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
        };
      }
      return {
        result: {
          status: 'completed',
          outputText: `${agentId} turn completed`,
          providerSessionId: `prov-${agentId}`,
        },
      };
    },
  });
}

function startServerForTest(
  homeDir: string,
  harness: AgentHarnessInstance,
): Promise<{ server: MultiOpsDaemonServer; address: DaemonListenAddress }> {
  return startDaemonServer({
    config: {
      homeDir,
      host: '127.0.0.1',
      port: 0,
      toolchainMode: 'mock',
      npuDeviceIds: [0],
    },
    harnessRegistry: registryFor(harness),
  });
}

describe('@multiops/desktop MultiOpsRpcClient pure mesh E2E', () => {
  const cleanupDirs: string[] = [];
  const servers: MultiOpsDaemonServer[] = [];
  const clients: MultiOpsRpcClient[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      client.disconnect();
    }
    for (const srv of servers.splice(0)) {
      await srv.close().catch(() => undefined);
    }
    for (const dir of cleanupDirs.splice(0)) {
      await unlockFrozenDirsUnder(path.join(dir, '.multiops'));
      await fs
        .rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
        .catch(() => undefined);
    }
  });

  async function makeHome(prefix: string): Promise<{ tmpRoot: string; homeDir: string }> {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    cleanupDirs.push(tmpRoot);
    return { tmpRoot, homeDir: path.join(tmpRoot, '.multiops') };
  }

  function makeClient(
    address: DaemonListenAddress,
    overrides: Partial<MultiOpsRpcClientOptions> = {},
  ): MultiOpsRpcClient {
    const client = new MultiOpsRpcClient({
      baseUrl: address.httpUrl,
      WebSocketCtor: WebSocket as unknown as WebSocketConstructor,
      heartbeatIntervalMs: 0,
      ...overrides,
    });
    clients.push(client);
    return client;
  }

  it('drives the pure Agent Mesh surface over WS RPC: system, task, fs, mesh, session stream and token usage', async () => {
    const { homeDir } = await makeHome('multiops-desktop-mesh-e2e-');
    const harness = createMeshHarness();
    const { server, address } = await startServerForTest(homeDir, harness);
    servers.push(server);
    const client = makeClient(address);

    const meshEvents: MeshEvent[] = [];
    const sessionStreams: SessionStreamNotification['params'][] = [];
    const sessionEvents: EventSessionNotificationParams[] = [];
    let notifications: DaemonNotification[] = [];
    client.onNotification((notif) => {
      notifications = [...notifications, notif];
      if (notif.method === NOTIFICATION_METHODS.EVENT_MESH) {
        meshEvents.push(notif.params.event);
      } else if (notif.method === NOTIFICATION_METHODS.SESSION_STREAM) {
        sessionStreams.push(notif.params);
      } else if (notif.method === NOTIFICATION_METHODS.EVENT_SESSION) {
        sessionEvents.push(notif.params);
      }
    });

    await client.connect();
    expect(client.getConnectionState()).toBe('connected');

    const sysInfo = await client.systemInfo();
    expect(sysInfo).not.toHaveProperty('stage2Strategies');
    expect(sysInfo).not.toHaveProperty('stageSkills');
    expect(sysInfo).not.toHaveProperty('demoMode');
    expect(sysInfo.harnessPresets.length).toBeGreaterThan(0);
    expect(sysInfo.kernelLanguages.map((item) => item.id)).toEqual(
      expect.arrayContaining(['ascendc', 'tilelang']),
    );
    expect(sysInfo.defaultRoleBindings.length).toBeGreaterThan(0);
    expect(sysInfo.ragStats).toBeDefined();

    const taskId = 'task-desktop-mesh-e2e';
    const created = await client.createTask({
      taskId,
      operatorName: 'RmsNorm',
      requirementPrompt: 'Implement FP16 RmsNorm with tail handling in Agent Mesh.',
      meshTemplate: 'standard-operator',
      kernelLanguage: 'ascendc',
    });
    expect(created.taskId).toBe(taskId);
    expect(created.meta.config.executionMode).toBe('mesh');
    expect(created.meta.config.meshTemplate).toBe('standard-operator');
    expect(created.meta.config.kernelLanguage).toBe('ascendc');
    expect(created.checkpoint.state).toBe('S1_SPEC_DESIGNING');

    // Legacy clients may still post workflow-era fields; daemon forces mesh and tolerates them.
    const legacyTaskId = 'task-desktop-legacy-tolerance';
    await client.createTask({
      taskId: legacyTaskId,
      operatorName: 'VectorAdd',
      requirementPrompt: 'Add two vectors.',
      executionMode: 'workflow',
      stage2StrategyId: 'leader-subagent-dual-loop',
      stagnationWindowW: 2,
      enableStageSkills: true,
    } as unknown as TaskCreateParams);
    const legacyTask = await client.getTask(legacyTaskId);
    expect(legacyTask.meta.config.executionMode).toBe('mesh');
    expect(legacyTask.meta.config.meshTemplate).toBe('standard-operator');
    expect(legacyTask.tokenUsage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
    });

    const listed = await client.listTasks();
    expect(listed.tasks.map((task) => task.taskId)).toEqual(
      expect.arrayContaining([taskId, legacyTaskId]),
    );
    const deletedLegacy = await client.deleteTask(legacyTaskId);
    expect(deletedLegacy).toEqual({ taskId: legacyTaskId, deleted: true });
    await expect(client.getTask(legacyTaskId)).rejects.toThrow(RpcClientError);

    const subscribed = await client.subscribeTask(taskId, 0);
    expect(subscribed.subscribed).toBe(true);

    const initialSnapshot = await client.meshSnapshot(taskId);
    expect(initialSnapshot.projectId).toBe(taskId);
    expect(initialSnapshot.templateId).toBe('standard-operator');
    expect(initialSnapshot.routerState.paused).toBe(false);
    expect(initialSnapshot.members.map((member) => member.agentId).sort()).toEqual([
      'coordinator',
      'executor',
      'leader',
      'spec',
      'verifier',
    ]);
    const initialRoster = await client.meshRoster(taskId);
    expect(initialRoster.members).toHaveLength(5);

    const posted = await client.meshPost({
      projectId: taskId,
      channel: 'board',
      subject: '启动',
      body: '@coordinator 开始 RmsNorm Mesh 任务',
    });
    expect(posted.message.channel).toBe('board');
    expect(posted.message.fromAgentId).toBe('user');
    expect(posted.message.mentions).toContain('coordinator');

    await waitForCondition(
      () =>
        meshEvents.some(
          (event) =>
            event.kind === 'router.wakeup_completed' &&
            event.agentId === 'coordinator' &&
            event.outcome === 'completed',
        ),
      'coordinator mesh wakeup completion',
    );
    await waitForCondition(
      () => sessionStreams.some((stream) => stream.taskId === taskId && stream.entry.kind === 'usage'),
      'coordinator usage stream entry',
    );
    await waitForCondition(
      () =>
        sessionEvents.some(
          (event) => event.session.taskId === taskId && event.action === 'registered',
        ),
      'coordinator session registration',
    );
    expect(notifications.length).toBeGreaterThan(0);

    const streamKinds = new Set(
      sessionStreams.filter((stream) => stream.taskId === taskId).map((stream) => stream.entry.kind),
    );
    for (const expected of [
      'user_message',
      'thinking',
      'tool_started',
      'tool_finished',
      'assistant_text',
      'usage',
    ]) {
      expect(streamKinds.has(expected as never)).toBe(true);
    }

    const sessions = await client.listSessions(taskId);
    const coordinatorSession = sessions.sessions.find((session) => session.taskId === taskId);
    expect(coordinatorSession).toBeDefined();
    expect(coordinatorSession!.ownershipState).toBe('managed_idle');

    const transcript = await client.getSessionTranscript({
      taskId,
      dispatchId: coordinatorSession!.dispatchId,
      afterIndex: 0,
    });
    expect(transcript.session.dispatchId).toBe(coordinatorSession!.dispatchId);
    expect(transcript.entries.length).toBeGreaterThanOrEqual(6);
    expect(
      transcript.entries.some(
        (entry) => entry.kind === 'user_message' && entry.content?.includes('开始 RmsNorm Mesh 任务'),
      ),
    ).toBe(true);
    expect(
      transcript.entries.some(
        (entry) =>
          entry.kind === 'assistant_text' &&
          entry.content?.includes('Mesh coordinator finished the turn.'),
      ),
    ).toBe(true);

    const afterTurn = await client.getTask(taskId);
    expect(afterTurn.tokenUsage).toEqual({
      inputTokens: 120,
      outputTokens: 30,
      cachedTokens: 10,
      totalTokens: 150,
    });

    const snapshotAfterTurn = await client.meshSnapshot(taskId);
    expect(snapshotAfterTurn.messages.some((message) => message.messageId === posted.message.messageId)).toBe(
      true,
    );

    // Mesh dynamic control: spawn, move config while idle, stop.
    const spawned = await client.meshSpawnMember({
      projectId: taskId,
      agentId: 'coder-2',
      displayName: '第二实现',
      roleSummary: '并行算子实现',
      brief: '补充双缓冲实现与尾块处理',
      harnessPresetId: 'qoder',
      model: 'qwen',
      reasoningEffort: 'medium',
    });
    expect(spawned.member).toMatchObject({
      agentId: 'coder-2',
      displayName: '第二实现',
      roleSummary: '并行算子实现',
      harnessPresetId: 'qoder',
      model: 'qwen',
      reasoningEffort: 'medium',
      branchId: `mesh/${taskId}/coder-2`,
      state: 'waiting',
    });
    expect(spawned.message).toMatchObject({
      channel: 'direct',
      fromAgentId: 'user',
      toAgentIds: ['coder-2'],
      subject: '任务简报',
      body: '补充双缓冲实现与尾块处理',
    });
    await waitForCondition(
      () =>
        meshEvents.some(
          (event) =>
            event.kind === 'router.wakeup_completed' &&
            event.agentId === 'coder-2' &&
            event.outcome === 'completed',
        ),
      'coder-2 wakeup completion',
    );
    await waitForCondition(async () => {
      const snapshot = await client.meshSnapshot(taskId);
      const member = snapshot.members.find((item) => item.agentId === 'coder-2');
      return member?.state === 'waiting' && member.unreadCount === 0;
    }, 'coder-2 idle state');

    const updated = await client.meshUpdateMember({
      projectId: taskId,
      agentId: 'coder-2',
      model: 'qwen-max',
      reasoningEffort: 'high',
    });
    expect(updated.member).toMatchObject({
      agentId: 'coder-2',
      harnessPresetId: 'qoder',
      model: 'qwen-max',
      reasoningEffort: 'high',
    });
    const snapshotAfterUpdate = await client.meshSnapshot(taskId);
    expect(snapshotAfterUpdate.members.find((member) => member.agentId === 'coder-2')).toMatchObject({
      model: 'qwen-max',
      reasoningEffort: 'high',
    });

    const stopped = await client.meshStopMember({
      projectId: taskId,
      agentId: 'coder-2',
      reason: '桌面端停止验证',
    });
    expect(stopped.member).toMatchObject({
      agentId: 'coder-2',
      state: 'stopped',
      statusLine: '桌面端停止验证',
    });
    const rosterAfterStop = await client.meshRoster(taskId);
    expect(rosterAfterStop.members.find((member) => member.agentId === 'coder-2')?.state).toBe(
      'stopped',
    );

    // Pause blocks wakes; extendRouter resumes and extends the hop budget; explicit pause/resume works.
    const paused = await client.meshPause(taskId, '桌面端暂停验证');
    expect(paused.projectId).toBe(taskId);
    expect(paused.routerState).toEqual({
      paused: true,
      maxConcurrentAgents: 4,
      maxAutoHops: 16,
    });
    await client.meshPost({
      projectId: taskId,
      channel: 'board',
      body: '@spec 暂停后待处理消息：补充规格约束',
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    const pausedSnapshot = await client.meshSnapshot(taskId);
    expect(pausedSnapshot.routerState.paused).toBe(true);
    expect(
      pausedSnapshot.members.find((member) => member.agentId === 'spec')?.unreadCount,
    ).toBeGreaterThanOrEqual(1);

    const extended = await client.meshExtendRouter({
      projectId: taskId,
      additionalHops: 8,
      reason: '桌面端继续 +8 跳',
    });
    expect(extended.projectId).toBe(taskId);
    expect(extended.routerState).toEqual({
      paused: false,
      maxConcurrentAgents: 4,
      maxAutoHops: 24,
    });
    expect(extended.awakenedAgentIds).toContain('spec');
    await waitForCondition(
      () =>
        meshEvents.some(
          (event) =>
            event.kind === 'router.wakeup_completed' &&
            event.agentId === 'spec' &&
            event.outcome === 'completed',
        ),
      'spec wakeup completion after extendRouter',
    );

    const pausedAgain = await client.meshPause(taskId, '再次暂停');
    expect(pausedAgain.routerState.paused).toBe(true);
    const resumed = await client.meshResume(taskId);
    expect(resumed.routerState.paused).toBe(false);

    // Sandboxed workspace files RPCs used by the desktop file explorer / code workbench.
    const layout = server.workspaceManager.getLayout(taskId);
    await fs.mkdir(layout.frozenDir, { recursive: true });
    await fs.writeFile(
      path.join(layout.frozenDir, 'spec_contract.json'),
      JSON.stringify({ operatorName: 'RmsNorm', kernelLanguage: 'ascendc' }),
      'utf8',
    );

    const rootListing = await client.listTaskDir(taskId, '');
    expect(rootListing.entries.find((entry) => entry.name === 'frozen')).toMatchObject({
      kind: 'dir',
      readOnly: true,
      category: 'frozen',
    });
    expect(rootListing.entries.find((entry) => entry.name === 'delivery')).toMatchObject({
      kind: 'dir',
      readOnly: true,
      category: 'delivery',
    });
    await expect(client.listTaskDir(taskId, '../outside')).rejects.toBeInstanceOf(RpcClientError);

    const frozenSearch = await client.searchTaskFiles({
      taskId,
      query: 'spec_contract',
      scope: 'frozen',
    });
    expect(frozenSearch.files.some((file) => file.relPath === 'frozen/spec_contract.json')).toBe(
      true,
    );
    expect(frozenSearch.files.every((file) => file.readOnly && file.category === 'frozen')).toBe(
      true,
    );

    const readFrozen = await client.readTaskFile({
      taskId,
      relPath: 'frozen/spec_contract.json',
    });
    expect(readFrozen.readOnly).toBe(true);
    expect(readFrozen.language).toBe('json');
    expect(readFrozen.content).toContain('RmsNorm');
    await expect(
      client.writeTaskFile({
        taskId,
        relPath: 'frozen/spec_contract.json',
        content: '{"tampered": true}',
      }),
    ).rejects.toBeInstanceOf(RpcClientError);

    const kernelRel = 'stage2/branches/arch-0/kernel.cpp';
    const writeKernel = await client.writeTaskFile({
      taskId,
      relPath: kernelRel,
      content: '// initial kernel\n',
    });
    expect(writeKernel.relPath).toBe(kernelRel);
    expect(writeKernel.sizeBytes).toBe(Buffer.byteLength('// initial kernel\n', 'utf8'));
    expect(writeKernel.lineCount).toBeGreaterThan(0);

    const readKernel = await client.readTaskFile({ taskId, relPath: kernelRel });
    expect(readKernel.isBinary).toBe(false);
    expect(readKernel.truncated).toBe(false);
    expect(readKernel.readOnly).toBe(false);
    expect(readKernel.language).toBe('cpp');
    expect(readKernel.content).toBe('// initial kernel\n');

    const edited = `${readKernel.content}// USER_EDIT: desktop workbench review edit\n`;
    const writeEdited = await client.writeTaskFile({
      taskId,
      relPath: kernelRel,
      content: edited,
    });
    expect(writeEdited.sizeBytes).toBe(Buffer.byteLength(edited, 'utf8'));
    const readEdited = await client.readTaskFile({ taskId, relPath: kernelRel });
    expect(readEdited.content).toContain('// USER_EDIT: desktop workbench review edit');

    const stage2Search = await client.searchTaskFiles({
      taskId,
      query: 'kernel',
      scope: 'stage2',
    });
    expect(
      stage2Search.files.some(
        (file) => file.relPath === kernelRel && !file.readOnly && file.category === 'stage2',
      ),
    ).toBe(true);
  }, 60_000);

  it('aborts a running mesh session from the desktop client and records an aborted transcript entry', async () => {
    const { homeDir } = await makeHome('multiops-desktop-abort-');
    const harness = createMeshHarness({ slow: true });
    const { server, address } = await startServerForTest(homeDir, harness);
    servers.push(server);
    const client = makeClient(address);

    const sessionEvents: EventSessionNotificationParams[] = [];
    client.onNotification((notif) => {
      if (notif.method === NOTIFICATION_METHODS.EVENT_SESSION) {
        sessionEvents.push(notif.params);
      }
    });
    await client.connect();

    const taskId = 'task-desktop-abort';
    await client.createTask({
      taskId,
      operatorName: 'RmsNorm',
      requirementPrompt: 'Test desktop session abort on a slow mesh turn.',
    });
    await client.meshPost({
      projectId: taskId,
      subject: '启动',
      body: '@coordinator start slow mesh turn',
    });
    await waitForCondition(
      () =>
        sessionEvents.some(
          (event) =>
            event.action === 'registered' && event.session.taskId === taskId,
        ),
      'slow session registration',
    );
    const registered = sessionEvents.find(
      (event) => event.action === 'registered' && event.session.taskId === taskId,
    );
    expect(registered).toBeDefined();
    const dispatchId = registered!.session.dispatchId;

    const abortRes = await client.abortSession({
      dispatchId,
      reason: 'Cancelled from desktop workbench',
    });
    expect(abortRes.aborted).toBe(true);
    expect(abortRes.dispatchId).toBe(dispatchId);
    expect(abortRes.session.ownershipState).toBe('managed_idle');

    const transcript = await client.getSessionTranscript({ taskId, dispatchId });
    expect(
      transcript.entries.some(
        (entry) =>
          entry.kind === 'status' && entry.content?.includes('Cancelled from desktop workbench'),
      ),
    ).toBe(true);
  }, 30_000);

  it('reconnects automatically, restores tracked subscriptions and receives mesh events after reconnect', async () => {
    const { homeDir } = await makeHome('multiops-desktop-reconnect-');
    const harness = createMeshHarness();
    const { server, address } = await startServerForTest(homeDir, harness);
    servers.push(server);

    const createdSockets: WebSocket[] = [];
    const TrackingWsCtor = class extends WebSocket {
      constructor(url: string) {
        super(url);
        createdSockets.push(this);
      }
    } as unknown as WebSocketConstructor;

    const client = makeClient(address, {
      WebSocketCtor: TrackingWsCtor,
      reconnectBaseDelayMs: 40,
      reconnectMaxDelayMs: 120,
    });

    const meshEvents: MeshEvent[] = [];
    let sawReconnecting = false;
    client.onConnectionStateChange((state) => {
      if (state === 'reconnecting') sawReconnecting = true;
    });
    client.onNotification((notif) => {
      if (notif.method === NOTIFICATION_METHODS.EVENT_MESH) {
        meshEvents.push(notif.params.event);
      }
    });

    await client.connect();
    const taskId = 'task-desktop-reconnect';
    await client.createTask({
      taskId,
      operatorName: 'RmsNorm',
      requirementPrompt: 'Verify pure mesh reconnect behavior.',
    });
    await client.subscribeTask(taskId, 0);
    expect(client.getTrackedSubscriptions().get(taskId)).toBe(0);
    expect(createdSockets).toHaveLength(1);

    createdSockets[0]!.terminate();
    await waitForCondition(
      () => client.getConnectionState() === 'connected' && createdSockets.length >= 2,
      'automatic WS reconnect',
    );
    expect(sawReconnecting).toBe(true);

    const snapshot = await client.meshSnapshot(taskId);
    expect(snapshot.projectId).toBe(taskId);
    await client.meshPost({
      projectId: taskId,
      subject: '重连后启动',
      body: '@coordinator 重连后继续 Mesh 任务',
    });
    await waitForCondition(
      () =>
        meshEvents.some(
          (event) =>
            event.kind === 'router.wakeup_completed' &&
            event.agentId === 'coordinator' &&
            event.outcome === 'completed',
        ),
      'mesh event after reconnect',
    );
    expect(client.getTrackedSubscriptions().has(taskId)).toBe(true);
  }, 30_000);
});
