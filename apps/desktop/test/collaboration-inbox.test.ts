import { describe, expect, it } from 'vitest';
import type {
  AgentCommsMessage,
  CollaborationCapability,
  CollaborationDelivery,
  CollaborationEvent,
  CollaborationGate,
  CollaborationMessage,
  CollaborationRun,
  HumanGateDecision,
  Stage2CollabInteractionEntry,
  TaskCollaborationSnapshotResult,
} from '../src/renderer/lib/rpc-client.js';
import {
  answerableQuestionEntries,
  applyCollaborationGateSnapshot,
  applyCollaborationInteractionsResult,
  applyCollaborationNotification,
  buildCollaborationAnswerQuestionParams,
  buildCollaborationPostSteeringParams,
  buildCollaborationResolveGateParams,
  buildCollaborationSnapshotRequest,
  collaborationInteractionKey,
  collaborationSenderLabel,
  collaborationTargetLabel,
  createCollaborationInboxState,
  decodeCollaborationArtifact,
  deliveriesForMessage,
  eventAffectsCollaborationInteractions,
  filterCollaborationMessages,
  formatByteSize,
  gateEntryFromSnapshot,
  getCollaborationReplyParent,
  groupCollaborationThreads,
  indexCollaborationMessages,
  isCollaborationV2UnavailableError,
  isHumanGateBoundQuestion,
  mergeCollaborationInteractions,
  mergeCollaborationSnapshot,
  mergeLegacyAgentCommsMessages,
  pendingHumanGateEntries,
  resetCollaborationInboxState,
  snapshotRunChanged,
} from '../src/renderer/lib/collaboration-inbox.js';

const CAPABILITY: CollaborationCapability = {
  v2: true,
  mode: 'v2',
  sqlite: true,
  legacyImport: true,
  artifacts: true,
  execution: 'v1',
};

const RUN: CollaborationRun = {
  runId: 'run-1',
  taskId: 'task-1',
  stageRevision: 1,
  epoch: 1,
  status: 'active',
  createdAt: '2026-12-18T00:00:00.000Z',
  updatedAt: '2026-12-18T00:00:00.000Z',
};

function makeMessage(
  overrides: Partial<CollaborationMessage> & { messageId: string; seq: number },
): CollaborationMessage {
  return {
    version: 2,
    runId: RUN.runId,
    taskId: RUN.taskId,
    stageRevision: RUN.stageRevision,
    origin: 'v2',
    historyOnly: false,
    from: { role: 'stage2_leader', dispatchId: 'dispatch-1', verifiedBy: 'host' },
    to: { kind: 'role', role: 'stage2_subagent' },
    kind: 'status',
    threadId: 'thread-1',
    subject: `msg-${overrides.seq}`,
    body: `body-${overrides.seq}`,
    artifactRefs: [],
    createdAt: '2026-12-18T00:00:00.000Z',
    ...overrides,
  };
}

function makeLegacyMessage(messageId: string, seq: number, legacySeq: number): CollaborationMessage {
  return makeMessage({
    messageId,
    seq,
    origin: 'legacy_import',
    historyOnly: true,
    legacySeq,
    from: { role: 'stage2_leader', verifiedBy: 'legacy_import' },
    to: { kind: 'role', role: 'stage2_subagent' },
    kind: 'steering',
    threadId: 'legacy-thread',
  });
}

function makeDelivery(
  deliveryId: string,
  messageId: string,
  seq: number,
  overrides: Partial<CollaborationDelivery> = {},
): CollaborationDelivery {
  return {
    deliveryId,
    runId: RUN.runId,
    messageId,
    seq,
    recipientKey: 'role:stage2_subagent',
    recipient: { kind: 'role', role: 'stage2_subagent' },
    status: 'pending',
    createdAt: '2026-12-18T00:00:01.000Z',
    updatedAt: '2026-12-18T00:00:01.000Z',
    ...overrides,
  };
}

function makeEvent(
  streamSeq: number,
  type: CollaborationEvent['type'],
  payload: unknown = {},
  createdAt = '2026-12-18T00:00:02.000Z',
): CollaborationEvent {
  return {
    streamSeq,
    runId: RUN.runId,
    taskId: RUN.taskId,
    type,
    payload,
    createdAt,
  };
}

function makeSnapshot(
  overrides: Partial<TaskCollaborationSnapshotResult> = {},
): TaskCollaborationSnapshotResult {
  return {
    taskId: 'task-1',
    capability: CAPABILITY,
    run: RUN,
    messages: [],
    deliveries: [],
    events: [],
    nextSeq: 0,
    deliveryNextSeq: 0,
    eventNextSeq: 0,
    hasMore: false,
    deliveriesHasMore: false,
    eventsHasMore: false,
    ...overrides,
  };
}

describe('@multiops/desktop collaboration-inbox snapshot merge', () => {
  it('merges mixed legacy/v2 messages, deliveries and events with independent cursors', () => {
    const legacy = makeLegacyMessage('legacy-1', 1, 4);
    const v2 = makeMessage({ messageId: 'v2-1', seq: 2, replyToId: 'legacy-1', kind: 'reply' });
    const delivery = makeDelivery('delivery-1', 'v2-1', 2);

    const initial = mergeCollaborationSnapshot(createCollaborationInboxState('task-1'), makeSnapshot({
      messages: [v2, legacy],
      deliveries: [delivery],
      events: [
        makeEvent(1, 'message.legacy_imported', { messageId: 'legacy-1', seq: 1 }),
        makeEvent(2, 'message.appended', { messageId: 'v2-1', seq: 2 }),
      ],
      nextSeq: 2,
      deliveryNextSeq: 2,
      eventNextSeq: 2,
      legacyImport: {
        runId: 'run-1',
        total: 3,
        imported: 1,
        alreadyPresent: 0,
        skippedOtherRevision: 1,
        skippedInvalid: 1,
      },
    }));

    expect(initial.taskId).toBe('task-1');
    expect(initial.runId).toBe('run-1');
    expect(initial.stageRevision).toBe(1);
    expect(initial.capability).toEqual(CAPABILITY);
    expect(initial.messages.map((m) => m.messageId)).toEqual(['legacy-1', 'v2-1']);
    expect(initial.messages[0]!.origin).toBe('legacy_import');
    expect(initial.messages[0]!.historyOnly).toBe(true);
    expect(initial.messages[1]!.origin).toBe('v2');
    expect(initial.deliveries.map((d) => d.deliveryId)).toEqual(['delivery-1']);
    expect(initial.events.map((e) => e.streamSeq)).toEqual([1, 2]);
    expect(initial.afterSeq).toBe(2);
    expect(initial.deliverySeq).toBe(2);
    expect(initial.eventSeq).toBe(2);
    expect(initial.legacyImport?.imported).toBe(1);
  });

  it('dedupes incremental snapshots and applies delivery/events updates without regressing newer state', () => {
    const first = mergeCollaborationSnapshot(createCollaborationInboxState('task-1'), makeSnapshot({
      messages: [
        makeLegacyMessage('legacy-1', 1, 1),
        makeMessage({ messageId: 'v2-1', seq: 2 }),
      ],
      deliveries: [
        makeDelivery('delivery-1', 'v2-1', 2, {
          updatedAt: '2026-12-18T00:00:05.000Z',
        }),
      ],
      events: [
        makeEvent(1, 'message.legacy_imported', {}, '2026-12-18T00:00:01.000Z'),
        makeEvent(2, 'message.appended', {}, '2026-12-18T00:00:02.000Z'),
      ],
      nextSeq: 2,
      deliveryNextSeq: 2,
      eventNextSeq: 2,
    }));

    const next = mergeCollaborationSnapshot(first, makeSnapshot({
      messages: [
        makeMessage({ messageId: 'v2-1', seq: 2 }),
        makeMessage({ messageId: 'v2-2', seq: 3, threadId: 'thread-2' }),
      ],
      deliveries: [
        makeDelivery('delivery-1', 'v2-1', 2, {
          status: 'acked',
          ackedAt: '2026-12-18T00:00:07.000Z',
          updatedAt: '2026-12-18T00:00:07.000Z',
        }),
        makeDelivery('delivery-2', 'v2-2', 3),
      ],
      events: [
        makeEvent(2, 'message.appended', {}, '2026-12-18T00:00:02.000Z'),
        makeEvent(3, 'delivery.updated', { deliveryId: 'delivery-1', status: 'acked' }, '2026-12-18T00:00:07.000Z'),
        makeEvent(4, 'message.appended', { messageId: 'v2-2', seq: 3 }, '2026-12-18T00:00:06.000Z'),
      ],
      nextSeq: 3,
      deliveryNextSeq: 3,
      eventNextSeq: 4,
    }));

    expect(next.messages.map((m) => m.messageId)).toEqual(['legacy-1', 'v2-1', 'v2-2']);
    expect(next.deliveries.find((d) => d.deliveryId === 'delivery-1')?.status).toBe('acked');
    expect(next.deliveries.map((d) => d.deliveryId)).toEqual(['delivery-1', 'delivery-2']);
    expect(next.events.map((e) => e.streamSeq)).toEqual([1, 2, 3, 4]);
    expect(next.afterSeq).toBe(3);
    expect(next.deliverySeq).toBe(3);
    expect(next.eventSeq).toBe(4);

    // A stale snapshot must not regress an acked delivery back to pending.
    const stale = mergeCollaborationSnapshot(next, makeSnapshot({
      deliveries: [
        makeDelivery('delivery-1', 'v2-1', 2, {
          status: 'pending',
          updatedAt: '2026-12-18T00:00:05.000Z',
        }),
      ],
    }));
    expect(stale.deliveries.find((d) => d.deliveryId === 'delivery-1')?.status).toBe('acked');
  });

  it('resets the accumulated view when the snapshot belongs to a new run', () => {
    const first = mergeCollaborationSnapshot(createCollaborationInboxState('task-1'), makeSnapshot({
      messages: [makeMessage({ messageId: 'old-run-msg', seq: 1 })],
      events: [makeEvent(1, 'message.appended')],
      nextSeq: 1,
      deliveryNextSeq: 1,
      eventNextSeq: 1,
    }));

    const newRun: CollaborationRun = {
      ...RUN,
      runId: 'run-2',
      stageRevision: 2,
    };
    const second = mergeCollaborationSnapshot(first, makeSnapshot({
      run: newRun,
      messages: [makeMessage({ messageId: 'new-run-msg', seq: 1, runId: 'run-2', stageRevision: 2 })],
      events: [makeEvent(7, 'message.appended')],
      nextSeq: 1,
      deliveryNextSeq: 1,
      eventNextSeq: 7,
    }));

    expect(second.runId).toBe('run-2');
    expect(second.stageRevision).toBe(2);
    expect(second.messages.map((m) => m.messageId)).toEqual(['new-run-msg']);
    expect(second.events.map((e) => e.streamSeq)).toEqual([7]);
    expect(second.afterSeq).toBe(1);
    expect(second.deliverySeq).toBe(1);
    expect(second.eventSeq).toBe(7);
    expect(second.deliveries).toEqual([]);
  });
});

describe('@multiops/desktop collaboration-inbox snapshot requests', () => {
  it('builds full requests initially and incremental requests when run and stageRevision match', () => {
    const initial = buildCollaborationSnapshotRequest(createCollaborationInboxState('task-1'), {
      taskId: 'task-1',
      stageRevision: 1,
    });
    expect(initial).toEqual({
      taskId: 'task-1',
      stageRevision: 1,
      afterSeq: 0,
      deliveriesAfterSeq: 0,
      eventsAfterSeq: 0,
      limit: 200,
    });

    const merged = mergeCollaborationSnapshot(createCollaborationInboxState('task-1'), makeSnapshot({
      messages: [makeMessage({ messageId: 'm1', seq: 1 })],
      deliveries: [makeDelivery('d1', 'm1', 1)],
      events: [makeEvent(1, 'message.appended')],
      nextSeq: 1,
      deliveryNextSeq: 1,
      eventNextSeq: 1,
    }));

    const incremental = buildCollaborationSnapshotRequest(merged, {
      taskId: 'task-1',
      stageRevision: 1,
    });
    expect(incremental).toEqual({
      taskId: 'task-1',
      runId: 'run-1',
      stageRevision: 1,
      afterSeq: 1,
      deliveriesAfterSeq: 1,
      eventsAfterSeq: 1,
      limit: 200,
    });

    const revisionChanged = buildCollaborationSnapshotRequest(merged, {
      taskId: 'task-1',
      stageRevision: 2,
    });
    expect(revisionChanged).toEqual({
      taskId: 'task-1',
      stageRevision: 2,
      afterSeq: 0,
      deliveriesAfterSeq: 0,
      eventsAfterSeq: 0,
      limit: 200,
    });

    const forcedFull = buildCollaborationSnapshotRequest(merged, {
      taskId: 'task-1',
      full: true,
    });
    expect(forcedFull.runId).toBeUndefined();
    expect(forcedFull.afterSeq).toBe(0);

    const otherTask = buildCollaborationSnapshotRequest(merged, { taskId: 'task-2' });
    expect(otherTask.runId).toBeUndefined();
    expect(otherTask.afterSeq).toBe(0);

    const reset = resetCollaborationInboxState('task-1', CAPABILITY);
    expect(buildCollaborationSnapshotRequest(reset, { taskId: 'task-1' }).runId).toBeUndefined();

    expect(snapshotRunChanged(merged, { taskId: 'task-1', run: RUN })).toBe(false);
    expect(
      snapshotRunChanged(merged, { taskId: 'task-1', run: { ...RUN, runId: 'run-2' } }),
    ).toBe(true);
    expect(snapshotRunChanged(createCollaborationInboxState('task-1'), { taskId: 'task-1', run: RUN })).toBe(false);
  });
});

describe('@multiops/desktop collaboration-inbox notifications', () => {
  function baseState() {
    return mergeCollaborationSnapshot(createCollaborationInboxState('task-1'), makeSnapshot({
      messages: [makeMessage({ messageId: 'm1', seq: 1 })],
      deliveries: [makeDelivery('d1', 'm1', 1)],
      events: [makeEvent(1, 'message.appended')],
      nextSeq: 1,
      deliveryNextSeq: 1,
      eventNextSeq: 1,
    }));
  }

  it('dedupes duplicate events and still merges unseen out-of-order events', () => {
    const state = baseState();
    const m3 = makeMessage({ messageId: 'm3', seq: 3 });
    const d3 = makeDelivery('d3', 'm3', 3);

    const applied3 = applyCollaborationNotification(state, {
      taskId: 'task-1',
      runId: 'run-1',
      stageRevision: 1,
      event: makeEvent(3, 'message.appended', { messageId: 'm3' }),
      message: m3,
      deliveries: [d3],
    });
    expect(applied3.changed).toBe(true);
    expect(applied3.state.messages.map((m) => m.messageId)).toEqual(['m1', 'm3']);
    expect(applied3.state.eventSeq).toBe(3);
    expect(applied3.needsCatchUp).toBe(true);

    const duplicate = applyCollaborationNotification(applied3.state, {
      taskId: 'task-1',
      runId: 'run-1',
      stageRevision: 1,
      event: makeEvent(3, 'message.appended', { messageId: 'm3' }),
      message: m3,
      deliveries: [d3],
    });
    expect(duplicate.changed).toBe(false);
    expect(duplicate.state).toBe(applied3.state);
    expect(duplicate.state.messages).toHaveLength(2);
    expect(duplicate.state.deliveries).toHaveLength(2);

    // Out-of-order notification for an unseen streamSeq must still be merged.
    const m2 = makeMessage({ messageId: 'm2', seq: 2 });
    const applied2 = applyCollaborationNotification(applied3.state, {
      taskId: 'task-1',
      runId: 'run-1',
      stageRevision: 1,
      event: makeEvent(2, 'message.appended', { messageId: 'm2' }),
      message: m2,
      deliveries: [makeDelivery('d2', 'm2', 2)],
    });
    expect(applied2.changed).toBe(true);
    expect(applied2.needsCatchUp).toBe(false);
    expect(applied2.state.messages.map((m) => m.messageId)).toEqual(['m1', 'm2', 'm3']);
    expect(applied2.state.events.map((e) => e.streamSeq)).toEqual([1, 2, 3]);
    expect(applied2.state.eventSeq).toBe(3);

    // Same messageId under a new streamSeq is deduped by message ID.
    const duplicateMessage = applyCollaborationNotification(applied2.state, {
      taskId: 'task-1',
      runId: 'run-1',
      stageRevision: 1,
      event: makeEvent(4, 'message.appended', { messageId: 'm2' }),
      message: m2,
    });
    expect(duplicateMessage.state.messages.map((m) => m.messageId)).toEqual(['m1', 'm2', 'm3']);
    expect(duplicateMessage.state.eventSeq).toBe(4);
  });

  it('patches delivery status from delivery.updated payload and ignores duplicates by streamSeq/messageId', () => {
    const state = baseState();
    const updated = applyCollaborationNotification(state, {
      taskId: 'task-1',
      runId: 'run-1',
      stageRevision: 1,
      event: makeEvent(
        2,
        'delivery.updated',
        { deliveryId: 'd1', messageId: 'm1', status: 'acked' },
        '2026-12-18T00:00:09.000Z',
      ),
    });
    expect(updated.changed).toBe(true);
    const delivery = updated.state.deliveries.find((d) => d.deliveryId === 'd1')!;
    expect(delivery.status).toBe('acked');
    expect(delivery.updatedAt).toBe('2026-12-18T00:00:09.000Z');

    const repeated = applyCollaborationNotification(updated.state, {
      taskId: 'task-1',
      runId: 'run-1',
      stageRevision: 1,
      event: makeEvent(
        2,
        'delivery.updated',
        { deliveryId: 'd1', messageId: 'm1', status: 'acked' },
        '2026-12-18T00:00:09.000Z',
      ),
    });
    expect(repeated.changed).toBe(false);
  });

  it('signals run switch, missing run and task mismatch without mixing state', () => {
    const state = baseState();

    const runSwitch = applyCollaborationNotification(state, {
      taskId: 'task-1',
      runId: 'run-2',
      stageRevision: 2,
      event: makeEvent(9, 'message.appended'),
    });
    expect(runSwitch.changed).toBe(false);
    expect(runSwitch.runChanged).toBe(true);
    expect(runSwitch.needsCatchUp).toBe(true);
    expect(runSwitch.state).toBe(state);

    const otherTask = applyCollaborationNotification(state, {
      taskId: 'task-2',
      runId: 'run-1',
      stageRevision: 1,
      event: makeEvent(2, 'message.appended'),
    });
    expect(otherTask.changed).toBe(false);
    expect(otherTask.needsCatchUp).toBe(false);
    expect(otherTask.runChanged).toBe(false);

    const pendingRun = applyCollaborationNotification(createCollaborationInboxState('task-1'), {
      taskId: 'task-1',
      runId: 'run-1',
      stageRevision: 1,
      event: makeEvent(2, 'message.appended'),
    });
    expect(pendingRun.changed).toBe(false);
    expect(pendingRun.needsCatchUp).toBe(true);
  });
});

describe('@multiops/desktop collaboration-inbox view helpers', () => {
  it('groups threads, resolves reply parents, filters origins and looks up deliveries', () => {
    const m1 = makeMessage({ messageId: 'm1', seq: 1, threadId: 'thread-a', kind: 'brief' });
    const m2 = makeLegacyMessage('m2', 2, 1);
    const m3 = makeMessage({
      messageId: 'm3',
      seq: 3,
      threadId: 'thread-a',
      kind: 'reply',
      replyToId: 'm1',
    });
    const m4 = makeMessage({ messageId: 'm4', seq: 4, threadId: 'thread-a', kind: 'report' });
    const messages = [m1, m2, m3, m4];

    const threads = groupCollaborationThreads(messages);
    expect(threads.map((t) => t.threadId)).toEqual(['thread-a', 'legacy-thread']);
    expect(threads[0]!.messages.map((m) => m.messageId)).toEqual(['m1', 'm3', 'm4']);
    expect(threads[0]!.latestSeq).toBe(4);
    expect(threads[0]!.replyCount).toBe(2);
    expect(threads[1]!.latestSeq).toBe(2);

    const index = indexCollaborationMessages(messages);
    expect(getCollaborationReplyParent(m3, index)?.messageId).toBe('m1');
    expect(getCollaborationReplyParent(m1, index)).toBeUndefined();

    expect(
      filterCollaborationMessages(messages, { origin: 'legacy_import' }).map((m) => m.messageId),
    ).toEqual(['m2']);
    expect(filterCollaborationMessages(messages, { origin: 'all', kind: 'reply' })).toHaveLength(1);
    expect(
      filterCollaborationMessages(messages, { threadId: 'thread-a', origin: 'v2' }).map(
        (m) => m.messageId,
      ),
    ).toEqual(['m1', 'm3', 'm4']);

    const deliveries = [
      makeDelivery('d2', 'm1', 5),
      makeDelivery('d1', 'm1', 1),
      makeDelivery('d3', 'm2', 2),
    ];
    expect(deliveriesForMessage(deliveries, 'm1').map((d) => d.deliveryId)).toEqual(['d1', 'd2']);

    expect(
      collaborationSenderLabel({ role: 'user', userId: 'alice', verifiedBy: 'host' }),
    ).toBe('user:alice');
    expect(
      collaborationSenderLabel({ role: 'stage2_leader', branchId: 'arch-1', verifiedBy: 'host' }),
    ).toBe('stage2_leader · arch-1');
    expect(collaborationTargetLabel({ kind: 'leader' })).toBe('stage2_leader');
    expect(collaborationTargetLabel({ kind: 'student', branchId: 'arch-1' })).toBe(
      'stage2_subagent:arch-1',
    );
    expect(collaborationTargetLabel({ kind: 'dispatch', dispatchId: 'd-1' })).toBe('dispatch:d-1');
    expect(collaborationTargetLabel({ kind: 'user', userId: 'alice' })).toBe('user:alice');
    expect(collaborationTargetLabel({ kind: 'role', role: 'stage1_design' })).toBe(
      'stage1_design',
    );
    expect(formatByteSize(512)).toBe('512 B');
    expect(formatByteSize(2048)).toBe('2.0 KB');
  });

  it('decodes utf8/base64 artifacts and detects v2 unavailable errors', () => {
    const artifact = {
      artifactId: 'art-1',
      runId: 'run-1',
      taskId: 'task-1',
      stageRevision: 1,
      kind: 'report',
      name: 'note.txt',
      mime: 'text/plain',
      bytes: 5,
      sha256: 'a'.repeat(64),
      relativePath: 'objects/art-1-aaaaaaaaaaaaaaaa.blob',
      origin: 'v2' as const,
      createdAt: '2026-12-18T00:00:00.000Z',
    };

    const utf8 = decodeCollaborationArtifact({
      taskId: 'task-1',
      runId: 'run-1',
      artifact,
      encoding: 'utf8',
      content: 'hello',
      byteLength: 5,
    });
    expect(utf8.text).toBe('hello');
    expect(new TextDecoder().decode(utf8.bytes)).toBe('hello');

    const base64 = decodeCollaborationArtifact({
      taskId: 'task-1',
      runId: 'run-1',
      artifact: { ...artifact, mime: 'application/octet-stream', name: 'blob.bin' },
      encoding: 'base64',
      content: 'aGVsbG8=',
      byteLength: 5,
    });
    expect(base64.text).toBeUndefined();
    expect(new TextDecoder().decode(base64.bytes)).toBe('hello');

    expect(isCollaborationV2UnavailableError({ code: -32003, message: 'unavailable' })).toBe(true);
    expect(isCollaborationV2UnavailableError({ code: -32601, message: 'method not found' })).toBe(true);
    expect(
      isCollaborationV2UnavailableError({ code: -32005, data: { legacyFallback: true } }),
    ).toBe(true);
    expect(isCollaborationV2UnavailableError({ code: -32005, data: { kind: 'collaboration' } })).toBe(
      false,
    );
    expect(isCollaborationV2UnavailableError(new Error('network'))).toBe(false);
    expect(isCollaborationV2UnavailableError(undefined)).toBe(false);
  });

  it('merges legacy agent comms lists with messageId dedup and seq ordering', () => {
    const base: AgentCommsMessage = {
      messageId: 'legacy-1',
      seq: 1,
      taskId: 'task-1',
      stageRevision: 1,
      fromRole: 'stage2_leader',
      toRole: 'stage2_subagent',
      kind: 'brief',
      subject: 'old',
      body: 'body',
      timestamp: '2026-12-18T00:00:00.000Z',
    };
    const merged = mergeLegacyAgentCommsMessages(
      [base],
      [
        { ...base, subject: 'updated' },
        { ...base, messageId: 'legacy-2', seq: 2, subject: 'new' },
      ],
    );
    expect(merged.map((m) => m.messageId)).toEqual(['legacy-1', 'legacy-2']);
    expect(merged[0]!.subject).toBe('updated');
  });
});

function makeGate(overrides: Partial<CollaborationGate> = {}): CollaborationGate {
  return {
    gateId: 'gate-1',
    runId: RUN.runId,
    taskId: RUN.taskId,
    stageRevision: RUN.stageRevision,
    kind: 'human_assistance',
    target: { kind: 'user', userId: 'human' },
    scopeKind: 'dispatch',
    scopeId: 'dispatch-1',
    sourceMessageId: 'msg-q1',
    allowedResponders: ['user:human'],
    status: 'pending',
    options: ['Option A', 'Option B'],
    version: 1,
    createdAt: '2026-12-18T00:00:03.000Z',
    updatedAt: '2026-12-18T00:00:03.000Z',
    ...overrides,
  };
}

function resolvedGate(overrides: Partial<CollaborationGate> = {}): CollaborationGate {
  return makeGate({
    status: 'resolved',
    version: 2,
    resolvedAt: '2026-12-18T00:00:10.000Z',
    updatedAt: '2026-12-18T00:00:10.000Z',
    resolution: {
      decision: 'resume',
      responder: 'human',
      resolvedAt: '2026-12-18T00:00:10.000Z',
      message: 'continue',
    },
    ...overrides,
  });
}

function makeGateInteraction(
  gate: CollaborationGate,
  overrides: Partial<Stage2CollabInteractionEntry> = {},
): Stage2CollabInteractionEntry {
  return {
    kind: 'gate',
    state:
      gate.status === 'pending'
        ? 'pending'
        : gate.status === 'resolved'
          ? 'resolved'
          : gate.status === 'cancelled'
            ? 'cancelled'
            : 'expired',
    seq: 5,
    createdAt: gate.createdAt,
    fromRole: 'stage2_subagent',
    gateId: gate.gateId,
    messageId: gate.sourceMessageId,
    body: gate.options.join('\n'),
    gate: gateEntryFromSnapshot(gate),
    artifacts: [],
    metadata: { assistanceRequestId: gate.gateId },
    ...overrides,
  };
}

function makeQuestionInteraction(
  overrides: Partial<Stage2CollabInteractionEntry> = {},
): Stage2CollabInteractionEntry {
  return {
    kind: 'question',
    state: 'pending',
    seq: 3,
    createdAt: '2026-12-18T00:00:04.000Z',
    fromRole: 'stage2_subagent',
    recipientKey: 'role:stage2_leader',
    messageId: 'msg-q1',
    branchId: 'branch-a',
    dispatchId: 'dispatch-1',
    subject: 'Student question',
    body: 'Which dtype?',
    question: { question: 'Which dtype?', target: 'leader', options: ['fp16', 'bf16'] },
    artifacts: [],
    metadata: {},
    ...overrides,
  };
}

describe('@multiops/desktop collaboration-inbox control plane interactions', () => {
  it('merges interactions by stable key and replaces them from the RPC view', () => {
    const gate = makeGate();
    const gateEntry = makeGateInteraction(gate);
    const questionEntry = makeQuestionInteraction();

    const merged = mergeCollaborationInteractions([gateEntry], [questionEntry, gateEntry]);
    expect(merged.map(collaborationInteractionKey)).toEqual(['question:msg-q1', 'gate:msg-q1']);

    const base = mergeCollaborationSnapshot(
      createCollaborationInboxState('task-1'),
      makeSnapshot(),
    );
    const loaded = applyCollaborationInteractionsResult(base, {
      taskId: 'task-1',
      interactions: [gateEntry, questionEntry],
    });
    expect(loaded.interactions.map((entry) => entry.kind)).toEqual(['question', 'gate']);

    const afterSnapshot = mergeCollaborationSnapshot(
      loaded,
      makeSnapshot({ nextSeq: 4, eventNextSeq: 4, messages: [makeMessage({ messageId: 'm1', seq: 1 })] }),
    );
    expect(afterSnapshot.interactions).toHaveLength(2);

    expect(
      applyCollaborationInteractionsResult(loaded, { taskId: 'task-2', interactions: [] }),
    ).toBe(loaded);
  });

  it('patches pending gates from live gate snapshots and drops them once resolved', () => {
    const gate = makeGate();
    const fromEmpty = applyCollaborationGateSnapshot([], gate);
    expect(fromEmpty).toHaveLength(1);
    expect(fromEmpty[0]!.kind).toBe('gate');
    expect(fromEmpty[0]!.state).toBe('pending');
    expect(fromEmpty[0]!.gate?.status).toBe('pending');
    expect(fromEmpty[0]!.gate?.dispatchId).toBe('dispatch-1');
    expect(fromEmpty[0]!.metadata).toEqual({ assistanceRequestId: 'gate-1' });

    const existing = [
      makeGateInteraction(gate, {
        gate: { ...gateEntryFromSnapshot(gate), branchId: 'branch-a' },
      }),
    ];
    const updated = applyCollaborationGateSnapshot(existing, { ...gate, version: 2 });
    expect(updated[0]!.gate?.version).toBe(2);
    expect(updated[0]!.gate?.branchId).toBe('branch-a');

    const dropped = applyCollaborationGateSnapshot(updated, resolvedGate({ version: 3 }));
    expect(dropped).toEqual([]);
    expect(
      applyCollaborationGateSnapshot([makeQuestionInteraction()], resolvedGate({ version: 3 })),
    ).toHaveLength(1);
  });

  it('applies gate snapshots from live notifications without dropping messages', () => {
    const state = mergeCollaborationSnapshot(
      createCollaborationInboxState('task-1'),
      makeSnapshot({
        messages: [makeMessage({ messageId: 'm1', seq: 1 })],
        events: [makeEvent(1, 'message.appended')],
        nextSeq: 1,
        deliveryNextSeq: 1,
        eventNextSeq: 1,
      }),
    );

    const created = applyCollaborationNotification(state, {
      taskId: 'task-1',
      runId: 'run-1',
      stageRevision: 1,
      event: makeEvent(2, 'gate.created', { gateId: 'gate-1' }),
      gate: makeGate(),
    });
    expect(created.changed).toBe(true);
    expect(created.state.interactions).toHaveLength(1);
    expect(created.state.messages.map((message) => message.messageId)).toEqual(['m1']);

    const resolved = applyCollaborationNotification(created.state, {
      taskId: 'task-1',
      runId: 'run-1',
      stageRevision: 1,
      event: makeEvent(3, 'gate.resolved', { gateId: 'gate-1' }),
      gate: resolvedGate(),
    });
    expect(resolved.changed).toBe(true);
    expect(resolved.state.interactions).toEqual([]);
    expect(resolved.state.messages.map((message) => message.messageId)).toEqual(['m1']);
  });

  it('selects actionable gates and leader-target questions, excluding human gate questions', () => {
    const gate = makeGate();
    const leaderQuestion = makeQuestionInteraction();
    const humanQuestion = makeQuestionInteraction({
      messageId: 'msg-q2',
      gateId: 'gate-q2',
      question: { question: 'Need permission', target: 'human' },
      metadata: { gateId: 'gate-q2' },
    });
    const boundByMetadataOnly = makeQuestionInteraction({
      messageId: 'msg-q3',
      metadata: { gateId: 'gate-q3' },
    });
    const interactions = [
      makeGateInteraction(gate),
      leaderQuestion,
      humanQuestion,
      boundByMetadataOnly,
    ];

    expect(pendingHumanGateEntries(interactions).map((entry) => entry.gateId)).toEqual(['gate-1']);
    expect(answerableQuestionEntries(interactions).map((entry) => entry.messageId)).toEqual([
      'msg-q1',
    ]);
    expect(isHumanGateBoundQuestion(humanQuestion)).toBe(true);
    expect(isHumanGateBoundQuestion(boundByMetadataOnly)).toBe(true);
    expect(isHumanGateBoundQuestion(leaderQuestion)).toBe(false);
  });

  it('flags live notifications that can change pending interactions', () => {
    const base = { taskId: 'task-1', runId: 'run-1', stageRevision: 1 } as const;
    expect(
      eventAffectsCollaborationInteractions({
        ...base,
        event: makeEvent(2, 'gate.created'),
      }),
    ).toBe(true);
    expect(
      eventAffectsCollaborationInteractions({
        ...base,
        event: makeEvent(2, 'message.appended'),
        message: makeMessage({ messageId: 'm2', seq: 2, kind: 'question' }),
      }),
    ).toBe(true);
    expect(
      eventAffectsCollaborationInteractions({
        ...base,
        event: makeEvent(2, 'message.appended'),
        message: makeMessage({ messageId: 'm2', seq: 2, kind: 'report' }),
      }),
    ).toBe(false);
    expect(
      eventAffectsCollaborationInteractions({
        ...base,
        event: makeEvent(2, 'delivery.updated'),
      }),
    ).toBe(false);
  });

  it('builds validated answer, gate resolution and steering requests', () => {
    expect(
      buildCollaborationAnswerQuestionParams({
        taskId: 'task-1',
        questionMessageId: ' ',
        answer: 'yes',
      }),
    ).toEqual({ ok: false, error: '缺少问题消息 ID' });
    expect(
      buildCollaborationAnswerQuestionParams({
        taskId: 'task-1',
        questionMessageId: 'msg-q1',
        answer: '   ',
      }),
    ).toEqual({ ok: false, error: '回答内容不能为空' });
    const answer = buildCollaborationAnswerQuestionParams({
      taskId: 'task-1',
      runId: 'run-1',
      stageRevision: 1,
      questionMessageId: ' msg-q1 ',
      dispatchId: ' dispatch-1 ',
      answer: ' use bf16 ',
      requestId: ' req-1 ',
    });
    expect(answer).toEqual({
      ok: true,
      params: {
        taskId: 'task-1',
        runId: 'run-1',
        stageRevision: 1,
        questionMessageId: 'msg-q1',
        dispatchId: 'dispatch-1',
        answer: 'use bf16',
        requestId: 'req-1',
      },
    });

    expect(
      buildCollaborationResolveGateParams({
        taskId: 'task-1',
        gateId: 'gate-1',
        decision: 'override_instruction',
        instruction: '  ',
      }),
    ).toEqual({ ok: false, error: 'override_instruction 必须填写覆盖指令' });
    expect(
      buildCollaborationResolveGateParams({
        taskId: 'task-1',
        gateId: '',
        decision: 'resume',
      }),
    ).toEqual({ ok: false, error: '缺少门禁 ID' });
    expect(
      buildCollaborationResolveGateParams({
        taskId: 'task-1',
        gateId: 'gate-1',
        decision: 'nope' as HumanGateDecision,
      }),
    ).toEqual({ ok: false, error: '未知的门禁决策' });
    expect(
      buildCollaborationResolveGateParams({
        taskId: 'task-1',
        runId: 'run-1',
        gateId: 'gate-1',
        decision: 'resume',
        selectedAction: ' Option A ',
        expectedVersion: 2,
      }),
    ).toEqual({
      ok: true,
      params: {
        taskId: 'task-1',
        runId: 'run-1',
        gateId: 'gate-1',
        decision: 'resume',
        selectedAction: 'Option A',
        expectedVersion: 2,
      },
    });
    expect(
      buildCollaborationResolveGateParams({
        taskId: 'task-1',
        gateId: 'gate-1',
        decision: 'override_instruction',
        instruction: ' switch to fused kernel ',
        selectedAction: 'Option B',
        message: ' human override ',
      }),
    ).toEqual({
      ok: true,
      params: {
        taskId: 'task-1',
        gateId: 'gate-1',
        decision: 'override_instruction',
        instruction: 'switch to fused kernel',
        selectedAction: 'Option B',
        message: 'human override',
      },
    });

    expect(
      buildCollaborationPostSteeringParams({
        taskId: 'task-1',
        targetRole: 'student',
        instruction: 'try tiling',
        branchId: ' ',
      }),
    ).toEqual({ ok: false, error: '向 Student 发送指导必须指定 branchId（不会广播）' });
    expect(
      buildCollaborationPostSteeringParams({
        taskId: 'task-1',
        targetRole: 'leader',
        instruction: '  ',
      }),
    ).toEqual({ ok: false, error: '指导内容不能为空' });
    expect(
      buildCollaborationPostSteeringParams({
        taskId: 'task-1',
        runId: 'run-1',
        stageRevision: 1,
        targetRole: 'student',
        instruction: ' try tiling ',
        branchId: ' branch-a ',
        dispatchId: ' dispatch-1 ',
        gateId: ' gate-1 ',
      }),
    ).toEqual({
      ok: true,
      params: {
        taskId: 'task-1',
        runId: 'run-1',
        stageRevision: 1,
        instruction: 'try tiling',
        targetRole: 'student',
        branchId: 'branch-a',
        dispatchId: 'dispatch-1',
        gateId: 'gate-1',
      },
    });
    expect(
      buildCollaborationPostSteeringParams({
        taskId: 'task-1',
        targetRole: 'leader',
        instruction: 'focus on latency',
      }),
    ).toEqual({
      ok: true,
      params: {
        taskId: 'task-1',
        instruction: 'focus on latency',
        targetRole: 'leader',
      },
    });
  });
});
