import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentExecutionResult,
  AgentHarnessInstance,
  AgentSessionHandle,
  AgentTaskEnvelope,
  HarnessCapabilities,
} from '@multiops/contracts';
import { HttpMcpRelayServer } from '@multiops/ascend-toolchain';
import type { MeshDelivery, MeshEvent, MeshMessage } from '@multiops/contracts';
import { MeshStore, TaskWorkspaceManager, type TaskWorkspaceLayout } from '@multiops/workspace-manager';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ProjectAgentMesh,
  buildMeshPerTurnPrompt,
  createDefaultMeshMembers,
  listTeamToolDescriptors,
} from '../src/index.js';

const tempDirs: string[] = [];
const meshes: ProjectAgentMesh[] = [];
const relays: HttpMcpRelayServer[] = [];

afterEach(async () => {
  for (const mesh of meshes.splice(0)) {
    try {
      mesh.close();
    } catch {
      // ignore
    }
  }
  for (const relay of relays.splice(0)) {
    await relay.close().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    await fs
      .rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
      .catch(() => undefined);
  }
});

interface HarnessTurnContext {
  agentId: string;
  callIndex: number;
  agentCallIndex: number;
}

type HarnessHandler = (
  envelope: AgentTaskEnvelope,
  context: HarnessTurnContext,
) => AgentExecutionResult | Promise<AgentExecutionResult>;

class MockHarness implements AgentHarnessInstance {
  readonly instanceId = 'mock-agent-mesh-harness';
  readonly presetId = 'claude-code';
  readonly protocolDriver = 'stream-json' as const;
  readonly calls: AgentTaskEnvelope[] = [];
  readonly callsByAgent = new Map<string, AgentTaskEnvelope[]>();
  active = 0;
  maxActive = 0;
  readonly activeByAgent = new Map<string, number>();
  readonly maxByAgent = new Map<string, number>();

  constructor(private readonly handler?: HarnessHandler) {}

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
    return { ok: true, version: 'test' };
  }

  async execute<T = unknown>(envelope: AgentTaskEnvelope): Promise<AgentSessionHandle<T>> {
    const agentId = envelope.envOverrides?.MULTIOPS_AGENT_ID ?? 'unknown';
    this.calls.push(envelope);
    const callIndex = this.calls.length;
    const agentCalls = this.callsByAgent.get(agentId) ?? [];
    agentCalls.push(envelope);
    this.callsByAgent.set(agentId, agentCalls);
    const agentCallIndex = agentCalls.length;

    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    const agentActive = (this.activeByAgent.get(agentId) ?? 0) + 1;
    this.activeByAgent.set(agentId, agentActive);
    this.maxByAgent.set(agentId, Math.max(this.maxByAgent.get(agentId) ?? 0, agentActive));

    let settleResult!: (result: AgentExecutionResult) => void;
    const resultPromise = new Promise<AgentExecutionResult>((resolve) => {
      settleResult = resolve;
    });
    let settled = false;
    const finish = (result: AgentExecutionResult): void => {
      if (settled) return;
      settled = true;
      this.active -= 1;
      this.activeByAgent.set(agentId, (this.activeByAgent.get(agentId) ?? 1) - 1);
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
          if (this.handler) return this.handler(envelope, { agentId, callIndex, agentCallIndex });
          return {
            status: 'completed' as const,
            outputText: `${agentId} turn ${agentCallIndex} completed`,
            providerSessionId: `sess-${agentId}`,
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
    if (Date.now() > deadline) {
      throw new Error('waitFor timed out');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

interface MeshFixture {
  projectId: string;
  projectDir: string;
  layout: TaskWorkspaceLayout;
  store: MeshStore;
  mesh: ProjectAgentMesh;
  relay: HttpMcpRelayServer;
  harness: MockHarness;
  events: MeshEvent[];
}

async function createFixture(options: {
  projectId: string;
  handler?: HarnessHandler;
  seedMembers?: boolean;
  withRelay?: boolean;
  existingLayout?: TaskWorkspaceLayout;
  existingRelay?: HttpMcpRelayServer;
  store?: MeshStore;
  cliPath?: string;
}): Promise<MeshFixture> {
  const { projectId } = options;
  let layout = options.existingLayout;
  let projectDir: string;
  if (layout) {
    projectDir = path.dirname(layout.taskDir);
  } else {
    projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-agent-mesh-'));
    tempDirs.push(projectDir);
    layout = new TaskWorkspaceManager(projectDir).getLayout(projectId);
  }
  const events: MeshEvent[] = [];
  const store =
    options.store ??
    new MeshStore(layout, {
      onEvent: (event) => events.push(event),
    });
  const harness = new MockHarness(options.handler);
  let relay = options.existingRelay;
  if (!relay && options.withRelay !== false) {
    relay = new HttpMcpRelayServer();
    relays.push(relay);
    await relay.start({ host: '127.0.0.1', port: 0 });
  }
  if (options.seedMembers !== false && store.listMembers().length === 0) {
    for (const member of createDefaultMeshMembers({
      worktreePath: projectDir,
      harnessPresetId: 'claude-code',
    })) {
      store.upsertMember(member);
    }
  }
  const mesh = new ProjectAgentMesh({
    store,
    resolveHarness: () => harness,
    ...(relay ? { mcpRelay: relay } : {}),
    daemonUrl: 'http://127.0.0.1:4210',
    defaultWorktreeRoot: projectDir,
    defaultHarnessPresetId: 'claude-code',
    ...(options.cliPath ? { cliPath: options.cliPath } : {}),
  });
  meshes.push(mesh);
  return {
    projectId,
    projectDir,
    layout,
    store,
    mesh,
    relay: relay as HttpMcpRelayServer,
    harness,
    events,
  };
}

async function callTeamToolViaHttp(
  env: Record<string, string> | undefined,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const url = env?.MULTIOPS_TEAM_MCP_URL;
  const token = env?.MULTIOPS_AGENT_TOKEN;
  if (!url) throw new Error('Missing MULTIOPS_TEAM_MCP_URL in envOverrides');
  if (!token) throw new Error('Missing MULTIOPS_AGENT_TOKEN in envOverrides');
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
  });
  if (response.status !== 200) {
    throw new Error(`MCP HTTP ${response.status}: ${await response.text()}`);
  }
  const payload = (await response.json()) as {
    error?: unknown;
    result?: { isError?: boolean; structuredContent?: unknown; content?: Array<{ text?: string }> };
  };
  if (payload.error) throw new Error(`MCP error: ${JSON.stringify(payload.error)}`);
  if (payload.result?.isError) {
    throw new Error(payload.result.content?.[0]?.text ?? 'MCP tool call failed');
  }
  return payload.result?.structuredContent;
}

describe('agent mesh: reactive orchestration end to end', () => {
  it('wakes members through HTTP team_* MCP tools, carries hop/env/session context, and acks deliveries', async () => {
    let meshRef: ProjectAgentMesh | undefined;
    const fixture = await createFixture({
      projectId: 'mesh-e2e',
      handler: async (envelope, context) => {
        const env = envelope.envOverrides;
        const mesh = meshRef;
        if (!mesh) throw new Error('mesh not ready');
        if (context.agentId === 'coordinator' && context.agentCallIndex === 1) {
          await callTeamToolViaHttp(env, 'team_msg', {
            action: 'post',
            subject: '任务拆解',
            body: '@spec 请撰写 RmsNorm 规格与黄金用例',
          });
        } else if (context.agentId === 'spec' && context.agentCallIndex === 1) {
          await callTeamToolViaHttp(env, 'team_msg', {
            action: 'status',
            statusLine: '规格已冻结',
          });
          await callTeamToolViaHttp(env, 'team_msg', {
            action: 'send',
            to: 'leader',
            body: '规格已冻结，请核算 Roofline 并派发实现',
          });
        } else if (context.agentId === 'leader') {
          await callTeamToolViaHttp(env, 'team_msg', {
            action: 'status',
            statusLine: 'Roofline 已核算',
          });
          await callTeamToolViaHttp(env, 'team_msg', {
            action: 'send',
            to: 'executor',
            body: '请按冻结规格与优化指令实现 RmsNorm',
          });
        } else if (context.agentId === 'executor') {
          await callTeamToolViaHttp(env, 'team_msg', {
            action: 'status',
            statusLine: '实现完成',
          });
          await callTeamToolViaHttp(env, 'team_msg', {
            action: 'post',
            body: '@spec 请验收 RmsNorm 实现',
          });
        } else if (context.agentId === 'spec' && context.agentCallIndex === 2) {
          await callTeamToolViaHttp(env, 'team_msg', {
            action: 'send',
            to: ['coordinator'],
            body: '验收通过，可以交付',
          });
        } else if (context.agentId === 'coordinator' && context.agentCallIndex === 2) {
          await callTeamToolViaHttp(env, 'team_msg', {
            action: 'post',
            body: '@user RmsNorm 已验收通过并交付',
          });
        } else {
          throw new Error(`Unexpected harness turn for @${context.agentId}`);
        }
        return {
          status: 'completed' as const,
          outputText: `${context.agentId} done`,
          providerSessionId: `sess-${context.agentId}`,
        };
      },
    });
    meshRef = fixture.mesh;
    const { mesh, store, harness } = fixture;

    mesh.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      subject: '需求',
      body: '@coordinator 请启动 RmsNorm 算子任务',
    });
    await mesh.waitForIdle(15_000);
    await sleep(20);

    expect(harness.calls.map((envelope) => envelope.envOverrides?.MULTIOPS_AGENT_ID)).toEqual([
      'coordinator',
      'spec',
      'leader',
      'executor',
      'spec',
      'coordinator',
    ]);
    expect(harness.maxActive).toBeLessThanOrEqual(5);

    const messages: MeshMessage[] = store.listMessages();
    expect(
      messages.map((message) => ({
        from: message.fromAgentId,
        channel: message.channel,
        hop: message.hopCount,
        to: message.toAgentIds,
      })),
    ).toEqual([
      { from: 'user', channel: 'board', hop: 0, to: ['coordinator'] },
      { from: 'coordinator', channel: 'board', hop: 1, to: ['spec'] },
      { from: 'spec', channel: 'direct', hop: 2, to: ['leader'] },
      { from: 'leader', channel: 'direct', hop: 3, to: ['executor'] },
      { from: 'executor', channel: 'board', hop: 4, to: ['spec'] },
      { from: 'spec', channel: 'direct', hop: 5, to: ['coordinator'] },
      { from: 'coordinator', channel: 'board', hop: 6, to: ['user'] },
    ]);
    expect(messages[1]?.subject).toBe('任务拆解');
    expect(messages[6]?.body).toContain('@user');

    const coordinatorFirst = harness.calls[0]!;
    expect(coordinatorFirst.staticBriefMarkdown).toContain('Task ID: mesh-e2e');
    expect(coordinatorFirst.staticBriefMarkdown).toContain('team_msg');
    expect(coordinatorFirst.staticBriefMarkdown).toContain('multiops team');
    expect(coordinatorFirst.perTurnPrompt).toContain('最新成员花名册');
    expect(coordinatorFirst.perTurnPrompt).toContain('请启动 RmsNorm 算子任务');
    expect(coordinatorFirst.resumeSessionId).toBeUndefined();
    expect(coordinatorFirst.workingDirectory).toBeTruthy();
    expect(coordinatorFirst.permissionMode).toBe('read_only');
    expect(coordinatorFirst.envOverrides).toMatchObject({
      MULTIOPS_PROJECT_ID: 'mesh-e2e',
      MULTIOPS_AGENT_ID: 'coordinator',
      MULTIOPS_DAEMON_URL: 'http://127.0.0.1:4210',
    });
    expect(coordinatorFirst.envOverrides?.MULTIOPS_AGENT_TOKEN).toMatch(/^mesh-/);
    expect(coordinatorFirst.envOverrides?.MULTIOPS_TEAM_MCP_URL).toContain('/mcp/');
    expect(coordinatorFirst.mcpEndpoints).toHaveLength(1);
    const endpoint = coordinatorFirst.mcpEndpoints![0]!;
    expect(endpoint.url).toBe(coordinatorFirst.envOverrides?.MULTIOPS_TEAM_MCP_URL);
    expect(endpoint.bearerToken).toBe(coordinatorFirst.envOverrides?.MULTIOPS_AGENT_TOKEN);
    expect(endpoint.branchId).toBe('coordinator');
    expect([...endpoint.allowedTools].sort()).toEqual(
      listTeamToolDescriptors()
        .map((tool) => tool.name)
        .sort(),
    );

    const coordinatorSecond = harness.calls[5]!;
    expect(coordinatorSecond.resumeSessionId).toBe('sess-coordinator');
    expect(coordinatorSecond.perTurnPrompt).toContain('验收通过，可以交付');
    expect(coordinatorSecond.perTurnPrompt).not.toContain('请启动 RmsNorm 算子任务');
    expect(coordinatorSecond.envOverrides?.MULTIOPS_AGENT_TOKEN).toBe(
      coordinatorFirst.envOverrides?.MULTIOPS_AGENT_TOKEN,
    );

    // Distinct member tokens and branches across the roster.
    for (const call of harness.calls) {
      expect(call.mcpEndpoints?.[0]?.branchId).toBe(call.envOverrides?.MULTIOPS_AGENT_ID);
      expect(call.envOverrides?.MULTIOPS_AGENT_TOKEN).toMatch(/^mesh-/);
    }

    for (const member of store.listMembers()) {
      expect(member.state).toBe('waiting');
      expect(member.unreadCount).toBe(0);
      expect(member.providerSessionId).toBe(`sess-${member.agentId}`);
    }
    expect(store.getMember('spec')?.statusLine).toBe('规格已冻结');
    expect(store.getMember('leader')?.statusLine).toBe('Roofline 已核算');
    expect(store.getMember('executor')?.statusLine).toBe('实现完成');
    for (const agentId of ['coordinator', 'spec', 'leader', 'executor']) {
      const deliveries = store.listDeliveriesForMember(agentId);
      expect(deliveries.length).toBeGreaterThan(0);
      expect(deliveries.every((delivery) => delivery.status === 'acked')).toBe(true);
    }
    const userDeliveries = store.listDeliveriesForMember('user');
    expect(userDeliveries).toHaveLength(1);
    expect(userDeliveries[0]?.status).toBe('delivered');
    expect(store.listUnreadForMember('user')).toHaveLength(1);

    const completed = store
      .listEvents(0, 500)
      .filter((event): event is Extract<MeshEvent, { kind: 'router.wakeup_completed' }> =>
        event.kind === 'router.wakeup_completed',
      );
    expect(completed).toHaveLength(6);
    expect(completed.every((event) => event.outcome === 'completed')).toBe(true);
    expect(store.listEvents(0, 500).some((event) => event.kind === 'router.hop_limit_reached')).toBe(
      false,
    );
    expect(mesh.router.getRunningAgentIds()).toEqual([]);
  });

  it('exposes MULTIOPS_CLI_PATH and a node-runnable CLI fallback command in the static brief', async () => {
    const cliPath = path.join(os.tmpdir(), 'multiops-test-cli', 'cli.js');
    const fixture = await createFixture({ projectId: 'mesh-cli-fallback', cliPath });
    fixture.mesh.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@coordinator 验证 CLI 回退命令',
    });
    await fixture.mesh.waitForIdle(10_000);
    await sleep(20);
    expect(fixture.harness.calls).toHaveLength(1);
    const envelope = fixture.harness.calls[0]!;
    expect(envelope.envOverrides?.MULTIOPS_CLI_PATH).toBe(cliPath);
    expect(envelope.staticBriefMarkdown).toContain(`node "${cliPath}" team`);
    expect(envelope.staticBriefMarkdown).toContain('multiops team');
  });
});

describe('agent mesh: dynamic roster, permissions and human escalation', () => {
  it('spawns members with isolated worktrees, enforces permissions, and supports ask-human/read-only tools', async () => {
    let meshRef: ProjectAgentMesh | undefined;
    let spawnResult:
      | { member: { agentId: string; parentAgentId?: string; branchId?: string; worktreePath: string; permissions: Record<string, boolean> } }
      | undefined;
    const fixture = await createFixture({
      projectId: 'mesh-team',
      handler: async (envelope, context) => {
        const mesh = meshRef;
        if (!mesh) throw new Error('mesh not ready');
        if (context.agentId === 'coordinator' && context.agentCallIndex === 1) {
          spawnResult = (await mesh.invokeTool('coordinator', 'team_spawn', {
            agentId: 'coder-2',
            displayName: '第二实现',
            roleSummary: '并行算子实现',
            brief: '实现 Softmax 算子',
          })) as typeof spawnResult;
        } else if (context.agentId === 'coder-2') {
          await mesh.invokeTool('coder-2', 'team_status', { statusLine: 'Softmax 实现中' });
        }
        return {
          status: 'completed' as const,
          outputText: `${context.agentId} finished`,
          providerSessionId: `sess-${context.agentId}`,
        };
      },
    });
    meshRef = fixture.mesh;
    const { mesh, store, harness, projectDir } = fixture;

    mesh.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@coordinator 请招募一名并行实现成员',
    });
    await mesh.waitForIdle(15_000);
    await sleep(20);

    expect(spawnResult).toBeDefined();
    const spawned = spawnResult!.member;
    expect(spawned.agentId).toBe('coder-2');
    expect(spawned.parentAgentId).toBe('coordinator');
    expect(spawned.branchId).toBe('mesh/mesh-team/coder-2');
    expect(spawned.worktreePath).toBe(
      path.join(projectDir, '.multiops-mesh', 'worktrees', 'coder-2'),
    );
    expect(spawned.permissions).toMatchObject({
      canSpawn: false,
      canFreezeSpec: false,
      canDeliver: false,
    });
    const worktreeStat = await fs.stat(spawned.worktreePath);
    expect(worktreeStat.isDirectory()).toBe(true);

    const coder2 = store.getMember('coder-2');
    expect(coder2?.state).toBe('waiting');
    expect(coder2?.statusLine).toBe('Softmax 实现中');
    expect(coder2?.unreadCount).toBe(0);
    expect(store.listDeliveriesForMember('coder-2').map((delivery) => delivery.status)).toEqual([
      'acked',
    ]);
    const coder2Calls = harness.callsByAgent.get('coder-2') ?? [];
    expect(coder2Calls).toHaveLength(1);
    expect(coder2Calls[0]?.workingDirectory).toBe(spawned.worktreePath);
    expect(coder2Calls[0]?.perTurnPrompt).toContain('实现 Softmax 算子');
    expect(coder2Calls[0]?.staticBriefMarkdown).toContain('你的身份：@coder-2');
    expect(coder2Calls[0]?.envOverrides?.MULTIOPS_AGENT_TOKEN).not.toBe(
      harness.callsByAgent.get('coordinator')?.[0]?.envOverrides?.MULTIOPS_AGENT_TOKEN,
    );

    // Duplicate/invalid spawns fail fast.
    await expect(
      mesh.invokeTool('coordinator', 'team_spawn', {
        agentId: 'coder-2',
        roleSummary: '重复',
        brief: '重复招募',
      }),
    ).rejects.toThrow(/already exists/);
    await expect(
      mesh.spawnMember({
        agentId: 'bad id!',
        roleSummary: 'x',
        brief: 'y',
        actorAgentId: 'user',
      }),
    ).rejects.toThrow(/Invalid agentId/);
    await expect(
      mesh.spawnMember({
        agentId: 'coder-2',
        roleSummary: 'x',
        brief: 'y',
        actorAgentId: 'user',
      }),
    ).rejects.toThrow(/already exists/);

    // spawn/stop permissions.
    await expect(
      mesh.invokeTool('executor', 'team_spawn', {
        agentId: 'coder-3',
        roleSummary: '无权招募',
        brief: '不应成功',
      }),
    ).rejects.toThrow(/FORBIDDEN: member "@executor" lacks canSpawn permission/);
    await expect(
      mesh.invokeTool('executor', 'team_stop', { agentId: 'spec', reason: '越权' }),
    ).rejects.toThrow(/FORBIDDEN/);
    await expect(mesh.stopMember('spec', '越权', 'executor')).rejects.toThrow(/FORBIDDEN/);
    await expect(
      mesh.spawnMember({
        agentId: 'coder-3',
        roleSummary: 'x',
        brief: 'y',
        actorAgentId: 'executor',
        parentAgentId: 'executor',
      }),
    ).rejects.toThrow(/FORBIDDEN/);

    // Unknown member/tool errors.
    await expect(mesh.invokeTool('ghost', 'team_roster', {})).rejects.toThrow(
      /Unknown mesh member/,
    );
    await expect(mesh.invokeTool('coordinator', 'team_unknown', {})).rejects.toThrow(
      /Unknown team tool/,
    );

    // Read-only team_read while the router is paused never acks deliveries.
    const specCallsBefore = (harness.callsByAgent.get('spec') ?? []).length;
    const paused = await mesh.pauseAll('只读检查');
    expect(paused.paused).toBe(true);
    const sent = mesh.postMessage({
      fromAgentId: 'leader',
      channel: 'direct',
      to: ['spec'],
      body: '只读检查消息',
    });
    const readInbox = (await mesh.invokeTool('spec', 'team_read', { scope: 'inbox' })) as {
      scope: string;
      messages: MeshMessage[];
      unreadCount: number;
    };
    expect(readInbox.scope).toBe('inbox');
    expect(readInbox.messages.map((message) => message.body)).toContain('只读检查消息');
    expect(readInbox.unreadCount).toBe(1);
    expect(store.getMember('spec')?.unreadCount).toBe(1);
    expect(
      store.listDeliveriesForMember('spec').find((d) => d.messageId === sent.message.messageId)
        ?.status,
    ).toBe('pending');
    expect((harness.callsByAgent.get('spec') ?? []).length).toBe(specCallsBefore);

    const readBoard = (await mesh.invokeTool('spec', 'team_read', {
      scope: 'board',
      limit: 1,
    })) as { messages: MeshMessage[] };
    expect(readBoard.messages).toHaveLength(1);

    await mesh.resumeAll();
    await mesh.waitForIdle(15_000);
    await sleep(20);
    expect(store.getMember('spec')?.unreadCount).toBe(0);
    expect((harness.callsByAgent.get('spec') ?? []).length).toBe(specCallsBefore + 1);

    // team_ask_human posts a direct high-priority question to @user and parks the member.
    const askResult = (await mesh.invokeTool('spec', 'team_ask_human', {
      question: '验收是否通过？',
      options: ['通过', '驳回'],
    })) as { message: MeshMessage; deliveries: MeshDelivery[] };
    expect(askResult.message.channel).toBe('direct');
    expect(askResult.message.toAgentIds).toEqual(['user']);
    expect(askResult.message.subject).toBe('需要人工确认');
    expect(askResult.message.requiresHumanReply).toBe(true);
    expect(askResult.message.hopCount).toBe(0);
    expect(askResult.message.body).toContain('验收是否通过？');
    expect(askResult.message.body).toContain('1. 通过');
    expect(askResult.message.body).toContain('2. 驳回');
    expect(askResult.deliveries).toHaveLength(1);
    expect(askResult.deliveries[0]).toMatchObject({ agentId: 'user', status: 'delivered' });
    expect(store.getMember('spec')?.state).toBe('waiting');
    expect(store.getMember('spec')?.statusLine).toBe('等待用户回复');
    expect(store.getMember('spec')?.unreadCount).toBe(0);

    // Self-stop is allowed and revokes token + blocks further tool use.
    const specToken = mesh.getMemberToken('spec');
    expect(mesh.authenticateAgentToken(specToken)).toBe('spec');
    const roster = (await mesh.invokeTool('coordinator', 'team_roster')) as {
      members: Array<{ agentId: string; state: string }>;
    };
    expect(roster.members.map((member) => member.agentId).sort()).toEqual([
      'coder-2',
      'coordinator',
      'executor',
      'leader',
      'spec',
    ]);
    const stopped = (await mesh.invokeTool('spec', 'team_stop', {
      agentId: 'spec',
      reason: '工作结束',
    })) as { member: { state: string; statusLine: string } };
    expect(stopped.member.state).toBe('stopped');
    expect(stopped.member.statusLine).toBe('工作结束');
    expect(mesh.authenticateAgentToken(specToken)).toBeUndefined();
    await expect(mesh.invokeTool('spec', 'team_roster', {})).rejects.toThrow(
      /stopped and cannot call/,
    );
  });
});

describe('agent mesh: concurrency, serial rounds and hop fuse', () => {
  it('caps concurrent members and merges wakeups for a busy member into one serial next round', async () => {
    const capGate = deferred();
    const fixture = await createFixture({
      projectId: 'mesh-cap',
      handler: async (_envelope, context) => {
        if (context.agentCallIndex === 1) {
          await capGate.promise;
        }
        return {
          status: 'completed' as const,
          outputText: `${context.agentId} ok`,
          providerSessionId: `sess-${context.agentId}`,
        };
      },
    });
    const { mesh, store, harness } = fixture;
    store.updateRouterLimits({ maxConcurrentAgents: 2 });

    mesh.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@all 并行检查各自模块',
    });
    await waitFor(() => harness.calls.length === 2);
    expect(mesh.router.getRunningAgentIds()).toHaveLength(2);
    await sleep(30);
    expect(harness.calls.length).toBe(2);
    expect(harness.maxActive).toBe(2);

    capGate.resolve();
    await mesh.waitForIdle(15_000);
    await sleep(20);
    expect(harness.calls.length).toBe(4);
    expect(harness.maxActive).toBe(2);
    expect(new Set(harness.calls.map((call) => call.envOverrides?.MULTIOPS_AGENT_ID))).toEqual(
      new Set(['coordinator', 'spec', 'leader', 'executor']),
    );
    for (const member of store.listMembers()) {
      expect(member.state).toBe('waiting');
      expect(member.unreadCount).toBe(0);
      expect(store.listUnreadForMember(member.agentId)).toEqual([]);
    }
    expect(mesh.router.isIdle()).toBe(true);
  });

  it('keeps each member strictly serial and feeds queued messages into the next round', async () => {
    const firstTurnGate = deferred();
    const fixture = await createFixture({
      projectId: 'mesh-serial',
      handler: async (_envelope, context) => {
        if (context.agentId === 'coordinator' && context.agentCallIndex === 1) {
          await firstTurnGate.promise;
        }
        return {
          status: 'completed' as const,
          outputText: `${context.agentId} turn ok`,
          providerSessionId: `sess-${context.agentId}`,
        };
      },
    });
    const { mesh, store, harness } = fixture;

    mesh.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@coordinator 第一轮任务',
    });
    await waitFor(() => harness.calls.length === 1);
    expect(store.getMember('coordinator')?.state).toBe('working');

    mesh.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@coordinator 第二轮任务A',
    });
    mesh.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@coordinator 第二轮任务B',
    });
    await sleep(40);
    expect(harness.calls.length).toBe(1);
    expect(harness.maxByAgent.get('coordinator')).toBe(1);
    expect(store.getMember('coordinator')?.state).toBe('working');
    expect(store.getMember('coordinator')?.unreadCount).toBe(3);

    firstTurnGate.resolve();
    await mesh.waitForIdle(15_000);
    await sleep(20);

    const coordinatorCalls = harness.callsByAgent.get('coordinator') ?? [];
    expect(coordinatorCalls).toHaveLength(2);
    expect(harness.maxByAgent.get('coordinator')).toBe(1);
    expect(coordinatorCalls[0]?.perTurnPrompt).toContain('第一轮任务');
    expect(coordinatorCalls[0]?.perTurnPrompt).not.toContain('第二轮任务A');
    expect(coordinatorCalls[1]?.perTurnPrompt).toContain('第二轮任务A');
    expect(coordinatorCalls[1]?.perTurnPrompt).toContain('第二轮任务B');
    expect(coordinatorCalls[1]?.perTurnPrompt).not.toContain('第一轮任务');
    expect(coordinatorCalls[1]?.resumeSessionId).toBe('sess-coordinator');

    const coordinator = store.getMember('coordinator');
    expect(coordinator?.state).toBe('waiting');
    expect(coordinator?.unreadCount).toBe(0);
    expect(
      store
        .listDeliveriesForMember('coordinator')
        .every((delivery) => delivery.status === 'acked'),
    ).toBe(true);
  });

  it('trips the hop fuse on agent-origin messages without waking targets, then resets on human reply', async () => {
    let meshRef: ProjectAgentMesh | undefined;
    const fixture = await createFixture({
      projectId: 'mesh-fuse',
      handler: async (_envelope, context) => {
        const mesh = meshRef;
        if (!mesh) throw new Error('mesh not ready');
        if (context.agentId === 'coordinator' && context.agentCallIndex === 1) {
          await mesh.invokeTool('coordinator', 'team_post', { body: '@spec 请接手实现' });
        } else if (context.agentId === 'spec' && context.agentCallIndex === 1) {
          await mesh.invokeTool('spec', 'team_post', { body: '@coordinator 我已完成，请复查' });
        }
        return {
          status: 'completed' as const,
          outputText: `${context.agentId} ok`,
          providerSessionId: `sess-${context.agentId}`,
        };
      },
    });
    meshRef = fixture.mesh;
    const { mesh, store, harness, events } = fixture;
    store.updateRouterLimits({ maxAutoHops: 2 });

    mesh.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@coordinator 开始两跳熔断测试',
    });
    await mesh.waitForIdle(15_000);
    await sleep(30);

    expect(harness.calls.map((envelope) => envelope.envOverrides?.MULTIOPS_AGENT_ID)).toEqual([
      'coordinator',
      'spec',
    ]);
    expect(mesh.router.isIdle()).toBe(true);

    const allEvents = store.listEvents(0, 500);
    const hopLimit = allEvents.filter(
      (event): event is Extract<MeshEvent, { kind: 'router.hop_limit_reached' }> =>
        event.kind === 'router.hop_limit_reached',
    );
    expect(hopLimit).toHaveLength(1);
    expect(hopLimit[0]).toMatchObject({
      fromAgentId: 'spec',
      toAgentIds: ['coordinator'],
      hopCount: 2,
    });

    const alert = store
      .listMessages()
      .find((message) => message.fromAgentId === 'system' && message.subject === '自动唤醒跳数熔断');
    expect(alert).toBeDefined();
    expect(alert?.channel).toBe('board');
    expect(alert?.toAgentIds).toEqual(['user']);
    expect(alert?.mentions).toEqual(['user']);
    expect(alert?.requiresHumanReply).toBe(true);
    expect(alert?.body).toContain('@user');
    expect(alert?.body).toContain('来自 spec → coordinator');
    // The fuse alert must not create unread deliveries or wakeups for agents.
    expect(store.getMember('coordinator')?.unreadCount).toBe(1);
    expect(store.listUnreadForMember('coordinator').map((message) => message.fromAgentId)).toEqual([
      'spec',
    ]);
    expect(harness.calls.length).toBe(2);

    // A human reply resets the hop counter and wakes the coordinator with the pending message.
    mesh.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@coordinator 人工介入，请继续处理',
    });
    await mesh.waitForIdle(15_000);
    await sleep(20);
    expect(harness.calls.map((envelope) => envelope.envOverrides?.MULTIOPS_AGENT_ID)).toEqual([
      'coordinator',
      'spec',
      'coordinator',
    ]);
    const humanResume = harness.calls[2]!;
    expect(humanResume.perTurnPrompt).toContain('人工介入，请继续处理');
    expect(humanResume.perTurnPrompt).toContain('我已完成，请复查');
    expect(store.getMember('coordinator')?.unreadCount).toBe(0);
    expect(store.getMember('coordinator')?.state).toBe('waiting');
    const latestHopEvents = store
      .listEvents(0, 500)
      .filter((event) => event.kind === 'router.hop_limit_reached');
    expect(latestHopEvents).toHaveLength(1);
    expect(events.some((event) => event.kind === 'router.hop_limit_reached')).toBe(true);
  });
});

describe('agent mesh: pause, restart and resume', () => {
  it('persists paused state across close/reopen and resumes unread messages after pauseAll', async () => {
    const gate = deferred();
    const first = await createFixture({
      projectId: 'mesh-pause',
      handler: async (_envelope, context) => {
        if (context.agentId === 'executor' && context.agentCallIndex === 1) {
          await gate.promise;
        }
        return {
          status: 'completed' as const,
          outputText: `${context.agentId} ok`,
          providerSessionId: `sess-${context.agentId}`,
        };
      },
    });
    const { mesh, store, harness } = first;

    mesh.postMessage({
      fromAgentId: 'user',
      channel: 'direct',
      to: ['executor'],
      body: '@executor 开始长时间实现任务',
    });
    await waitFor(() => harness.calls.length === 1);
    await waitFor(() => store.getMember('executor')?.state === 'working');
    expect(store.listDeliveriesForMember('executor').map((d) => d.status)).toEqual(['delivered']);

    const paused = await mesh.pauseAll('维护窗口');
    expect(paused.paused).toBe(true);
    expect(store.getMember('executor')?.state).toBe('paused');
    expect(store.getMember('executor')?.unreadCount).toBe(1);
    expect(store.listDeliveriesForMember('executor').map((d) => d.status)).toEqual(['delivered']);
    expect(harness.calls.length).toBe(1);
    const eventsBeforeRestart = store.listEvents(0, 500);
    expect(eventsBeforeRestart.some((event) => event.kind === 'router.paused')).toBe(true);
    expect(
      eventsBeforeRestart.some(
        (event) =>
          event.kind === 'router.wakeup_completed' && event.agentId === 'executor' && event.outcome === 'aborted',
      ),
    ).toBe(true);

    const layout = first.layout;
    const relay = first.relay;
    mesh.close();
    gate.resolve();

    const second = await createFixture({
      projectId: 'mesh-pause',
      existingLayout: layout,
      existingRelay: relay,
      seedMembers: false,
      handler: async (_envelope, context) => ({
        status: 'completed' as const,
        outputText: `${context.agentId} resumed`,
        providerSessionId: `sess-${context.agentId}-resumed`,
      }),
    });
    const mesh2 = second.mesh;
    const store2 = second.store;
    const harness2 = second.harness;

    expect(store2.getRouterState().paused).toBe(true);
    expect(store2.getMember('executor')?.state).toBe('paused');
    expect(store2.getMember('executor')?.unreadCount).toBe(1);
    expect(store2.listDeliveriesForMember('executor').map((d) => d.status)).toEqual(['delivered']);

    // Messages posted while the persisted router is paused do not wake anyone.
    mesh2.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@executor 恢复前的补充要求',
    });
    await sleep(30);
    expect(harness2.calls.length).toBe(0);
    expect(store2.getMember('executor')?.unreadCount).toBe(2);
    expect(store2.listDeliveriesForMember('executor').map((d) => d.status)).toEqual([
      'delivered',
      'pending',
    ]);
    expect(mesh2.router.isIdle()).toBe(true);

    const resumed = await mesh2.resumeAll();
    expect(resumed.paused).toBe(false);
    await mesh2.waitForIdle(15_000);
    await sleep(20);

    expect(harness2.calls.length).toBe(1);
    expect(harness2.calls[0]?.envOverrides?.MULTIOPS_AGENT_ID).toBe('executor');
    expect(harness2.calls[0]?.perTurnPrompt).toContain('开始长时间实现任务');
    expect(harness2.calls[0]?.perTurnPrompt).toContain('恢复前的补充要求');
    expect(harness2.calls[0]?.resumeSessionId).toBeUndefined();

    const coder = store2.getMember('executor');
    expect(coder?.state).toBe('waiting');
    expect(coder?.unreadCount).toBe(0);
    expect(coder?.providerSessionId).toBe('sess-executor-resumed');
    expect(store2.listDeliveriesForMember('executor').map((d) => d.status)).toEqual([
      'acked',
      'acked',
    ]);

    const eventsAfter = store2.listEvents(0, 500);
    expect(eventsAfter.some((event) => event.kind === 'router.paused')).toBe(true);
    expect(eventsAfter.some((event) => event.kind === 'router.resumed')).toBe(true);
    expect(
      eventsAfter.some(
        (event) => event.kind === 'router.wakeup_queued' && event.reason === 'resume',
      ),
    ).toBe(true);
    expect(
      eventsAfter.some(
        (event) =>
          event.kind === 'router.wakeup_completed' &&
          event.agentId === 'executor' &&
          event.outcome === 'completed' &&
          event.providerSessionId === 'sess-executor-resumed',
      ),
    ).toBe(true);
  });
});

describe('agent mesh: per-turn identity anchoring', () => {
  it('anchors the current member identity at the top of per-turn prompts while staying backward compatible', async () => {
    const { mesh, store, harness } = await createFixture({
      projectId: 'identity-anchor',
      withRelay: false,
    });
    const roster = store.listMembers();
    const executor = store.getMember('executor');
    expect(executor).toBeDefined();

    const anchored = buildMeshPerTurnPrompt(roster, [], store, executor!);
    expect(anchored.startsWith('## 当前会话身份\n')).toBe(true);
    expect(anchored).toContain('你是 @executor');
    expect(anchored).toContain(executor!.displayName);
    expect(anchored).toContain(executor!.roleSummary || '项目成员');
    expect(anchored.indexOf('## 当前会话身份')).toBeLessThan(
      anchored.indexOf('## 当前项目实时状态'),
    );
    expect(anchored.indexOf('## 当前会话身份')).toBeLessThan(
      anchored.indexOf('## 最新成员花名册'),
    );

    const legacy = buildMeshPerTurnPrompt(roster, [], store);
    expect(legacy.startsWith('## 当前项目实时状态')).toBe(true);
    expect(legacy).not.toContain('## 当前会话身份');
    expect(
      buildMeshPerTurnPrompt(roster, [], undefined, executor!).startsWith('## 当前会话身份'),
    ).toBe(true);

    mesh.postMessage({
      fromAgentId: 'user',
      channel: 'direct',
      to: ['executor'],
      body: '请开始实现当前任务',
    });
    await mesh.waitForIdle(15_000);
    const executorEnvelope = harness.callsByAgent.get('executor')?.[0];
    expect(executorEnvelope?.perTurnPrompt.startsWith('## 当前会话身份\n')).toBe(true);
    expect(executorEnvelope?.perTurnPrompt).toContain('你是 @executor');
  });
});
