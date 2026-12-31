import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { MeshEvent, ProjectMemberInput } from '@multiops/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MeshNotFoundError,
  MeshStore,
  MeshValidationError,
  TaskWorkspaceManager,
  effectiveCandidateLatencyUs,
  extractMentions,
  isMeshSqliteAvailable,
  type MeshStoreOptions,
  type TaskWorkspaceLayout,
} from '../src/index.js';

const tempDirs: string[] = [];
const openStores: MeshStore[] = [];

function openStore(layout: TaskWorkspaceLayout, options?: MeshStoreOptions): MeshStore {
  const store = new MeshStore(layout, options);
  openStores.push(store);
  return store;
}

async function createLayout(taskId = 'mesh-project'): Promise<TaskWorkspaceLayout> {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-mesh-store-'));
  tempDirs.push(baseDir);
  return new TaskWorkspaceManager(baseDir).getLayout(taskId);
}

function makeMember(agentId: string, overrides: Partial<ProjectMemberInput> = {}): ProjectMemberInput {
  return {
    agentId,
    displayName: agentId,
    roleSummary: `${agentId} role`,
    harnessPresetId: 'claude-code',
    worktreePath: path.join('/workspace', agentId),
    state: 'waiting',
    statusLine: 'idle',
    permissions: { canSpawn: false, canFreezeSpec: false, canDeliver: false },
    ...overrides,
  };
}

function seedRoster(store: MeshStore): void {
  store.upsertMember(
    makeMember('coordinator', {
      displayName: '总控',
      permissions: { canSpawn: true, canFreezeSpec: true, canDeliver: true },
    }),
  );
  store.upsertMember(makeMember('spec', { displayName: '规格' }));
  store.upsertMember(makeMember('coder-1', { displayName: '实现' }));
  store.upsertMember(makeMember('verifier', { displayName: '验收' }));
}

afterEach(async () => {
  for (const store of openStores.splice(0)) {
    try {
      store.close();
    } catch {
      // ignore
    }
  }
  for (const dir of tempDirs.splice(0)) {
    await fs
      .rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
      .catch(() => undefined);
  }
});

describe('mesh store: mention parsing', () => {
  it('extracts known agents plus @all/@user, dedupes, and ignores emails', () => {
    const ids = ['coordinator', 'spec', 'coder-1'];
    expect(extractMentions('hi @coordinator and @all, ping @user', ids)).toEqual([
      'coordinator',
      'all',
      'user',
    ]);
    expect(extractMentions('mail alice@coordinator.com or bob@spec.org', ids)).toEqual([]);
    expect(extractMentions('@ghost @spec @spec @coder-1!', ids)).toEqual(['spec', 'coder-1']);
    expect(extractMentions('(@user) @all', ids)).toEqual(['user', 'all']);
    expect(extractMentions('no mentions here', ids)).toEqual([]);
  });
});

describe('mesh store: member roster', () => {
  it('supports member CRUD, state/status/session updates, and emits events', async () => {
    const layout = await createLayout();
    const events: MeshEvent[] = [];
    const store = openStore(layout, { onEvent: (event) => events.push(event) });

    const coordinator = store.upsertMember(
      makeMember('coordinator', {
        permissions: { canSpawn: true, canFreezeSpec: true, canDeliver: true },
      }),
    );
    expect(coordinator.unreadCount).toBe(0);
    expect(coordinator.createdAt).toBeTruthy();
    expect(coordinator.updatedAt).toBeTruthy();

    const initialSpec = store.upsertMember(makeMember('spec'));
    expect(store.listMembers().map((member) => member.agentId).sort()).toEqual([
      'coordinator',
      'spec',
    ]);
    expect(events.map((event) => event.kind)).toEqual(['member.added', 'member.added']);

    const working = store.updateMemberState('spec', 'working', { statusLine: 'thinking' });
    expect(working.state).toBe('working');
    expect(working.statusLine).toBe('thinking');
    const lastUpdate = events.at(-1);
    expect(lastUpdate?.kind).toBe('member.updated');
    if (lastUpdate?.kind === 'member.updated') {
      expect(lastUpdate.previousState).toBe('waiting');
    }

    expect(store.updateMemberStatusLine('spec', '设计完成').statusLine).toBe('设计完成');
    expect(store.setMemberProviderSession('spec', 'sess-1').providerSessionId).toBe('sess-1');

    const upserted = store.upsertMember(
      makeMember('spec', { displayName: '规格设计', statusLine: '待命中' }),
    );
    expect(upserted.displayName).toBe('规格设计');
    expect(upserted.createdAt).toBe(initialSpec.createdAt);
    expect(upserted.statusLine).toBe('待命中');
    expect(store.getMember('spec')?.providerSessionId).toBe('sess-1');

    expect(() => store.updateMemberState('ghost', 'working')).toThrow(MeshNotFoundError);
    expect(() => store.updateMemberStatusLine('ghost', 'x')).toThrow(MeshNotFoundError);

    expect(store.removeMember('spec')).toBe(true);
    expect(store.removeMember('spec')).toBe(false);
    expect(store.getMember('spec')).toBeUndefined();
    expect(events.at(-1)?.kind).toBe('member.removed');

    const persisted = store.listEvents(0, 200);
    expect(persisted.length).toBe(events.length);
    expect(persisted.map((event) => event.eventSeq)).toEqual(
      events.map((event) => event.eventSeq),
    );
  });
});

describe('mesh store: messages, mentions, deliveries', () => {
  it('routes board messages via mentions and direct messages via explicit recipients', async () => {
    const layout = await createLayout();
    const store = openStore(layout);
    seedRoster(store);

    const human = store.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@coordinator @spec 请评估需求',
      hopCount: 7,
    });
    expect(human.message.seq).toBe(1);
    expect(human.message.hopCount).toBe(0);
    expect(human.message.mentions).toEqual(['coordinator', 'spec']);
    expect(human.message.toAgentIds).toEqual(['coordinator', 'spec']);
    expect(human.deliveries.map((delivery) => delivery.agentId)).toEqual(['coordinator', 'spec']);
    expect(human.deliveries.every((delivery) => delivery.status === 'pending')).toBe(true);
    expect(store.getMember('coordinator')?.unreadCount).toBe(1);
    expect(store.getMember('spec')?.unreadCount).toBe(1);
    expect(store.getMember('coder-1')?.unreadCount).toBe(0);

    const broadcast = store.postMessage({
      fromAgentId: 'coordinator',
      channel: 'board',
      body: '@all 请同步状态',
    });
    expect(broadcast.message.toAgentIds).toEqual(['spec', 'coder-1', 'verifier']);
    expect(store.getMember('coordinator')?.unreadCount).toBe(1);
    expect(store.getMember('spec')?.unreadCount).toBe(2);
    expect(store.getMember('coder-1')?.unreadCount).toBe(1);
    expect(store.getMember('verifier')?.unreadCount).toBe(1);

    const emailMention = store.postMessage({
      fromAgentId: 'spec',
      channel: 'board',
      body: 'contact foo@coder-1.com then @verifier check',
    });
    expect(emailMention.message.mentions).toEqual(['verifier']);
    expect(emailMention.message.toAgentIds).toEqual(['verifier']);
    expect(store.getMember('coder-1')?.unreadCount).toBe(1);
    expect(store.getMember('verifier')?.unreadCount).toBe(2);

    const userAlert = store.postMessage({
      fromAgentId: 'coordinator',
      channel: 'board',
      body: '@user 需要确认',
      requiresHumanReply: true,
    });
    expect(userAlert.message.toAgentIds).toEqual(['user']);
    expect(userAlert.message.requiresHumanReply).toBe(true);
    expect(userAlert.deliveries).toHaveLength(1);
    expect(userAlert.deliveries[0]?.status).toBe('delivered');
    expect(userAlert.deliveries[0]?.deliveredAt).toBeTruthy();

    const silent = store.postMessage({
      fromAgentId: 'coordinator',
      channel: 'board',
      body: '记录一下，无提及',
    });
    expect(silent.message.toAgentIds).toEqual([]);
    expect(silent.deliveries).toEqual([]);

    const direct = store.postMessage({
      fromAgentId: 'spec',
      channel: 'direct',
      to: ['@coder-1'],
      subject: '实现任务',
      body: '请实现 RmsNorm',
      refs: [{ kind: 'spec', id: 'spec-1', label: '冻结规格' }],
    });
    expect(direct.message.toAgentIds).toEqual(['coder-1']);
    expect(direct.message.subject).toBe('实现任务');
    expect(direct.message.refs).toEqual([{ kind: 'spec', id: 'spec-1', label: '冻结规格' }]);
    expect(direct.deliveries[0]?.status).toBe('pending');
    expect(store.getMember('coder-1')?.unreadCount).toBe(2);

    const directUser = store.postMessage({
      fromAgentId: 'spec',
      channel: 'direct',
      to: ['user'],
      body: '请人工确认选项',
      requiresHumanReply: true,
    });
    expect(directUser.message.toAgentIds).toEqual(['user']);
    expect(directUser.deliveries[0]?.status).toBe('delivered');

    // Stopped members are excluded from @all broadcasts.
    store.updateMemberState('coder-1', 'stopped');
    const afterStop = store.postMessage({
      fromAgentId: 'coordinator',
      channel: 'board',
      body: '@all 继续推进',
    });
    expect(afterStop.message.toAgentIds).toEqual(['spec', 'verifier']);
    expect(store.getMember('coder-1')?.unreadCount).toBe(2);

    // Direct "all" skips sender and stopped members; unknown recipients fail validation.
    const directAll = store.postMessage({
      fromAgentId: 'spec',
      channel: 'direct',
      to: ['all'],
      body: '全员通知',
    });
    expect(directAll.message.toAgentIds).toEqual(['coordinator', 'verifier']);

    expect(() =>
      store.postMessage({ fromAgentId: 'spec', channel: 'direct', to: [], body: 'x' }),
    ).toThrow(MeshValidationError);
    expect(() =>
      store.postMessage({ fromAgentId: 'spec', channel: 'direct', to: ['ghost'], body: 'x' }),
    ).toThrow(MeshValidationError);
    expect(() =>
      store.postMessage({ fromAgentId: 'spec', channel: 'direct', to: ['spec'], body: 'x' }),
    ).toThrow(MeshValidationError);
    expect(() =>
      store.postMessage({ fromAgentId: 'ghost', channel: 'board', body: '@spec hi' }),
    ).toThrow(MeshValidationError);
  });

  it('auto-wakes coordinator for unmentioned user board messages while keeping explicit mentions precise', async () => {
    const layout = await createLayout();
    const store = openStore(layout);
    seedRoster(store);

    const unmentioned = store.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '请开始优化 RmsNorm 算子',
    });
    expect(unmentioned.message.mentions).toEqual([]);
    expect(unmentioned.message.toAgentIds).toEqual(['coordinator']);
    expect(unmentioned.deliveries.map((delivery) => delivery.agentId)).toEqual(['coordinator']);
    expect(unmentioned.deliveries[0]?.status).toBe('pending');
    expect(store.getMember('coordinator')?.unreadCount).toBe(1);

    const explicit = store.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@spec 只补充规格约束',
    });
    expect(explicit.message.mentions).toEqual(['spec']);
    expect(explicit.message.toAgentIds).toEqual(['spec']);
    expect(explicit.deliveries.map((delivery) => delivery.agentId)).toEqual(['spec']);
    expect(store.getMember('coordinator')?.unreadCount).toBe(1);
    expect(store.getMember('spec')?.unreadCount).toBe(1);

    const broadcast = store.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@all 全员同步进展',
    });
    expect(broadcast.message.toAgentIds).toEqual([
      'coordinator',
      'spec',
      'coder-1',
      'verifier',
    ]);
    expect(store.getMember('coordinator')?.unreadCount).toBe(2);

    const agentSilent = store.postMessage({
      fromAgentId: 'spec',
      channel: 'board',
      body: '群内记录同步，无任何提及',
    });
    expect(agentSilent.message.mentions).toEqual([]);
    expect(agentSilent.message.toAgentIds).toEqual([]);
    expect(agentSilent.deliveries).toEqual([]);

    store.updateMemberState('coordinator', 'stopped');
    const afterStop = store.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '暂停后仍无提及',
    });
    expect(afterStop.message.toAgentIds).toEqual([]);
    expect(afterStop.deliveries).toEqual([]);
  });

  it('increments hop count and threads replies', async () => {
    const layout = await createLayout();
    const store = openStore(layout);
    seedRoster(store);

    const first = store.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@coordinator 开始任务',
    });
    const reply = store.postMessage({
      fromAgentId: 'coordinator',
      channel: 'board',
      body: '@spec 请写规格',
      replyToMessageId: first.message.messageId,
      hopCount: 1,
    });
    expect(reply.message.hopCount).toBe(1);
    expect(reply.message.threadId).toBe(first.message.messageId);

    const nested = store.postMessage({
      fromAgentId: 'spec',
      channel: 'direct',
      to: ['coordinator'],
      body: '规格初稿完成',
      replyToMessageId: reply.message.messageId,
    });
    expect(nested.message.hopCount).toBe(2);
    expect(nested.message.threadId).toBe(first.message.messageId);

    expect(() =>
      store.postMessage({
        fromAgentId: 'user',
        channel: 'board',
        body: '@spec 回复不存在的消息',
        replyToMessageId: 'msg-missing',
      }),
    ).toThrow(MeshNotFoundError);
  });

  it('never acks on reads; explicit delivered/acked transitions update unread counts', async () => {
    const layout = await createLayout();
    const store = openStore(layout);
    seedRoster(store);

    const first = store.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@coordinator ping',
    });
    const messageId = first.message.messageId;

    // Every read path is side-effect free.
    expect(store.listMessages().length).toBe(1);
    expect(store.listMessages({ channel: 'board', afterSeq: 0, limit: 10 }).length).toBe(1);
    expect(store.listInboxForMember('coordinator').length).toBe(1);
    expect(store.listUnreadForMember('coordinator').length).toBe(1);
    expect(store.listDeliveriesForMember('coordinator')[0]?.status).toBe('pending');
    expect(store.getMember('coordinator')?.unreadCount).toBe(1);

    expect(store.markDeliveriesDelivered('coordinator', [messageId])).toBe(1);
    expect(store.markDeliveriesDelivered('coordinator', [messageId])).toBe(0);
    const delivered = store.listDeliveriesForMember('coordinator')[0];
    expect(delivered?.status).toBe('delivered');
    expect(delivered?.deliveredAt).toBeTruthy();
    expect(store.getMember('coordinator')?.unreadCount).toBe(1);
    expect(store.listUnreadForMember('coordinator').length).toBe(1);

    expect(store.markDeliveriesAcked('coordinator', [messageId])).toBe(1);
    expect(store.markDeliveriesAcked('coordinator', [messageId])).toBe(0);
    const acked = store.listDeliveriesForMember('coordinator')[0];
    expect(acked?.status).toBe('acked');
    expect(acked?.ackedAt).toBeTruthy();
    expect(store.getMember('coordinator')?.unreadCount).toBe(0);
    expect(store.listUnreadForMember('coordinator')).toEqual([]);
    expect(store.listInboxForMember('coordinator').length).toBe(1);
    expect(store.markDeliveriesAcked('coordinator', [])).toBe(0);

    const second = store.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@coordinator @spec 两条消息',
    });
    expect(store.getMember('coordinator')?.unreadCount).toBe(1);
    expect(store.getMember('spec')?.unreadCount).toBe(1);
    expect(
      store.markDeliveriesAcked('coordinator', [second.message.messageId, 'msg-unknown']),
    ).toBe(1);
    expect(store.getMember('coordinator')?.unreadCount).toBe(0);
    expect(store.getMember('spec')?.unreadCount).toBe(1);

    // Inbox/participant filters.
    const notes = store.postMessage({
      fromAgentId: 'spec',
      channel: 'direct',
      to: ['coder-1'],
      body: '仅发给实现成员',
    });
    expect(store.listMessages({ participantAgentId: 'coder-1' }).map((m) => m.messageId)).toEqual([
      notes.message.messageId,
    ]);
    expect(store.listMessages({ afterSeq: second.message.seq }).map((m) => m.seq)).toEqual([
      notes.message.seq,
    ]);
    expect(store.listMessages({ limit: 1 }).map((m) => m.seq)).toEqual([1]);
    expect(() => store.listInboxForMember('coder-1', { limit: 0 })).toThrow(MeshValidationError);
  });

  it('rolls back all writes and buffers no events when a message transaction fails', async () => {
    const layout = await createLayout();
    let idCounter = 0;
    let failAt = 0;
    const events: MeshEvent[] = [];
    const store = openStore(layout, {
      onEvent: (event) => events.push(event),
      idFactory: (prefix) => {
        idCounter += 1;
        if (failAt > 0 && idCounter === failAt) {
          throw new Error('simulated id failure');
        }
        return `${prefix}-${idCounter}`;
      },
    });
    seedRoster(store);

    const eventsBefore = events.length;
    // Fails after the message row and first delivery/unread increment are written.
    failAt = idCounter + 3;
    expect(() =>
      store.postMessage({
        fromAgentId: 'user',
        channel: 'board',
        body: '@coordinator @spec 这条消息会回滚',
      }),
    ).toThrow('simulated id failure');

    expect(store.listMessages()).toEqual([]);
    expect(store.listDeliveriesForMember('coordinator')).toEqual([]);
    expect(store.getMember('coordinator')?.unreadCount).toBe(0);
    expect(store.getMember('spec')?.unreadCount).toBe(0);
    expect(store.getNextSeq()).toBe(1);
    expect(events.length).toBe(eventsBefore);

    failAt = 0;
    const ok = store.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@coordinator 正常提交',
    });
    expect(ok.message.seq).toBe(1);
    expect(store.getMember('coordinator')?.unreadCount).toBe(1);
    expect(events.length).toBe(eventsBefore + 1);
    expect(events.at(-1)?.kind).toBe('message.posted');
  });
});

describe('mesh store: router state, persistence and restart recovery', () => {
  it('tracks router paused/reason/limits with validation', async () => {
    const layout = await createLayout();
    const events: MeshEvent[] = [];
    const store = openStore(layout, { onEvent: (event) => events.push(event) });

    expect(store.getRouterState()).toEqual({
      paused: false,
      maxConcurrentAgents: 4,
      maxAutoHops: 16,
    });

    const paused = store.setRouterPaused(true, '维护窗口');
    expect(paused.paused).toBe(true);
    const pauseEvents = events.filter((event) => event.kind === 'router.paused');
    expect(pauseEvents).toHaveLength(1);
    if (pauseEvents[0]?.kind === 'router.paused') {
      expect(pauseEvents[0].reason).toBe('维护窗口');
    }

    store.setRouterPaused(true, '重复暂停');
    expect(events.filter((event) => event.kind === 'router.paused')).toHaveLength(1);

    expect(store.setRouterPaused(false).paused).toBe(false);
    expect(events.filter((event) => event.kind === 'router.resumed')).toHaveLength(1);
    store.setRouterPaused(false);
    expect(events.filter((event) => event.kind === 'router.resumed')).toHaveLength(1);

    const limited = store.updateRouterLimits({ maxConcurrentAgents: 2, maxAutoHops: 5 });
    expect(limited).toEqual({ paused: false, maxConcurrentAgents: 2, maxAutoHops: 5 });
    expect(store.updateRouterLimits({ maxAutoHops: 7 })).toEqual({
      paused: false,
      maxConcurrentAgents: 2,
      maxAutoHops: 7,
    });
    expect(() => store.updateRouterLimits({ maxConcurrentAgents: 0 })).toThrow(MeshValidationError);
    expect(() => store.updateRouterLimits({ maxAutoHops: -1 })).toThrow(MeshValidationError);
    expect(store.getRouterState().maxConcurrentAgents).toBe(2);
  });

  it('reloads members, messages, deliveries, router state, events and seq after reopen', async () => {
    expect(isMeshSqliteAvailable()).toBe(true);
    const layout = await createLayout('restart-project');
    const events: MeshEvent[] = [];
    const store = openStore(layout, { onEvent: (event) => events.push(event) });
    seedRoster(store);
    store.updateMemberState('coordinator', 'working', { statusLine: '拆解中' });
    store.setMemberProviderSession('coordinator', 'provider-session-1');

    const first = store.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@coordinator @spec 启动项目',
    });
    const second = store.postMessage({
      fromAgentId: 'coordinator',
      channel: 'direct',
      to: ['spec'],
      body: '请先写规格',
    });
    store.markDeliveriesDelivered('spec', [first.message.messageId, second.message.messageId]);
    store.markDeliveriesAcked('spec', [first.message.messageId]);
    store.setRouterPaused(true, '重启前暂停');
    store.updateRouterLimits({ maxConcurrentAgents: 3, maxAutoHops: 9 });
    const eventCountBefore = events.length;
    store.close();
    store.close();

    const reopenedEvents: MeshEvent[] = [];
    const reopened = openStore(layout, { onEvent: (event) => reopenedEvents.push(event) });
    expect(reopened.getMember('coordinator')).toMatchObject({
      state: 'working',
      statusLine: '拆解中',
      providerSessionId: 'provider-session-1',
      unreadCount: 1,
    });
    expect(reopened.getMember('spec')).toMatchObject({
      unreadCount: 1,
      state: 'waiting',
    });
    expect(reopened.getMember('spec')?.providerSessionId).toBeUndefined();
    expect(reopened.listMembers()).toHaveLength(4);
    expect(reopened.listMessages().map((message) => message.messageId)).toEqual([
      first.message.messageId,
      second.message.messageId,
    ]);
    const specDeliveries = reopened.listDeliveriesForMember('spec');
    expect(specDeliveries.map((delivery) => delivery.status)).toEqual(['acked', 'delivered']);
    expect(reopened.listUnreadForMember('spec').map((m) => m.messageId)).toEqual([
      second.message.messageId,
    ]);
    expect(reopened.listUnreadForMember('coordinator').map((m) => m.messageId)).toEqual([
      first.message.messageId,
    ]);
    expect(reopened.getRouterState()).toEqual({
      paused: true,
      maxConcurrentAgents: 3,
      maxAutoHops: 9,
    });
    expect(reopened.listEvents(0, 500)).toHaveLength(eventCountBefore);
    expect(reopenedEvents).toEqual([]);
    expect(reopened.getNextSeq()).toBe(3);
    expect(reopened.getNextEventSeq()).toBe(eventCountBefore + 1);

    const third = reopened.postMessage({
      fromAgentId: 'user',
      channel: 'board',
      body: '@coordinator 继续',
    });
    expect(third.message.seq).toBe(3);
    expect(reopenedEvents.at(-1)?.kind).toBe('message.posted');
    expect(reopened.getMember('coordinator')?.unreadCount).toBe(2);

    reopened.close();
    expect(() => reopened.getRouterState()).toThrow(MeshValidationError);
  });
});


describe('mesh store: device latency basis and additive migration', () => {
  it('persists deviceLatencyUs, ranks device-fastest candidates, and avoids host-noise stagnation', async () => {
    const layout = await createLayout('device-latency-basis');
    const store = openStore(layout);
    const base = {
      agentId: 'executor',
      branchId: 'mesh/device-latency-basis/executor',
      specVersion: 1,
      kernelLanguage: 'ascendc',
      buildOk: true,
      verifyOk: true,
      antiCheatClean: true,
    };
    store.recordCandidate(
      {
        ...base,
        candidateId: 'cand-legacy-host-only',
        medianLatencyUs: 50,
        createdAt: '2026-12-31T00:00:00.000Z',
      },
      { emitEvent: false },
    );
    store.recordCandidate(
      {
        ...base,
        candidateId: 'cand-dev1',
        medianLatencyUs: 120,
        deviceLatencyUs: 100,
        createdAt: '2026-12-31T00:01:00.000Z',
      },
      { emitEvent: false },
    );
    store.recordCandidate(
      {
        ...base,
        candidateId: 'cand-dev2',
        medianLatencyUs: 140,
        deviceLatencyUs: 90,
        createdAt: '2026-12-31T00:02:00.000Z',
      },
      { emitEvent: false },
    );
    store.recordCandidate(
      {
        ...base,
        candidateId: 'cand-dev3',
        medianLatencyUs: 150,
        deviceLatencyUs: 80,
        createdAt: '2026-12-31T00:03:00.000Z',
      },
      { emitEvent: false },
    );
    store.recordCandidate(
      {
        ...base,
        candidateId: 'cand-dev4-best',
        medianLatencyUs: 160,
        deviceLatencyUs: 70,
        createdAt: '2026-12-31T00:04:00.000Z',
      },
      { emitEvent: false },
    );
    // Host-event timing says this is fastest, but device timing regressed sharply.
    store.recordCandidate(
      {
        ...base,
        candidateId: 'cand-host-fast-device-slow',
        medianLatencyUs: 10,
        deviceLatencyUs: 200,
        createdAt: '2026-12-31T00:05:00.000Z',
      },
      { emitEvent: false },
    );

    expect(effectiveCandidateLatencyUs({ deviceLatencyUs: 70, medianLatencyUs: 160 })).toBe(70);
    expect(effectiveCandidateLatencyUs({ medianLatencyUs: 50 })).toBe(50);
    expect(store.getCandidate('cand-dev4-best')).toMatchObject({
      medianLatencyUs: 160,
      deviceLatencyUs: 70,
    });

    // updateCandidate persists deviceLatencyUs patches as well.
    const patched = store.updateCandidate(
      'cand-dev3',
      { deviceLatencyUs: 85 },
      { emitEvent: false },
    );
    expect(patched.deviceLatencyUs).toBe(85);

    // Device-measured candidates outrank host-only/host-fast candidates.
    expect(store.getBestCandidate(1)?.candidateId).toBe('cand-dev4-best');
    const stagnation = store.getStagnationSummary({ specVersion: 1, windowW: 3 });
    expect(stagnation).toMatchObject({
      latencyBasis: 'device',
      bestCandidateId: 'cand-dev4-best',
      bestLatencyUs: 70,
      totalVerified: 6,
      stagnated: false,
      recommendedAction: 'continue_tune',
    });
    // Sequence on device basis: 100 -> 90 -> 85 -> 70 (gains) -> 200 (one no-gain round).
    expect(stagnation.roundsWithoutGain).toBe(1);

    // Reopen to confirm the column is durable.
    store.close();
    const reopened = openStore(layout);
    expect(reopened.getCandidate('cand-host-fast-device-slow')?.deviceLatencyUs).toBe(200);
    expect(reopened.getBestCandidate(1)?.candidateId).toBe('cand-dev4-best');
  });

  it('migrates legacy databases missing device_latency_us and keeps host-only ranking compatible', async () => {
    const layout = await createLayout('legacy-device-column');
    await fs.mkdir(path.dirname(layout.meshDbFile), { recursive: true });
    const require = createRequire(import.meta.url);
    const { DatabaseSync } = require('node:sqlite') as {
      DatabaseSync: new (
        file: string,
      ) => { exec(sql: string): void; close(): void };
    };
    const legacyDb = new DatabaseSync(layout.meshDbFile);
    legacyDb.exec(`
      CREATE TABLE mesh_candidates (
        candidate_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        branch_id TEXT NOT NULL,
        spec_version INTEGER NOT NULL,
        kernel_language TEXT NOT NULL,
        build_ok INTEGER NOT NULL,
        verify_ok INTEGER NOT NULL,
        anti_cheat_clean INTEGER NOT NULL,
        median_latency_us REAL,
        speedup_vs_base REAL,
        ratio_vs_sealed_ref REAL,
        sealed_gen_id TEXT,
        disasm_verdict TEXT,
        verification_evidence_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO mesh_candidates (
        candidate_id, agent_id, branch_id, spec_version, kernel_language,
        build_ok, verify_ok, anti_cheat_clean, median_latency_us, created_at, updated_at
      ) VALUES (
        'legacy-cand', 'executor', 'mesh/legacy/executor', 1, 'ascendc',
        1, 1, 1, 777, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z'
      );
    `);
    legacyDb.close();

    const store = openStore(layout);
    const legacy = store.getCandidate('legacy-cand');
    expect(legacy).toMatchObject({ candidateId: 'legacy-cand', medianLatencyUs: 777 });
    expect(legacy?.deviceLatencyUs).toBeUndefined();
    expect(effectiveCandidateLatencyUs(legacy!)).toBe(777);

    // Host-only legacy pool still ranks by host median and reports host basis.
    expect(store.getBestCandidate(1)?.candidateId).toBe('legacy-cand');
    expect(store.getStagnationSummary({ specVersion: 1 })).toMatchObject({
      latencyBasis: 'host',
      bestCandidateId: 'legacy-cand',
      bestLatencyUs: 777,
    });

    // Writing device latency on the migrated table succeeds.
    const updated = store.updateCandidate(
      'legacy-cand',
      { deviceLatencyUs: 321.5 },
      { emitEvent: false },
    );
    expect(updated.deviceLatencyUs).toBe(321.5);
    store.recordCandidate(
      {
        candidateId: 'post-migration-cand',
        agentId: 'executor',
        branchId: 'mesh/legacy/executor',
        specVersion: 1,
        kernelLanguage: 'ascendc',
        buildOk: true,
        verifyOk: true,
        antiCheatClean: true,
        medianLatencyUs: 999,
        deviceLatencyUs: 500,
        createdAt: '2026-12-31T00:00:00.000Z',
      },
      { emitEvent: false },
    );
    store.close();
    const reopened = openStore(layout);
    expect(reopened.getCandidate('legacy-cand')?.deviceLatencyUs).toBe(321.5);
    // Once any device measurement exists, legacy host median 777 no longer beats device 321.5.
    expect(reopened.getBestCandidate(1)?.candidateId).toBe('legacy-cand');
    expect(reopened.getStagnationSummary({ specVersion: 1 }).latencyBasis).toBe('device');
  });
});
