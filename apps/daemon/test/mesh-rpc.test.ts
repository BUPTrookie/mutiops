import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  MeshDelivery,
  MeshEvent,
  MeshMessage,
  MeshRouterConfig,
  ProjectMember,
} from '@multiops/contracts';
import type {
  AgentExecutionResult,
  AgentHarnessInstance,
  AgentHarnessRegistry,
  AgentSessionHandle,
  AgentTaskEnvelope,
  HarnessCapabilities,
} from '@multiops/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  JSON_RPC_ERROR_CODES,
  NOTIFICATION_METHODS,
  RPC_METHODS,
  getDefaultDaemonConfig,
  runTeamCommand,
  startDaemonServer,
  type DaemonListenAddress,
  type DaemonNotification,
  type MultiOpsDaemonServer,
  type TeamCliContext,
} from '../src/index.js';

const cleanup: string[] = [];
const servers: Array<{ close(): Promise<void> }> = [];
const clients: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined);
  for (const server of servers.splice(0)) await server.close().catch(() => undefined);
  for (const dir of cleanup.splice(0)) {
    await fs
      .rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
      .catch(() => undefined);
  }
});

class RpcCallError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(error: { code: number; message: string; data?: unknown }) {
    super(error.message);
    this.name = 'RpcCallError';
    this.code = error.code;
    this.data = error.data;
  }
}

interface WsRpcClient {
  call<T>(method: string, params?: unknown): Promise<T>;
  notifications: DaemonNotification[];
  close: () => Promise<void>;
}

async function wsClient(wsUrl: string): Promise<WsRpcClient> {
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
      if (raw.error) {
        const error = raw.error as { code: number; message: string; data?: unknown };
        entry?.reject(new RpcCallError(error));
      } else {
        entry?.resolve(raw.result);
      }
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
    close: async () => {
      ws.close();
    },
  };
}

async function expectRpcError(
  promise: Promise<unknown>,
  expected: { code: number; data?: Record<string, unknown> },
): Promise<RpcCallError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(RpcCallError);
    const rpcErr = err as RpcCallError;
    expect(rpcErr.code).toBe(expected.code);
    if (expected.data) {
      expect(rpcErr.data).toMatchObject(expected.data);
    }
    return rpcErr;
  }
  throw new Error('Expected an RPC error but the call succeeded');
}

interface HarnessTurnContext {
  agentId: string;
  agentCallIndex: number;
}

type DaemonHarnessHandler = (
  envelope: AgentTaskEnvelope,
  context: HarnessTurnContext,
) => AgentExecutionResult | Promise<AgentExecutionResult>;

class ScriptedDaemonHarness implements AgentHarnessInstance {
  readonly instanceId = 'mesh-rpc-mock-harness';
  readonly presetId = 'claude-code';
  readonly protocolDriver = 'stream-json' as const;
  readonly calls: AgentTaskEnvelope[] = [];
  readonly callsByAgent = new Map<string, AgentTaskEnvelope[]>();

  constructor(private readonly handler?: DaemonHarnessHandler) {}

  getCapabilities(): HarnessCapabilities {
    return {
      supportsSessionResume: true,
      supportsActiveSteering: false,
      supportsStructuredOutput: false,
      supportsMcpInjection: true,
      supportsToolApprovalHooks: false,
      maxContextTokens: 128000,
    };
  }

  async healthCheck() {
    return { ok: true, version: 'mock' };
  }

  async execute<T = unknown>(envelope: AgentTaskEnvelope): Promise<AgentSessionHandle<T>> {
    const agentId = envelope.envOverrides?.MULTIOPS_AGENT_ID ?? 'unknown';
    this.calls.push(envelope);
    const agentCalls = this.callsByAgent.get(agentId) ?? [];
    agentCalls.push(envelope);
    this.callsByAgent.set(agentId, agentCalls);
    const agentCallIndex = agentCalls.length;

    let settleResult!: (result: AgentExecutionResult) => void;
    const resultPromise = new Promise<AgentExecutionResult>((resolve) => {
      settleResult = resolve;
    });
    let settled = false;
    const finish = (result: AgentExecutionResult): void => {
      if (settled) return;
      settled = true;
      settleResult(result);
    };
    const abortWith = (reason: string): void => {
      finish({ status: 'interrupted', outputText: '', errorMessage: reason || 'aborted' });
    };

    if (envelope.abortSignal.aborted) {
      abortWith('aborted-before-start');
    } else {
      envelope.abortSignal.addEventListener(
        'abort',
        () => abortWith(String(envelope.abortSignal.reason ?? 'aborted')),
        { once: true },
      );
      Promise.resolve()
        .then(() => {
          if (this.handler) return this.handler(envelope, { agentId, agentCallIndex });
          return {
            status: 'completed' as const,
            outputText: `${agentId} turn ${agentCallIndex} completed`,
            providerSessionId: `sess-${agentId}-${agentCallIndex}`,
          };
        })
        .then((result) => finish(result))
        .catch((err: unknown) =>
          finish({
            status: 'failed',
            outputText: '',
            errorMessage: err instanceof Error ? err.message : String(err),
          }),
        );
    }

    return {
      dispatchId: envelope.dispatchId,
      events: (async function* () {})(),
      result: resultPromise as Promise<AgentExecutionResult<T>>,
      abort: async (reason: string) => {
        abortWith(reason);
      },
    };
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

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T | PromiseLike<T>) => void } {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

interface TestDaemon {
  home: string;
  server: MultiOpsDaemonServer;
  address: DaemonListenAddress;
  client: WsRpcClient;
  harness: ScriptedDaemonHarness;
}

async function setupDaemon(options: { handler?: DaemonHarnessHandler } = {}): Promise<TestDaemon> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-mesh-rpc-'));
  cleanup.push(home);
  const harness = new ScriptedDaemonHarness(options.handler);
  const { server, address } = await startDaemonServer({
    config: getDefaultDaemonConfig({
      homeDir: home,
      host: '127.0.0.1',
      port: 0,
      toolchainMode: 'mock',
      npuDeviceIds: [0],
    }),
    harnessRegistry: registryFor(harness),
  });
  servers.push(server);
  const client = await wsClient(address.wsUrl);
  clients.push(client);
  return { home, server, address, client, harness };
}

async function createTask(
  client: WsRpcClient,
  taskId: string,
  executionMode?: 'mesh' | 'workflow',
  extra: Record<string, unknown> = {},
): Promise<{ taskId: string; meta: { config: { executionMode: string; meshTemplate?: string; roleBindings: Array<{ role: string; presetId: string; model?: string; reasoningEffort?: string }> } } }> {
  return client.call(RPC_METHODS.TASK_CREATE, {
    taskId,
    operatorName: 'RmsNorm',
    requirementPrompt: 'Implement RmsNorm for mesh RPC tests.',
    stage2StrategyId: 'leader-subagent-dual-loop',
    budgetLimit: { maxEvals: 4, maxBranchesK: 1, maxWallClockMs: 60_000 },
    ...(executionMode ? { executionMode } : {}),
    ...extra,
  });
}

interface MeshSnapshotLike {
  projectId: string;
  routerState: MeshRouterConfig;
  members: ProjectMember[];
  messages: MeshMessage[];
  nextSeq: number;
  templateId?: string;
  latestSpecVersion?: {
    version: number;
    operatorName: string;
    kernelLanguage: string;
    caseCount: number;
    frozenByAgentId: string;
  };
  candidates?: Array<{
    candidateId: string;
    agentId: string;
    specVersion: number;
    verifyOk: boolean;
    antiCheatClean: boolean;
    medianLatencyUs?: number;
  }>;
  bestCandidate?: {
    candidateId: string;
    specVersion: number;
    verifyOk: boolean;
    medianLatencyUs?: number;
  };
  specDetail?: {
    mathSpec?: string;
    inputs: Array<{ name: string; dtype: string; targetShapes: number[][] }>;
    outputs: Array<{ name: string; dtype: string; targetShapes: number[][] }>;
    testShapes: string[];
  };
}

function meshEvents(client: WsRpcClient, projectId: string): MeshEvent[] {
  return client.notifications
    .filter(
      (notification): notification is Extract<DaemonNotification, { method: 'event.mesh' }> =>
        notification.method === NOTIFICATION_METHODS.EVENT_MESH,
    )
    .filter((notification) => notification.params.projectId === projectId)
    .map((notification) => notification.params.event);
}

async function mcpRpc(
  url: string,
  token: string | undefined,
  method: string,
  params?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token !== undefined) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      ...(params !== undefined ? { params } : {}),
    }),
  });
  const body = (await response.json()) as Record<string, unknown>;
  return { status: response.status, body };
}

interface TeamApiOptions {
  method?: string;
  token?: string;
  agentHeader?: string;
  body?: unknown;
  rawBody?: string;
}

async function callTeamApi(
  address: DaemonListenAddress,
  projectId: string,
  options: TeamApiOptions = {},
): Promise<{ status: number; headers: Headers; json: Record<string, unknown> }> {
  const headers: Record<string, string> = {};
  if (options.token !== undefined) headers.Authorization = `Bearer ${options.token}`;
  if (options.agentHeader !== undefined) headers['X-MultiOps-Agent-Id'] = options.agentHeader;
  let body: string | undefined;
  if (options.rawBody !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = options.rawBody;
  } else if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(`${address.httpUrl}/team-api/${encodeURIComponent(projectId)}`, {
    method: options.method ?? 'POST',
    headers,
    ...(body !== undefined ? { body } : {}),
  });
  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, headers: response.headers, json };
}

describe('mesh daemon: MCP toolset mounting', () => {
  it('serves team_* tools over Streamable HTTP MCP with per-member Bearer auth', async () => {
    const fixture = await setupDaemon();
    await createTask(fixture.client, 'mesh-mcp');
    const mesh = await fixture.server.meshService.getMesh('mesh-mcp');

    const endpoint = mesh.getMemberEndpoint('coordinator');
    if (!endpoint) throw new Error('expected coordinator MCP endpoint');
    const relayAddress = fixture.server.mcpRelayServer.getAddress();
    expect(relayAddress).toBeDefined();
    expect(fixture.address.mcpRelayUrl).toBe(relayAddress?.baseUrl);
    expect(endpoint.url).toBe(`${relayAddress!.baseUrl}/mcp/${endpoint.endpointId}`);
    expect(endpoint.bearerToken).toBe(mesh.getMemberEnv('coordinator').MULTIOPS_AGENT_TOKEN);
    expect(mesh.getMemberToken('coordinator')).toBe(endpoint.bearerToken);

    const unauth = await mcpRpc(endpoint.url, undefined, 'initialize');
    expect(unauth.status).toBe(401);
    const wrongToken = await mcpRpc(endpoint.url, 'mesh-wrong-token', 'initialize');
    expect(wrongToken.status).toBe(401);

    const init = await mcpRpc(endpoint.url, endpoint.bearerToken, 'initialize');
    expect(init.status).toBe(200);
    expect((init.body.result as { serverInfo?: { name?: string } })?.serverInfo?.name).toBe(
      'multiops-team-mesh-mcp-coordinator',
    );

    const list = await mcpRpc(endpoint.url, endpoint.bearerToken, 'tools/list');
    expect(list.status).toBe(200);
    const tools = (list.body.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'ascend_build',
      'ascend_profile',
      'ascend_sim_profile',
      'ascend_verify',
      'op_candidate_diff',
      'op_deliver',
      'op_experiment_annotate',
      'op_hw_kb_submit',
      'op_init_workspace',
      'op_leaderboard',
      'op_rag_query',
      'op_rag_record',
      'op_seal_baseline',
      'op_sealed_source_read',
      'op_spec_freeze',
      'op_spec_get',
      'team_ask_human',
      'team_post',
      'team_read',
      'team_roster',
      'team_send',
      'team_spawn',
      'team_status',
      'team_stop',
      'team_switch_model',
    ]);

    const statusCall = await mcpRpc(endpoint.url, endpoint.bearerToken, 'tools/call', {
      name: 'team_status',
      arguments: { statusLine: 'MCP 在线' },
    });
    expect(statusCall.status).toBe(200);
    const statusResult = statusCall.body.result as {
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
    };
    expect(statusResult.isError).toBe(false);
    expect(statusResult.structuredContent).toMatchObject({
      agentId: 'coordinator',
      state: 'waiting',
      statusLine: 'MCP 在线',
    });
    expect(mesh.getMember('coordinator')?.statusLine).toBe('MCP 在线');

    const rosterCall = await mcpRpc(endpoint.url, endpoint.bearerToken, 'tools/call', {
      name: 'team_roster',
      arguments: {},
    });
    const rosterResult = rosterCall.body.result as {
      isError?: boolean;
      structuredContent?: { members: Array<{ agentId: string }> };
    };
    expect(rosterResult.isError).toBe(false);
    expect(rosterResult.structuredContent?.members.map((member) => member.agentId).sort()).toEqual([
      'coordinator',
      'executor',
      'leader',
      'spec',
      'verifier',
    ]);
  });
});

describe('mesh daemon: task creation, RPCs and event.mesh push', () => {
  it('defaults new tasks to mesh mode, seeds the default roster, and wakes members via mesh.post', async () => {
    const fixture = await setupDaemon();
    const { server, address, client, harness } = fixture;

    const created = await createTask(client, 'mesh-default');
    expect(created.meta.config.executionMode).toBe('mesh');
    const mesh = await server.meshService.getMesh('mesh-default');
    const layout = server.workspaceManager.getLayout('mesh-default');

    const snapshot = await client.call<MeshSnapshotLike>(RPC_METHODS.MESH_SNAPSHOT, {
      projectId: 'mesh-default',
    });
    expect(snapshot.projectId).toBe('mesh-default');
    expect(snapshot.templateId).toBe('standard-operator');
    expect(snapshot.latestSpecVersion).toBeUndefined();
    expect(snapshot.candidates).toEqual([]);
    expect(snapshot.bestCandidate).toBeUndefined();
    expect(snapshot.routerState).toEqual({
      paused: false,
      maxConcurrentAgents: 4,
      maxAutoHops: 16,
    });
    expect(snapshot.messages).toEqual([]);
    expect(snapshot.nextSeq).toBe(1);
    const membersById = new Map(snapshot.members.map((member) => [member.agentId, member]));
    expect([...membersById.keys()].sort()).toEqual([
      'coordinator',
      'executor',
      'leader',
      'spec',
      'verifier',
    ]);
    expect(membersById.get('coordinator')).toMatchObject({
      displayName: '总控',
      state: 'waiting',
      unreadCount: 0,
      worktreePath: layout.taskDir,
      harnessPresetId: 'claude-code',
      permissions: { canSpawn: true, canFreezeSpec: true, canDeliver: true },
    });
    expect(membersById.get('spec')).toMatchObject({
      harnessPresetId: 'claude-code',
      permissions: { canSpawn: false, canFreezeSpec: true, canDeliver: false },
    });
    expect(membersById.get('leader')).toMatchObject({
      displayName: '优化主控',
      roleProfile: 'leader',
      harnessPresetId: 'direct-llm-api',
      workspaceMode: 'inherit',
      worktreePath: layout.taskDir,
      permissions: {
        canSpawn: true,
        canFreezeSpec: false,
        canDeliver: false,
        canInitWorkspace: false,
        canBuildVerify: true,
        canSealBaseline: true,
        canRecordRag: true,
        workspaceWrite: false,
        isolationLevel: 'trusted',
      },
    });
    expect(membersById.get('executor')).toMatchObject({
      displayName: '算子执行',
      harnessPresetId: 'qoder',
      roleProfile: 'coder',
      workspaceMode: 'isolated',
      branchId: 'mesh/mesh-default/executor',
      worktreePath: path.join(layout.taskDir, '.multiops-mesh', 'worktrees', 'executor'),
      permissions: {
        canSpawn: false,
        canFreezeSpec: false,
        canDeliver: false,
        canInitWorkspace: true,
        canBuildVerify: true,
        canRecordRag: true,
        workspaceWrite: true,
        isolationLevel: 'blackbox',
      },
    });
    expect(membersById.get('coordinator')?.permissions).toMatchObject({
      workspaceWrite: false,
      isolationLevel: 'trusted',
    });
    expect(membersById.get('verifier')?.permissions).toMatchObject({
      workspaceWrite: false,
      isolationLevel: 'trusted',
    });
    expect(membersById.get('verifier')).toMatchObject({
      harnessPresetId: 'workbuddy',
      permissions: { canSpawn: false, canFreezeSpec: false, canDeliver: true },
    });

    const roster = await client.call<{ projectId: string; members: ProjectMember[] }>(
      RPC_METHODS.MESH_ROSTER,
      { projectId: 'mesh-default' },
    );
    expect(roster.projectId).toBe('mesh-default');
    expect(roster.members.map((member) => member.agentId).sort()).toEqual([
      'coordinator',
      'executor',
      'leader',
      'spec',
      'verifier',
    ]);

    await waitFor(
      () =>
        meshEvents(client, 'mesh-default').filter((event) => event.kind === 'member.added').length >= 5,
    );
    expect(
      meshEvents(client, 'mesh-default')
        .filter((event): event is Extract<MeshEvent, { kind: 'member.added' }> =>
          event.kind === 'member.added',
        )
        .map((event) => event.member.agentId)
        .sort(),
    ).toEqual(['coordinator', 'executor', 'leader', 'spec', 'verifier']);

    const posted = await client.call<{ message: MeshMessage; deliveries: MeshDelivery[] }>(
      RPC_METHODS.MESH_POST,
      {
        projectId: 'mesh-default',
        subject: '启动',
        body: '@coordinator 开始 RmsNorm 任务',
      },
    );
    expect(posted.message.seq).toBe(1);
    expect(posted.message.channel).toBe('board');
    expect(posted.message.fromAgentId).toBe('user');
    expect(posted.message.subject).toBe('启动');
    expect(posted.message.hopCount).toBe(0);
    expect(posted.message.toAgentIds).toEqual(['coordinator']);
    expect(posted.deliveries.map((delivery) => delivery.agentId)).toEqual(['coordinator']);

    await mesh.waitForIdle(15_000);
    await sleep(20);

    expect(harness.calls).toHaveLength(1);
    const envelope = harness.calls[0]!;
    expect(envelope.role).toBe('stage2_subagent');
    expect(envelope.workingDirectory).toBe(layout.taskDir);
    expect(envelope.staticBriefMarkdown).toContain('Task ID: mesh-default');
    expect(envelope.staticBriefMarkdown).toContain('权威算子门禁工具');
    expect(envelope.perTurnPrompt).toContain('开始 RmsNorm 任务');
    expect(envelope.perTurnPrompt).toContain('最新成员花名册');
    expect(envelope.envOverrides).toMatchObject({
      MULTIOPS_PROJECT_ID: 'mesh-default',
      MULTIOPS_AGENT_ID: 'coordinator',
      MULTIOPS_DAEMON_URL: address.httpUrl,
    });
    const cliPath = envelope.envOverrides?.MULTIOPS_CLI_PATH;
    expect(cliPath).toBeTruthy();
    expect(cliPath).toMatch(/cli\.js$/);
    expect(envelope.staticBriefMarkdown).toContain(`node "${cliPath}" team`);
    expect(envelope.envOverrides?.MULTIOPS_AGENT_TOKEN).toBe(
      mesh.getMemberToken('coordinator'),
    );
    expect(envelope.envOverrides?.MULTIOPS_TEAM_MCP_URL).toContain('/mcp/');
    expect(envelope.mcpEndpoints).toHaveLength(1);
    expect(envelope.mcpEndpoints?.[0]?.url).toBe(envelope.envOverrides?.MULTIOPS_TEAM_MCP_URL);
    expect(envelope.mcpEndpoints?.[0]?.bearerToken).toBe(
      envelope.envOverrides?.MULTIOPS_AGENT_TOKEN,
    );

    const after = await client.call<MeshSnapshotLike>(RPC_METHODS.MESH_SNAPSHOT, {
      projectId: 'mesh-default',
    });
    expect(after.nextSeq).toBe(3);
    expect(after.messages).toHaveLength(2);
    expect(after.messages[1]).toMatchObject({
      channel: 'board',
      fromAgentId: 'coordinator',
      subject: '成员回复',
    });
    expect(after.messages[1]!.body).toContain('@user coordinator turn 1 completed');
    const coordinatorAfter = after.members.find((member) => member.agentId === 'coordinator');
    expect(coordinatorAfter).toMatchObject({
      state: 'waiting',
      unreadCount: 0,
      providerSessionId: 'sess-coordinator-1',
      statusLine: '待命中',
    });
    expect(mesh.store.listDeliveriesForMember('coordinator').map((d) => d.status)).toEqual([
      'acked',
    ]);

    await waitFor(() => {
      const events = meshEvents(client, 'mesh-default');
      return (
        events.some((event) => event.kind === 'message.posted') &&
        events.some((event) => event.kind === 'router.wakeup_queued') &&
        events.some((event) => event.kind === 'router.wakeup_started') &&
        events.some((event) => event.kind === 'router.wakeup_completed')
      );
    });
    const events = meshEvents(client, 'mesh-default');
    const messageEvent = events.find(
      (event): event is Extract<MeshEvent, { kind: 'message.posted' }> =>
        event.kind === 'message.posted',
    );
    expect(messageEvent?.message.seq).toBe(1);
    const completedEvent = events.find(
      (event): event is Extract<MeshEvent, { kind: 'router.wakeup_completed' }> =>
        event.kind === 'router.wakeup_completed',
    );
    expect(completedEvent).toMatchObject({
      agentId: 'coordinator',
      outcome: 'completed',
      providerSessionId: 'sess-coordinator-1',
    });

    // The daemon is pure Agent Mesh: a legacy `executionMode: 'workflow'` request is coerced.
    const forced = await createTask(client, 'forced-mesh', 'workflow');
    expect(forced.meta.config.executionMode).toBe('mesh');
    const forcedRoster = await client.call<{ members: ProjectMember[] }>(RPC_METHODS.MESH_ROSTER, {
      projectId: 'forced-mesh',
    });
    expect(forcedRoster.members.map((member) => member.agentId).sort()).toEqual([
      'coordinator',
      'executor',
      'leader',
      'spec',
      'verifier',
    ]);
    const forcedSnapshot = await client.call<MeshSnapshotLike>(RPC_METHODS.MESH_SNAPSHOT, {
      projectId: 'forced-mesh',
    });
    expect(forcedSnapshot.templateId).toBe('standard-operator');
    expect(forcedSnapshot.routerState.paused).toBe(false);
    expect(forcedSnapshot.messages).toEqual([]);
    await waitFor(
      () =>
        meshEvents(client, 'forced-mesh').filter((event) => event.kind === 'member.added').length >= 4,
    );

    const missing = await expectRpcError(
      client.call(RPC_METHODS.MESH_SNAPSHOT, { projectId: 'missing-project' }),
      {
        code: JSON_RPC_ERROR_CODES.NOT_FOUND,
        data: { kind: 'mesh', meshCode: 'NOT_FOUND' },
      },
    );
    expect(missing.message).toContain('not found');
  });
});

describe('mesh daemon: spawn/stop permissions', () => {
  it('spawns members with worktree/branch defaults and enforces canSpawn', async () => {
    const fixture = await setupDaemon();
    const { server, client, harness } = fixture;
    await createTask(client, 'mesh-spawn');
    const mesh = await server.meshService.getMesh('mesh-spawn');
    const layout = server.workspaceManager.getLayout('mesh-spawn');

    const spawned = await client.call<{ member: ProjectMember; message?: MeshMessage }>(
      RPC_METHODS.MESH_MEMBER_SPAWN,
      {
        projectId: 'mesh-spawn',
        agentId: 'coder-2',
        displayName: '第二实现',
        roleSummary: '并行算子实现',
        brief: '实现 Softmax 算子',
      },
    );
    expect(spawned.member).toMatchObject({
      agentId: 'coder-2',
      displayName: '第二实现',
      roleSummary: '并行算子实现',
      state: 'waiting',
      harnessPresetId: 'qoder',
      branchId: 'mesh/mesh-spawn/coder-2',
      worktreePath: path.join(layout.taskDir, '.multiops-mesh', 'worktrees', 'coder-2'),
      permissions: { canSpawn: false, canFreezeSpec: false, canDeliver: false },
    });
    expect(spawned.member.parentAgentId).toBeUndefined();
    expect(spawned.message).toMatchObject({
      channel: 'direct',
      fromAgentId: 'user',
      toAgentIds: ['coder-2'],
      subject: '任务简报',
      body: '实现 Softmax 算子',
    });
    expect((await fs.stat(spawned.member.worktreePath)).isDirectory()).toBe(true);

    await mesh.waitForIdle(15_000);
    await sleep(20);
    const coder2Calls = harness.callsByAgent.get('coder-2') ?? [];
    expect(coder2Calls).toHaveLength(1);
    expect(coder2Calls[0]?.workingDirectory).toBe(spawned.member.worktreePath);
    expect(coder2Calls[0]?.perTurnPrompt).toContain('实现 Softmax 算子');
    expect(mesh.getMember('coder-2')).toMatchObject({ state: 'waiting', unreadCount: 0 });
    expect(mesh.store.listDeliveriesForMember('coder-2').map((d) => d.status)).toEqual(['acked']);

    // executor lacks canSpawn -> FORBIDDEN.
    const forbiddenSpawn = await expectRpcError(
      client.call(RPC_METHODS.MESH_MEMBER_SPAWN, {
        projectId: 'mesh-spawn',
        agentId: 'coder-3',
        roleSummary: '越权招募',
        brief: '不应成功',
        actorAgentId: 'executor',
      }),
      {
        code: JSON_RPC_ERROR_CODES.FORBIDDEN,
        data: { kind: 'mesh', meshCode: 'FORBIDDEN' },
      },
    );
    expect(forbiddenSpawn.message).toContain('lacks canSpawn permission');

    const duplicate = await expectRpcError(
      client.call(RPC_METHODS.MESH_MEMBER_SPAWN, {
        projectId: 'mesh-spawn',
        agentId: 'coder-2',
        roleSummary: '重复',
        brief: '重复招募',
      }),
      {
        code: JSON_RPC_ERROR_CODES.CONFLICT,
        data: { kind: 'mesh', meshCode: 'CONFLICT' },
      },
    );
    expect(duplicate.message).toContain('already exists');

    const forbiddenStop = await expectRpcError(
      client.call(RPC_METHODS.MESH_MEMBER_STOP, {
        projectId: 'mesh-spawn',
        agentId: 'coder-2',
        reason: '越权停止',
        actorAgentId: 'executor',
      }),
      {
        code: JSON_RPC_ERROR_CODES.FORBIDDEN,
        data: { kind: 'mesh', meshCode: 'FORBIDDEN' },
      },
    );
    expect(forbiddenStop.message).toContain('lacks canSpawn permission');

    const coder2Token = mesh.getMemberToken('coder-2');
    expect(mesh.authenticateAgentToken(coder2Token)).toBe('coder-2');
    const stopped = await client.call<{ member: ProjectMember }>(RPC_METHODS.MESH_MEMBER_STOP, {
      projectId: 'mesh-spawn',
      agentId: 'coder-2',
      reason: '任务取消',
    });
    expect(stopped.member).toMatchObject({
      agentId: 'coder-2',
      state: 'stopped',
      statusLine: '任务取消',
    });
    expect(mesh.authenticateAgentToken(coder2Token)).toBeUndefined();
    await expect(mesh.invokeTool('coder-2', 'team_roster', {})).rejects.toThrow(
      /stopped and cannot call/,
    );

    const roster = await client.call<{ members: ProjectMember[] }>(RPC_METHODS.MESH_ROSTER, {
      projectId: 'mesh-spawn',
    });
    expect(roster.members.find((member) => member.agentId === 'coder-2')?.state).toBe('stopped');

    await waitFor(() =>
      meshEvents(client, 'mesh-spawn').some(
        (event) => event.kind === 'member.added' && event.member.agentId === 'coder-2',
      ),
    );
  });
});

describe('mesh daemon: pause and resume', () => {
  it('aborts running turns on mesh.pause and drains unread messages on mesh.resume', async () => {
    const gate = deferred();
    const fixture = await setupDaemon({
      handler: async (_envelope, context) => {
        if (context.agentId === 'executor' && context.agentCallIndex === 1) {
          await gate.promise;
        }
        return {
          status: 'completed' as const,
          outputText: `${context.agentId} done`,
          providerSessionId: `sess-${context.agentId}-${context.agentCallIndex}`,
        };
      },
    });
    const { server, client, harness } = fixture;
    await createTask(client, 'mesh-pause');
    const mesh = await server.meshService.getMesh('mesh-pause');

    const posted = await client.call<{ message: MeshMessage }>(RPC_METHODS.MESH_POST, {
      projectId: 'mesh-pause',
      channel: 'direct',
      to: ['executor'],
      body: '@executor 开始长任务',
    });
    expect(posted.message.channel).toBe('direct');
    expect(posted.message.toAgentIds).toEqual(['executor']);

    await waitFor(() => (harness.callsByAgent.get('executor') ?? []).length === 1);
    await waitFor(() => mesh.getMember('executor')?.state === 'working');
    expect(mesh.store.listDeliveriesForMember('executor').map((d) => d.status)).toEqual([
      'delivered',
    ]);

    const paused = await client.call<{ projectId: string; routerState: MeshRouterConfig }>(
      RPC_METHODS.MESH_PAUSE,
      { projectId: 'mesh-pause', reason: '维护窗口' },
    );
    expect(paused.projectId).toBe('mesh-pause');
    expect(paused.routerState).toEqual({
      paused: true,
      maxConcurrentAgents: 4,
      maxAutoHops: 16,
    });
    expect(mesh.getMember('executor')).toMatchObject({ state: 'paused', unreadCount: 1 });
    expect(mesh.store.listDeliveriesForMember('executor').map((d) => d.status)).toEqual([
      'delivered',
    ]);
    expect((harness.callsByAgent.get('executor') ?? []).length).toBe(1);

    const pausedEvents = mesh.store.listEvents(0, 500);
    expect(
      pausedEvents.some(
        (event) => event.kind === 'router.paused' && event.reason === '维护窗口',
      ),
    ).toBe(true);
    expect(
      pausedEvents.some(
        (event) =>
          event.kind === 'router.wakeup_completed' &&
          event.agentId === 'executor' &&
          event.outcome === 'aborted',
      ),
    ).toBe(true);

    // New messages while paused never wake agents.
    await client.call(RPC_METHODS.MESH_POST, {
      projectId: 'mesh-pause',
      channel: 'board',
      body: '@executor 恢复前补充要求',
    });
    await sleep(30);
    expect((harness.callsByAgent.get('executor') ?? []).length).toBe(1);
    expect(mesh.getMember('executor')).toMatchObject({ state: 'paused', unreadCount: 2 });
    expect(mesh.store.listDeliveriesForMember('executor').map((d) => d.status)).toEqual([
      'delivered',
      'pending',
    ]);

    gate.resolve();
    await sleep(20);
    expect((harness.callsByAgent.get('executor') ?? []).length).toBe(1);

    const resumed = await client.call<{ routerState: MeshRouterConfig }>(
      RPC_METHODS.MESH_RESUME,
      { projectId: 'mesh-pause' },
    );
    expect(resumed.routerState.paused).toBe(false);
    await mesh.waitForIdle(15_000);
    await sleep(20);

    const coderCalls = harness.callsByAgent.get('executor') ?? [];
    expect(coderCalls).toHaveLength(2);
    expect(coderCalls[1]?.perTurnPrompt).toContain('开始长任务');
    expect(coderCalls[1]?.perTurnPrompt).toContain('恢复前补充要求');
    expect(coderCalls[1]?.resumeSessionId).toBeUndefined();
    expect(mesh.getMember('executor')).toMatchObject({
      state: 'waiting',
      unreadCount: 0,
      providerSessionId: 'sess-executor-2',
    });
    expect(mesh.store.listDeliveriesForMember('executor').map((d) => d.status)).toEqual([
      'acked',
      'acked',
    ]);
    const snapshot = await client.call<MeshSnapshotLike>(RPC_METHODS.MESH_SNAPSHOT, {
      projectId: 'mesh-pause',
    });
    expect(snapshot.routerState.paused).toBe(false);
    expect(
      mesh.store
        .listEvents(0, 500)
        .some((event) => event.kind === 'router.wakeup_queued' && event.reason === 'resume'),
    ).toBe(true);

    await waitFor(() => {
      const events = meshEvents(client, 'mesh-pause');
      return (
        events.some((event) => event.kind === 'router.paused') &&
        events.some((event) => event.kind === 'router.resumed')
      );
    });
  });
});

describe('mesh daemon: /team-api HTTP endpoint', () => {
  it('authenticates per-member tokens, maps actions, and rejects malformed requests', async () => {
    const fixture = await setupDaemon();
    const { server, address, client } = fixture;
    await createTask(client, 'mesh-http-api');
    const mesh = await server.meshService.getMesh('mesh-http-api');
    const coordinatorToken = mesh.getMemberToken('coordinator');
    const specToken = mesh.getMemberToken('spec');
    const coder1Token = mesh.getMemberToken('executor');

    const missingAuth = await callTeamApi(address, 'mesh-http-api', {
      body: { action: 'roster' },
    });
    expect(missingAuth.status).toBe(401);
    expect(missingAuth.json).toMatchObject({
      ok: false,
      error: 'Missing Authorization: Bearer <agent token>',
    });

    const wrongToken = await callTeamApi(address, 'mesh-http-api', {
      token: 'mesh-not-a-real-token',
      body: { action: 'roster' },
    });
    expect(wrongToken.status).toBe(401);
    expect(wrongToken.json).toMatchObject({ ok: false, error: 'Invalid agent token' });

    const mismatch = await callTeamApi(address, 'mesh-http-api', {
      token: coordinatorToken,
      agentHeader: 'spec',
      body: { action: 'roster' },
    });
    expect(mismatch.status).toBe(403);
    expect(mismatch.json.error).toBe('Agent token belongs to "@coordinator", not "spec"');

    const malformed = await callTeamApi(address, 'mesh-http-api', {
      token: coordinatorToken,
      rawBody: '{broken json',
    });
    expect(malformed.status).toBe(400);
    expect(malformed.json.error).toContain('Malformed JSON body');

    const nonObject = await callTeamApi(address, 'mesh-http-api', {
      token: coordinatorToken,
      rawBody: '[1,2,3]',
    });
    expect(nonObject.status).toBe(400);
    expect(nonObject.json.error).toContain('Request body must be a JSON object');

    const unknownAction = await callTeamApi(address, 'mesh-http-api', {
      token: coordinatorToken,
      body: { action: 'dance' },
    });
    expect(unknownAction.status).toBe(400);
    expect(unknownAction.json.error).toContain('Unknown team action "dance"');

    const getMethod = await callTeamApi(address, 'mesh-http-api', {
      method: 'GET',
      token: coordinatorToken,
    });
    expect(getMethod.status).toBe(405);
    expect(getMethod.headers.get('allow')).toBe('POST, OPTIONS');
    expect(getMethod.json.error).toBe('Method Not Allowed');

    const preflight = await fetch(`${address.httpUrl}/team-api/mesh-http-api`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:5173',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization,content-type',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*');

    const unknownProject = await callTeamApi(address, 'ghost-project', {
      token: coordinatorToken,
      body: { action: 'roster' },
    });
    expect(unknownProject.status).toBe(404);
    expect(String(unknownProject.json.error)).toContain('not found');

    const roster = await callTeamApi(address, 'mesh-http-api', {
      token: coordinatorToken,
      body: { action: 'roster' },
    });
    expect(roster.status).toBe(200);
    expect(roster.json).toMatchObject({ ok: true, action: 'roster' });
    expect(
      (roster.json.result as { members: Array<{ agentId: string }> }).members
        .map((member) => member.agentId)
        .sort(),
    ).toEqual(['coordinator', 'executor', 'leader', 'spec', 'verifier']);

    const status = await callTeamApi(address, 'mesh-http-api', {
      token: coordinatorToken,
      agentHeader: 'coordinator',
      body: { action: 'status', statusLine: 'HTTP 在线' },
    });
    expect(status.status).toBe(200);
    expect(status.json.result).toMatchObject({
      agentId: 'coordinator',
      statusLine: 'HTTP 在线',
    });
    expect(mesh.getMember('coordinator')?.statusLine).toBe('HTTP 在线');

    const send = await callTeamApi(address, 'mesh-http-api', {
      token: coordinatorToken,
      body: { action: 'send', to: ['spec'], subject: '定向', body: '请撰写规格' },
    });
    expect(send.status).toBe(200);
    const sentMessage = (send.json.result as { message: MeshMessage }).message;
    expect(sentMessage).toMatchObject({
      fromAgentId: 'coordinator',
      channel: 'direct',
      toAgentIds: ['spec'],
      subject: '定向',
    });
    await mesh.waitForIdle(15_000);
    await sleep(20);
    expect(mesh.getMember('spec')).toMatchObject({ state: 'waiting', unreadCount: 0 });

    const post = await callTeamApi(address, 'mesh-http-api', {
      token: coordinatorToken,
      body: { action: 'post', body: '@user 汇报进展' },
    });
    expect(post.status).toBe(200);
    expect((post.json.result as { message: MeshMessage }).message).toMatchObject({
      channel: 'board',
      toAgentIds: ['user'],
    });

    const read = await callTeamApi(address, 'mesh-http-api', {
      token: specToken,
      body: { action: 'read', scope: 'board', limit: 5 },
    });
    expect(read.status).toBe(200);
    const readResult = read.json.result as { scope: string; messages: MeshMessage[] };
    expect(readResult.scope).toBe('board');
    expect(readResult.messages.some((m) => m.body === '@user 汇报进展')).toBe(true);

    const forbiddenSpawn = await callTeamApi(address, 'mesh-http-api', {
      token: coder1Token,
      body: {
        action: 'spawn',
        agentId: 'coder-2',
        roleSummary: '越权',
        brief: '不应成功',
      },
    });
    expect(forbiddenSpawn.status).toBe(403);
    expect(String(forbiddenSpawn.json.error)).toContain(
      'FORBIDDEN: member "@executor" lacks canSpawn permission',
    );

    const askHuman = await callTeamApi(address, 'mesh-http-api', {
      token: coordinatorToken,
      body: { action: 'ask-human', question: '是否交付？', options: ['是', '否'] },
    });
    expect(askHuman.status).toBe(200);
    expect((askHuman.json.result as { message: MeshMessage }).message).toMatchObject({
      channel: 'direct',
      toAgentIds: ['user'],
      subject: '需要人工确认',
      requiresHumanReply: true,
    });
    expect(mesh.getMember('coordinator')?.statusLine).toBe('等待用户回复');

    const stop = await callTeamApi(address, 'mesh-http-api', {
      token: coordinatorToken,
      body: { action: 'stop', agentId: 'executor', reason: '完成' },
    });
    expect(stop.status).toBe(200);
    expect((stop.json.result as { member: ProjectMember }).member).toMatchObject({
      agentId: 'executor',
      state: 'stopped',
      statusLine: '完成',
    });
    const revoked = await callTeamApi(address, 'mesh-http-api', {
      token: coder1Token,
      body: { action: 'roster' },
    });
    expect(revoked.status).toBe(401);
    expect(revoked.json.error).toBe('Invalid agent token');
  });
});


function daemonContract(taskId: string): Record<string, unknown> {
  return {
    schemaVersion: '1.0',
    taskId,
    operatorName: 'RmsNorm',
    operatorCategory: 'normalization',
    mathSpec: 'y = x / sqrt(mean(x^2) + eps) * gamma',
    inputs: [
      { name: 'x', dtype: 'FP16', format: 'ND', targetShapes: [[1024]] },
      { name: 'gamma', dtype: 'FP16', format: 'ND', targetShapes: [[1024]] },
    ],
    outputs: [{ name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [[1024]] }],
    attributes: { eps: 1e-5 },
    theoreticalCost: { ops: 4096, minBytes: 8192, dominantUnit: 'vector' },
    accuracyPolicy: {
      tau: 1e-3,
      delta: 1e-3,
      eta: 1e-3,
      k: 2,
      kRmse: 2,
      epsRmse: 1e-3,
      epsEb: 1e-3,
      requireSanitizerZeroError: true,
    },
    deliveryMode: { kind: 'budget_optimal' },
    frozenFiles: {
      goldenScriptRelPath: 'golden_reference.py',
      testCasesRelPath: 'test_cases.json',
      manifestSha256: '0'.repeat(64),
    },
  };
}

function daemonTestCases(): Record<string, unknown> {
  return {
    randomSeed: 2026,
    cases: [
      { caseId: 'c0', category: 'normal', inputShapes: { x: [1024], gamma: [1024] } },
      { caseId: 'c1', category: 'tail', inputShapes: { x: [33], gamma: [1024] } },
    ],
  };
}

describe('mesh daemon: template inheritance and role model bindings', () => {
  it('inherits meshTemplate, role model/reasoningEffort and blackbox isolation into mesh.snapshot', async () => {
    const fixture = await setupDaemon();
    const { server, client } = fixture;
    const bindings = [
      {
        role: 'coordinator',
        instanceId: 'mesh-inherit-coordinator',
        presetId: 'claude-code',
        model: 'model-coordinator',
        reasoningEffort: 'high',
      },
      {
        role: 'stage1_design',
        instanceId: 'mesh-inherit-spec',
        presetId: 'qoder',
        model: 'model-spec',
        reasoningEffort: 'medium',
      },
      {
        role: 'stage2_leader',
        instanceId: 'mesh-inherit-leader',
        presetId: 'direct-llm-api',
        model: 'model-leader',
        reasoningEffort: 'high',
      },
      {
        role: 'stage2_subagent',
        instanceId: 'mesh-inherit-coder',
        presetId: 'qoder',
        model: 'model-coder',
        reasoningEffort: 'low',
      },
      {
        role: 'stage3_verify',
        instanceId: 'mesh-inherit-verifier',
        presetId: 'workbuddy',
        model: 'model-verifier',
        reasoningEffort: 'high',
      },
    ];
    const created = await createTask(client, 'mesh-inherit', undefined, {
      stage2StrategyId: 'forge-ascend-loop',
      meshTemplate: 'forgekernel-blackbox',
      roleBindings: bindings,
      strategyOptions: { referenceMode: 'blackbox' },
    });
    expect(created.meta.config.meshTemplate).toBe('forgekernel-blackbox');
    const layout = server.workspaceManager.getLayout('mesh-inherit');
    const snapshot = await client.call<MeshSnapshotLike>(RPC_METHODS.MESH_SNAPSHOT, {
      projectId: 'mesh-inherit',
    });
    expect(snapshot.templateId).toBe('forgekernel-blackbox');
    expect(snapshot.latestSpecVersion).toBeUndefined();
    expect(snapshot.candidates).toEqual([]);
    const members = new Map(snapshot.members.map((member) => [member.agentId, member]));
    expect(members.get('coordinator')).toMatchObject({
      harnessPresetId: 'claude-code',
      model: 'model-coordinator',
      reasoningEffort: 'high',
    });
    expect(members.get('spec')).toMatchObject({
      harnessPresetId: 'qoder',
      model: 'model-spec',
      reasoningEffort: 'medium',
    });
    expect(members.get('leader')).toMatchObject({
      harnessPresetId: 'direct-llm-api',
      model: 'model-leader',
      reasoningEffort: 'high',
    });
    expect(members.get('executor')).toMatchObject({
      harnessPresetId: 'qoder',
      model: 'model-coder',
      reasoningEffort: 'low',
    });
    expect(members.get('verifier')).toMatchObject({
      harnessPresetId: 'workbuddy',
      model: 'model-verifier',
      reasoningEffort: 'high',
    });

    const frozenDir = path.resolve(layout.frozenDir);
    const sealedDir = path.resolve(path.join(layout.stage2Dir, 'sealed'));
    for (const agentId of ['coordinator', 'spec', 'leader', 'executor', 'verifier']) {
      const member = members.get(agentId)!;
      expect(member.permissions.deniedReadPaths).toEqual(
        expect.arrayContaining([frozenDir, sealedDir]),
      );
      expect(member.permissions.deniedGlobs).toEqual(
        expect.arrayContaining([
          '**/sealed/**',
          '**/frozen/golden_reference.py',
          '**/ref_bin/**',
        ]),
      );
    }
    const mesh = await server.meshService.getMesh('mesh-inherit');
    const coderGet = (await mesh.invokeTool('executor', 'op_spec_get', {})) as Record<
      string,
      unknown
    >;
    expect(coderGet).toMatchObject({ available: false });

    expect(
      mesh.getTeamToolset('executor').tools.map((tool) => tool.name),
    ).toContain('op_sealed_source_read');
    await expect(mesh.invokeTool('executor', 'op_sealed_source_read', {})).rejects.toThrow(
      /FORBIDDEN: op_sealed_source_read rejected: isolated member "@executor" cannot read previous-generation sealed source/,
    );
  });

  it('inherits forgekernel-whitebox template with read-only sealed-source access and source reference mode', async () => {
    const fixture = await setupDaemon();
    const { server, address, client } = fixture;
    const created = await createTask(client, 'mesh-whitebox', undefined, {
      stage2StrategyId: 'forge-ascend-loop',
      meshTemplate: 'forgekernel-whitebox',
      strategyOptions: { referenceMode: 'blackbox' },
    });
    expect(created.meta.config.meshTemplate).toBe('forgekernel-whitebox');
    const layout = server.workspaceManager.getLayout('mesh-whitebox');
    const snapshot = await client.call<MeshSnapshotLike>(RPC_METHODS.MESH_SNAPSHOT, {
      projectId: 'mesh-whitebox',
    });
    expect(snapshot.templateId).toBe('forgekernel-whitebox');
    const members = new Map(snapshot.members.map((member) => [member.agentId, member]));
    const frozenDir = path.resolve(layout.frozenDir);
    const sealedDir = path.resolve(path.join(layout.stage2Dir, 'sealed'));
    for (const agentId of ['coordinator', 'spec', 'leader', 'executor', 'verifier']) {
      const member = members.get(agentId)!;
      expect(member.permissions.deniedReadPaths ?? []).not.toEqual(
        expect.arrayContaining([frozenDir]),
      );
      expect(member.permissions.deniedReadPaths ?? []).not.toEqual(
        expect.arrayContaining([sealedDir]),
      );
    }
    const coder = members.get('executor')!;
    expect(coder.permissions.deniedGlobs).toEqual(['**/frozen/golden_reference.py']);
    expect(coder.permissions.deniedGlobs).not.toContain('**/sealed/**');
    expect(members.get('coordinator')!.permissions.deniedGlobs ?? []).toEqual([]);

    const mesh = await server.meshService.getMesh('mesh-whitebox');
    expect(mesh.getTeamToolset('executor').tools.map((tool) => tool.name)).toContain(
      'op_sealed_source_read',
    );
    await expect(mesh.invokeTool('executor', 'op_sealed_source_read', {})).rejects.toThrow(
      /op_sealed_source_read rejected: no sealed generation is available yet/,
    );
    const coderToken = mesh.getMemberToken('executor');
    const viaHttp = await callTeamApi(address, 'mesh-whitebox', {
      token: coderToken,
      body: { action: 'op_sealed_source_read', listOnly: true },
    });
    expect(viaHttp.status).toBe(400);
    expect(String(viaHttp.json.error)).toContain('no sealed generation is available yet');
  });
});

describe('mesh daemon: operator gate tools over /team-api', () => {
  it('freezes specs via HTTP, gates permissions per member, verifies/delivers and projects snapshot fields', async () => {
    const fixture = await setupDaemon();
    const { server, address, client } = fixture;
    await createTask(client, 'mesh-ops');
    const mesh = await server.meshService.getMesh('mesh-ops');
    const layout = server.workspaceManager.getLayout('mesh-ops');
    const specToken = mesh.getMemberToken('spec');
    const coderToken = mesh.getMemberToken('executor');
    const verifierToken = mesh.getMemberToken('verifier');

    const initialSnapshot = await client.call<MeshSnapshotLike>(RPC_METHODS.MESH_SNAPSHOT, {
      projectId: 'mesh-ops',
    });
    expect(initialSnapshot.templateId).toBe('standard-operator');
    expect(initialSnapshot.latestSpecVersion).toBeUndefined();
    expect(initialSnapshot.candidates).toEqual([]);
    expect(initialSnapshot.bestCandidate).toBeUndefined();
    expect(initialSnapshot.specDetail).toBeUndefined();

    const forbiddenFreeze = await callTeamApi(address, 'mesh-ops', {
      token: coderToken,
      body: {
        action: 'op_spec_freeze',
        contract: daemonContract('mesh-ops'),
        goldenReference: 'def golden(x, gamma):\n    return x\n',
        testCases: daemonTestCases(),
      },
    });
    expect(forbiddenFreeze.status).toBe(403);
    expect(String(forbiddenFreeze.json.error)).toContain(
      'FORBIDDEN: member "@executor" lacks canFreezeSpec permission',
    );
    const forbiddenDeliver = await callTeamApi(address, 'mesh-ops', {
      token: coderToken,
      body: { action: 'op_deliver' },
    });
    expect(forbiddenDeliver.status).toBe(403);
    expect(String(forbiddenDeliver.json.error)).toContain(
      'FORBIDDEN: member "@executor" lacks canDeliver permission',
    );

    const freeze = await callTeamApi(address, 'mesh-ops', {
      token: specToken,
      body: {
        action: 'op_spec_freeze',
        contract: daemonContract('mesh-ops'),
        goldenReference: 'def golden(x, gamma):\n    return x\n',
        testCases: daemonTestCases(),
      },
    });
    expect(freeze.status).toBe(200);
    expect(freeze.json.result).toMatchObject({
      ok: true,
      version: 1,
      schemaVersion: '1.1',
      operatorName: 'RmsNorm',
      kernelLanguage: 'ascendc',
      caseCount: 2,
    });
    const checkpointAfterFreeze = await server.workspaceManager.loadCheckpoint('mesh-ops');
    expect(checkpointAfterFreeze.state).toBe('S2_SPEC_FROZEN');
    expect(checkpointAfterFreeze.frozenManifestSha256).toBeTruthy();
    const listAfterFreeze = await client.call<{
      tasks: Array<{ taskId: string; state: string }>;
    }>(RPC_METHODS.TASK_LIST);
    expect(listAfterFreeze.tasks.find((task) => task.taskId === 'mesh-ops')?.state).toBe(
      'S2_SPEC_FROZEN',
    );

    const afterFreeze = await client.call<MeshSnapshotLike>(RPC_METHODS.MESH_SNAPSHOT, {
      projectId: 'mesh-ops',
    });
    expect(afterFreeze.latestSpecVersion).toMatchObject({
      version: 1,
      operatorName: 'RmsNorm',
      kernelLanguage: 'ascendc',
      caseCount: 2,
      frozenByAgentId: 'spec',
    });
    expect(afterFreeze.candidates).toEqual([]);
    expect(afterFreeze.specDetail).toEqual({
      mathSpec: 'y = x / sqrt(mean(x^2) + eps) * gamma',
      inputs: [
        { name: 'x', dtype: 'FP16', targetShapes: [[1024]] },
        { name: 'gamma', dtype: 'FP16', targetShapes: [[1024]] },
      ],
      outputs: [{ name: 'y', dtype: 'FP16', targetShapes: [[1024]] }],
      testShapes: ['[1024]', '[33]'],
    });

    const specGet = await callTeamApi(address, 'mesh-ops', {
      token: coderToken,
      body: { action: 'op_spec_get' },
    });
    expect(specGet.status).toBe(200);
    expect(specGet.json.result).toMatchObject({
      available: true,
      version: 1,
      operatorName: 'RmsNorm',
      kernelLanguage: 'ascendc',
      caseCount: 2,
    });
    expect(
      (specGet.json.result as { frozenFiles: { goldenScriptRelPath: string } }).frozenFiles
        .goldenScriptRelPath,
    ).toBe('golden_reference.py');

    const init = await callTeamApi(address, 'mesh-ops', {
      token: coderToken,
      body: { action: 'op_init_workspace' },
    });
    expect(init.status).toBe(200);
    expect(init.json.result).toMatchObject({ ok: true, kernelLanguage: 'ascendc' });

    const build = await callTeamApi(address, 'mesh-ops', {
      token: coderToken,
      body: { action: 'ascend_build', clean: true },
    });
    expect(build.status).toBe(200);
    expect(build.json.result).toMatchObject({ ok: true });

    const verify = await callTeamApi(address, 'mesh-ops', {
      token: coderToken,
      body: { action: 'ascend_verify' },
    });
    expect(verify.status).toBe(200);
    expect(verify.json.result).toMatchObject({
      ok: true,
      verifyOk: true,
      antiCheatClean: true,
      candidateId: 'cand-executor-v1',
      specVersion: 1,
    });
    const checkpointAfterVerify = await server.workspaceManager.loadCheckpoint('mesh-ops');
    expect(checkpointAfterVerify.state).toBe('S3_SELF_ITERATING');
    const listAfterVerify = await client.call<{
      tasks: Array<{ taskId: string; state: string }>;
    }>(RPC_METHODS.TASK_LIST);
    expect(listAfterVerify.tasks.find((task) => task.taskId === 'mesh-ops')?.state).toBe(
      'S3_SELF_ITERATING',
    );

    const profile = await callTeamApi(address, 'mesh-ops', {
      token: coderToken,
      body: { action: 'ascend_profile' },
    });
    expect(profile.status).toBe(200);
    expect(profile.json.result).toMatchObject({ ok: true });
    expect(
      typeof (profile.json.result as { medianLatencyUs: unknown }).medianLatencyUs,
    ).toBe('number');
    const checkpointAfterProfile = await server.workspaceManager.loadCheckpoint('mesh-ops');
    expect(checkpointAfterProfile.state).toBe('S3_SELF_ITERATING');
    expect(checkpointAfterProfile.bestCandidate).toMatchObject({
      candidateId: 'cand-executor-v1',
      candidateRef: 'cand-executor-v1',
      metrics: {
        accuracyPassed: true,
        sanitizerZeroError: true,
      },
    });
    expect(checkpointAfterProfile.bestCandidate?.metrics.medianLatencyUs).toBeGreaterThan(0);
    const listAfterProfile = await client.call<{
      tasks: Array<{
        taskId: string;
        state: string;
        bestCandidate?: { candidateId: string; metrics: { medianLatencyUs?: number } };
      }>;
    }>(RPC_METHODS.TASK_LIST);
    const profileSummary = listAfterProfile.tasks.find((task) => task.taskId === 'mesh-ops');
    expect(profileSummary?.state).toBe('S3_SELF_ITERATING');
    expect(profileSummary?.bestCandidate?.candidateId).toBe('cand-executor-v1');
    expect(profileSummary?.bestCandidate?.metrics.medianLatencyUs).toBeGreaterThan(0);

    const afterProfile = await client.call<MeshSnapshotLike>(RPC_METHODS.MESH_SNAPSHOT, {
      projectId: 'mesh-ops',
    });
    expect(afterProfile.candidates).toHaveLength(1);
    expect(afterProfile.candidates?.[0]).toMatchObject({
      candidateId: 'cand-executor-v1',
      agentId: 'executor',
      specVersion: 1,
      verifyOk: true,
      antiCheatClean: true,
    });
    expect(afterProfile.bestCandidate).toMatchObject({
      candidateId: 'cand-executor-v1',
      specVersion: 1,
      verifyOk: true,
    });
    expect(afterProfile.bestCandidate?.medianLatencyUs).toBeGreaterThan(0);

    const deliver = await callTeamApi(address, 'mesh-ops', {
      token: verifierToken,
      body: { action: 'op_deliver', candidateId: 'cand-executor-v1' },
    });
    expect(deliver.status).toBe(200);
    expect(deliver.json.result).toMatchObject({
      ok: true,
      delivered: true,
      candidateId: 'cand-executor-v1',
      operatorName: 'RmsNorm',
      kernelLanguage: 'ascendc',
      specVersion: 1,
      deliveryDir: layout.deliveryDir,
    });
    await expect(
      fs.stat(path.join(layout.deliveryDir, 'verification_report.json')),
    ).resolves.toBeTruthy();
    const checkpointAfterDeliver = await server.workspaceManager.loadCheckpoint('mesh-ops');
    expect(checkpointAfterDeliver.state).toBe('S7_DELIVERED');
    expect(checkpointAfterDeliver.frozenManifestSha256).toBeTruthy();
    expect(checkpointAfterDeliver.bestCandidate).toMatchObject({
      candidateId: 'cand-executor-v1',
      branchId: expect.any(String),
      candidateRef: 'cand-executor-v1',
      metrics: {
        accuracyPassed: true,
        sanitizerZeroError: true,
      },
    });
    expect(checkpointAfterDeliver.bestCandidate?.metrics.medianLatencyUs).toBeGreaterThan(0);
    const listAfterDeliver = await client.call<{
      tasks: Array<{
        taskId: string;
        state: string;
        bestCandidate?: { candidateId: string; metrics: { medianLatencyUs?: number } };
      }>;
    }>(RPC_METHODS.TASK_LIST);
    const deliveredSummary = listAfterDeliver.tasks.find((task) => task.taskId === 'mesh-ops');
    expect(deliveredSummary?.state).toBe('S7_DELIVERED');
    expect(deliveredSummary?.bestCandidate?.candidateId).toBe('cand-executor-v1');
    expect(deliveredSummary?.bestCandidate?.metrics.medianLatencyUs).toBeGreaterThan(0);

    await waitFor(() =>
      meshEvents(client, 'mesh-ops').some(
        (event) =>
          event.kind === 'gate.delivered' &&
          event.candidateId === 'cand-executor-v1' &&
          event.agentId === 'verifier',
      ),
    );
    expect(
      meshEvents(client, 'mesh-ops').some(
        (event) => event.kind === 'gate.spec_frozen' && event.specVersion.version === 1,
      ),
    ).toBe(true);

    let cliBuffer = '';
    const cliCapture = {
      ctx: {
        stdout: {
          write(chunk: string): unknown {
            cliBuffer += chunk;
            return true;
          },
        },
      },
      text: () => cliBuffer,
    };
    const cliResult = await runTeamCommand(['op_spec_get', '--json'], {
      env: {
        MULTIOPS_DAEMON_URL: address.httpUrl,
        MULTIOPS_PROJECT_ID: 'mesh-ops',
        MULTIOPS_AGENT_ID: 'executor',
        MULTIOPS_AGENT_TOKEN: coderToken,
      },
      ...cliCapture.ctx,
    });
    expect(cliResult).toMatchObject({ action: 'op_spec_get', status: 200, ok: true });
    expect((cliResult.result as Record<string, unknown>).available).toBe(true);
    const parsed = JSON.parse(cliCapture.text()) as {
      ok: boolean;
      action: string;
      result: { available: boolean; version: number };
    };
    expect(parsed).toMatchObject({
      ok: true,
      action: 'op_spec_get',
      result: { available: true, version: 1 },
    });
  });
});

describe('mesh daemon: multiops team CLI fallback', () => {
  function captureStdout(): { ctx: { stdout: { write(chunk: string): unknown } }; text: () => string } {
    let buffer = '';
    return {
      ctx: {
        stdout: {
          write(chunk: string): unknown {
            buffer += chunk;
            return true;
          },
        },
      },
      text: () => buffer,
    };
  }

  it('drives roster/status/post/read/send/spawn/ask-human/stop through runTeamCommand', async () => {
    const fixture = await setupDaemon();
    const { server, address, client } = fixture;
    await createTask(client, 'mesh-cli');
    const mesh = await server.meshService.getMesh('mesh-cli');
    const coordinatorToken = mesh.getMemberToken('coordinator');
    const coder1Token = mesh.getMemberToken('executor');
    const baseEnv: Record<string, string> = {
      MULTIOPS_DAEMON_URL: address.httpUrl,
      MULTIOPS_PROJECT_ID: 'mesh-cli',
      MULTIOPS_AGENT_ID: 'coordinator',
      MULTIOPS_AGENT_TOKEN: coordinatorToken,
    };

    const helpCapture = captureStdout();
    const help = await runTeamCommand(['--help'], {
      env: baseEnv,
      ...helpCapture.ctx,
    });
    expect(help).toMatchObject({ action: 'help', status: 0, ok: true });
    expect(helpCapture.text()).toContain('Usage: multiops team');

    const rosterCapture = captureStdout();
    const rosterResult = await runTeamCommand(['roster'], {
      env: baseEnv,
      ...rosterCapture.ctx,
    });
    expect(rosterResult).toMatchObject({ action: 'roster', status: 200, ok: true });
    expect(rosterCapture.text()).toContain('@coordinator');
    expect(rosterCapture.text()).toContain('@spec');
    expect(rosterCapture.text()).toContain('@executor');
    expect(rosterCapture.text()).toContain('@verifier');

    const statusCapture = captureStdout();
    const statusResult = await runTeamCommand(['status', '总控在线'], {
      env: baseEnv,
      ...statusCapture.ctx,
    });
    expect(statusResult.status).toBe(200);
    expect(statusCapture.text()).toContain('@coordinator 状态已更新：总控在线');
    expect(mesh.getMember('coordinator')?.statusLine).toBe('总控在线');

    const postCapture = captureStdout();
    const postResult = await runTeamCommand(
      ['post', '--subject', '分工', '@spec 请撰写规格'],
      { env: baseEnv, ...postCapture.ctx },
    );
    expect(postResult.status).toBe(200);
    expect(postCapture.text()).toContain('[seq 1] @coordinator → @spec [分工]: @spec 请撰写规格');
    await mesh.waitForIdle(15_000);
    await sleep(20);
    expect(mesh.getMember('spec')).toMatchObject({ state: 'waiting', unreadCount: 0 });

    const readCapture = captureStdout();
    const readJson = await runTeamCommand(['read', '--scope', 'board', '--json'], {
      env: baseEnv,
      ...readCapture.ctx,
    });
    expect(readJson.status).toBe(200);
    const parsedRead = JSON.parse(readCapture.text()) as {
      ok: boolean;
      action: string;
      result: { messages: MeshMessage[] };
    };
    expect(parsedRead).toMatchObject({ ok: true, action: 'read' });
    expect(parsedRead.result.messages.some((m) => m.body === '@spec 请撰写规格')).toBe(true);

    const readHumanCapture = captureStdout();
    await runTeamCommand(['read', '--scope', 'board', '--limit', '1'], {
      env: baseEnv,
      ...readHumanCapture.ctx,
    });
    expect(readHumanCapture.text()).toContain(
      '[seq 1] @coordinator → @spec [分工]: @spec 请撰写规格',
    );

    const sendCapture = captureStdout();
    const sendResult = await runTeamCommand(['send', '--to', 'verifier', '请检查实现'], {
      env: baseEnv,
      ...sendCapture.ctx,
    });
    expect(sendResult.status).toBe(200);
    expect(sendCapture.text()).toContain('[seq 2] @coordinator → @verifier: 请检查实现');
    await mesh.waitForIdle(15_000);
    await sleep(20);

    const spawnCapture = captureStdout();
    const spawnResult = await runTeamCommand(
      [
        'spawn',
        '--agent-id',
        'coder-3',
        '--role-summary',
        '第三实现',
        '--brief',
        '实现 LayerNorm',
        '--display-name',
        '三号实现',
      ],
      { env: baseEnv, ...spawnCapture.ctx },
    );
    expect(spawnResult.status).toBe(200);
    const spawned = spawnResult.result as {
      member: ProjectMember;
      message?: MeshMessage;
    };
    expect(spawned.member).toMatchObject({
      agentId: 'coder-3',
      displayName: '三号实现',
      roleSummary: '第三实现',
      parentAgentId: 'coordinator',
      branchId: 'mesh/mesh-cli/coder-3',
    });
    expect(spawnCapture.text()).toContain('已招募 @coder-3');
    await mesh.waitForIdle(15_000);
    await sleep(20);
    expect(mesh.getMember('coder-3')).toMatchObject({ state: 'waiting', unreadCount: 0 });
    const coder3Token = mesh.getMemberToken('coder-3');

    const coder1Env: Record<string, string> = {
      ...baseEnv,
      MULTIOPS_AGENT_ID: 'executor',
      MULTIOPS_AGENT_TOKEN: coder1Token,
    };
    await expect(
      runTeamCommand(
        [
          'spawn',
          '--agent-id',
          'coder-4',
          '--role-summary',
          '越权',
          '--brief',
          '不应成功',
        ],
        { env: coder1Env, ...captureStdout().ctx },
      ),
    ).rejects.toThrow(/FORBIDDEN: member "@executor" lacks canSpawn permission/);

    await expect(
      runTeamCommand(['roster'], {
        env: { ...baseEnv, MULTIOPS_AGENT_ID: 'spec' },
        ...captureStdout().ctx,
      }),
    ).rejects.toThrow('Agent token belongs to "@coordinator", not "spec"');

    await expect(
      runTeamCommand(['roster'], {
        env: { MULTIOPS_AGENT_TOKEN: coordinatorToken },
        ...captureStdout().ctx,
      }),
    ).rejects.toThrow(/MULTIOPS_PROJECT_ID is required/);

    await expect(
      runTeamCommand(['dance'], { env: baseEnv, ...captureStdout().ctx }),
    ).rejects.toThrow(/Unknown team action "dance"/);

    const askCapture = captureStdout();
    const askResult = await runTeamCommand(
      ['ask-human', '--option', '通过', '--option', '驳回', '是否交付？'],
      { env: baseEnv, ...askCapture.ctx },
    );
    expect(askResult.status).toBe(200);
    const asked = askResult.result as { message: MeshMessage };
    expect(asked.message).toMatchObject({
      channel: 'direct',
      fromAgentId: 'coordinator',
      toAgentIds: ['user'],
      subject: '需要人工确认',
      requiresHumanReply: true,
    });
    expect(asked.message.body).toContain('是否交付？');
    expect(asked.message.body).toContain('1. 通过');
    expect(asked.message.body).toContain('2. 驳回');
    expect(askCapture.text()).toContain('[需要人工确认]');
    expect(mesh.getMember('coordinator')).toMatchObject({
      state: 'waiting',
      statusLine: '等待用户回复',
    });

    const stopCapture = captureStdout();
    const stopResult = await runTeamCommand(
      ['stop', '--agent-id', 'coder-3', '--reason', '任务完成'],
      { env: baseEnv, ...stopCapture.ctx },
    );
    expect(stopResult.status).toBe(200);
    expect((stopResult.result as { member: ProjectMember }).member).toMatchObject({
      agentId: 'coder-3',
      state: 'stopped',
      statusLine: '任务完成',
    });
    expect(stopCapture.text()).toContain('已停止 @coder-3');
    expect(mesh.authenticateAgentToken(coder3Token)).toBeUndefined();
    const revokedCall = await callTeamApi(address, 'mesh-cli', {
      token: coder3Token,
      body: { action: 'roster' },
    });
    expect(revokedCall.status).toBe(401);

    const finalRosterCapture = captureStdout();
    await runTeamCommand(['roster'], { env: baseEnv, ...finalRosterCapture.ctx });
    expect(finalRosterCapture.text()).toContain('@coder-3');
    expect(finalRosterCapture.text()).toContain('stopped');
    expect(finalRosterCapture.text()).toContain('任务完成');
    expect(finalRosterCapture.text()).toContain('@coordinator（总控，waiting');
    expect(finalRosterCapture.text()).toContain('等待用户回复');
  });
});

describe('mesh daemon: M5 flexibility and dynamic control', () => {
  it('spawns explicit roleProfile/workspaceMode members and applies workspaceWrite permissionMode', async () => {
    const fixture = await setupDaemon();
    const { server, client, harness } = fixture;
    await createTask(client, 'mesh-flex-spawn');
    const mesh = await server.meshService.getMesh('mesh-flex-spawn');
    const layout = server.workspaceManager.getLayout('mesh-flex-spawn');

    const tiling = await client.call<{ member: ProjectMember }>(RPC_METHODS.MESH_MEMBER_SPAWN, {
      projectId: 'mesh-flex-spawn',
      agentId: 'tiling-guru',
      roleProfile: 'custom',
      workspaceMode: 'isolated',
      roleSummary: '自定义分块专家',
      brief: '探索隔离 worktree 中的 tiling 方案',
      permissions: {
        canInitWorkspace: true,
        canBuildVerify: true,
        canRecordRag: true,
        workspaceWrite: true,
        isolationLevel: 'blackbox',
      },
    });
    expect(tiling.member).toMatchObject({
      agentId: 'tiling-guru',
      roleProfile: 'custom',
      workspaceMode: 'isolated',
      harnessPresetId: 'qoder',
      branchId: 'mesh/mesh-flex-spawn/tiling-guru',
      worktreePath: path.join(layout.taskDir, '.multiops-mesh', 'worktrees', 'tiling-guru'),
      permissions: {
        canSpawn: false,
        canFreezeSpec: false,
        canDeliver: false,
        canInitWorkspace: true,
        canBuildVerify: true,
        canSealBaseline: false,
        canRecordRag: true,
        workspaceWrite: true,
        isolationLevel: 'blackbox',
      },
    });
    await mesh.waitForIdle(15_000);
    await sleep(20);
    const tilingCall = harness.callsByAgent.get('tiling-guru')?.[0];
    expect(tilingCall?.permissionMode).toBe('workspace_write');
    expect(tilingCall?.workingDirectory).toBe(tiling.member.worktreePath);

    const profiler = await client.call<{ member: ProjectMember }>(RPC_METHODS.MESH_MEMBER_SPAWN, {
      projectId: 'mesh-flex-spawn',
      agentId: 'profiler-a',
      roleProfile: 'profiler',
      roleSummary: '性能剖析',
      brief: '读取榜单并给出瓶颈建议',
    });
    expect(profiler.member).toMatchObject({
      agentId: 'profiler-a',
      roleProfile: 'profiler',
      workspaceMode: 'inherit',
      worktreePath: layout.taskDir,
      permissions: {
        canSpawn: false,
        canFreezeSpec: false,
        canDeliver: false,
        canInitWorkspace: false,
        canBuildVerify: true,
        canSealBaseline: true,
        canRecordRag: true,
        workspaceWrite: false,
        isolationLevel: 'trusted',
      },
    });
    expect(profiler.member.branchId).toBeUndefined();
    await mesh.waitForIdle(15_000);
    await sleep(20);
    const profilerCall = harness.callsByAgent.get('profiler-a')?.[0];
    expect(profilerCall?.permissionMode).toBe('read_only');
    expect(profilerCall?.workingDirectory).toBe(layout.taskDir);
  });

  it('updates member config over RPC/team-api/CLI and extends router budget', async () => {
    const fixture = await setupDaemon();
    const { server, address, client, harness } = fixture;
    await createTask(client, 'mesh-flex-control');
    const mesh = await server.meshService.getMesh('mesh-flex-control');

    mesh.store.updateMemberState('executor', 'waiting', {
      providerSessionId: 'sess-rpc',
      model: 'old-model',
    });
    const updated = await client.call<{ member: ProjectMember }>(
      RPC_METHODS.MESH_MEMBER_UPDATE,
      {
        projectId: 'mesh-flex-control',
        agentId: 'executor',
        model: 'qwen-max',
        reasoningEffort: 'high',
      },
    );
    expect(updated.member).toMatchObject({
      agentId: 'executor',
      harnessPresetId: 'qoder',
      model: 'qwen-max',
      reasoningEffort: 'high',
      providerSessionId: 'sess-rpc',
    });

    const coordinatorToken = mesh.getMemberToken('coordinator');
    const switched = await callTeamApi(address, 'mesh-flex-control', {
      token: coordinatorToken,
      body: {
        action: 'switch_model',
        agentId: 'executor',
        harnessPresetId: 'qoder-next',
        model: null,
        reasoningEffort: null,
        reason: '切换 Harness 验证',
      },
    });
    expect(switched.status).toBe(200);
    const switchedMember = (switched.json.result as { member: Record<string, unknown> }).member;
    expect(switchedMember).toMatchObject({ harnessPresetId: 'qoder-next' });
    expect(switchedMember.model).toBeUndefined();
    expect(switchedMember.reasoningEffort).toBeUndefined();
    expect(switchedMember.providerSessionId).toBeUndefined();

    mesh.store.updateMemberState('executor', 'waiting', { providerSessionId: 'sess-cli' });
    let cliOut = '';
    const cliCaptureCtx = {
      stdout: {
        write(chunk: string): boolean {
          cliOut += chunk;
          return true;
        },
      },
    };
    const cliResult = await runTeamCommand(
      ['switch-model', '--agent-id', 'executor', '--model', 'cli-model'],
      {
        env: {
          MULTIOPS_DAEMON_URL: address.httpUrl,
          MULTIOPS_PROJECT_ID: 'mesh-flex-control',
          MULTIOPS_AGENT_ID: 'coordinator',
          MULTIOPS_AGENT_TOKEN: coordinatorToken,
        },
        ...cliCaptureCtx,
      },
    );
    expect(cliResult.status).toBe(200);
    expect(cliOut).toContain('已切换 @executor');
    expect(mesh.getMember('executor')).toMatchObject({
      harnessPresetId: 'qoder-next',
      model: 'cli-model',
      providerSessionId: 'sess-cli',
    });

    mesh.store.updateMemberState('executor', 'working');
    const conflict = await expectRpcError(
      client.call(RPC_METHODS.MESH_MEMBER_UPDATE, {
        projectId: 'mesh-flex-control',
        agentId: 'executor',
        model: 'blocked-model',
      }),
      {
        code: JSON_RPC_ERROR_CODES.CONFLICT,
        data: { kind: 'mesh', meshCode: 'CONFLICT' },
      },
    );
    expect(conflict.message).toContain('is working');
    mesh.store.updateMemberState('executor', 'waiting');

    await client.call<{ member: ProjectMember }>(RPC_METHODS.MESH_MEMBER_SPAWN, {
      projectId: 'mesh-flex-control',
      agentId: 'profiler-a',
      roleProfile: 'profiler',
      roleSummary: '性能剖析',
      brief: '等待后续分析',
    });
    await mesh.waitForIdle(15_000);
    await sleep(20);
    const selfForbidden = await expectRpcError(
      client.call(RPC_METHODS.MESH_MEMBER_UPDATE, {
        projectId: 'mesh-flex-control',
        agentId: 'profiler-a',
        roleProfile: 'coordinator',
        actorAgentId: 'profiler-a',
      }),
      {
        code: JSON_RPC_ERROR_CODES.FORBIDDEN,
        data: { kind: 'mesh', meshCode: 'FORBIDDEN' },
      },
    );
    expect(selfForbidden.message).toContain('cannot change its own');
    const peerForbidden = await expectRpcError(
      client.call(RPC_METHODS.MESH_MEMBER_UPDATE, {
        projectId: 'mesh-flex-control',
        agentId: 'spec',
        model: 'nope',
        actorAgentId: 'profiler-a',
      }),
      {
        code: JSON_RPC_ERROR_CODES.FORBIDDEN,
        data: { kind: 'mesh', meshCode: 'FORBIDDEN' },
      },
    );
    expect(peerForbidden.message).toContain('lacks canSpawn permission');

    await client.call(RPC_METHODS.MESH_PAUSE, {
      projectId: 'mesh-flex-control',
      reason: '人工暂停',
    });
    await client.call(RPC_METHODS.MESH_POST, {
      projectId: 'mesh-flex-control',
      body: '@spec 暂停后待处理的恢复消息',
    });
    await sleep(30);
    expect(mesh.store.getRouterState().paused).toBe(true);
    expect(mesh.getMember('spec')?.unreadCount).toBe(1);
    expect(harness.callsByAgent.get('spec')).toBeUndefined();

    const extended = await client.call<{
      projectId: string;
      routerState: MeshRouterConfig;
      awakenedAgentIds: string[];
    }>(RPC_METHODS.MESH_ROUTER_EXTEND, {
      projectId: 'mesh-flex-control',
      additionalHops: 8,
      reason: '继续任务',
    });
    expect(extended.projectId).toBe('mesh-flex-control');
    expect(extended.routerState).toEqual({
      paused: false,
      maxConcurrentAgents: 4,
      maxAutoHops: 24,
    });
    expect(extended.awakenedAgentIds).toContain('spec');
    await mesh.waitForIdle(15_000);
    await sleep(20);
    expect(harness.callsByAgent.get('spec')).toHaveLength(1);
    expect(harness.callsByAgent.get('spec')?.[0]?.perTurnPrompt).toContain(
      '暂停后待处理的恢复消息',
    );
    expect(mesh.getMember('spec')?.unreadCount).toBe(0);
    await waitFor(() =>
      meshEvents(client, 'mesh-flex-control').some(
        (event) => event.kind === 'router.progress_reset' && event.reason === '继续任务',
      ),
    );
  });
});


describe('mesh daemon: task summary workspaceDir projection', () => {
  it('projects workspaceDir from task meta config into task.list and task.get', async () => {
    const fixture = await setupDaemon();
    const { client, home } = fixture;
    const workspaceDir = path.join(home, 'demo-workspace');
    await createTask(client, 'mesh-ws-summary', undefined, { workspaceDir });
    await createTask(client, 'mesh-ws-default');

    const listed = await client.call<{
      tasks: Array<{ taskId: string; workspaceDir?: string }>;
    }>(RPC_METHODS.TASK_LIST);
    const byId = new Map(listed.tasks.map((task) => [task.taskId, task]));
    const listedWorkspaceDir = byId.get('mesh-ws-summary')?.workspaceDir;
    expect(listedWorkspaceDir).toBeDefined();
    expect(listedWorkspaceDir?.endsWith('demo-workspace')).toBe(true);
    expect(byId.get('mesh-ws-default')?.workspaceDir).toBeUndefined();

    const detail = await client.call<{
      taskId: string;
      meta: { config: { workspaceDir?: string } };
    }>(RPC_METHODS.TASK_GET, { taskId: 'mesh-ws-summary' });
    expect(detail.taskId).toBe('mesh-ws-summary');
    expect(detail.meta.config.workspaceDir).toBe(listedWorkspaceDir);
  });
});

describe('mesh daemon: task summary lifecycle self-heal', () => {
  it('projects a legacy S1 task with a delivery verification report as S7_DELIVERED', async () => {
    const fixture = await setupDaemon();
    const { client, server } = fixture;
    await createTask(client, 'mesh-legacy-delivered');
    await createTask(client, 'mesh-legacy-pending');

    const legacyLayout = server.workspaceManager.getLayout('mesh-legacy-delivered');
    await server.workspaceManager.saveCheckpoint('mesh-legacy-delivered', {
      schemaVersion: '1.0',
      taskId: 'mesh-legacy-delivered',
      lastSeq: 0,
      stageRevision: 0,
      state: 'S1_SPEC_DESIGNING',
      budgetUsage: { evalsUsed: 0, wallClockElapsedMs: 0, branchesCreated: 0 },
      evalLedgerBaseUsed: 0,
      reworkAttempt: 0,
      updatedAt: new Date().toISOString(),
    });
    await fs.mkdir(legacyLayout.deliveryDir, { recursive: true });
    await fs.writeFile(
      path.join(legacyLayout.deliveryDir, 'verification_report.json'),
      JSON.stringify({
        schemaVersion: '1.0',
        kind: 'mesh_delivery',
        taskId: 'mesh-legacy-delivered',
        candidateId: 'cand-legacy-1',
        candidate: {
          candidateId: 'cand-legacy-1',
          branchId: 'mesh/mesh-legacy-delivered/executor',
          medianLatencyUs: 123.4,
          speedupVsBase: 2.5,
        },
      }),
      'utf8',
    );

    const listed = await client.call<{
      tasks: Array<{
        taskId: string;
        state: string;
        bestCandidate?: {
          candidateId: string;
          branchId: string;
          candidateRef: string;
          metrics: { medianLatencyUs?: number; speedupVsBase?: number };
        };
      }>;
    }>(RPC_METHODS.TASK_LIST);
    const byId = new Map(listed.tasks.map((task) => [task.taskId, task]));
    expect(byId.get('mesh-legacy-delivered')).toMatchObject({
      state: 'S7_DELIVERED',
      bestCandidate: {
        candidateId: 'cand-legacy-1',
        branchId: 'mesh/mesh-legacy-delivered/executor',
        candidateRef: 'cand-legacy-1',
        metrics: {
          accuracyPassed: true,
          sanitizerZeroError: true,
          medianLatencyUs: 123.4,
          speedupVsBase: 2.5,
        },
      },
    });
    expect(byId.get('mesh-legacy-pending')?.state).toBe('S1_SPEC_DESIGNING');
    expect(byId.get('mesh-legacy-pending')?.bestCandidate).toBeUndefined();

    const onDisk = await server.workspaceManager.loadCheckpoint('mesh-legacy-delivered');
    expect(onDisk.state).toBe('S1_SPEC_DESIGNING');
  });
});
