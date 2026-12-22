import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TaskBriefSchema, type TaskBrief } from '@multiops/contracts';
import { CollaborationStore, TaskWorkspaceManager } from '@multiops/workspace-manager';
import { CollaborationV2Adapter } from '@multiops/workflow-engine';
import { afterEach, describe, expect, it } from 'vitest';
import { createScriptedTestHarnessRegistry } from './helpers/scripted-harness-stub.js';
import WebSocket from 'ws';
import {
  RPC_METHODS,
  getDefaultDaemonConfig,
  startDaemonServer,
  type DaemonNotification,
  type TaskCollaborationAnswerQuestionResult,
  type TaskCollaborationInteractionsResult,
  type TaskCollaborationPostSteeringResult,
  type TaskCollaborationResolveGateResult,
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

interface TestDaemon {
  home: string;
  client: Awaited<ReturnType<typeof wsClient>>;
}

async function setupDaemon(options?: {
  sqliteAvailable?: () => boolean;
  prefix?: string;
}): Promise<TestDaemon> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), options?.prefix ?? 'multiops-collab-'));
  cleanup.push(home);
  const { server, address } = await startDaemonServer({
    config: getDefaultDaemonConfig({
      homeDir: home,
      host: '127.0.0.1',
      port: 0,
      toolchainMode: 'mock',
      npuDeviceIds: [0],
    }),
    harnessRegistry: createScriptedTestHarnessRegistry(),
    ...(options?.sqliteAvailable ? { collaborationSqliteAvailable: options.sqliteAvailable } : {}),
  });
  servers.push(server);
  const client = await wsClient(address.wsUrl);
  clients.push(client);
  return { home, client };
}

async function createTask(
  client: Awaited<ReturnType<typeof wsClient>>,
  taskId: string,
): Promise<number> {
  const created = await client.call<{ checkpoint: { stageRevision: number } }>(
    RPC_METHODS.TASK_CREATE,
    {
      taskId,
      operatorName: 'RmsNorm',
      requirementPrompt: 'Implement RmsNorm for collaboration RPC tests.',
      stage2StrategyId: 'leader-subagent-dual-loop',
      budgetLimit: { maxEvals: 8, maxBranchesK: 2, maxWallClockMs: 60_000 },
    },
  );
  return created.checkpoint.stageRevision;
}

function makeTestBrief(branchId: string): TaskBrief {
  return TaskBriefSchema.parse({
    briefId: `brief-${branchId}`,
    branchId,
    loopKind: 'initial_impl',
    objective: `Implement ${branchId} kernel`,
    ragSnippets: [],
    constraints: ['Preserve frozen semantics'],
    maxLocalEvalBudget: 3,
    leaderMessage: `Direct dispatch for ${branchId}`,
    designDocument: `Design document for ${branchId}`,
  });
}

async function withControlPlaneStore<T>(
  home: string,
  taskId: string,
  stageRevision: number,
  fn: (ctx: { store: CollaborationStore; adapter: CollaborationV2Adapter }) => Promise<T>,
): Promise<T> {
  const manager = new TaskWorkspaceManager(home);
  const store = new CollaborationStore(manager.getLayout(taskId));
  try {
    const adapter = new CollaborationV2Adapter({
      store,
      stageRevision,
      leaderProvider: 'codex-test',
      studentProvider: 'claude-test',
    });
    return await fn({ store, adapter });
  } finally {
    store.close();
  }
}

interface LegacyMessageFixture {
  messageId: string;
  seq: number;
  taskId: string;
  stageRevision: number;
  fromRole?: string;
  toRole?: string;
  branchId?: string;
  kind?: string;
  subject?: string;
  body?: string;
  replyToId?: string;
  metadata?: Record<string, unknown>;
  timestamp?: string;
}

function legacyMessage(
  overrides: Partial<LegacyMessageFixture> & {
    messageId: string;
    seq: number;
    taskId: string;
    stageRevision: number;
  },
): LegacyMessageFixture {
  return {
    fromRole: 'coordinator',
    toRole: 'stage2_leader',
    kind: 'brief',
    subject: `Legacy ${overrides.messageId}`,
    body: `Legacy body ${overrides.messageId}`,
    timestamp: '2026-12-18T01:02:03.000Z',
    ...overrides,
  };
}

async function writeLegacyMailbox(
  home: string,
  taskId: string,
  lines: Array<LegacyMessageFixture | string>,
): Promise<void> {
  const file = path.join(home, 'tasks', taskId, 'agent_messages.jsonl');
  await fs.mkdir(path.dirname(file), { recursive: true });
  const content = lines
    .map((line) => (typeof line === 'string' ? line : JSON.stringify(line)))
    .join('\n');
  await fs.writeFile(file, `${content}\n`, 'utf8');
}

type CollabNotification = Extract<DaemonNotification, { method: 'event.collaboration' }>;

function collaborationNotifications(
  notifications: DaemonNotification[],
  taskId?: string,
): CollabNotification[] {
  return notifications.filter(
    (n): n is CollabNotification =>
      n.method === 'event.collaboration' && (taskId === undefined || n.params.taskId === taskId),
  );
}

function agentMessageNotifications(
  notifications: DaemonNotification[],
  taskId?: string,
): Array<Extract<DaemonNotification, { method: 'event.agent_message' }>> {
  return notifications.filter(
    (n): n is Extract<DaemonNotification, { method: 'event.agent_message' }> =>
      n.method === 'event.agent_message' && (taskId === undefined || n.params.taskId === taskId),
  );
}

describe('collaboration v2 daemon RPC & event wiring', () => {
  it('advertises v2 capability, lazily creates runs by stageRevision, and validates run selectors', async () => {
    const { home, client } = await setupDaemon();
    const info = await client.call<{
      collaboration: {
        v2: boolean;
        mode: string;
        sqlite: boolean;
        legacyImport: boolean;
        artifacts: boolean;
        execution: string;
      };
    }>(RPC_METHODS.SYSTEM_INFO);
    expect(info.collaboration).toMatchObject({
      v2: true,
      mode: 'v2',
      sqlite: true,
      legacyImport: true,
      artifacts: true,
      // 阶段2 起：sqlite 可用时 Leader/Student dispatch + report 走持久化邮箱。
      execution: 'v2',
    });

    const taskId = 'task-collab-cap';
    const stageRevision = await createTask(client, taskId);

    const snapshot = await client.call<{
      taskId: string;
      capability: { v2: boolean };
      run: { runId: string; taskId: string; stageRevision: number; status: string };
      messages: unknown[];
      deliveries: unknown[];
      events: Array<{ type: string; streamSeq: number }>;
      nextSeq: number;
      legacyImport: { total: number; imported: number; alreadyPresent: number };
    }>(RPC_METHODS.TASK_COLLABORATION_SNAPSHOT, { taskId });
    expect(snapshot.taskId).toBe(taskId);
    expect(snapshot.capability.v2).toBe(true);
    expect(snapshot.run).toMatchObject({ taskId, stageRevision, status: 'active' });
    expect(snapshot.messages).toEqual([]);
    expect(snapshot.deliveries).toEqual([]);
    expect(snapshot.nextSeq).toBe(0);
    expect(snapshot.legacyImport).toMatchObject({ total: 0, imported: 0, alreadyPresent: 0 });
    expect(snapshot.events.map((e) => e.type)).toContain('run.created');
    expect(snapshot.events.every((e) => e.streamSeq > 0)).toBe(true);

    const dbFile = path.join(home, 'tasks', taskId, 'stage2', 'collaboration', 'collaboration.sqlite');
    await expect(fs.access(dbFile)).resolves.toBeUndefined();

    // Same stageRevision resolves the same run idempotently.
    const list = await client.call<{
      runId: string;
      run: { runId: string };
      messages: unknown[];
      view: string;
    }>(RPC_METHODS.TASK_COLLABORATION_LIST, { taskId, view: 'messages' });
    expect(list.runId).toBe(snapshot.run.runId);
    expect(list.run.runId).toBe(snapshot.run.runId);
    expect(list.view).toBe('messages');

    // A new stageRevision lazily creates a distinct run.
    const nextRevision = await client.call<{
      run: { runId: string; stageRevision: number };
    }>(RPC_METHODS.TASK_COLLABORATION_SNAPSHOT, { taskId, stageRevision: stageRevision + 1 });
    expect(nextRevision.run.stageRevision).toBe(stageRevision + 1);
    expect(nextRevision.run.runId).not.toBe(snapshot.run.runId);

    // Explicit runId must exist and match stageRevision when both are provided.
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_SNAPSHOT, { taskId, runId: 'run-does-not-exist' }),
      { code: -32001, data: { kind: 'collaboration', collaborationCode: 'NOT_FOUND' } },
    );
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_SNAPSHOT, {
        taskId,
        runId: snapshot.run.runId,
        stageRevision: stageRevision + 1,
      }),
      { code: -32002, data: { kind: 'collaboration', collaborationCode: 'CONFLICT' } },
    );
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_SNAPSHOT, { taskId: 'task-missing' }),
      { code: -32001 },
    );
  }, 30_000);

  it('auto-imports legacy JSONL as history-only projections, accepts mixed v2/legacy, and publishes projections', async () => {
    const { home, client } = await setupDaemon();
    const taskId = 'task-collab-import';
    const stageRevision = await createTask(client, taskId);
    await writeLegacyMailbox(home, taskId, [
      legacyMessage({ messageId: 'legacy-1', seq: 1, taskId, stageRevision }),
      legacyMessage({
        messageId: 'legacy-2',
        seq: 2,
        taskId,
        stageRevision,
        fromRole: 'stage3_verify',
        toRole: 'coordinator',
        kind: 'verdict',
        subject: 'Legacy verdict',
      }),
      legacyMessage({
        messageId: 'legacy-other-revision',
        seq: 3,
        taskId,
        stageRevision: stageRevision + 5,
      }),
      legacyMessage({
        messageId: 'legacy-other-task',
        seq: 4,
        taskId: 'some-other-task',
        stageRevision,
      }),
      '{this is not valid json',
    ]);

    const snapshot = await client.call<{
      run: { runId: string; stageRevision: number };
      messages: Array<{
        messageId: string;
        seq: number;
        origin: string;
        historyOnly: boolean;
        legacySeq?: number;
        from: { role: string; verifiedBy: string };
        kind: string;
        subject: string;
      }>;
      deliveries: unknown[];
      events: Array<{ type: string; streamSeq: number; payload: unknown }>;
      legacyImport: {
        total: number;
        imported: number;
        alreadyPresent: number;
        skippedOtherRevision: number;
        skippedInvalid: number;
      };
    }>(RPC_METHODS.TASK_COLLABORATION_SNAPSHOT, { taskId });

    expect(snapshot.legacyImport).toMatchObject({
      total: 5,
      imported: 2,
      alreadyPresent: 0,
      skippedOtherRevision: 1,
      skippedInvalid: 2,
    });
    expect(snapshot.messages.map((m) => m.messageId)).toEqual(['legacy-1', 'legacy-2']);
    expect(snapshot.messages[0]).toMatchObject({
      messageId: 'legacy-1',
      seq: 1,
      origin: 'legacy_import',
      historyOnly: true,
      legacySeq: 1,
      kind: 'brief',
      subject: 'Legacy legacy-1',
    });
    expect(snapshot.messages[0]!.from).toMatchObject({
      role: 'coordinator',
      verifiedBy: 'legacy_import',
    });
    expect(snapshot.deliveries).toEqual([]);
    expect(snapshot.events.map((e) => e.type)).toEqual(
      expect.arrayContaining(['run.created', 'message.legacy_imported']),
    );

    // Second access is idempotent: no duplicates, and no legacy->agent_message projection.
    const again = await client.call<{
      run: { runId: string };
      messages: Array<{ messageId: string }>;
      legacyImport: { imported: number; alreadyPresent: number; skippedInvalid: number };
    }>(RPC_METHODS.TASK_COLLABORATION_SNAPSHOT, { taskId });
    expect(again.run.runId).toBe(snapshot.run.runId);
    expect(again.messages.map((m) => m.messageId)).toEqual(['legacy-1', 'legacy-2']);
    expect(again.legacyImport).toMatchObject({ imported: 0, alreadyPresent: 2 });
    expect(agentMessageNotifications(client.notifications, taskId)).toEqual([]);

    const legacyEvents = collaborationNotifications(client.notifications, taskId).filter(
      (n) => n.params.event.type === 'message.legacy_imported',
    );
    expect(legacyEvents.length).toBeGreaterThanOrEqual(2);
    expect(legacyEvents.every((n) => n.params.message?.origin === 'legacy_import')).toBe(true);

    // v2 append after legacy messages: seq continues, delivery created, events + legacy projection emitted.
    const sent = await client.call<{
      message: {
        messageId: string;
        seq: number;
        origin: string;
        historyOnly: boolean;
        kind: string;
        from: { role: string; userId?: string };
        to: { kind: string; role?: string };
        threadId: string;
      };
      deliveries: Array<{
        deliveryId: string;
        seq: number;
        recipientKey: string;
        status: string;
        messageId: string;
      }>;
      receipt: { receiptId: string; requestId: string; relatedMessageId?: string };
      replayed: boolean;
      legacyImport: { alreadyPresent: number };
    }>(RPC_METHODS.TASK_COLLABORATION_SEND, {
      taskId,
      requestId: 'req-v2-1',
      to: { kind: 'role', role: 'stage2_leader' },
      kind: 'status',
      subject: 'v2 status update',
      body: 'Starting branch planning.',
    });
    expect(sent.replayed).toBe(false);
    expect(sent.message).toMatchObject({
      seq: 3,
      origin: 'v2',
      historyOnly: false,
      kind: 'status',
      from: { role: 'user', userId: 'user' },
      to: { kind: 'role', role: 'stage2_leader' },
    });
    expect(sent.deliveries).toHaveLength(1);
    expect(sent.deliveries[0]).toMatchObject({
      seq: 3,
      recipientKey: 'role:stage2_leader',
      status: 'pending',
      messageId: sent.message.messageId,
    });
    expect(sent.receipt).toMatchObject({
      requestId: 'req-v2-1',
      relatedMessageId: sent.message.messageId,
    });
    expect(sent.legacyImport.alreadyPresent).toBe(2);

    const appendedNotifs = collaborationNotifications(client.notifications, taskId).filter(
      (n) => n.params.event.type === 'message.appended',
    );
    expect(appendedNotifs).toHaveLength(1);
    const appended = appendedNotifs[0]!;
    expect(appended.params.runId).toBe(snapshot.run.runId);
    expect(appended.params.stageRevision).toBe(stageRevision);
    expect(appended.params.event.streamSeq).toBeGreaterThan(0);
    expect(appended.params.message?.messageId).toBe(sent.message.messageId);
    expect(appended.params.deliveries?.[0]?.deliveryId).toBe(sent.deliveries[0]!.deliveryId);

    const projections = agentMessageNotifications(client.notifications, taskId);
    expect(projections).toHaveLength(1);
    expect(projections[0]!.params.message).toMatchObject({
      messageId: sent.message.messageId,
      taskId,
      stageRevision,
      fromRole: 'user',
      toRole: 'stage2_leader',
      kind: 'report',
      subject: 'v2 status update',
      seq: 3,
    });
    expect(projections[0]!.params.message.metadata).toMatchObject({
      collaborationRunId: snapshot.run.runId,
      collaborationMessageId: sent.message.messageId,
      collaborationOrigin: 'v2',
      collaborationKind: 'status',
    });

    // A new legacy steering line appended after v2 traffic is imported incrementally
    // and re-sequenced when its legacy seq is already taken by a v2 message.
    const mailboxFile = path.join(home, 'tasks', taskId, 'agent_messages.jsonl');
    const extraLegacy = legacyMessage({
      messageId: 'legacy-3',
      seq: 3,
      taskId,
      stageRevision,
      fromRole: 'user',
      toRole: 'stage2_leader',
      kind: 'steering',
      subject: 'Legacy steering after v2',
      body: 'Prefer the tail block.',
    });
    await fs.appendFile(mailboxFile, `${JSON.stringify(extraLegacy)}\n`, 'utf8');

    const incremental = await client.call<{
      messages: Array<{
        messageId: string;
        seq: number;
        legacySeq?: number;
        origin: string;
        historyOnly: boolean;
        branchId?: string;
        kind: string;
      }>;
      nextSeq: number;
      legacyImport: { imported: number; alreadyPresent: number };
    }>(RPC_METHODS.TASK_COLLABORATION_SNAPSHOT, { taskId, afterSeq: 2 });
    expect(incremental.legacyImport).toMatchObject({ imported: 1, alreadyPresent: 2 });
    expect(incremental.messages.map((m) => m.messageId)).toEqual([
      sent.message.messageId,
      'legacy-3',
    ]);
    const importedLate = incremental.messages.find((m) => m.messageId === 'legacy-3')!;
    expect(importedLate).toMatchObject({
      seq: 4,
      legacySeq: 3,
      origin: 'legacy_import',
      historyOnly: true,
      kind: 'steering',
    });
    expect(incremental.nextSeq).toBe(4);

    // Filtering by thread/branch/kind/origin and messageId.
    const filtered = await client.call<{
      messages: Array<{ messageId: string }>;
    }>(RPC_METHODS.TASK_COLLABORATION_LIST, {
      taskId,
      view: 'messages',
      origin: 'legacy_import',
      kind: 'steering',
    });
    expect(filtered.messages.map((m) => m.messageId)).toEqual(['legacy-3']);
    const byMessageId = await client.call<{
      messages: Array<{ messageId: string }>;
      nextSeq: number;
    }>(RPC_METHODS.TASK_COLLABORATION_LIST, {
      taskId,
      view: 'messages',
      messageId: 'legacy-2',
    });
    expect(byMessageId.messages.map((m) => m.messageId)).toEqual(['legacy-2']);
    expect(byMessageId.nextSeq).toBe(2);
    const byThread = await client.call<{
      messages: Array<{ messageId: string }>;
    }>(RPC_METHODS.TASK_COLLABORATION_LIST, {
      taskId,
      view: 'messages',
      threadId: 'legacy-2',
    });
    expect(byThread.messages.map((m) => m.messageId)).toEqual(['legacy-2']);

    // Read-only views never acknowledge / mutate deliveries.
    const deliveries = await client.call<{
      deliveries: Array<{ deliveryId: string; status: string }>;
    }>(RPC_METHODS.TASK_COLLABORATION_LIST, { taskId, view: 'deliveries' });
    expect(deliveries.deliveries).toHaveLength(1);
    expect(deliveries.deliveries[0]).toMatchObject({
      deliveryId: sent.deliveries[0]!.deliveryId,
      status: 'pending',
    });
    const inbox = await client.call<{
      messages: Array<{ messageId: string }>;
      deliveries: Array<{ status: string }>;
      nextSeq: number;
    }>(RPC_METHODS.TASK_COLLABORATION_LIST, { taskId, view: 'inbox', recipientKey: 'role:stage2_leader' });
    expect(inbox.messages.map((m) => m.messageId)).toContain(sent.message.messageId);
    expect(inbox.deliveries.every((d) => d.status === 'pending')).toBe(true);
  }, 30_000);

  it('keeps task.comms legacy mailbox compatible while importing its writes into v2', async () => {
    const { client } = await setupDaemon();
    const taskId = 'task-collab-compat';
    const stageRevision = await createTask(client, taskId);

    const legacySent = await client.call<{
      message: { messageId: string; seq: number; kind: string; stageRevision: number };
    }>(RPC_METHODS.TASK_COMMS_SEND, {
      taskId,
      toRole: 'stage2_leader',
      kind: 'steering',
      subject: 'Legacy steering first',
      body: 'Keep the legacy mailbox authoritative for v1 execution.',
    });
    expect(legacySent.message.stageRevision).toBe(stageRevision);
    expect(legacySent.message.kind).toBe('steering');

    const legacyList = await client.call<{ messages: Array<{ messageId: string }> }>(
      RPC_METHODS.TASK_COMMS_LIST,
      { taskId },
    );
    expect(legacyList.messages.map((m) => m.messageId)).toEqual([legacySent.message.messageId]);
    expect(
      client.notifications.some(
        (n) =>
          n.method === 'event.agent_message' &&
          n.params.taskId === taskId &&
          n.params.message.messageId === legacySent.message.messageId,
      ),
    ).toBe(true);

    const firstSnapshot = await client.call<{
      run: { runId: string };
      messages: Array<{
        messageId: string;
        seq: number;
        legacySeq?: number;
        origin: string;
        historyOnly: boolean;
      }>;
      legacyImport: { imported: number; alreadyPresent: number };
    }>(RPC_METHODS.TASK_COLLABORATION_SNAPSHOT, { taskId });
    expect(firstSnapshot.legacyImport).toMatchObject({ imported: 1, alreadyPresent: 0 });
    expect(firstSnapshot.messages).toHaveLength(1);
    expect(firstSnapshot.messages[0]).toMatchObject({
      messageId: legacySent.message.messageId,
      legacySeq: legacySent.message.seq,
      origin: 'legacy_import',
      historyOnly: true,
    });

    // v2 append is not mirrored into the legacy JSONL mailbox.
    const v2Sent = await client.call<{
      message: { messageId: string; seq: number; origin: string };
    }>(RPC_METHODS.TASK_COLLABORATION_SEND, {
      taskId,
      requestId: 'req-compat-1',
      to: { kind: 'role', role: 'coordinator' },
      kind: 'status',
      subject: 'v2 only status',
      body: 'Not written to agent_messages.jsonl.',
    });
    expect(v2Sent.message.seq).toBe(2);
    const legacyListAfterV2 = await client.call<{ messages: Array<{ messageId: string }> }>(
      RPC_METHODS.TASK_COMMS_LIST,
      { taskId },
    );
    expect(legacyListAfterV2.messages.map((m) => m.messageId)).toEqual([
      legacySent.message.messageId,
    ]);

    // Another legacy write is picked up incrementally as a history-only projection.
    const secondLegacy = await client.call<{ message: { messageId: string; seq: number } }>(
      RPC_METHODS.TASK_COMMS_SEND,
      {
        taskId,
        toRole: 'stage1_design',
        kind: 'reply',
        subject: 'Legacy reply',
        body: 'Legacy mailbox still works.',
        replyToId: legacySent.message.messageId,
      },
    );
    const incremental = await client.call<{
      messages: Array<{
        messageId: string;
        seq: number;
        legacySeq?: number;
        origin: string;
        historyOnly: boolean;
      }>;
      legacyImport: { imported: number; alreadyPresent: number };
    }>(RPC_METHODS.TASK_COLLABORATION_SNAPSHOT, { taskId, afterSeq: 2 });
    expect(incremental.legacyImport).toMatchObject({ imported: 1, alreadyPresent: 1 });
    expect(incremental.messages).toHaveLength(1);
    expect(incremental.messages[0]).toMatchObject({
      messageId: secondLegacy.message.messageId,
      legacySeq: secondLegacy.message.seq,
      origin: 'legacy_import',
      historyOnly: true,
    });
    // legacy seq 2 was already used by the v2 message, so the import re-sequences to 3.
    expect(incremental.messages[0]!.seq).toBe(3);

    // Repeated snapshot is a pure read: same messages, no duplicate rows.
    const finalSnapshot = await client.call<{
      messages: Array<{ messageId: string }>;
      legacyImport: { imported: number; alreadyPresent: number };
    }>(RPC_METHODS.TASK_COLLABORATION_SNAPSHOT, { taskId });
    expect(finalSnapshot.messages.map((m) => m.messageId)).toEqual([
      legacySent.message.messageId,
      v2Sent.message.messageId,
      secondLegacy.message.messageId,
    ]);
    expect(finalSnapshot.legacyImport).toMatchObject({ imported: 0, alreadyPresent: 2 });
  }, 30_000);

  it('enforces idempotent send receipts, revision checks, thread replies and sender authorization', async () => {
    const { client } = await setupDaemon();
    const taskId = 'task-collab-idem';
    const stageRevision = await createTask(client, taskId);
    const snapshot = await client.call<{ run: { runId: string } }>(
      RPC_METHODS.TASK_COLLABORATION_SNAPSHOT,
      { taskId },
    );

    const sendParams = {
      taskId,
      requestId: 'req-idem',
      expectedStageRevision: stageRevision,
      to: { kind: 'role', role: 'stage2_leader' },
      kind: 'status',
      subject: 'Idempotent message',
      body: 'Sent once, replayed safely.',
    } as const;
    const first = await client.call<{
      message: { messageId: string; seq: number; threadId: string };
      deliveries: Array<{ deliveryId: string; status: string }>;
      receipt: { receiptId: string; requestId: string };
      replayed: boolean;
    }>(RPC_METHODS.TASK_COLLABORATION_SEND, sendParams);
    expect(first.replayed).toBe(false);

    const replayed = await client.call<{
      message: { messageId: string; seq: number };
      deliveries: Array<{ deliveryId: string }>;
      receipt: { receiptId: string };
      replayed: boolean;
    }>(RPC_METHODS.TASK_COLLABORATION_SEND, sendParams);
    expect(replayed.replayed).toBe(true);
    expect(replayed.message.messageId).toBe(first.message.messageId);
    expect(replayed.message.seq).toBe(first.message.seq);
    expect(replayed.deliveries.map((d) => d.deliveryId)).toEqual(
      first.deliveries.map((d) => d.deliveryId),
    );
    expect(replayed.receipt.receiptId).toBe(first.receipt.receiptId);

    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_SEND, {
        ...sendParams,
        subject: 'Different content with same requestId',
      }),
      { code: -32002, data: { kind: 'collaboration', collaborationCode: 'CONFLICT' } },
    );

    const afterReplay = await client.call<{
      messages: Array<{ messageId: string; seq: number }>;
      deliveries: Array<{ deliveryId: string; status: string }>;
    }>(RPC_METHODS.TASK_COLLABORATION_SNAPSHOT, { taskId });
    expect(afterReplay.messages.map((m) => m.messageId)).toEqual([first.message.messageId]);
    expect(afterReplay.deliveries.map((d) => d.deliveryId)).toEqual([
      first.deliveries[0]!.deliveryId,
    ]);
    // Replay must not re-publish message.appended.
    expect(
      collaborationNotifications(client.notifications, taskId).filter(
        (n) => n.params.event.type === 'message.appended',
      ),
    ).toHaveLength(1);

    // Revision mismatch returns a clear conflict.
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_SEND, {
        taskId,
        requestId: 'req-rev-mismatch',
        expectedStageRevision: stageRevision + 1,
        to: { kind: 'role', role: 'stage2_leader' },
        kind: 'status',
        subject: 'Wrong revision',
        body: 'Should be rejected.',
      }),
      { code: -32002, data: { kind: 'collaboration', collaborationCode: 'CONFLICT' } },
    );

    // Reply inherits the root message thread and requires an existing replyToId.
    const reply = await client.call<{
      message: {
        messageId: string;
        seq: number;
        kind: string;
        threadId: string;
        replyToId?: string;
      };
      deliveries: Array<{ recipientKey: string; status: string }>;
    }>(RPC_METHODS.TASK_COLLABORATION_SEND, {
      taskId,
      requestId: 'req-reply',
      expectedStageRevision: stageRevision,
      to: { kind: 'role', role: 'coordinator' },
      kind: 'reply',
      replyToId: first.message.messageId,
      subject: 'Re: Idempotent message',
      body: 'Threaded reply.',
    });
    expect(reply.message.replyToId).toBe(first.message.messageId);
    expect(reply.message.threadId).toBe(first.message.threadId);
    expect(reply.message.kind).toBe('reply');
    expect(reply.deliveries[0]).toMatchObject({
      recipientKey: 'role:coordinator',
      status: 'pending',
    });
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_SEND, {
        taskId,
        requestId: 'req-reply-missing',
        kind: 'reply',
        replyToId: 'message-does-not-exist',
        to: { kind: 'role', role: 'coordinator' },
        subject: 'Bad reply',
        body: 'Missing root.',
      }),
      { code: -32001, data: { kind: 'collaboration', collaborationCode: 'NOT_FOUND' } },
    );

    // Unauthorized sender identities are rejected (unknown session / non-host verified).
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_SEND, {
        taskId,
        requestId: 'req-bad-sender-session',
        from: { role: 'stage2_leader', sessionId: 'session-missing', verifiedBy: 'host' },
        to: { kind: 'role', role: 'coordinator' },
        kind: 'status',
        subject: 'Spoofed sender',
        body: 'Should fail.',
      }),
      { code: -32001, data: { kind: 'collaboration', collaborationCode: 'NOT_FOUND' } },
    );
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_SEND, {
        taskId,
        requestId: 'req-bad-sender-verified',
        from: { role: 'user', userId: 'local-user', verifiedBy: 'legacy_import' },
        to: { kind: 'role', role: 'coordinator' },
        kind: 'status',
        subject: 'Non-host sender',
        body: 'Should fail.',
      }),
      { code: -32602, data: { kind: 'collaboration', collaborationCode: 'VALIDATION' } },
    );
    // Dispatching to a non-existent dispatch target is rejected.
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_SEND, {
        taskId,
        requestId: 'req-bad-dispatch-target',
        to: { kind: 'dispatch', dispatchId: 'dispatch-missing' },
        kind: 'status',
        subject: 'Missing dispatch',
        body: 'Should fail.',
      }),
      { code: -32001, data: { kind: 'collaboration', collaborationCode: 'NOT_FOUND' } },
    );

    // Deliveries remain pending: reading history never implicitly acks.
    const reads = await client.call<{ deliveries: Array<{ status: string }> }>(
      RPC_METHODS.TASK_COLLABORATION_LIST,
      { taskId, view: 'deliveries' },
    );
    expect(reads.deliveries.length).toBeGreaterThanOrEqual(2);
    expect(reads.deliveries.every((d) => d.status === 'pending')).toBe(true);
    const snapshotRead = await client.call<{
      deliveries: Array<{ status: string }>;
      run: { runId: string };
    }>(RPC_METHODS.TASK_COLLABORATION_SNAPSHOT, { taskId, runId: snapshot.run.runId });
    expect(snapshotRead.deliveries.every((d) => d.status === 'pending')).toBe(true);

    // Events can be replayed incrementally by streamSeq.
    const eventsAll = await client.call<{
      events: Array<{ streamSeq: number; type: string }>;
      nextSeq: number;
      hasMore: boolean;
    }>(RPC_METHODS.TASK_COLLABORATION_LIST, { taskId, view: 'events', limit: 500 });
    expect(eventsAll.events.map((e) => e.type)).toEqual(
      expect.arrayContaining(['run.created', 'message.appended']),
    );
    const firstStreamSeq = eventsAll.events[0]!.streamSeq;
    const eventsAfter = await client.call<{
      events: Array<{ streamSeq: number }>;
    }>(RPC_METHODS.TASK_COLLABORATION_LIST, {
      taskId,
      view: 'events',
      afterSeq: firstStreamSeq,
    });
    expect(eventsAfter.events.every((e) => e.streamSeq > firstStreamSeq)).toBe(true);
    expect(eventsAfter.events.length).toBe(eventsAll.events.length - 1);
  }, 30_000);

  it('reads controlled artifacts with task/run/binding authorization and rejects traversal', async () => {
    const { home, client } = await setupDaemon();
    const taskId = 'task-collab-artifact';
    const stageRevision = await createTask(client, taskId);
    const snapshot = await client.call<{ run: { runId: string } }>(
      RPC_METHODS.TASK_COLLABORATION_SNAPSHOT,
      { taskId },
    );
    const otherRun = await client.call<{ run: { runId: string } }>(
      RPC_METHODS.TASK_COLLABORATION_SNAPSHOT,
      { taskId, stageRevision: stageRevision + 1 },
    );

    const workspaceManager = new TaskWorkspaceManager(home);
    const rawStore = new CollaborationStore(workspaceManager.getLayout(taskId));
    try {
      await rawStore.saveArtifact({
        runId: snapshot.run.runId,
        artifactId: 'art-note',
        kind: 'note',
        name: 'note.md',
        mime: 'text/markdown',
        content: '# hello artifact\n',
      });
      await rawStore.saveArtifact({
        runId: snapshot.run.runId,
        artifactId: 'art-bin',
        kind: 'weights',
        name: 'weights.bin',
        mime: 'application/octet-stream',
        content: new Uint8Array([0, 1, 2, 255, 128]),
      });
      await rawStore.saveArtifact({
        runId: otherRun.run.runId,
        artifactId: 'art-other-run',
        kind: 'note',
        name: 'other.md',
        mime: 'text/markdown',
        content: 'Other run artifact',
      });
    } finally {
      rawStore.close();
    }

    const textResult = await client.call<{
      taskId: string;
      runId: string;
      artifact: { artifactId: string; name: string; mime: string; sha256: string; bytes: number };
      encoding: string;
      content: string;
      byteLength: number;
    }>(RPC_METHODS.TASK_COLLABORATION_ARTIFACT, { taskId, artifactId: 'art-note' });
    expect(textResult.taskId).toBe(taskId);
    expect(textResult.runId).toBe(snapshot.run.runId);
    expect(textResult.encoding).toBe('utf8');
    expect(textResult.content).toBe('# hello artifact\n');
    expect(textResult.byteLength).toBe(Buffer.byteLength('# hello artifact\n', 'utf8'));
    expect(textResult.artifact).toMatchObject({
      artifactId: 'art-note',
      name: 'note.md',
      mime: 'text/markdown',
    });

    const base64Text = await client.call<{
      encoding: string;
      content: string;
      byteLength: number;
    }>(RPC_METHODS.TASK_COLLABORATION_ARTIFACT, {
      taskId,
      artifactId: 'art-note',
      encoding: 'base64',
    });
    expect(base64Text.encoding).toBe('base64');
    expect(Buffer.from(base64Text.content, 'base64').toString('utf8')).toBe('# hello artifact\n');

    const binaryResult = await client.call<{
      encoding: string;
      content: string;
      byteLength: number;
    }>(RPC_METHODS.TASK_COLLABORATION_ARTIFACT, { taskId, artifactId: 'art-bin' });
    expect(binaryResult.encoding).toBe('base64');
    expect(Buffer.from(binaryResult.content, 'base64')).toEqual(
      Buffer.from([0, 1, 2, 255, 128]),
    );
    expect(binaryResult.byteLength).toBe(5);

    // Explicit run/stageRevision selector resolves the matching run.
    const otherRunRead = await client.call<{
      runId: string;
      content: string;
    }>(RPC_METHODS.TASK_COLLABORATION_ARTIFACT, {
      taskId,
      stageRevision: stageRevision + 1,
      artifactId: 'art-other-run',
    });
    expect(otherRunRead.runId).toBe(otherRun.run.runId);
    expect(otherRunRead.content).toBe('Other run artifact');

    // Cross-run access is forbidden.
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_ARTIFACT, {
        taskId,
        artifactId: 'art-other-run',
      }),
      { code: -32005, data: { kind: 'collaboration', collaborationCode: 'FORBIDDEN' } },
    );

    // Assignment/dispatch binding authorization.
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_ARTIFACT, {
        taskId,
        artifactId: 'art-note',
        dispatchId: 'dispatch-not-owner',
      }),
      { code: -32005, data: { kind: 'collaboration', collaborationCode: 'FORBIDDEN' } },
    );
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_ARTIFACT, {
        taskId,
        artifactId: 'art-note',
        assignmentId: 'assignment-not-owner',
      }),
      { code: -32005, data: { kind: 'collaboration', collaborationCode: 'FORBIDDEN' } },
    );

    // Path traversal / unsafe artifact ids are rejected outright.
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_ARTIFACT, {
        taskId,
        artifactId: '../../agent_messages.jsonl',
      }),
      { code: -32005, data: { kind: 'collaboration', collaborationCode: 'FORBIDDEN' } },
    );
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_ARTIFACT, {
        taskId,
        artifactId: '..\\secret',
      }),
      { code: -32005, data: { kind: 'collaboration', collaborationCode: 'FORBIDDEN' } },
    );

    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_ARTIFACT, {
        taskId,
        artifactId: 'art-missing',
      }),
      { code: -32001, data: { kind: 'collaboration', collaborationCode: 'NOT_FOUND' } },
    );
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_ARTIFACT, {
        taskId,
        runId: 'run-missing',
        artifactId: 'art-note',
      }),
      { code: -32001, data: { kind: 'collaboration', collaborationCode: 'NOT_FOUND' } },
    );
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_ARTIFACT, {
        taskId,
        stageRevision: stageRevision + 9,
        artifactId: 'art-note',
      }),
      { code: -32001, data: { kind: 'collaboration', collaborationCode: 'NOT_FOUND' } },
    );
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_ARTIFACT, {
        taskId: 'task-missing',
        artifactId: 'art-note',
      }),
      { code: -32001 },
    );
  }, 30_000);

  it('projects and drives durable interactions: answers, gate decisions, steering, CAS/replay and enriched events', async () => {
    const { home, client } = await setupDaemon({ prefix: 'multiops-collab-inbox-' });
    const taskId = 'task-collab-control-plane';
    const stageRevision = await createTask(client, taskId);
    const snapshot = await client.call<{ run: { runId: string } }>(
      RPC_METHODS.TASK_COLLABORATION_SNAPSHOT,
      { taskId },
    );
    const runId = snapshot.run.runId;
    const branches = {
      leaderQuestion: 'branch-q',
      overrideGate: 'branch-gate-override',
      abortGate: 'branch-gate-abort',
      resumeGate: 'branch-gate-resume',
    } as const;

    // Seed parked dispatches through the real engine adapter (same semantics as the
    // strategy): one Leader-target question and three human-gate questions. Existing
    // session providers are recorded so later RPC calls can prove they never relabel them.
    const seeded = await withControlPlaneStore(home, taskId, stageRevision, async ({ store, adapter }) => {
      const wave = await adapter.planWave({
        stepId: 'stage2.r1.round1',
        requestId: `stage2|wave|${taskId}|stage2.r1.round1`,
        slots: Object.values(branches).map((branchId) => ({
          slot: branchId,
          brief: makeTestBrief(branchId),
        })),
      });
      const ask = async (index: number, question: string, target: 'leader' | 'human') => {
        const slot = wave.slots[index]!;
        const turn = await adapter.beginTurn({ slot });
        const receipt = await adapter.submitQuestion!(turn, {
          turn,
          question: {
            question,
            target,
            options: ['option-a', 'option-b'],
            context: `blocked while deciding ${question}`,
          },
          report: {
            status: 'blocked',
            changeSummary: 'partial edit kept in the worktree',
            leaderReport: `Need a decision: ${question}`,
            filesChanged: ['op_kernel/partial.cpp'],
            openIssues: [question],
            needsInput: true,
          },
          textReport: 'raw student output before blocking',
          reportSummary: {
            parseStatus: 'structured',
            leaderReport: `Need a decision: ${question}`,
            changeSummary: 'partial edit kept in the worktree',
            filesChanged: ['op_kernel/partial.cpp'],
            openIssues: [question],
          },
          artifacts: [
            {
              kind: 'student_report',
              name: `student-report-r1-${slot.branchId}`,
              content: JSON.stringify({ question }),
              mimeType: 'application/json',
            },
          ],
        });
        expect(receipt.committed).toBe(true);
        expect(receipt.target).toBe(target);
        return { slot, receipt };
      };
      const leaderQuestion = await ask(0, 'which dtype should the kernel use?', 'leader');
      const overrideGate = await ask(1, 'may I delete the frozen reference path?', 'human');
      const abortGate = await ask(2, 'should I stop work on this branch?', 'human');
      const resumeGate = await ask(3, 'which kernel variant should I keep?', 'human');
      const sessions = await store.listAgentSessions(runId);
      return { leaderQuestion, overrideGate, abortGate, resumeGate, sessions };
    });
    const gateIds = [
      seeded.overrideGate.receipt.gateId!,
      seeded.abortGate.receipt.gateId!,
      seeded.resumeGate.receipt.gateId!,
    ];
    expect(gateIds.every((gateId) => typeof gateId === 'string' && gateId.length > 0)).toBe(true);
    const leaderSession = seeded.sessions.find((session) => session.role === 'stage2_leader');
    expect(leaderSession?.provider).toBe('codex-test');
    const leaderRecipientKey = `session:${leaderSession!.sessionId}`;

    // Reading pending interactions projects questions + human gates and drains seeded events.
    const firstRead = await client.call<TaskCollaborationInteractionsResult>(
      RPC_METHODS.TASK_COLLABORATION_INTERACTIONS,
      { taskId },
    );
    expect(firstRead.taskId).toBe(taskId);
    expect(firstRead.capability.v2).toBe(true);
    expect(firstRead.run.runId).toBe(runId);
    const questionEntries = firstRead.interactions.filter((entry) => entry.kind === 'question');
    expect(questionEntries).toHaveLength(4);
    const leaderQuestionEntry = questionEntries.find(
      (entry) => entry.branchId === branches.leaderQuestion,
    );
    expect(leaderQuestionEntry).toMatchObject({
      kind: 'question',
      state: 'pending',
      messageId: seeded.leaderQuestion.receipt.questionMessageId,
      dispatchId: seeded.leaderQuestion.slot.dispatchId,
      branchId: branches.leaderQuestion,
    });
    expect(leaderQuestionEntry?.question).toMatchObject({
      question: 'which dtype should the kernel use?',
      target: 'leader',
      options: ['option-a', 'option-b'],
    });
    expect(leaderQuestionEntry?.artifacts).toHaveLength(1);
    const humanQuestionEntries = questionEntries.filter(
      (entry) => entry.question?.target === 'human',
    );
    expect(humanQuestionEntries).toHaveLength(3);
    for (const entry of humanQuestionEntries) {
      expect(typeof entry.metadata['gateId']).toBe('string');
    }
    const gateEntries = firstRead.interactions.filter((entry) => entry.kind === 'gate');
    expect(gateEntries.map((entry) => entry.gateId).sort()).toEqual([...gateIds].sort());
    for (const gate of [seeded.overrideGate, seeded.abortGate, seeded.resumeGate]) {
      const entry = gateEntries.find((item) => item.gateId === gate.receipt.gateId);
      expect(entry).toMatchObject({
        kind: 'gate',
        state: 'pending',
        gateId: gate.receipt.gateId,
        branchId: gate.slot.branchId,
        dispatchId: gate.slot.dispatchId,
      });
      expect(entry?.gate).toMatchObject({
        gateId: gate.receipt.gateId,
        status: 'pending',
        version: 1,
        branchId: gate.slot.branchId,
        dispatchId: gate.slot.dispatchId,
        sourceMessageId: gate.receipt.questionMessageId,
        options: ['option-a', 'option-b'],
      });
    }

    const leaderOnly = await client.call<TaskCollaborationInteractionsResult>(
      RPC_METHODS.TASK_COLLABORATION_INTERACTIONS,
      { taskId, role: 'leader' },
    );
    expect(leaderOnly.interactions.map((entry) => entry.messageId)).toEqual([
      seeded.leaderQuestion.receipt.questionMessageId,
    ]);
    const gatesOnly = await client.call<TaskCollaborationInteractionsResult>(
      RPC_METHODS.TASK_COLLABORATION_INTERACTIONS,
      { taskId, kinds: ['gate'] },
    );
    expect(gatesOnly.interactions.map((entry) => entry.gateId).sort()).toEqual([...gateIds].sort());
    const branchOnly = await client.call<TaskCollaborationInteractionsResult>(
      RPC_METHODS.TASK_COLLABORATION_INTERACTIONS,
      { taskId, branchId: branches.leaderQuestion },
    );
    expect(branchOnly.interactions.map((entry) => entry.messageId)).toEqual([
      seeded.leaderQuestion.receipt.questionMessageId,
    ]);

    // The seeded events were enriched with gate / dispatch snapshots and message deliveries.
    const seededNotes = collaborationNotifications(client.notifications, taskId);
    const gateCreatedNotes = seededNotes.filter((n) => n.params.event.type === 'gate.created');
    expect(gateCreatedNotes.map((n) => n.params.gate?.gateId).sort()).toEqual([...gateIds].sort());
    expect(
      gateCreatedNotes.every((n) => n.params.gate?.status === 'pending'),
    ).toBe(true);
    const dispatchCreatedNotes = seededNotes.filter(
      (n) => n.params.event.type === 'dispatch.created',
    );
    expect(dispatchCreatedNotes).toHaveLength(4);
    expect(
      dispatchCreatedNotes.every((n) => typeof n.params.dispatch?.dispatchId === 'string'),
    ).toBe(true);
    const dispatchWaitingNotes = seededNotes.filter((n) => n.params.event.type === 'dispatch.waiting');
    expect(
      dispatchWaitingNotes.map((n) => n.params.dispatch?.executionState).sort(),
    ).toEqual(['waiting_gate', 'waiting_gate', 'waiting_gate', 'waiting_reply']);
    const questionNotes = seededNotes.filter(
      (n) => n.params.event.type === 'message.appended' && n.params.message?.kind === 'question',
    );
    expect(questionNotes).toHaveLength(4);
    expect(questionNotes.every((n) => (n.params.deliveries?.length ?? 0) > 0)).toBe(true);

    // Human-target questions are gate-bound: answerQuestion must refuse them.
    const gateBoundError = await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_ANSWER_QUESTION, {
        taskId,
        questionMessageId: seeded.overrideGate.receipt.questionMessageId,
        answer: 'should be rejected',
      }),
      { code: -32002, data: { kind: 'collaboration', collaborationCode: 'CONFLICT' } },
    );
    expect(gateBoundError.message).toContain('human gate');
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_ANSWER_QUESTION, {
        taskId,
        questionMessageId: 'msg-does-not-exist',
        answer: 'nothing to answer',
      }),
      { code: -32001, data: { kind: 'collaboration', collaborationCode: 'NOT_FOUND' } },
    );

    // Human answer to a Leader-target question: durable reply, Leader inbox question acked.
    const answerCursor = client.notifications.length;
    const answered = await client.call<TaskCollaborationAnswerQuestionResult>(
      RPC_METHODS.TASK_COLLABORATION_ANSWER_QUESTION,
      {
        taskId,
        questionMessageId: seeded.leaderQuestion.receipt.questionMessageId,
        dispatchId: seeded.leaderQuestion.slot.dispatchId,
        answer: 'Use bf16 accumulation',
        requestId: 'req-answer-leader-question',
      },
    );
    expect(answered.run.runId).toBe(runId);
    expect(answered.receipt).toMatchObject({
      dispatchId: seeded.leaderQuestion.slot.dispatchId,
      branchId: branches.leaderQuestion,
      questionMessageId: seeded.leaderQuestion.receipt.questionMessageId,
      questionAcked: true,
      resumed: false,
      state: 'waiting_reply',
      replayed: false,
    });
    expect(answered.receipt.replyMessageId).toBeTruthy();
    expect(answered.receipt.questionDeliveryId).toBeTruthy();
    const answerNotes = collaborationNotifications(client.notifications.slice(answerCursor), taskId);
    const replyNote = answerNotes.find(
      (n) =>
        n.params.event.type === 'message.appended' &&
        n.params.message?.messageId === answered.receipt.replyMessageId,
    );
    expect(replyNote?.params.message).toMatchObject({
      kind: 'reply',
      replyToId: seeded.leaderQuestion.receipt.questionMessageId,
      branchId: branches.leaderQuestion,
      body: 'Use bf16 accumulation',
    });
    expect(replyNote?.params.message?.typedPayload?.schemaId).toBe('question_answer');
    expect(replyNote?.params.message?.typedPayload?.payload).toMatchObject({
      questionMessageId: seeded.leaderQuestion.receipt.questionMessageId,
      answer: 'Use bf16 accumulation',
      answeredBy: 'human',
    });
    expect(replyNote?.params.deliveries).toHaveLength(1);
    expect(replyNote?.params.deliveries?.[0]?.recipientKey).toBe(
      `session:${seeded.leaderQuestion.slot.sessionId}`,
    );

    const replayedAnswer = await client.call<TaskCollaborationAnswerQuestionResult>(
      RPC_METHODS.TASK_COLLABORATION_ANSWER_QUESTION,
      {
        taskId,
        questionMessageId: seeded.leaderQuestion.receipt.questionMessageId,
        answer: 'Use bf16 accumulation',
        requestId: 'req-answer-leader-question',
      },
    );
    expect(replayedAnswer.receipt).toMatchObject({
      replyMessageId: answered.receipt.replyMessageId,
      questionAcked: true,
      replayed: true,
      state: 'waiting_reply',
    });
    const leaderAfterAnswer = await client.call<TaskCollaborationInteractionsResult>(
      RPC_METHODS.TASK_COLLABORATION_INTERACTIONS,
      { taskId, role: 'leader' },
    );
    expect(leaderAfterAnswer.interactions).toEqual([]);

    // Gate validation: override needs an instruction; unknown gates and stale CAS fail.
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_RESOLVE_GATE, {
        taskId,
        gateId: seeded.overrideGate.receipt.gateId,
        decision: 'override_instruction',
      }),
      { code: -32602 },
    );
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_RESOLVE_GATE, {
        taskId,
        gateId: 'gate-does-not-exist',
        decision: 'resume',
      }),
      { code: -32001, data: { kind: 'collaboration', collaborationCode: 'NOT_FOUND' } },
    );
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_RESOLVE_GATE, {
        taskId,
        gateId: seeded.overrideGate.receipt.gateId,
        decision: 'resume',
        expectedVersion: 99,
      }),
      { code: -32002, data: { kind: 'collaboration', collaborationCode: 'CONFLICT' } },
    );

    // override_instruction: reply to Student + durable Leader steering + gate snapshot.
    const overrideCursor = client.notifications.length;
    const overrideResult = await client.call<TaskCollaborationResolveGateResult>(
      RPC_METHODS.TASK_COLLABORATION_RESOLVE_GATE,
      {
        taskId,
        gateId: seeded.overrideGate.receipt.gateId,
        decision: 'override_instruction',
        instruction: 'Use the fused kernel path',
        selectedAction: 'option-a',
        expectedVersion: 1,
        requestId: 'req-gate-override',
      },
    );
    expect(overrideResult.assistanceResolved).toBe(false);
    expect(overrideResult.receipt).toMatchObject({
      gateId: seeded.overrideGate.receipt.gateId,
      decision: 'override_instruction',
      responder: 'human',
      version: 2,
      status: 'resolved',
      won: true,
      dispatchId: seeded.overrideGate.slot.dispatchId,
      resumed: false,
      replayed: false,
    });
    expect(overrideResult.receipt.replyMessageId).toBeTruthy();
    expect(overrideResult.gate).toMatchObject({
      gateId: seeded.overrideGate.receipt.gateId,
      status: 'resolved',
      version: 2,
      resolution: {
        decision: 'override_instruction',
        responder: 'human',
        instruction: 'Use the fused kernel path',
      },
    });
    const overrideNotes = collaborationNotifications(
      client.notifications.slice(overrideCursor),
      taskId,
    );
    const overrideResolvedNote = overrideNotes.find(
      (n) =>
        n.params.event.type === 'gate.resolved' &&
        n.params.gate?.gateId === seeded.overrideGate.receipt.gateId,
    );
    expect(overrideResolvedNote?.params.gate).toMatchObject({
      gateId: seeded.overrideGate.receipt.gateId,
      status: 'resolved',
      version: 2,
      resolution: { decision: 'override_instruction', instruction: 'Use the fused kernel path' },
    });
    const overrideReplyNote = overrideNotes.find(
      (n) =>
        n.params.event.type === 'message.appended' &&
        n.params.message?.messageId === overrideResult.receipt.replyMessageId,
    );
    expect(overrideReplyNote?.params.message).toMatchObject({
      kind: 'reply',
      branchId: branches.overrideGate,
      body: 'Use the fused kernel path',
    });
    expect(overrideReplyNote?.params.message?.typedPayload?.schemaId).toBe('human_gate_resolution');
    expect(overrideReplyNote?.params.message?.typedPayload?.payload).toMatchObject({
      gateId: seeded.overrideGate.receipt.gateId,
      decision: 'override_instruction',
      instruction: 'Use the fused kernel path',
      selectedAction: 'option-a',
      responder: 'human',
    });
    expect(overrideReplyNote?.params.deliveries?.[0]?.recipientKey).toBe(
      `session:${seeded.overrideGate.slot.sessionId}`,
    );
    const gateSteeringNote = overrideNotes.find(
      (n) =>
        n.params.event.type === 'message.appended' &&
        n.params.message?.kind === 'steering' &&
        n.params.message?.metadata?.['gateId'] === seeded.overrideGate.receipt.gateId,
    );
    expect(gateSteeringNote?.params.message).toMatchObject({
      kind: 'steering',
      branchId: branches.overrideGate,
      dispatchId: seeded.overrideGate.slot.dispatchId,
      body: 'Use the fused kernel path',
    });
    expect(gateSteeringNote?.params.message?.typedPayload).toMatchObject({
      schemaId: 'human_steering',
      payload: {
        instruction: 'Use the fused kernel path',
        targetRole: 'leader',
        gateId: seeded.overrideGate.receipt.gateId,
        branchId: branches.overrideGate,
        dispatchId: seeded.overrideGate.slot.dispatchId,
      },
    });
    expect(gateSteeringNote?.params.deliveries?.[0]?.recipientKey).toBe(leaderRecipientKey);

    // A late resolver never re-applies: CAS replay reports the winning decision.
    const lateGate = await client.call<TaskCollaborationResolveGateResult>(
      RPC_METHODS.TASK_COLLABORATION_RESOLVE_GATE,
      {
        taskId,
        gateId: seeded.overrideGate.receipt.gateId,
        decision: 'abort',
        requestId: 'req-gate-override-late',
      },
    );
    expect(lateGate.assistanceResolved).toBe(false);
    expect(lateGate.receipt).toMatchObject({
      gateId: seeded.overrideGate.receipt.gateId,
      decision: 'override_instruction',
      responder: 'human',
      version: 2,
      status: 'already_resolved',
      won: false,
      replayed: true,
      replyMessageId: overrideResult.receipt.replyMessageId,
      dispatchId: seeded.overrideGate.slot.dispatchId,
      resumed: false,
    });
    expect(lateGate.gate).toMatchObject({
      status: 'resolved',
      version: 2,
      resolution: { decision: 'override_instruction' },
    });

    // abort: no Student reply; durable status message to Leader; dispatch stays parked
    // for the strategy to settle as cancelled.
    const abortCursor = client.notifications.length;
    const abortResult = await client.call<TaskCollaborationResolveGateResult>(
      RPC_METHODS.TASK_COLLABORATION_RESOLVE_GATE,
      {
        taskId,
        gateId: seeded.abortGate.receipt.gateId,
        decision: 'abort',
        message: 'Stop work on this branch',
        requestId: 'req-gate-abort',
      },
    );
    expect(abortResult.assistanceResolved).toBe(false);
    expect(abortResult.receipt).toMatchObject({
      gateId: seeded.abortGate.receipt.gateId,
      decision: 'abort',
      responder: 'human',
      version: 2,
      status: 'resolved',
      won: true,
      dispatchId: seeded.abortGate.slot.dispatchId,
      resumed: false,
      replayed: false,
    });
    expect(abortResult.receipt.replyMessageId).toBeTruthy();
    expect(abortResult.gate).toMatchObject({
      status: 'resolved',
      resolution: { decision: 'abort', message: 'Stop work on this branch' },
    });
    const abortNotes = collaborationNotifications(client.notifications.slice(abortCursor), taskId);
    const abortStatusNote = abortNotes.find(
      (n) =>
        n.params.event.type === 'message.appended' &&
        n.params.message?.messageId === abortResult.receipt.replyMessageId,
    );
    expect(abortStatusNote?.params.message).toMatchObject({
      kind: 'status',
      branchId: branches.abortGate,
      dispatchId: seeded.abortGate.slot.dispatchId,
      body: 'Stop work on this branch',
    });
    expect(abortStatusNote?.params.message?.metadata).toMatchObject({
      gateId: seeded.abortGate.receipt.gateId,
      decision: 'abort',
    });
    expect(abortStatusNote?.params.deliveries?.[0]?.recipientKey).toBe(leaderRecipientKey);
    expect(
      abortNotes.some(
        (n) =>
          n.params.event.type === 'message.appended' &&
          n.params.message?.kind === 'steering' &&
          n.params.message?.metadata?.['gateId'] === seeded.abortGate.receipt.gateId,
      ),
    ).toBe(false);

    // resume: reply to the Student only (no gate steering), human question acked.
    const resumeCursor = client.notifications.length;
    const resumeResult = await client.call<TaskCollaborationResolveGateResult>(
      RPC_METHODS.TASK_COLLABORATION_RESOLVE_GATE,
      {
        taskId,
        gateId: seeded.resumeGate.receipt.gateId,
        decision: 'resume',
        selectedAction: 'option-b',
        requestId: 'req-gate-resume',
      },
    );
    expect(resumeResult.assistanceResolved).toBe(false);
    expect(resumeResult.receipt).toMatchObject({
      gateId: seeded.resumeGate.receipt.gateId,
      decision: 'resume',
      responder: 'human',
      version: 2,
      status: 'resolved',
      won: true,
      dispatchId: seeded.resumeGate.slot.dispatchId,
      resumed: false,
      replayed: false,
    });
    expect(resumeResult.receipt.replyMessageId).toBeTruthy();
    const resumeNotes = collaborationNotifications(client.notifications.slice(resumeCursor), taskId);
    const resumeReplyNote = resumeNotes.find(
      (n) =>
        n.params.event.type === 'message.appended' &&
        n.params.message?.messageId === resumeResult.receipt.replyMessageId,
    );
    expect(resumeReplyNote?.params.message).toMatchObject({
      kind: 'reply',
      branchId: branches.resumeGate,
    });
    expect(resumeReplyNote?.params.message?.typedPayload?.payload).toMatchObject({
      gateId: seeded.resumeGate.receipt.gateId,
      decision: 'resume',
      selectedAction: 'option-b',
      responder: 'human',
    });
    expect(
      resumeNotes.some(
        (n) =>
          n.params.event.type === 'message.appended' &&
          n.params.message?.kind === 'steering' &&
          n.params.message?.metadata?.['gateId'] === seeded.resumeGate.receipt.gateId,
      ),
    ).toBe(false);

    const openGates = await client.call<TaskCollaborationInteractionsResult>(
      RPC_METHODS.TASK_COLLABORATION_INTERACTIONS,
      { taskId, kinds: ['gate'] },
    );
    expect(openGates.interactions).toEqual([]);
    const closedGates = await client.call<TaskCollaborationInteractionsResult>(
      RPC_METHODS.TASK_COLLABORATION_INTERACTIONS,
      { taskId, kinds: ['gate'], includeClosed: true },
    );
    expect(closedGates.interactions).toHaveLength(3);
    expect(closedGates.interactions.every((entry) => entry.state === 'resolved')).toBe(true);
    // The override's durable Leader steering is visible in the Leader inbox with attribution.
    const leaderSteeringInbox = await client.call<TaskCollaborationInteractionsResult>(
      RPC_METHODS.TASK_COLLABORATION_INTERACTIONS,
      { taskId, role: 'leader', kinds: ['steering'] },
    );
    expect(leaderSteeringInbox.interactions).toHaveLength(1);
    expect(leaderSteeringInbox.interactions[0]).toMatchObject({
      kind: 'steering',
      state: 'pending',
      branchId: branches.overrideGate,
      dispatchId: seeded.overrideGate.slot.dispatchId,
    });
    expect(leaderSteeringInbox.interactions[0]?.steering).toMatchObject({
      instruction: 'Use the fused kernel path',
      targetRole: 'leader',
      gateId: seeded.overrideGate.receipt.gateId,
    });

    // Steering validation and exact addressing.
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_POST_STEERING, {
        taskId,
        targetRole: 'leader',
        instruction: '   ',
      }),
      { code: -32602 },
    );
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_POST_STEERING, {
        taskId,
        targetRole: 'student',
        instruction: 'missing branch',
      }),
      { code: -32602 },
    );
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_POST_STEERING, {
        taskId,
        targetRole: 'student',
        branchId: 'branch-no-session',
        instruction: 'nobody home',
      }),
      { code: -32001, data: { kind: 'collaboration', collaborationCode: 'NOT_FOUND' } },
    );
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_POST_STEERING, {
        taskId,
        targetRole: 'student',
        branchId: branches.leaderQuestion,
        dispatchId: seeded.overrideGate.slot.dispatchId,
        instruction: 'wrong dispatch',
      }),
      { code: -32002, data: { kind: 'collaboration', collaborationCode: 'CONFLICT' } },
    );

    const leaderSteerCursor = client.notifications.length;
    const leaderSteer = await client.call<TaskCollaborationPostSteeringResult>(
      RPC_METHODS.TASK_COLLABORATION_POST_STEERING,
      {
        taskId,
        targetRole: 'leader',
        branchId: branches.leaderQuestion,
        dispatchId: seeded.leaderQuestion.slot.dispatchId,
        instruction: 'Prefer smaller tiles',
        requestId: 'req-steer-leader',
      },
    );
    expect(leaderSteer.receipt).toMatchObject({
      targetRole: 'leader',
      branchId: branches.leaderQuestion,
      dispatchId: seeded.leaderQuestion.slot.dispatchId,
      recipientKey: leaderRecipientKey,
      state: 'pending',
      replayed: false,
    });
    expect(leaderSteer.receipt.messageId).toBeTruthy();
    expect(leaderSteer.receipt.deliveryId).toBeTruthy();
    const leaderSteerNote = collaborationNotifications(
      client.notifications.slice(leaderSteerCursor),
      taskId,
    ).find(
      (n) =>
        n.params.event.type === 'message.appended' &&
        n.params.message?.messageId === leaderSteer.receipt.messageId,
    );
    expect(leaderSteerNote?.params.message).toMatchObject({
      kind: 'steering',
      branchId: branches.leaderQuestion,
      dispatchId: seeded.leaderQuestion.slot.dispatchId,
      body: 'Prefer smaller tiles',
    });
    expect(leaderSteerNote?.params.message?.typedPayload?.schemaId).toBe('human_steering');
    expect(leaderSteerNote?.params.deliveries).toHaveLength(1);
    expect(leaderSteerNote?.params.deliveries?.[0]?.recipientKey).toBe(leaderRecipientKey);

    const replayedLeaderSteer = await client.call<TaskCollaborationPostSteeringResult>(
      RPC_METHODS.TASK_COLLABORATION_POST_STEERING,
      {
        taskId,
        targetRole: 'leader',
        instruction: 'Prefer smaller tiles',
        requestId: 'req-steer-leader',
      },
    );
    expect(replayedLeaderSteer.receipt).toMatchObject({
      messageId: leaderSteer.receipt.messageId,
      recipientKey: leaderRecipientKey,
      targetRole: 'leader',
      branchId: branches.leaderQuestion,
      dispatchId: seeded.leaderQuestion.slot.dispatchId,
      replayed: true,
    });
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_POST_STEERING, {
        taskId,
        targetRole: 'leader',
        instruction: 'Different instruction with the same request id',
        requestId: 'req-steer-leader',
      }),
      { code: -32002, data: { kind: 'collaboration', collaborationCode: 'CONFLICT' } },
    );

    const studentSteerCursor = client.notifications.length;
    const studentSteer = await client.call<TaskCollaborationPostSteeringResult>(
      RPC_METHODS.TASK_COLLABORATION_POST_STEERING,
      {
        taskId,
        targetRole: 'student',
        branchId: branches.leaderQuestion,
        instruction: 'Use the bf16 path',
        requestId: 'req-steer-student',
      },
    );
    expect(studentSteer.receipt).toMatchObject({
      targetRole: 'student',
      branchId: branches.leaderQuestion,
      dispatchId: seeded.leaderQuestion.slot.dispatchId,
      recipientKey: `session:${seeded.leaderQuestion.slot.sessionId}`,
      state: 'pending',
      replayed: false,
    });
    const studentSteerNote = collaborationNotifications(
      client.notifications.slice(studentSteerCursor),
      taskId,
    ).find(
      (n) =>
        n.params.event.type === 'message.appended' &&
        n.params.message?.messageId === studentSteer.receipt.messageId,
    );
    expect(studentSteerNote?.params.message).toMatchObject({
      kind: 'steering',
      branchId: branches.leaderQuestion,
      dispatchId: seeded.leaderQuestion.slot.dispatchId,
      body: 'Use the bf16 path',
    });
    expect(studentSteerNote?.params.deliveries).toHaveLength(1);
    expect(studentSteerNote?.params.deliveries?.[0]?.recipientKey).toBe(
      `session:${seeded.leaderQuestion.slot.sessionId}`,
    );
    const replayedStudentSteer = await client.call<TaskCollaborationPostSteeringResult>(
      RPC_METHODS.TASK_COLLABORATION_POST_STEERING,
      {
        taskId,
        targetRole: 'student',
        branchId: branches.leaderQuestion,
        instruction: 'Use the bf16 path',
        requestId: 'req-steer-student',
      },
    );
    expect(replayedStudentSteer.receipt).toMatchObject({
      messageId: studentSteer.receipt.messageId,
      targetRole: 'student',
      branchId: branches.leaderQuestion,
      dispatchId: seeded.leaderQuestion.slot.dispatchId,
      replayed: true,
    });
    const studentSteeringInbox = await client.call<TaskCollaborationInteractionsResult>(
      RPC_METHODS.TASK_COLLABORATION_INTERACTIONS,
      { taskId, role: 'student', branchId: branches.leaderQuestion, kinds: ['steering'] },
    );
    expect(studentSteeringInbox.interactions.map((entry) => entry.messageId)).toEqual([
      studentSteer.receipt.messageId,
    ]);

    // Durable side effects and session provider preservation, checked on a fresh store handle.
    const finalStore = new CollaborationStore(
      new TaskWorkspaceManager(home).getLayout(taskId),
    );
    try {
      const sessions = await finalStore.listAgentSessions(runId);
      expect(sessions).toHaveLength(5);
      expect(sessions.filter((session) => session.role === 'stage2_leader')).toHaveLength(1);
      expect(
        sessions
          .filter((session) => session.role === 'stage2_leader')
          .every((session) => session.provider === 'codex-test'),
      ).toBe(true);
      expect(
        sessions
          .filter((session) => session.role === 'stage2_subagent')
          .every((session) => session.provider === 'claude-test'),
      ).toBe(true);

      const gates = await finalStore.listGates(runId);
      expect(gates).toHaveLength(3);
      expect(gates.every((gate) => gate.status === 'resolved')).toBe(true);
      const decisions = new Map(gates.map((gate) => [gate.gateId, gate.resolution?.decision]));
      expect(decisions.get(seeded.overrideGate.receipt.gateId!)).toBe('override_instruction');
      expect(decisions.get(seeded.abortGate.receipt.gateId!)).toBe('abort');
      expect(decisions.get(seeded.resumeGate.receipt.gateId!)).toBe('resume');

      // Resolution alone never resumes or settles a parked dispatch: the strategy owns that.
      expect(
        (await finalStore.getDispatchAttempt(seeded.abortGate.slot.dispatchId))?.executionState,
      ).toBe('waiting_gate');
      expect(
        (await finalStore.getDispatchAttempt(seeded.resumeGate.slot.dispatchId))?.executionState,
      ).toBe('waiting_gate');
      expect(
        (await finalStore.getDispatchAttempt(seeded.leaderQuestion.slot.dispatchId))?.executionState,
      ).toBe('waiting_reply');

      const deliveryStatuses = async (messageId: string) =>
        (await finalStore.listDeliveries(runId, { messageId })).deliveries.map(
          (delivery) => delivery.status,
        );
      expect(await deliveryStatuses(seeded.overrideGate.receipt.questionMessageId)).toEqual([
        'acked',
      ]);
      expect(await deliveryStatuses(seeded.abortGate.receipt.questionMessageId)).toEqual([
        'cancelled',
      ]);
      expect(await deliveryStatuses(seeded.resumeGate.receipt.questionMessageId)).toEqual([
        'acked',
      ]);
      expect(await deliveryStatuses(seeded.leaderQuestion.receipt.questionMessageId)).toEqual([
        'acked',
      ]);

      const studentSteerMessage = await finalStore.getMessage(
        runId,
        studentSteer.receipt.messageId,
      );
      expect(studentSteerMessage?.to).toMatchObject({
        kind: 'student',
        branchId: branches.leaderQuestion,
      });
      const studentSteerDeliveries = (
        await finalStore.listDeliveries(runId, { messageId: studentSteer.receipt.messageId })
      ).deliveries;
      expect(studentSteerDeliveries).toHaveLength(1);
      expect(studentSteerDeliveries[0]?.recipientKey).toBe(
        `session:${seeded.leaderQuestion.slot.sessionId}`,
      );
      const leaderSteerMessage = await finalStore.getMessage(
        runId,
        leaderSteer.receipt.messageId,
      );
      expect(leaderSteerMessage?.to).toMatchObject({ kind: 'leader' });
      const gateSteeringMessage = await finalStore.getMessage(
        runId,
        gateSteeringNote!.params.message!.messageId,
      );
      expect(gateSteeringMessage?.metadata).toMatchObject({
        gateId: seeded.overrideGate.receipt.gateId,
        targetRole: 'leader',
        branchId: branches.overrideGate,
        dispatchId: seeded.overrideGate.slot.dispatchId,
      });
    } finally {
      finalStore.close();
    }
  }, 30_000);

  it('falls back to legacy when node:sqlite is unavailable without blocking daemon startup', async () => {
    const { home, client } = await setupDaemon({
      sqliteAvailable: () => false,
      prefix: 'multiops-collab-legacy-',
    });
    const info = await client.call<{
      collaboration: {
        v2: boolean;
        mode: string;
        sqlite: boolean;
        legacyImport: boolean;
        artifacts: boolean;
        execution: string;
        reason?: string;
      };
    }>(RPC_METHODS.SYSTEM_INFO);
    expect(info.collaboration).toMatchObject({
      v2: false,
      mode: 'legacy',
      sqlite: false,
      legacyImport: false,
      artifacts: false,
      execution: 'v1',
    });
    expect(info.collaboration.reason).toContain('node:sqlite');

    const taskId = 'task-collab-fallback';
    await createTask(client, taskId);

    // Legacy mailbox continues to work end-to-end.
    const legacySent = await client.call<{ message: { messageId: string; kind: string } }>(
      RPC_METHODS.TASK_COMMS_SEND,
      {
        taskId,
        toRole: 'stage2_leader',
        kind: 'steering',
        subject: 'Legacy fallback steering',
        body: 'Works without node:sqlite.',
      },
    );
    const legacyList = await client.call<{ messages: Array<{ messageId: string }> }>(
      RPC_METHODS.TASK_COMMS_LIST,
      { taskId },
    );
    expect(legacyList.messages.map((m) => m.messageId)).toEqual([legacySent.message.messageId]);
    expect(
      client.notifications.some(
        (n) =>
          n.method === 'event.agent_message' &&
          n.params.taskId === taskId &&
          n.params.message.messageId === legacySent.message.messageId,
      ),
    ).toBe(true);

    const unavailableData = {
      kind: 'collaboration',
      collaborationCode: 'UNAVAILABLE',
      legacyFallback: true,
    };
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_SNAPSHOT, { taskId }),
      { code: -32003, data: unavailableData },
    );
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_LIST, { taskId, view: 'messages' }),
      { code: -32003, data: unavailableData },
    );
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_SEND, {
        taskId,
        requestId: 'req-unavailable',
        to: { kind: 'role', role: 'stage2_leader' },
        kind: 'status',
        subject: 'Should fail',
        body: 'v2 unavailable.',
      }),
      { code: -32003, data: unavailableData },
    );
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_ARTIFACT, {
        taskId,
        artifactId: 'art-note',
      }),
      { code: -32003, data: unavailableData },
    );
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_INTERACTIONS, { taskId }),
      { code: -32003, data: unavailableData },
    );
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_ANSWER_QUESTION, {
        taskId,
        questionMessageId: 'msg-unavailable',
        answer: 'should fail',
      }),
      { code: -32003, data: unavailableData },
    );
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_RESOLVE_GATE, {
        taskId,
        gateId: 'gate-unavailable',
        decision: 'resume',
      }),
      { code: -32003, data: unavailableData },
    );
    await expectRpcError(
      client.call(RPC_METHODS.TASK_COLLABORATION_POST_STEERING, {
        taskId,
        targetRole: 'leader',
        instruction: 'should fail',
      }),
      { code: -32003, data: unavailableData },
    );

    // No collaboration sqlite database must be created on the legacy fallback path.
    const dbFile = path.join(home, 'tasks', taskId, 'stage2', 'collaboration', 'collaboration.sqlite');
    await expect(fs.access(dbFile)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 30_000);
});
