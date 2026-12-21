import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CollaborationStore,
  CollaborationStoreError,
  CollaborationValidationError,
  TaskWorkspaceLayout,
  TaskWorkspaceManager,
  isCollaborationSqliteAvailable,
} from '../src/index.js';
import { afterEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';

const tempDirs: string[] = [];
const openStores: CollaborationStore[] = [];

function makeBrief(branchId: string, overrides: Record<string, unknown> = {}) {
  return {
    briefId: `brief-${branchId}`,
    branchId,
    loopKind: 'initial_impl' as const,
    objective: `Objective for ${branchId}`,
    ragSnippets: [],
    constraints: [],
    maxLocalEvalBudget: 2,
    ...overrides,
  };
}

function openStore(
  layout: TaskWorkspaceLayout,
  options?: ConstructorParameters<typeof CollaborationStore>[1],
): CollaborationStore {
  const store = new CollaborationStore(layout, options);
  openStores.push(store);
  return store;
}

async function createTask(taskId = 'task-1'): Promise<{
  baseDir: string;
  layout: TaskWorkspaceLayout;
  store: CollaborationStore;
}> {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-collab-'));
  tempDirs.push(baseDir);
  const manager = new TaskWorkspaceManager(baseDir);
  const layout = manager.getLayout(taskId);
  const store = openStore(layout);
  return { baseDir, layout, store };
}

async function bootstrap(
  store: CollaborationStore,
  opts: { stageRevision?: number; branchId?: string; slot?: string; planIndex?: number; strategyStepId?: string } = {},
) {
  const stageRevision = opts.stageRevision ?? 1;
  const branchId = opts.branchId ?? 'branch-a';
  const { run } = await store.ensureRun({ stageRevision });
  const suffix = `${run.runId}-${branchId}-${opts.slot ?? 'slot-0'}`;
  const leader =
    (await store.listAgentSessions(run.runId)).find((s) => s.role === 'stage2_leader') ??
    (await store.ensureAgentSession({
      runId: run.runId,
      sessionId: `leader-${run.runId}`,
      role: 'stage2_leader',
      provider: 'codex',
    }));
  const student = await store.ensureAgentSession({
    runId: run.runId,
    sessionId: `student-${suffix}`,
    role: 'stage2_subagent',
    branchId,
    provider: 'claude',
  });
  const { assignment } = await store.recordAssignment({
    runId: run.runId,
    strategyStepId: opts.strategyStepId ?? 'step-1',
    slot: opts.slot ?? 'slot-0',
    planIndex: opts.planIndex ?? 0,
    brief: makeBrief(branchId),
  });
  const createdAttempt = await store.createDispatchAttempt({
    runId: run.runId,
    assignmentId: assignment.assignmentId,
    sessionId: student.sessionId,
  });
  await store.bindSessionDispatch({
    sessionId: student.sessionId,
    dispatchId: createdAttempt.dispatchId,
  });
  const attempt =
    (await store.startDispatch({
      dispatchId: createdAttempt.dispatchId,
      ownerEpoch: createdAttempt.ownerEpoch,
    })) ?? createdAttempt;
  return { run, leader, student, assignment, attempt };
}

function leaderSender(leader: { sessionId: string }) {
  return {
    role: 'stage2_leader',
    sessionId: leader.sessionId,
    verifiedBy: 'host' as const,
  };
}

function studentSender(
  student: { sessionId: string },
  attempt: { dispatchId: string; branchId: string },
) {
  return {
    role: 'stage2_subagent',
    sessionId: student.sessionId,
    dispatchId: attempt.dispatchId,
    branchId: attempt.branchId,
    verifiedBy: 'host' as const,
  };
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toMatchObject({ code });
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
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  }
});

describe('CollaborationStore: persistence choice & run lifecycle', () => {
  it('reports node:sqlite availability and rejects paths outside the task directory', async () => {
    expect(isCollaborationSqliteAvailable()).toBe(true);
    const { baseDir, layout, store } = await createTask();
    expect(store.schemaVersion).toBe('1');
    expect(store.dbFile.startsWith(layout.taskDir)).toBe(true);

    expect(
      () =>
        new CollaborationStore(layout, {
          dbFile: path.join(baseDir, 'outside.sqlite'),
        }),
    ).toThrow(CollaborationValidationError);
    expect(
      () =>
        new CollaborationStore(layout, {
          artifactRoot: path.join(baseDir, 'outside-artifacts'),
        }),
    ).toThrow(CollaborationValidationError);
  });

  it('creates runs idempotently per (taskId, stageRevision) with isolated revisions', async () => {
    const { store } = await createTask('task-runs');
    const first = await store.ensureRun({ stageRevision: 1 });
    expect(first.created).toBe(true);
    expect(first.run.status).toBe('active');
    expect(first.run.epoch).toBe(0);
    expect(first.run.taskId).toBe('task-runs');

    const repeat = await store.ensureRun({ stageRevision: 1 });
    expect(repeat.created).toBe(false);
    expect(repeat.run.runId).toBe(first.run.runId);

    await expectCode(store.ensureRun({ stageRevision: 1, runId: 'different-run' }), 'CONFLICT');
    await expectCode(store.ensureRun({ stageRevision: 1, epoch: 3 }), 'CONFLICT');
    await expectCode(store.ensureRun({ stageRevision: 1, taskId: 'other-task' }), 'VALIDATION');
    await expectCode(store.ensureRun({ stageRevision: -1 }), 'VALIDATION');

    const second = await store.ensureRun({ stageRevision: 2 });
    expect(second.created).toBe(true);
    expect(second.run.runId).not.toBe(first.run.runId);
    expect((await store.listRuns()).map((run) => run.stageRevision)).toEqual([1, 2]);
    expect((await store.getRunByStageRevision(2))?.runId).toBe(second.run.runId);
    expect(await store.getRunByStageRevision(9)).toBeUndefined();
    expect(await store.getRun('missing')).toBeUndefined();

    // Explicit runId collision on a new revision is rejected.
    await expectCode(
      store.ensureRun({ stageRevision: 3, runId: first.run.runId }),
      'CONFLICT',
    );
  });

  it('pauses/resumes with epoch bump and closes by cancelling pending work', async () => {
    const { store } = await createTask('task-lifecycle');
    const ctx = await bootstrap(store);
    const paused = await store.pauseRun(ctx.run.runId);
    expect(paused.status).toBe('paused');
    expect((await store.pauseRun(ctx.run.runId)).status).toBe('paused');
    const resumed = await store.resumeRun(ctx.run.runId);
    expect(resumed.status).toBe('active');
    expect(resumed.epoch).toBe(1);
    expect((await store.resumeRun(ctx.run.runId)).epoch).toBe(1);

    const { message } = await store.appendMessage(ctx.run.runId, {
      from: leaderSender(ctx.leader),
      to: { kind: 'student', branchId: 'branch-a' },
      kind: 'status',
      subject: 'Pending before close',
      body: 'should be cancelled',
    });
    const openTurn = await store.beginTurn({
      runId: ctx.run.runId,
      sessionId: ctx.student.sessionId,
    });
    expect(openTurn.deliveries[0]?.status).toBe('claimed');

    const claimedMsg = await store.appendMessage(ctx.run.runId, {
      from: leaderSender(ctx.leader),
      to: { kind: 'student', branchId: 'branch-a' },
      kind: 'status',
      subject: 'Pending after turn',
      body: 'should also be cancelled',
    });
    const gate = await store.createGate({
      runId: ctx.run.runId,
      kind: 'question',
      target: { kind: 'leader', sessionId: ctx.leader.sessionId },
      sourceMessageId: message.messageId,
      allowedResponders: ['user'],
    });

    const closed = await store.closeRun(ctx.run.runId, ' stage complete ');
    expect(closed.status).toBe('closed');
    expect(closed.closedReason).toBe('stage complete');
    expect(closed.closedAt).toBeDefined();

    const deliveries = await store.listDeliveries(ctx.run.runId);
    expect(deliveries.deliveries.every((d) => d.status === 'cancelled')).toBe(true);
    expect(deliveries.deliveries.map((d) => d.reason)).toEqual([
      'run_closed: stage complete',
      'run_closed: stage complete',
    ]);
    expect(deliveries.deliveries.find((d) => d.messageId === claimedMsg.message.messageId)?.cancelledAt).toBeDefined();

    const turn = await store.getTurn(openTurn.turn.turnId);
    expect(turn?.status).toBe('aborted');
    expect(turn?.finishedAt).toBeDefined();

    const closedGate = await store.getGate(gate.gateId);
    expect(closedGate?.status).toBe('cancelled');
    expect(closedGate?.statusReason).toBe('run_closed: stage complete');

    // Closing is idempotent, and closed runs reject new work.
    expect((await store.closeRun(ctx.run.runId, 'again')).closedReason).toBe('stage complete');
    await expectCode(store.pauseRun(ctx.run.runId), 'CONFLICT');
    await expectCode(store.resumeRun(ctx.run.runId), 'CONFLICT');
    await expectCode(
      store.appendMessage(ctx.run.runId, {
        from: leaderSender(ctx.leader),
        to: { kind: 'student', branchId: 'branch-a' },
        kind: 'status',
        subject: 'After close',
        body: 'rejected',
      }),
      'CONFLICT',
    );
    await expectCode(store.closeRun(ctx.run.runId, '   '), 'VALIDATION');
  });

  it('persists runs, messages, deliveries and receipts across restarts', async () => {
    const { layout, store } = await createTask('task-restart');
    const ctx = await bootstrap(store);
    const sent = await store.sendMessage({
      runId: ctx.run.runId,
      actor: 'leader',
      requestId: 'req-persist',
      expectedStageRevision: 1,
      message: {
        messageId: 'msg-persist',
        from: leaderSender(ctx.leader),
        to: { kind: 'student', branchId: 'branch-a' },
        kind: 'status',
        subject: 'Persisted',
        body: 'durable body',
      },
    });
    expect(sent.replayed).toBe(false);
    store.close();

    const reopened = openStore(layout);
    expect((await reopened.getRun(ctx.run.runId))?.runId).toBe(ctx.run.runId);
    const message = await reopened.getMessage(ctx.run.runId, 'msg-persist');
    expect(message?.body).toBe('durable body');
    const receipt = await reopened.getCommandReceipt({
      runId: ctx.run.runId,
      actor: 'leader',
      operation: 'send',
      requestId: 'req-persist',
    });
    expect(receipt?.receiptId).toBe(sent.receipt.receiptId);
    const replay = await reopened.sendMessage({
      runId: ctx.run.runId,
      actor: 'leader',
      requestId: 'req-persist',
      expectedStageRevision: 1,
      message: {
        messageId: 'msg-persist',
        from: leaderSender(ctx.leader),
        to: { kind: 'student', branchId: 'branch-a' },
        kind: 'status',
        subject: 'Persisted',
        body: 'durable body',
      },
    });
    expect(replay.replayed).toBe(true);
    expect(replay.message.messageId).toBe('msg-persist');
    expect((await reopened.listMessages(ctx.run.runId)).messages).toHaveLength(1);
  });
});

describe('CollaborationStore: assignments, sessions, dispatch fencing', () => {
  it('records assignments idempotently and detects slot content conflicts', async () => {
    const { store } = await createTask('task-asgn');
    const { run } = await store.ensureRun({ stageRevision: 1 });
    const first = await store.recordAssignment({
      runId: run.runId,
      strategyStepId: 'step-1',
      slot: 'slot-0',
      planIndex: 0,
      brief: makeBrief('branch-a'),
    });
    expect(first.created).toBe(true);
    expect(first.assignment.branchId).toBe('branch-a');

    const again = await store.recordAssignment({
      runId: run.runId,
      strategyStepId: 'step-1',
      slot: 'slot-0',
      planIndex: 0,
      brief: makeBrief('branch-a'),
    });
    expect(again.created).toBe(false);
    expect(again.assignment.assignmentId).toBe(first.assignment.assignmentId);

    await expectCode(
      store.recordAssignment({
        runId: run.runId,
        strategyStepId: 'step-1',
        slot: 'slot-0',
        planIndex: 0,
        brief: makeBrief('branch-a', { objective: 'Changed objective' }),
      }),
      'CONFLICT',
    );
    await expectCode(
      store.recordAssignment({
        runId: run.runId,
        strategyStepId: 'step-1',
        slot: 'slot-1',
        planIndex: 1,
        branchId: 'branch-b',
        brief: makeBrief('branch-a'),
      }),
      'VALIDATION',
    );

    const second = await store.recordAssignment({
      runId: run.runId,
      strategyStepId: 'step-1',
      slot: 'slot-1',
      planIndex: 1,
      brief: makeBrief('branch-b'),
    });
    expect((await store.listAssignments(run.runId)).map((a) => a.slot)).toEqual([
      'slot-0',
      'slot-1',
    ]);
    const updated = await store.updateAssignmentStatus({
      assignmentId: second.assignment.assignmentId,
      status: 'running',
    });
    expect(updated.status).toBe('running');
    expect((await store.getAssignment(second.assignment.assignmentId))?.status).toBe('running');
    expect(await store.getAssignment('missing')).toBeUndefined();
  });

  it('tracks logical sessions and ownership epochs', async () => {
    const { store } = await createTask('task-sessions');
    const { run } = await store.ensureRun({ stageRevision: 1 });
    const leader = await store.ensureAgentSession({
      runId: run.runId,
      sessionId: 'sess-leader',
      role: 'stage2_leader',
      provider: 'codex',
    });
    expect(leader.ownership).toBe('host');
    expect(leader.ownershipEpoch).toBe(0);
    expect(leader.providerSessionId).toBeNull();

    const updated = await store.ensureAgentSession({
      runId: run.runId,
      sessionId: 'sess-leader',
      role: 'stage2_leader',
      provider: 'codex',
      providerSessionId: 'provider-123',
      supportsResume: true,
    });
    expect(updated.providerSessionId).toBe('provider-123');
    expect(updated.supportsResume).toBe(true);

    await expectCode(
      store.ensureAgentSession({
        runId: run.runId,
        sessionId: 'sess-leader',
        role: 'stage2_subagent',
        provider: 'codex',
      }),
      'CONFLICT',
    );

    const owned = await store.updateSessionOwnership({
      sessionId: 'sess-leader',
      ownership: 'user',
      expectedEpoch: 0,
    });
    expect(owned.ownership).toBe('user');
    expect(owned.ownershipEpoch).toBe(1);
    await expectCode(
      store.updateSessionOwnership({
        sessionId: 'sess-leader',
        ownership: 'host',
        expectedEpoch: 0,
      }),
      'CONFLICT',
    );
    const released = await store.updateSessionOwnership({
      sessionId: 'sess-leader',
      ownership: 'released',
      expectedEpoch: 1,
    });
    expect(released.ownershipEpoch).toBe(2);
    expect((await store.listAgentSessions(run.runId)).map((s) => s.sessionId)).toEqual([
      'sess-leader',
    ]);
    expect(await store.getAgentSession('missing')).toBeUndefined();
  });

  it('enforces dispatch attempt numbering, branch leases, settle idempotency and epoch fencing', async () => {
    const { store } = await createTask('task-dispatch');
    const ctx = await bootstrap(store);
    expect(ctx.attempt.attemptNo).toBe(1);
    expect(ctx.attempt.executionState).toBe('running');
    expect(ctx.attempt.ownerEpoch).toBe(0);

    // Same branch cannot host two live attempts.
    const { assignment: otherAssignment } = await store.recordAssignment({
      runId: ctx.run.runId,
      strategyStepId: 'step-1',
      slot: 'slot-1',
      planIndex: 1,
      brief: makeBrief('branch-a', { briefId: 'brief-second' }),
    });
    await expectCode(
      store.createDispatchAttempt({
        runId: ctx.run.runId,
        assignmentId: otherAssignment.assignmentId,
        sessionId: ctx.student.sessionId,
      }),
      'CONFLICT',
    );

    await expectCode(
      store.settleDispatch({
        dispatchId: ctx.attempt.dispatchId,
        ownerEpoch: 0,
        executionState: 'worker_done',
      }),
      'VALIDATION',
    );
    await expectCode(
      store.settleDispatch({
        dispatchId: ctx.attempt.dispatchId,
        ownerEpoch: 0,
        executionState: 'running',
      }),
      'VALIDATION',
    );

    const heartbeat = await store.heartbeatDispatch({
      dispatchId: ctx.attempt.dispatchId,
      ownerEpoch: 0,
    });
    expect(heartbeat.lastHeartbeatAt).toBeDefined();

    const completed = await store.settleDispatch({
      dispatchId: ctx.attempt.dispatchId,
      ownerEpoch: 0,
      executionState: 'completed',
    });
    expect(completed.workerOutcome).toBe('completed');
    expect(completed.settledAt).toBeDefined();
    const replaySettle = await store.settleDispatch({
      dispatchId: ctx.attempt.dispatchId,
      ownerEpoch: 0,
      executionState: 'completed',
      workerOutcome: 'completed',
    });
    expect(replaySettle.settledAt).toBe(completed.settledAt);
    await expectCode(
      store.settleDispatch({
        dispatchId: ctx.attempt.dispatchId,
        ownerEpoch: 0,
        executionState: 'failed',
      }),
      'CONFLICT',
    );

    // Retry gets a monotonic attemptNo and links retryOf.
    const retry = await store.createDispatchAttempt({
      runId: ctx.run.runId,
      assignmentId: ctx.assignment.assignmentId,
      sessionId: ctx.student.sessionId,
      retryOf: ctx.attempt.dispatchId,
    });
    expect(retry.attemptNo).toBe(2);
    expect(retry.retryOf).toBe(ctx.attempt.dispatchId);
    expect(retry.executionState).toBe('planned');

    // Pause/resume bumps the run epoch and fences stale owners.
    await store.pauseRun(ctx.run.runId);
    const resumed = await store.resumeRun(ctx.run.runId);
    expect(resumed.epoch).toBe(1);

    await expectCode(
      store.startDispatch({ dispatchId: retry.dispatchId, ownerEpoch: 0 }),
      'CONFLICT',
    );
    await expectCode(
      store.heartbeatDispatch({ dispatchId: retry.dispatchId, ownerEpoch: 0 }),
      'CONFLICT',
    );

    // New epoch can create a fresh attempt despite the stale unsettled attempt.
    const fresh = await store.createDispatchAttempt({
      runId: ctx.run.runId,
      assignmentId: ctx.assignment.assignmentId,
      sessionId: ctx.student.sessionId,
      ownerEpoch: 1,
    });
    expect(fresh.attemptNo).toBe(3);
    expect(fresh.ownerEpoch).toBe(1);
    const startedFresh = await store.startDispatch({
      dispatchId: fresh.dispatchId,
      ownerEpoch: 1,
    });
    expect(startedFresh.executionState).toBe('running');
    const settledFresh = await store.settleDispatch({
      dispatchId: fresh.dispatchId,
      ownerEpoch: 1,
      executionState: 'unknown',
    });
    expect(settledFresh.executionState).toBe('unknown');
    expect(settledFresh.workerOutcome).toBe('unknown');

    const attempts = await store.listDispatchAttempts(ctx.run.runId);
    expect(attempts.map((a) => a.attemptNo)).toEqual([1, 2, 3]);
    expect(
      (await store.listDispatchAttempts(ctx.run.runId, { assignmentId: ctx.assignment.assignmentId }))
        .length,
    ).toBe(3);
    expect(await store.getDispatchAttempt('missing')).toBeUndefined();
  });

  it('binds sessions to dispatches idempotently and rejects mismatches', async () => {
    const { store } = await createTask('task-bind');
    const ctx = await bootstrap(store);
    const binding = await store.bindSessionDispatch({
      sessionId: ctx.student.sessionId,
      dispatchId: ctx.attempt.dispatchId,
    });
    expect(binding.branchId).toBe('branch-a');
    const again = await store.bindSessionDispatch({
      sessionId: ctx.student.sessionId,
      dispatchId: ctx.attempt.dispatchId,
    });
    expect(again.bindingId).toBe(binding.bindingId);
    expect((await store.getAgentSession(ctx.student.sessionId))?.activeDispatchId).toBe(
      ctx.attempt.dispatchId,
    );
    await expectCode(
      store.bindSessionDispatch({
        sessionId: ctx.leader.sessionId,
        dispatchId: ctx.attempt.dispatchId,
      }),
      'CONFLICT',
    );
  });
});

describe('CollaborationStore: messages, deliveries, turns', () => {
  it('appends host-verified messages with resolved targets and pending deliveries', async () => {
    const { store } = await createTask('task-messages');
    const ctx = await bootstrap(store);
    const created = await store.appendMessage(ctx.run.runId, {
      messageId: 'msg-1',
      from: leaderSender(ctx.leader),
      to: { kind: 'student', branchId: 'branch-a' },
      kind: 'brief',
      subject: 'Brief ready',
      body: 'Implement kernel',
      typedPayload: {
        schemaId: 'task_brief',
        payload: makeBrief('branch-a'),
      },
    });
    expect(created.message.seq).toBe(1);
    expect(created.message.runId).toBe(ctx.run.runId);
    expect(created.message.origin).toBe('v2');
    expect(created.message.historyOnly).toBe(false);
    expect(created.message.threadId).toBe('msg-1');
    expect(created.message.to).toEqual({
      kind: 'student',
      branchId: 'branch-a',
      sessionId: ctx.student.sessionId,
    });
    expect(created.message.assignmentId).toBe(ctx.assignment.assignmentId);
    expect(created.message.dispatchId).toBe(ctx.attempt.dispatchId);
    expect(created.message.branchId).toBe('branch-a');
    expect(created.message.typedPayload?.schemaId).toBe('task_brief');
    expect(created.deliveries).toHaveLength(1);
    const delivery = created.deliveries[0]!;
    expect(delivery.status).toBe('pending');
    expect(delivery.recipientKey).toBe(`session:${ctx.student.sessionId}`);
    expect(delivery.recipient).toEqual(created.message.to);
    expect(delivery.turnId).toBeUndefined();

    // Later appends get monotonic seq.
    const second = await store.appendMessage(ctx.run.runId, {
      from: leaderSender(ctx.leader),
      to: { kind: 'leader', sessionId: ctx.leader.sessionId },
      kind: 'status',
      subject: 'Note to self',
      body: 'seq should increment',
    });
    expect(second.message.seq).toBe(2);
  });

  it('rejects non-host senders, identity mismatches, missing targets and duplicate ids', async () => {
    const { store } = await createTask('task-message-errors');
    const ctx = await bootstrap(store);
    const target = { kind: 'student' as const, branchId: 'branch-a' };

    await expectCode(
      store.appendMessage(ctx.run.runId, {
        from: {
          role: 'stage2_leader',
          sessionId: ctx.leader.sessionId,
          verifiedBy: 'legacy_import',
        },
        to: target,
        kind: 'status',
        subject: 'Non host',
        body: 'reject me',
      }),
      'VALIDATION',
    );
    await expectCode(
      store.appendMessage(ctx.run.runId, {
        from: {
          role: 'stage2_subagent',
          sessionId: ctx.leader.sessionId,
          verifiedBy: 'host',
        },
        to: target,
        kind: 'status',
        subject: 'Role mismatch',
        body: 'reject me',
      }),
      'CONFLICT',
    );
    await expectCode(
      store.appendMessage(ctx.run.runId, {
        from: {
          role: 'stage2_leader',
          sessionId: 'missing-session',
          verifiedBy: 'host',
        },
        to: target,
        kind: 'status',
        subject: 'Missing session',
        body: 'reject me',
      }),
      'NOT_FOUND',
    );
    await expectCode(
      store.appendMessage(ctx.run.runId, {
        from: leaderSender(ctx.leader),
        to: { kind: 'student', branchId: 'branch-missing' },
        kind: 'status',
        subject: 'Missing branch',
        body: 'reject me',
      }),
      'NOT_FOUND',
    );
    await expectCode(
      store.appendMessage(ctx.run.runId, {
        from: leaderSender(ctx.leader),
        to: { kind: 'student', branchId: 'branch-a', sessionId: ctx.leader.sessionId },
        kind: 'status',
        subject: 'Wrong session for branch target',
        body: 'reject me',
      }),
      'CONFLICT',
    );
    await expectCode(
      store.appendMessage(ctx.run.runId, {
        from: leaderSender(ctx.leader),
        to: { kind: 'leader', sessionId: ctx.leader.sessionId },
        kind: 'report',
        subject: 'Missing dispatch bindings',
        body: 'reject me',
      }),
      'VALIDATION',
    );

    await store.appendMessage(ctx.run.runId, {
      messageId: 'dup-msg',
      from: leaderSender(ctx.leader),
      to: target,
      kind: 'status',
      subject: 'First',
      body: 'ok',
    });
    await expectCode(
      store.appendMessage(ctx.run.runId, {
        messageId: 'dup-msg',
        from: leaderSender(ctx.leader),
        to: target,
        kind: 'status',
        subject: 'Second',
        body: 'duplicate',
      }),
      'CONFLICT',
    );

    // Settled dispatch targets are rejected; released sessions are rejected.
    await store.settleDispatch({
      dispatchId: ctx.attempt.dispatchId,
      ownerEpoch: 0,
      executionState: 'completed',
    });
    await expectCode(
      store.appendMessage(ctx.run.runId, {
        from: leaderSender(ctx.leader),
        to: { kind: 'dispatch', dispatchId: ctx.attempt.dispatchId },
        kind: 'status',
        subject: 'Settled dispatch',
        body: 'reject me',
      }),
      'CONFLICT',
    );
    await store.updateSessionOwnership({
      sessionId: ctx.student.sessionId,
      ownership: 'released',
    });
    await expectCode(
      store.appendMessage(ctx.run.runId, {
        from: leaderSender(ctx.leader),
        to: target,
        kind: 'status',
        subject: 'Released student',
        body: 'reject me',
      }),
      'CONFLICT',
    );
  });

  it('resolves replies into existing threads and rejects thread mismatches', async () => {
    const { store } = await createTask('task-replies');
    const ctx = await bootstrap(store);
    const question = await store.appendMessage(ctx.run.runId, {
      from: studentSender(ctx.student, ctx.attempt),
      to: { kind: 'leader', sessionId: ctx.leader.sessionId },
      kind: 'question',
      assignmentId: ctx.assignment.assignmentId,
      dispatchId: ctx.attempt.dispatchId,
      branchId: 'branch-a',
      subject: 'Need clarification',
      body: 'Which tiling?',
    });
    const reply = await store.appendMessage(ctx.run.runId, {
      from: leaderSender(ctx.leader),
      to: { kind: 'dispatch', dispatchId: ctx.attempt.dispatchId },
      kind: 'reply',
      replyToId: question.message.messageId,
      subject: 'Use 128x128',
      body: 'Tile by 128',
    });
    expect(reply.message.threadId).toBe(question.message.threadId);
    expect(reply.message.replyToId).toBe(question.message.messageId);
    expect(reply.message.assignmentId).toBe(ctx.assignment.assignmentId);
    expect(reply.message.dispatchId).toBe(ctx.attempt.dispatchId);
    expect(reply.message.branchId).toBe('branch-a');
    expect(reply.deliveries[0]?.recipientKey).toBe(`dispatch:${ctx.attempt.dispatchId}`);

    await expectCode(
      store.appendMessage(ctx.run.runId, {
        from: leaderSender(ctx.leader),
        to: { kind: 'dispatch', dispatchId: ctx.attempt.dispatchId },
        kind: 'reply',
        replyToId: question.message.messageId,
        threadId: 'other-thread',
        subject: 'Wrong thread',
        body: 'mismatch',
      }),
      'CONFLICT',
    );
    await expectCode(
      store.appendMessage(ctx.run.runId, {
        from: leaderSender(ctx.leader),
        to: { kind: 'dispatch', dispatchId: ctx.attempt.dispatchId },
        kind: 'reply',
        replyToId: 'missing-message',
        subject: 'Missing original',
        body: 'mismatch',
      }),
      'NOT_FOUND',
    );
  });

  it('supports afterSeq incremental reads, filters, and read views without implicit acks', async () => {
    const { store } = await createTask('task-reads');
    const ctx = await bootstrap(store);
    const ids: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const appended = await store.appendMessage(ctx.run.runId, {
        messageId: `msg-${i}`,
        from: leaderSender(ctx.leader),
        to: { kind: 'student', branchId: 'branch-a' },
        kind: i === 3 ? 'steering' : 'status',
        branchId: 'branch-a',
        subject: `Message ${i}`,
        body: `body ${i}`,
      });
      ids.push(appended.message.messageId);
    }

    const page1 = await store.listMessages(ctx.run.runId, { afterSeq: 1, limit: 2 });
    expect(page1.messages.map((m) => m.seq)).toEqual([2, 3]);
    expect(page1.nextSeq).toBe(3);
    expect(page1.hasMore).toBe(true);
    const page2 = await store.listMessages(ctx.run.runId, { afterSeq: page1.nextSeq, limit: 2 });
    expect(page2.messages.map((m) => m.seq)).toEqual([4, 5]);
    expect(page2.nextSeq).toBe(5);
    expect(page2.hasMore).toBe(false);
    const emptyPage = await store.listMessages(ctx.run.runId, { afterSeq: 5 });
    expect(emptyPage.messages).toEqual([]);
    expect(emptyPage.nextSeq).toBe(5);
    expect(emptyPage.hasMore).toBe(false);

    const steering = await store.listMessages(ctx.run.runId, { kind: 'steering' });
    expect(steering.messages.map((m) => m.messageId)).toEqual(['msg-3']);
    const byBranch = await store.listMessages(ctx.run.runId, { branchId: 'branch-a' });
    expect(byBranch.messages).toHaveLength(5);
    const none = await store.listMessages(ctx.run.runId, { branchId: 'branch-z' });
    expect(none.messages).toHaveLength(0);

    // Reading never advances delivery state.
    const before = await store.listDeliveries(ctx.run.runId);
    expect(before.deliveries.every((d) => d.status === 'pending')).toBe(true);
    const readMessages = await store.read({
      runId: ctx.run.runId,
      view: 'messages',
      afterSeq: 0,
      limit: 2,
    });
    expect(readMessages.messages).toHaveLength(2);
    expect(readMessages.nextSeq).toBe(2);
    expect(readMessages.hasMore).toBe(true);
    const inbox = await store.read({
      runId: ctx.run.runId,
      view: 'inbox',
      recipientKey: `session:${ctx.student.sessionId}`,
    });
    expect(inbox.deliveries).toHaveLength(5);
    expect(inbox.deliveries.every((d) => d.status === 'pending')).toBe(true);
    expect(inbox.messages).toHaveLength(5);
    const afterRead = await store.listDeliveries(ctx.run.runId);
    expect(afterRead.deliveries.map((d) => d.status)).toEqual(
      before.deliveries.map((d) => d.status),
    );

    const deliveriesView = await store.read({
      runId: ctx.run.runId,
      view: 'deliveries',
      recipientKey: `session:${ctx.student.sessionId}`,
      limit: 3,
    });
    expect(deliveriesView.deliveries).toHaveLength(3);
    expect(deliveriesView.hasMore).toBe(true);

    const events = await store.listEvents(ctx.run.runId, { limit: 2 });
    expect(events.events.length).toBe(2);
    expect(events.hasMore).toBe(true);
    const eventsNext = await store.listEvents(ctx.run.runId, { afterSeq: events.nextSeq, limit: 500 });
    expect(eventsNext.events.length).toBeGreaterThan(0);
    const eventsView = await store.read({ runId: ctx.run.runId, view: 'events', limit: 1 });
    expect(eventsView.events).toHaveLength(1);

    expect(await store.getMessage(ctx.run.runId, 'missing')).toBeUndefined();
    await expectCode(store.listMessages(ctx.run.runId, { limit: 0 }), 'VALIDATION');
    await expectCode(store.read({ runId: ctx.run.runId, view: 'bad' as never }), 'VALIDATION');
  });

  it('transitions deliveries through the allowed state machine', async () => {
    const { store } = await createTask('task-deliveries');
    const ctx = await bootstrap(store);
    const appended = await store.appendMessage(ctx.run.runId, {
      from: leaderSender(ctx.leader),
      to: { kind: 'student', branchId: 'branch-a' },
      kind: 'status',
      subject: 'Delivery state',
      body: 'body',
    });
    const deliveryId = appended.deliveries[0]!.deliveryId;

    await expectCode(
      store.updateDeliveryStatus({ deliveryId, status: 'acked' }),
      'CONFLICT',
    );
    await expectCode(
      store.updateDeliveryStatus({
        deliveryId,
        status: 'claimed',
        expectedStatus: 'claimed',
      }),
      'CONFLICT',
    );
    const claimed = await store.updateDeliveryStatus({ deliveryId, status: 'claimed' });
    expect(claimed.status).toBe('claimed');
    expect(claimed.claimedAt).toBeDefined();

    const unknown = await store.updateDeliveryStatus({ deliveryId, status: 'unknown' });
    expect(unknown.status).toBe('unknown');
    const acked = await store.updateDeliveryStatus({
      deliveryId,
      status: 'acked',
      result: { ok: true },
    });
    expect(acked.status).toBe('acked');
    expect(acked.ackedAt).toBeDefined();
    expect(acked.result).toEqual({ ok: true });
    await expectCode(
      store.updateDeliveryStatus({ deliveryId, status: 'failed' }),
      'CONFLICT',
    );

    const second = await store.appendMessage(ctx.run.runId, {
      from: leaderSender(ctx.leader),
      to: { kind: 'student', branchId: 'branch-a' },
      kind: 'status',
      subject: 'Second delivery',
      body: 'body',
    });
    const secondId = second.deliveries[0]!.deliveryId;
    await store.updateDeliveryStatus({ deliveryId: secondId, status: 'claimed' });
    const failed = await store.updateDeliveryStatus({
      deliveryId: secondId,
      status: 'failed',
      reason: 'worker_crashed',
    });
    expect(failed.status).toBe('failed');
    expect(failed.reason).toBe('worker_crashed');
  });

  it('claims deliveries via turns, enforces one open turn per session and maps finish semantics', async () => {
    const { store } = await createTask('task-turns');
    const ctx = await bootstrap(store);
    const first = await store.appendMessage(ctx.run.runId, {
      from: leaderSender(ctx.leader),
      to: { kind: 'student', branchId: 'branch-a' },
      kind: 'brief',
      subject: 'First',
      body: 'one',
    });
    const second = await store.appendMessage(ctx.run.runId, {
      from: leaderSender(ctx.leader),
      to: { kind: 'student', branchId: 'branch-a' },
      kind: 'steering',
      branchId: 'branch-a',
      subject: 'Second',
      body: 'two',
    });

    const begin = await store.beginTurn({
      runId: ctx.run.runId,
      sessionId: ctx.student.sessionId,
    });
    expect(begin.turn.status).toBe('open');
    expect(begin.turn.sessionId).toBe(ctx.student.sessionId);
    expect(begin.turn.dispatchId).toBe(ctx.attempt.dispatchId);
    expect(begin.deliveries.map((d) => d.status)).toEqual(['claimed', 'claimed']);
    expect(begin.deliveries.map((d) => d.turnId)).toEqual([
      begin.turn.turnId,
      begin.turn.turnId,
    ]);
    expect(begin.messages.map((m) => m.messageId)).toEqual([
      first.message.messageId,
      second.message.messageId,
    ]);

    // One open turn per session.
    await expectCode(
      store.beginTurn({ runId: ctx.run.runId, sessionId: ctx.student.sessionId }),
      'CONFLICT',
    );

    const finished = await store.finishTurn({
      turnId: begin.turn.turnId,
      status: 'completed',
      providerTurnId: 'provider-turn-1',
      outputRefs: ['artifact://report'],
    });
    expect(finished.turn.status).toBe('completed');
    expect(finished.turn.providerTurnId).toBe('provider-turn-1');
    expect(finished.turn.finishedAt).toBeDefined();
    expect(finished.deliveries.map((d) => d.status)).toEqual(['acked', 'acked']);
    expect(finished.deliveries.every((d) => d.ackedAt !== undefined)).toBe(true);
    await expectCode(
      store.finishTurn({ turnId: begin.turn.turnId, status: 'completed' }),
      'CONFLICT',
    );

    // Aborted turn requeues deliveries back to pending, then they can be claimed again.
    const third = await store.appendMessage(ctx.run.runId, {
      from: leaderSender(ctx.leader),
      to: { kind: 'student', branchId: 'branch-a' },
      kind: 'status',
      subject: 'Third',
      body: 'three',
    });
    const turn2 = await store.beginTurn({
      runId: ctx.run.runId,
      sessionId: ctx.student.sessionId,
    });
    expect(turn2.deliveries.map((d) => d.messageId)).toEqual([third.message.messageId]);
    const aborted = await store.finishTurn({
      turnId: turn2.turn.turnId,
      status: 'aborted',
      consumptionResult: 'interrupted',
    });
    expect(aborted.turn.status).toBe('aborted');
    expect(aborted.deliveries[0]?.status).toBe('pending');
    expect(aborted.deliveries[0]?.turnId).toBeUndefined();
    expect(aborted.deliveries[0]?.claimedAt).toBeUndefined();

    const turn3 = await store.beginTurn({
      runId: ctx.run.runId,
      sessionId: ctx.student.sessionId,
    });
    expect(turn3.deliveries.map((d) => d.messageId)).toEqual([third.message.messageId]);
    const failed = await store.finishTurn({
      turnId: turn3.turn.turnId,
      status: 'failed',
      consumptionResult: 'provider error',
    });
    expect(failed.deliveries[0]?.status).toBe('failed');
    expect(failed.deliveries[0]?.reason).toBe('turn_failed');

    // Explicit deliveryIds cannot claim mail for another recipient.
    const toLeader = await store.appendMessage(ctx.run.runId, {
      from: leaderSender(ctx.leader),
      to: { kind: 'leader', sessionId: ctx.leader.sessionId },
      kind: 'status',
      subject: 'For leader',
      body: 'not for student',
    });
    await expectCode(
      store.beginTurn({
        runId: ctx.run.runId,
        sessionId: ctx.student.sessionId,
        deliveryIds: [toLeader.deliveries[0]!.deliveryId],
      }),
      'FORBIDDEN',
    );
    const leaderTurn = await store.beginTurn({
      runId: ctx.run.runId,
      sessionId: ctx.leader.sessionId,
      deliveryIds: [toLeader.deliveries[0]!.deliveryId],
    });
    expect(leaderTurn.deliveries[0]?.status).toBe('claimed');
    await store.finishTurn({ turnId: leaderTurn.turn.turnId, status: 'completed' });

    await expectCode(
      store.beginTurn({ runId: ctx.run.runId, sessionId: 'missing-session' }),
      'NOT_FOUND',
    );
    expect(await store.getTurn('missing')).toBeUndefined();
    expect((await store.listTurns(ctx.run.runId)).length).toBe(4);
  });
});

describe('CollaborationStore: idempotent receipts & atomic transactions', () => {
  it('replays sendMessage by (runId, actor, operation, requestId) and rejects payload conflicts', async () => {
    const { layout, store } = await createTask('task-receipts');
    const ctx = await bootstrap(store);
    const input = {
      runId: ctx.run.runId,
      actor: 'stage2_leader',
      requestId: 'req-1',
      expectedStageRevision: 1,
      message: {
        from: leaderSender(ctx.leader),
        to: { kind: 'student' as const, branchId: 'branch-a' },
        kind: 'status' as const,
        subject: 'Idempotent',
        body: 'once only',
      },
    };
    const first = await store.sendMessage(input);
    expect(first.replayed).toBe(false);
    expect(first.message.seq).toBe(1);
    expect(first.receipt.operation).toBe('send');
    expect(first.receipt.relatedMessageId).toBe(first.message.messageId);
    expect(first.receipt.relatedDeliveryIds).toEqual([first.deliveries[0]!.deliveryId]);

    const replay = await store.sendMessage(input);
    expect(replay.replayed).toBe(true);
    expect(replay.message.messageId).toBe(first.message.messageId);
    expect(replay.message.seq).toBe(1);
    expect(replay.deliveries.map((d) => d.deliveryId)).toEqual(
      first.deliveries.map((d) => d.deliveryId),
    );
    expect(replay.receipt.receiptId).toBe(first.receipt.receiptId);
    expect(replay.receipt.result).toEqual(first.receipt.result);

    const messages = await store.listMessages(ctx.run.runId);
    expect(messages.messages).toHaveLength(1);
    const deliveries = await store.listDeliveries(ctx.run.runId);
    expect(deliveries.deliveries).toHaveLength(1);

    await expectCode(
      store.sendMessage({
        ...input,
        message: { ...input.message, body: 'different body' },
      }),
      'CONFLICT',
    );
    await expectCode(
      store.sendMessage({
        ...input,
        message: { ...input.message, subject: 'Different subject' },
      }),
      'CONFLICT',
    );

    // Same requestId with a different actor is a different idempotency key.
    const otherActor = await store.sendMessage({ ...input, actor: 'operator-a' });
    expect(otherActor.replayed).toBe(false);
    expect(otherActor.message.seq).toBe(2);
    expect(otherActor.message.messageId).not.toBe(first.message.messageId);

    // Expected stage revision is validated before any receipt is written.
    await expectCode(
      store.sendMessage({ ...input, requestId: 'req-wrong-rev', expectedStageRevision: 2 }),
      'CONFLICT',
    );
    expect(
      await store.getCommandReceipt({
        runId: ctx.run.runId,
        actor: 'stage2_leader',
        operation: 'send',
        requestId: 'req-wrong-rev',
      }),
    ).toBeUndefined();

    // Receipts survive restart and still replay.
    store.close();
    const reopened = openStore(layout);
    const persisted = await reopened.sendMessage(input);
    expect(persisted.replayed).toBe(true);
    expect(persisted.receipt.receiptId).toBe(first.receipt.receiptId);
    expect((await reopened.listMessages(ctx.run.runId)).messages).toHaveLength(2);
  });

  it('keeps runIdempotentCommand atomic on failure and rejects async callbacks', async () => {
    const { store } = await createTask('task-commands');
    const ctx = await bootstrap(store);
    const key = {
      runId: ctx.run.runId,
      actor: 'stage2_leader',
      operation: 'dispatch-and-notify',
      requestId: 'cmd-1',
    };
    const request = { subject: 'Atomic command' };

    await expect(
      store.runIdempotentCommand(key, request, (tx) => {
        tx.appendMessage({
          from: leaderSender(ctx.leader),
          to: { kind: 'student', branchId: 'branch-a' },
          kind: 'status',
          subject: 'Should roll back',
          body: 'rolled back',
        });
        throw new Error('boom after write');
      }),
    ).rejects.toThrow('boom after write');

    expect((await store.listMessages(ctx.run.runId)).messages).toHaveLength(0);
    expect((await store.listDeliveries(ctx.run.runId)).deliveries).toHaveLength(0);
    expect(
      await store.getCommandReceipt({
        runId: key.runId,
        actor: key.actor,
        operation: key.operation,
        requestId: key.requestId,
      }),
    ).toBeUndefined();

    await expectCode(
      store.runIdempotentCommand(key, request, (async (tx) => {
        tx.appendMessage({
          from: leaderSender(ctx.leader),
          to: { kind: 'student', branchId: 'branch-a' },
          kind: 'status',
          subject: 'Async not allowed',
          body: 'rejected',
        });
        return { ok: true };
      }) as never),
      'VALIDATION',
    );
    expect((await store.listMessages(ctx.run.runId)).messages).toHaveLength(0);

    const committed = await store.runIdempotentCommand(key, request, (tx) => {
      const appended = tx.appendMessage({
        from: leaderSender(ctx.leader),
        to: { kind: 'student', branchId: 'branch-a' },
        kind: 'status',
        subject: 'Committed command',
        body: 'atomic',
      });
      const gate = tx.createGate({
        runId: ctx.run.runId,
        kind: 'decision_gate',
        target: { kind: 'leader', sessionId: ctx.leader.sessionId },
        sourceMessageId: appended.message.messageId,
      });
      return { appended, gateId: gate.gateId };
    });
    expect(committed.replayed).toBe(false);
    expect(committed.receipt.relatedMessageId).toBeDefined();
    expect(committed.receipt.relatedDeliveryIds).toHaveLength(1);
    expect(committed.receipt.relatedGateId).toBeDefined();
    const replay = await store.runIdempotentCommand(key, request, () => {
      throw new Error('callback must not run on replay');
    });
    expect(replay.replayed).toBe(true);
    expect(replay.receipt.receiptId).toBe(committed.receipt.receiptId);
    expect((await store.listMessages(ctx.run.runId)).messages).toHaveLength(1);

    await expectCode(
      store.runIdempotentCommand(key, { subject: 'Changed request' }, () => ({})),
      'CONFLICT',
    );
    await expectCode(
      store.runIdempotentCommand(
        { ...key, actor: '   ' },
        request,
        () => ({}),
      ),
      'VALIDATION',
    );
  });

  it('resolves gates with CAS versions, responder allow-lists and idempotent replies', async () => {
    const { store } = await createTask('task-gates');
    const ctx = await bootstrap(store);
    const question = await store.appendMessage(ctx.run.runId, {
      from: studentSender(ctx.student, ctx.attempt),
      to: { kind: 'leader', sessionId: ctx.leader.sessionId },
      kind: 'question',
      assignmentId: ctx.assignment.assignmentId,
      dispatchId: ctx.attempt.dispatchId,
      branchId: 'branch-a',
      subject: 'Question?',
      body: 'Proceed?',
    });
    const gate = await store.createGate({
      runId: ctx.run.runId,
      gateId: 'gate-1',
      kind: 'question',
      target: { kind: 'leader', sessionId: ctx.leader.sessionId },
      sourceMessageId: question.message.messageId,
      scopeKind: 'assignment',
      scopeId: ctx.assignment.assignmentId,
      allowedResponders: ['user'],
      options: ['approve', 'reject'],
    });
    expect(gate.status).toBe('pending');
    expect(gate.version).toBe(1);

    await expectCode(
      store.resolveGate({
        gateId: gate.gateId,
        expectedVersion: 1,
        responder: 'leader',
        decision: 'approve',
      }),
      'FORBIDDEN',
    );
    await expectCode(
      store.resolveGate({
        gateId: gate.gateId,
        expectedVersion: 99,
        responder: 'user',
        decision: 'approve',
      }),
      'CONFLICT',
    );

    const resolveInput = {
      gateId: gate.gateId,
      expectedVersion: 1,
      responder: 'user',
      decision: 'approve',
      message: 'looks good',
      actor: 'user-1',
      requestId: 'gate-req-1',
      reply: {
        from: { role: 'user', userId: 'user-1', verifiedBy: 'host' as const },
        subject: 'Approved',
        body: 'Go ahead',
      },
    };
    const resolved = await store.resolveGate(resolveInput);
    expect(resolved.replayed).toBe(false);
    expect(resolved.gate.status).toBe('resolved');
    expect(resolved.gate.version).toBe(2);
    expect(resolved.gate.resolution?.decision).toBe('approve');
    expect(resolved.receipt?.relatedGateId).toBe(gate.gateId);
    expect(resolved.reply?.message.kind).toBe('reply');
    expect(resolved.reply?.message.replyToId).toBe(question.message.messageId);
    expect(resolved.reply?.message.threadId).toBe(question.message.threadId);
    expect(resolved.reply?.message.branchId).toBe('branch-a');
    expect(resolved.reply?.deliveries[0]?.recipientKey).toBe(
      `session:${ctx.leader.sessionId}`,
    );

    const replay = await store.resolveGate(resolveInput);
    expect(replay.replayed).toBe(true);
    expect(replay.gate.version).toBe(2);
    expect(replay.reply?.message.messageId).toBe(resolved.reply?.message.messageId);
    expect(replay.receipt?.receiptId).toBe(resolved.receipt?.receiptId);
    const messages = await store.listMessages(ctx.run.runId);
    expect(messages.messages.filter((m) => m.kind === 'reply')).toHaveLength(1);

    await expectCode(
      store.resolveGate({
        gateId: gate.gateId,
        expectedVersion: 2,
        responder: 'user',
        decision: 'reject',
      }),
      'CONFLICT',
    );

    const secondGate = await store.createGate({
      runId: ctx.run.runId,
      kind: 'decision_gate',
      target: { kind: 'leader', sessionId: ctx.leader.sessionId },
    });
    const resolvedSecond = await store.resolveGate({
      gateId: secondGate.gateId,
      expectedVersion: 1,
      responder: 'operator',
      decision: 'continue',
    });
    expect(resolvedSecond.gate.resolution?.decision).toBe('continue');
    expect(resolvedSecond.reply).toBeUndefined();
    expect((await store.listGates(ctx.run.runId)).map((g) => g.gateId)).toEqual([
      gate.gateId,
      secondGate.gateId,
    ]);
    expect(await store.getGate('missing')).toBeUndefined();
  });
});

describe('CollaborationStore: legacy agent_messages.jsonl import', () => {
  function legacyLine(overrides: Record<string, unknown> = {}) {
    return JSON.stringify({
      messageId: 'legacy-1',
      seq: 5,
      taskId: 'task-legacy',
      stageRevision: 1,
      fromRole: 'stage2_leader',
      toRole: 'stage2_subagent',
      branchId: 'branch-a',
      kind: 'brief',
      subject: 'Legacy brief',
      body: 'From v1 mailbox',
      timestamp: '2026-12-01T10:00:00Z',
      ...overrides,
    });
  }

  it('handles a missing legacy file without creating anything', async () => {
    const { store } = await createTask('task-legacy');
    const { run } = await store.ensureRun({ stageRevision: 1 });
    const result = await store.importLegacyMessages(run.runId);
    expect(result).toEqual({
      runId: run.runId,
      total: 0,
      imported: 0,
      alreadyPresent: 0,
      skippedOtherRevision: 0,
      skippedInvalid: 0,
    });
    expect((await store.listMessages(run.runId)).messages).toHaveLength(0);
  });

  it('imports legacy records as history-only projections with preserved ids/seqs and no deliveries', async () => {
    const { layout, store } = await createTask('task-legacy');
    const { run } = await store.ensureRun({ stageRevision: 1 });
    const content = [
      legacyLine(),
      legacyLine({
        messageId: 'legacy-2',
        seq: 6,
        fromRole: 'stage2_subagent',
        toRole: 'stage2_leader',
        kind: 'report',
        subject: 'Legacy report',
        body: 'done',
        replyToId: 'legacy-1',
      }),
      '{not valid json',
      legacyLine({ messageId: 'legacy-invalid', seq: 7, subject: '' }),
      legacyLine({ messageId: 'legacy-other-rev', seq: 8, stageRevision: 2 }),
      '',
    ].join('\n');
    await fs.mkdir(path.dirname(layout.agentMessagesFile), { recursive: true });
    await fs.writeFile(layout.agentMessagesFile, content, 'utf8');

    const result = await store.importLegacyMessages(run.runId);
    expect(result).toEqual({
      runId: run.runId,
      total: 5,
      imported: 2,
      alreadyPresent: 0,
      skippedOtherRevision: 1,
      skippedInvalid: 2,
    });

    const imported = await store.listMessages(run.runId);
    expect(imported.messages.map((m) => m.messageId)).toEqual(['legacy-1', 'legacy-2']);
    for (const message of imported.messages) {
      expect(message.origin).toBe('legacy_import');
      expect(message.historyOnly).toBe(true);
      expect(message.from.verifiedBy).toBe('legacy_import');
      expect(message.to).toEqual({ kind: 'role', role: expect.any(String) });
      expect(message.artifactRefs).toEqual([]);
    }
    const first = imported.messages[0]!;
    expect(first.seq).toBe(5);
    expect(first.legacySeq).toBe(5);
    expect(first.threadId).toBe('legacy-1');
    expect(first.kind).toBe('brief');
    expect(first.branchId).toBe('branch-a');
    const second = imported.messages[1]!;
    expect(second.seq).toBe(6);
    expect(second.legacySeq).toBe(6);
    expect(second.threadId).toBe('legacy-1');
    expect(second.replyToId).toBe('legacy-1');

    // Legacy messages never produce deliveries and cannot be claimed for execution.
    expect((await store.listDeliveries(run.runId)).deliveries).toHaveLength(0);
    const v2Only = await store.listMessages(run.runId, { includeLegacy: false });
    expect(v2Only.messages).toHaveLength(0);
    const legacyOnly = await store.listMessages(run.runId, { origin: 'legacy_import' });
    expect(legacyOnly.messages).toHaveLength(2);
    const readInbox = await store.read({ runId: run.runId, view: 'inbox' });
    expect(readInbox.deliveries).toHaveLength(0);

    // Re-import is idempotent.
    const again = await store.importLegacyMessages(run.runId);
    expect(again.imported).toBe(0);
    expect(again.alreadyPresent).toBe(2);
    expect((await store.listMessages(run.runId)).messages).toHaveLength(2);
  });

  it('handles mixed native + legacy seqs without collisions and keeps native seq monotonic', async () => {
    const { layout, store } = await createTask('task-legacy');
    const ctx = await bootstrap(store);
    const native1 = await store.appendMessage(ctx.run.runId, {
      messageId: 'native-1',
      from: leaderSender(ctx.leader),
      to: { kind: 'student', branchId: 'branch-a' },
      kind: 'status',
      subject: 'Native 1',
      body: 'one',
    });
    const native2 = await store.appendMessage(ctx.run.runId, {
      messageId: 'native-2',
      from: leaderSender(ctx.leader),
      to: { kind: 'student', branchId: 'branch-a' },
      kind: 'status',
      subject: 'Native 2',
      body: 'two',
    });
    expect([native1.message.seq, native2.message.seq]).toEqual([1, 2]);

    await fs.writeFile(
      layout.agentMessagesFile,
      [
        legacyLine({ seq: 1 }),
        legacyLine({ messageId: 'legacy-2', seq: 2, kind: 'report', subject: 'Old report' }),
        legacyLine({ messageId: 'legacy-3', seq: 3, kind: 'question', subject: 'Old question' }),
      ].join('\n'),
      'utf8',
    );
    const imported = await store.importLegacyMessages(ctx.run.runId);
    expect(imported.total).toBe(3);
    expect(imported.imported).toBe(3);
    expect(imported.alreadyPresent).toBe(0);

    const all = await store.listMessages(ctx.run.runId);
    expect(all.messages.map((m) => [m.messageId, m.seq, m.legacySeq ?? null])).toEqual([
      ['native-1', 1, null],
      ['native-2', 2, null],
      ['legacy-1', 3, 1],
      ['legacy-2', 4, 2],
      ['legacy-3', 5, 3],
    ]);

    const native3 = await store.appendMessage(ctx.run.runId, {
      messageId: 'native-3',
      from: leaderSender(ctx.leader),
      to: { kind: 'student', branchId: 'branch-a' },
      kind: 'status',
      subject: 'Native 3',
      body: 'three',
    });
    expect(native3.message.seq).toBe(6);

    // Only native messages have deliveries.
    const deliveries = await store.listDeliveries(ctx.run.runId);
    expect(deliveries.deliveries.map((d) => d.messageId)).toEqual(['native-1', 'native-2', 'native-3']);

    // Re-import remains idempotent even after new native messages.
    const again = await store.importLegacyMessages(ctx.run.runId);
    expect(again.alreadyPresent).toBe(3);
    expect(again.imported).toBe(0);
    expect((await store.listMessages(ctx.run.runId)).messages).toHaveLength(6);
  });

  it('rejects conflicting legacy content atomically', async () => {
    const { layout, store } = await createTask('task-legacy');
    const ctx = await bootstrap(store);
    // Native id collides with legacy message id.
    await store.appendMessage(ctx.run.runId, {
      messageId: 'legacy-1',
      from: leaderSender(ctx.leader),
      to: { kind: 'student', branchId: 'branch-a' },
      kind: 'status',
      subject: 'Native occupying id',
      body: 'native',
    });
    await fs.writeFile(
      layout.agentMessagesFile,
      [
        legacyLine({ messageId: 'legacy-new', seq: 10 }),
        legacyLine({ messageId: 'legacy-1', seq: 11 }),
      ].join('\n'),
      'utf8',
    );
    await expectCode(store.importLegacyMessages(ctx.run.runId), 'CONFLICT');
    // Transaction rolled back: even the first valid line was not persisted.
    expect((await store.listMessages(ctx.run.runId)).messages.map((m) => m.messageId)).toEqual([
      'legacy-1',
    ]);

    // Modified legacy content for an already imported id conflicts.
    const fresh = await createTask('task-legacy');
    const freshRun = await fresh.store.ensureRun({ stageRevision: 1 });
    await fs.writeFile(
      fresh.layout.agentMessagesFile,
      legacyLine({ messageId: 'legacy-1', seq: 1 }),
      'utf8',
    );
    expect((await fresh.store.importLegacyMessages(freshRun.run.runId)).imported).toBe(1);
    await fs.writeFile(
      fresh.layout.agentMessagesFile,
      legacyLine({ messageId: 'legacy-1', seq: 1, body: 'modified body' }),
      'utf8',
    );
    await expectCode(fresh.store.importLegacyMessages(freshRun.run.runId), 'CONFLICT');
  });

  it('restricts legacy mailbox override paths to the task directory', async () => {
    const { baseDir, store } = await createTask('task-legacy');
    const { run } = await store.ensureRun({ stageRevision: 1 });
    const outside = path.join(baseDir, 'outside.jsonl');
    await fs.writeFile(outside, legacyLine(), 'utf8');
    await expectCode(
      store.importLegacyMessages(run.runId, { legacyFilePath: outside }),
      'FORBIDDEN',
    );
    await expectCode(
      store.importLegacyMessages(run.runId, { legacyFilePath: '../outside.jsonl' }),
      'FORBIDDEN',
    );
  });
});

describe('CollaborationStore: artifacts', () => {
  it('stores and reads artifact bytes with sha256 integrity and idempotent metadata', async () => {
    const { store } = await createTask('task-artifacts');
    const ctx = await bootstrap(store);
    const content = Buffer.from('# Student report\nAll good.\n', 'utf8');
    const sha256 = crypto.createHash('sha256').update(content).digest('hex');
    const artifact = await store.saveArtifact({
      runId: ctx.run.runId,
      artifactId: 'art-report',
      assignmentId: ctx.assignment.assignmentId,
      dispatchId: ctx.attempt.dispatchId,
      kind: 'student_report',
      name: 'report.md',
      content,
    });
    expect(artifact.sha256).toBe(sha256);
    expect(artifact.bytes).toBe(content.byteLength);
    expect(artifact.mime).toBe('text/markdown');
    expect(artifact.origin).toBe('v2');
    expect(artifact.relativePath.startsWith('objects/')).toBe(true);
    expect(artifact.relativePath).not.toContain('..');

    const read = await store.readArtifact(ctx.run.runId, artifact.artifactId);
    expect(Buffer.from(read.content).toString('utf8')).toBe(content.toString('utf8'));
    const text = await store.readArtifactText(ctx.run.runId, artifact.artifactId);
    expect(text.text).toContain('Student report');

    const repeat = await store.saveArtifact({
      runId: ctx.run.runId,
      artifactId: 'art-report',
      assignmentId: ctx.assignment.assignmentId,
      dispatchId: ctx.attempt.dispatchId,
      kind: 'student_report',
      name: 'report.md',
      content,
    });
    expect(repeat.sha256).toBe(sha256);
    await expectCode(
      store.saveArtifact({
        runId: ctx.run.runId,
        artifactId: 'art-report',
        kind: 'student_report',
        name: 'report.md',
        content: Buffer.from('different bytes'),
      }),
      'CONFLICT',
    );

    expect((await store.getArtifact(ctx.run.runId, artifact.artifactId))?.bytes).toBe(
      content.byteLength,
    );
    expect((await store.listArtifacts(ctx.run.runId)).map((a) => a.artifactId)).toEqual([
      'art-report',
    ]);
    expect(
      (await store.listArtifacts(ctx.run.runId, { assignmentId: ctx.assignment.assignmentId }))
        .length,
    ).toBe(1);
    expect(await store.getArtifact(ctx.run.runId, 'missing')).toBeUndefined();
  });

  it('enforces run/assignment/dispatch authorization and message artifact refs', async () => {
    const { store } = await createTask('task-artifact-auth');
    const ctx = await bootstrap(store);
    const otherRun = await store.ensureRun({ stageRevision: 2 });
    const artifact = await store.saveArtifact({
      runId: ctx.run.runId,
      artifactId: 'art-1',
      assignmentId: ctx.assignment.assignmentId,
      dispatchId: ctx.attempt.dispatchId,
      kind: 'diff',
      name: 'change.diff',
      content: 'diff --git a b',
    });
    const ref = {
      artifactId: artifact.artifactId,
      sha256: artifact.sha256,
      bytes: artifact.bytes,
      mime: artifact.mime,
      name: artifact.name,
      kind: artifact.kind,
    };

    await expectCode(store.readArtifact(otherRun.run.runId, 'art-1'), 'FORBIDDEN');
    await expectCode(
      store.readArtifact(ctx.run.runId, 'art-1', { assignmentId: 'wrong-assignment' }),
      'FORBIDDEN',
    );
    await expectCode(
      store.readArtifact(ctx.run.runId, 'art-1', { dispatchId: 'wrong-dispatch' }),
      'FORBIDDEN',
    );
    await expect(
      store.readArtifact(ctx.run.runId, 'art-1', {
        assignmentId: ctx.assignment.assignmentId,
        dispatchId: ctx.attempt.dispatchId,
      }),
    ).resolves.toBeDefined();
    await expectCode(store.readArtifact(ctx.run.runId, 'missing'), 'NOT_FOUND');
    await expectCode(
      store.saveArtifact({
        runId: otherRun.run.runId,
        assignmentId: ctx.assignment.assignmentId,
        kind: 'diff',
        name: 'x.diff',
        content: 'x',
      }),
      'NOT_FOUND',
    );
    await expectCode(
      store.saveArtifact({
        runId: otherRun.run.runId,
        dispatchId: ctx.attempt.dispatchId,
        kind: 'diff',
        name: 'x.diff',
        content: 'x',
      }),
      'NOT_FOUND',
    );

    const withRef = await store.appendMessage(ctx.run.runId, {
      from: studentSender(ctx.student, ctx.attempt),
      to: { kind: 'leader', sessionId: ctx.leader.sessionId },
      kind: 'report',
      assignmentId: ctx.assignment.assignmentId,
      dispatchId: ctx.attempt.dispatchId,
      branchId: 'branch-a',
      subject: 'Report with diff',
      body: 'attached',
      artifactRefs: [ref],
    });
    expect(withRef.message.artifactRefs).toEqual([ref]);
    await expectCode(
      store.appendMessage(ctx.run.runId, {
        from: leaderSender(ctx.leader),
        to: { kind: 'student', branchId: 'branch-a' },
        kind: 'status',
        subject: 'Bad ref',
        body: 'mismatch',
        artifactRefs: [{ ...ref, bytes: ref.bytes + 1 }],
      }),
      'CONFLICT',
    );
    await expectCode(
      store.appendMessage(ctx.run.runId, {
        from: leaderSender(ctx.leader),
        to: { kind: 'student', branchId: 'branch-a' },
        kind: 'status',
        subject: 'Cross run ref',
        body: 'nope',
        artifactRefs: [{ ...ref, artifactId: 'unknown-artifact' }],
      }),
      'NOT_FOUND',
    );
  });

  it('rejects path traversal, unsafe identifiers, oversize content and corrupted blobs', async () => {
    const { baseDir, store } = await createTask('task-artifact-security');
    const ctx = await bootstrap(store);
    await expectCode(
      store.saveArtifact({
        runId: ctx.run.runId,
        artifactId: '../escape',
        kind: 'report',
        name: 'x.md',
        content: 'x',
      }),
      'VALIDATION',
    );
    await expectCode(
      store.saveArtifact({
        runId: ctx.run.runId,
        artifactId: 'nested/escape',
        kind: 'report',
        name: 'x.md',
        content: 'x',
      }),
      'VALIDATION',
    );
    await expectCode(
      store.saveArtifact({
        runId: ctx.run.runId,
        kind: '../bad',
        name: 'x.md',
        content: 'x',
      }),
      'VALIDATION',
    );
    await expectCode(
      store.saveArtifact({
        runId: ctx.run.runId,
        kind: 'report',
        name: '   ',
        content: 'x',
      }),
      'VALIDATION',
    );

    const artifact = await store.saveArtifact({
      runId: ctx.run.runId,
      artifactId: 'art-blob',
      kind: 'report',
      name: 'blob.txt',
      content: 'original content',
    });
    const blobPath = path.join(store.artifactRoot, artifact.relativePath);
    await fs.writeFile(blobPath, 'tampered content', 'utf8');
    await expectCode(store.readArtifact(ctx.run.runId, artifact.artifactId), 'CORRUPTED');
    await fs.rm(blobPath, { force: true });
    await expectCode(store.readArtifact(ctx.run.runId, artifact.artifactId), 'CORRUPTED');

    // Oversize artifact is rejected before any blob is written.
    const smallLayout = new TaskWorkspaceManager(baseDir).getLayout('task-artifact-small');
    const smallStore = openStore(smallLayout, { maxArtifactBytes: 8 });
    const smallCtx = await bootstrap(smallStore);
    await expectCode(
      smallStore.saveArtifact({
        runId: smallCtx.run.runId,
        kind: 'report',
        name: 'big.txt',
        content: '123456789',
      }),
      'VALIDATION',
    );
    const objectsDir = path.join(smallStore.artifactRoot, 'objects');
    const leftovers = await fs.readdir(objectsDir).catch(() => []);
    expect(leftovers).toHaveLength(0);
    expect((await smallStore.listArtifacts(smallCtx.run.runId)).length).toBe(0);
  });

  it('reads legacy artifacts only from the controlled artifact directory', async () => {
    const { baseDir, store } = await createTask('task-legacy-artifacts');
    const ctx = await bootstrap(store);
    const insideDir = path.join(store.artifactRoot, 'legacy');
    await fs.mkdir(insideDir, { recursive: true });
    await fs.writeFile(path.join(insideDir, 'report.md'), 'legacy report', 'utf8');
    const outsidePath = path.join(baseDir, 'outside.md');
    await fs.writeFile(outsidePath, 'secret', 'utf8');

    const inside = await store.readLegacyArtifact(ctx.run.runId, 'legacy/report.md');
    expect(Buffer.from(inside.content).toString('utf8')).toBe('legacy report');
    expect(inside.bytes).toBe('legacy report'.length);
    const absInside = await store.readLegacyArtifact(
      ctx.run.runId,
      path.join(insideDir, 'report.md'),
    );
    expect(absInside.sha256).toBe(inside.sha256);

    await expectCode(store.readLegacyArtifact(ctx.run.runId, outsidePath), 'FORBIDDEN');
    await expectCode(store.readLegacyArtifact(ctx.run.runId, '../outside.md'), 'FORBIDDEN');
    await expectCode(store.readLegacyArtifact(ctx.run.runId, '../../outside.md'), 'FORBIDDEN');
    await expectCode(store.readLegacyArtifact(ctx.run.runId, '   '), 'VALIDATION');
  });
});

describe('CollaborationStore: concurrency', () => {
  it('serializes concurrent writes and keeps seqs unique', async () => {
    const { store } = await createTask('task-concurrency');
    const ctx = await bootstrap(store);
    const sends = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        store.sendMessage({
          runId: ctx.run.runId,
          actor: 'leader',
          requestId: `req-${index}`,
          message: {
            messageId: `msg-${index}`,
            from: leaderSender(ctx.leader),
            to: { kind: 'student', branchId: 'branch-a' },
            kind: 'status',
            subject: `Concurrent ${index}`,
            body: `body ${index}`,
          },
        }),
      ),
    );
    expect(sends.every((s) => !s.replayed)).toBe(true);
    const seqs = sends.map((s) => s.message.seq).sort((a, b) => a - b);
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(new Set(sends.map((s) => s.message.messageId)).size).toBe(10);
    expect((await store.listMessages(ctx.run.runId)).messages).toHaveLength(10);
    expect((await store.listDeliveries(ctx.run.runId)).deliveries).toHaveLength(10);
  });

  it('handles concurrent identical requests and competing turn claims', async () => {
    const { store } = await createTask('task-concurrency-same');
    const ctx = await bootstrap(store);
    const input = {
      runId: ctx.run.runId,
      actor: 'leader',
      requestId: 'req-same',
      message: {
        from: leaderSender(ctx.leader),
        to: { kind: 'student' as const, branchId: 'branch-a' },
        kind: 'status' as const,
        subject: 'Same request',
        body: 'idempotent',
      },
    };
    const [a, b] = await Promise.all([store.sendMessage(input), store.sendMessage(input)]);
    expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
    expect(a.message.messageId).toBe(b.message.messageId);
    expect(a.receipt.receiptId).toBe(b.receipt.receiptId);
    expect((await store.listMessages(ctx.run.runId)).messages).toHaveLength(1);
    expect((await store.listDeliveries(ctx.run.runId)).deliveries).toHaveLength(1);

    const results = await Promise.allSettled([
      store.beginTurn({ runId: ctx.run.runId, sessionId: ctx.student.sessionId }),
      store.beginTurn({ runId: ctx.run.runId, sessionId: ctx.student.sessionId }),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0]!.reason as CollaborationStoreError).code).toBe('CONFLICT');
  });

  it('shares one SQLite database safely across two store instances', async () => {
    const { layout, store: storeA } = await createTask('task-two-instances');
    const ctx = await bootstrap(storeA);
    const storeB = openStore(layout);
    expect((await storeB.getRun(ctx.run.runId))?.runId).toBe(ctx.run.runId);

    const writes = await Promise.all(
      Array.from({ length: 6 }, (_, index) => {
        const target = index % 2 === 0 ? storeA : storeB;
        return target.appendMessage(ctx.run.runId, {
          messageId: `dual-${index}`,
          from: leaderSender(ctx.leader),
          to: { kind: 'student', branchId: 'branch-a' },
          kind: 'status',
          subject: `Dual ${index}`,
          body: `dual body ${index}`,
        });
      }),
    );
    const seqs = writes.map((w) => w.message.seq).sort((a, b) => a - b);
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6]);
    expect((await storeA.listMessages(ctx.run.runId)).messages).toHaveLength(6);
    expect((await storeB.listMessages(ctx.run.runId)).messages).toHaveLength(6);
    expect((await storeB.listDeliveries(ctx.run.runId)).deliveries).toHaveLength(6);
  });
});
