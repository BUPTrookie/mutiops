import { describe, expect, it } from 'vitest';
import {
  CollaborationAgentSessionSchema,
  CollaborationArtifactKindSchema,
  CollaborationArtifactRefSchema,
  CollaborationArtifactReadRequestSchema,
  CollaborationArtifactSchema,
  CollaborationAssignmentSchema,
  CollaborationCommandReceiptSchema,
  CollaborationDeliverySchema,
  CollaborationDispatchAttemptSchema,
  CollaborationEventSchema,
  CollaborationGateSchema,
  CollaborationLegacyImportRequestSchema,
  CollaborationLegacyImportResponseSchema,
  CollaborationMessageSchema,
  CollaborationReadRequestSchema,
  CollaborationReadResponseSchema,
  CollaborationReceiptQuerySchema,
  CollaborationRunSchema,
  CollaborationSendRequestSchema,
  CollaborationSendResponseSchema,
  CollaborationSenderSchema,
  CollaborationSessionBindingSchema,
  CollaborationTargetSchema,
  CollaborationTurnSchema,
  CollaborationTypedPayloadSchema,
  deriveCollaborationRecipientKey,
  isTerminalDeliveryStatus,
  isTerminalDispatchState,
  RunSummarySchema,
  StudentStructuredReportSchema,
  TaskBriefSchema,
} from '../src/index.js';

const NOW = '2026-12-18T10:00:00.000Z';
const SHA = 'a'.repeat(64);

const brief = {
  briefId: 'brief-1',
  branchId: 'branch-a',
  loopKind: 'initial_impl' as const,
  objective: 'Implement rmsnorm kernel',
  ragSnippets: [],
  constraints: [],
  maxLocalEvalBudget: 2,
};

const runSummary = {
  briefId: 'brief-1',
  dispatchId: 'dsp-1',
  branchId: 'branch-a',
  outcome: 'promoted' as const,
  changeSummary: 'improved latency',
  evalsConsumed: 1,
  rawLogRef: 'stage2/dispatches/dsp-1/run.log',
};

function baseMessage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    messageId: 'msg-1',
    seq: 1,
    runId: 'run-1',
    taskId: 'task-1',
    stageRevision: 1,
    origin: 'v2',
    historyOnly: false,
    from: {
      role: 'stage2_leader',
      sessionId: 'sess-leader',
      verifiedBy: 'host',
    },
    to: { kind: 'student', branchId: 'branch-a', sessionId: 'sess-student' },
    kind: 'status',
    threadId: 'thread-1',
    subject: 'Status update',
    body: 'hello',
    artifactRefs: [],
    createdAt: NOW,
    ...overrides,
  };
}

describe('collaboration v2 contracts: run & assignment', () => {
  it('accepts a minimal active run and rejects invalid status', () => {
    const parsed = CollaborationRunSchema.parse({
      runId: 'run-1',
      taskId: 'task-1',
      stageRevision: 0,
      epoch: 0,
      status: 'active',
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(parsed.status).toBe('active');
    expect(() =>
      CollaborationRunSchema.parse({
        runId: 'run-1',
        taskId: 'task-1',
        stageRevision: 0,
        epoch: 0,
        status: 'running',
        createdAt: NOW,
        updatedAt: NOW,
      }),
    ).toThrow();
  });

  it('requires closedReason/closedAt only for closed runs', () => {
    expect(() =>
      CollaborationRunSchema.parse({
        runId: 'run-1',
        taskId: 'task-1',
        stageRevision: 1,
        epoch: 2,
        status: 'closed',
        createdAt: NOW,
        updatedAt: NOW,
      }),
    ).toThrow();

    const closed = CollaborationRunSchema.parse({
      runId: 'run-1',
      taskId: 'task-1',
      stageRevision: 1,
      epoch: 2,
      status: 'closed',
      closedReason: 'done',
      closedAt: NOW,
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(closed.closedAt).toBe(NOW);

    expect(() =>
      CollaborationRunSchema.parse({
        runId: 'run-1',
        taskId: 'task-1',
        stageRevision: 1,
        epoch: 2,
        status: 'active',
        closedReason: 'wrong',
        createdAt: NOW,
        updatedAt: NOW,
      }),
    ).toThrow();
  });

  it('validates assignments including brief branch consistency', () => {
    const assignment = CollaborationAssignmentSchema.parse({
      assignmentId: 'asgn-1',
      runId: 'run-1',
      strategyStepId: 'step-1',
      slot: 'slot-0',
      planIndex: 0,
      branchId: 'branch-a',
      brief,
      status: 'planned',
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(assignment.brief.branchId).toBe('branch-a');

    expect(() =>
      CollaborationAssignmentSchema.parse({
        ...assignment,
        branchId: 'branch-b',
      }),
    ).toThrow(/brief\.branchId/);

    expect(() =>
      CollaborationAssignmentSchema.parse({
        ...assignment,
        status: 'unknown-status',
      }),
    ).toThrow();
  });
});

describe('collaboration v2 contracts: dispatch attempts & sessions', () => {
  it('enforces terminal dispatch state refinements', () => {
    const planned = CollaborationDispatchAttemptSchema.parse({
      dispatchId: 'dsp-1',
      runId: 'run-1',
      assignmentId: 'asgn-1',
      attemptNo: 1,
      branchId: 'branch-a',
      role: 'stage2_subagent',
      sessionId: 'sess-student',
      ownerEpoch: 0,
      executionState: 'planned',
      liveness: 'unknown',
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(isTerminalDispatchState(planned.executionState)).toBe(false);
    expect(isTerminalDispatchState('completed')).toBe(true);
    expect(isTerminalDispatchState('unknown')).toBe(true);
    expect(isTerminalDispatchState('worker_done')).toBe(false);

    const settled = CollaborationDispatchAttemptSchema.parse({
      ...planned,
      executionState: 'completed',
      workerOutcome: 'completed',
      liveness: 'exited',
      settledAt: NOW,
    });
    expect(settled.workerOutcome).toBe('completed');

    expect(() =>
      CollaborationDispatchAttemptSchema.parse({
        ...planned,
        executionState: 'completed',
      }),
    ).toThrow();
    expect(() =>
      CollaborationDispatchAttemptSchema.parse({
        ...planned,
        workerOutcome: 'completed',
        settledAt: NOW,
      }),
    ).toThrow();
    expect(() =>
      CollaborationDispatchAttemptSchema.parse({
        ...planned,
        attemptNo: 0,
      }),
    ).toThrow();
  });

  it('supports logical sessions and session bindings', () => {
    const session = CollaborationAgentSessionSchema.parse({
      sessionId: 'sess-student',
      runId: 'run-1',
      taskId: 'task-1',
      role: 'stage2_subagent',
      branchId: 'branch-a',
      provider: 'claude',
      providerSessionId: null,
      supportsResume: false,
      ownership: 'host',
      ownershipEpoch: 0,
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(session.providerSessionId).toBeNull();

    const binding = CollaborationSessionBindingSchema.parse({
      bindingId: 'bind-1',
      sessionId: 'sess-student',
      runId: 'run-1',
      dispatchId: 'dsp-1',
      ownershipEpoch: 0,
      boundAt: NOW,
    });
    expect(binding.dispatchId).toBe('dsp-1');
  });

  it('derives stable recipient keys for every target kind', () => {
    const targets = CollaborationTargetSchema.array().parse([
      { kind: 'leader' },
      { kind: 'leader', sessionId: 'sess-leader' },
      { kind: 'student', branchId: 'branch-a' },
      { kind: 'student', branchId: 'branch-a', sessionId: 'sess-student' },
      { kind: 'dispatch', dispatchId: 'dsp-1' },
      { kind: 'user', userId: 'u-1' },
      { kind: 'role', role: 'stage2_leader' },
    ]);
    expect(targets.map((target) => deriveCollaborationRecipientKey(target))).toEqual([
      'role:stage2_leader',
      'session:sess-leader',
      'branch:branch-a',
      'session:sess-student',
      'dispatch:dsp-1',
      'user:u-1',
      'role:stage2_leader',
    ]);
    expect(() => CollaborationTargetSchema.parse({ kind: 'student' })).toThrow();
  });
});

describe('collaboration v2 contracts: sender & message', () => {
  it('enforces host-verified sender identity rules', () => {
    expect(() =>
      CollaborationSenderSchema.parse({ role: 'stage2_leader', verifiedBy: 'host' }),
    ).toThrow(/sessionId, dispatchId or branchId/);
    expect(() =>
      CollaborationSenderSchema.parse({ role: 'user', verifiedBy: 'host' }),
    ).toThrow(/userId/);
    expect(() =>
      CollaborationSenderSchema.parse({
        role: 'user',
        userId: 'u-1',
        sessionId: 'sess-1',
        verifiedBy: 'host',
      }),
    ).toThrow(/cannot carry sessionId/);

    const hostAgent = CollaborationSenderSchema.parse({
      role: 'stage2_subagent',
      sessionId: 'sess-student',
      branchId: 'branch-a',
    });
    expect(hostAgent.verifiedBy).toBe('host');

    const legacy = CollaborationSenderSchema.parse({
      role: 'stage2_subagent',
      branchId: 'branch-a',
      verifiedBy: 'legacy_import',
    });
    expect(legacy.verifiedBy).toBe('legacy_import');
  });

  it('accepts a minimal v2 message and applies defaults', () => {
    const parsed = CollaborationMessageSchema.parse(baseMessage({ origin: undefined, historyOnly: undefined }));
    expect(parsed.version).toBe(2);
    expect(parsed.origin).toBe('v2');
    expect(parsed.historyOnly).toBe(false);
    expect(parsed.artifactRefs).toEqual([]);
  });

  it('requires dispatch bindings for dispatch-bound kinds only in v2', () => {
    for (const kind of ['brief', 'dispatch', 'report', 'worker_done']) {
      expect(() => CollaborationMessageSchema.parse(baseMessage({ kind }))).toThrow(
        /requires assignmentId/,
      );
    }
    const bound = CollaborationMessageSchema.parse(
      baseMessage({
        kind: 'brief',
        assignmentId: 'asgn-1',
        dispatchId: 'dsp-1',
        branchId: 'branch-a',
      }),
    );
    expect(bound.kind).toBe('brief');
  });

  it('requires bindings for question/steering/verdict and replyToId for reply', () => {
    for (const kind of ['question', 'steering', 'verdict']) {
      expect(() => CollaborationMessageSchema.parse(baseMessage({ kind }))).toThrow(
        /requires assignmentId, dispatchId or branchId/,
      );
      const withBranch = CollaborationMessageSchema.parse(
        baseMessage({ kind, branchId: 'branch-a' }),
      );
      expect(withBranch.branchId).toBe('branch-a');
    }
    expect(() => CollaborationMessageSchema.parse(baseMessage({ kind: 'reply' }))).toThrow(
      /replyToId/,
    );
    const reply = CollaborationMessageSchema.parse(
      baseMessage({ kind: 'reply', replyToId: 'msg-0' }),
    );
    expect(reply.replyToId).toBe('msg-0');
  });

  it('marks legacy imports as history-only with preserved legacySeq', () => {
    expect(() =>
      CollaborationMessageSchema.parse(
        baseMessage({
          origin: 'legacy_import',
          historyOnly: false,
          legacySeq: 3,
        }),
      ),
    ).toThrow(/historyOnly/);
    expect(() =>
      CollaborationMessageSchema.parse(
        baseMessage({
          origin: 'legacy_import',
          historyOnly: true,
        }),
      ),
    ).toThrow(/legacySeq/);

    // Legacy brief records carried no assignment/dispatch identifiers.
    const legacy = CollaborationMessageSchema.parse(
      baseMessage({
        origin: 'legacy_import',
        historyOnly: true,
        legacySeq: 0,
        kind: 'brief',
        branchId: 'branch-a',
        from: { role: 'stage2_leader', verifiedBy: 'legacy_import' },
        to: { kind: 'role', role: 'stage2_subagent' },
      }),
    );
    expect(legacy.origin).toBe('legacy_import');
    expect(legacy.historyOnly).toBe(true);
    expect(legacy.legacySeq).toBe(0);
  });

  it('composes typed payloads with existing v1 schemas and rejects mismatches', () => {
    const briefPayload = CollaborationTypedPayloadSchema.parse({
      schemaId: 'task_brief',
      payload: brief,
    });
    expect(briefPayload.schemaId).toBe('task_brief');
    expect(TaskBriefSchema.parse(briefPayload.payload).branchId).toBe('branch-a');

    const reportPayload = CollaborationTypedPayloadSchema.parse({
      schemaId: 'student_structured_report',
      payload: StudentStructuredReportSchema.parse({ status: 'ok', leaderReport: 'done' }),
    });
    expect(reportPayload.schemaId).toBe('student_structured_report');

    const summaryPayload = CollaborationTypedPayloadSchema.parse({
      schemaId: 'run_summary',
      payload: RunSummarySchema.parse(runSummary),
    });
    expect(summaryPayload.schemaId).toBe('run_summary');

    const genericPayload = CollaborationTypedPayloadSchema.parse({
      schemaId: 'generic',
      payload: { foo: 'bar', nested: { ok: true } },
    });
    expect(genericPayload.schemaId).toBe('generic');

    expect(() =>
      CollaborationTypedPayloadSchema.parse({
        schemaId: 'run_summary',
        payload: { briefId: 'only' },
      }),
    ).toThrow();
    expect(() =>
      CollaborationTypedPayloadSchema.parse({ schemaId: 'unknown', payload: {} }),
    ).toThrow();

    const message = CollaborationMessageSchema.parse(
      baseMessage({
        kind: 'report',
        assignmentId: 'asgn-1',
        dispatchId: 'dsp-1',
        branchId: 'branch-a',
        typedPayload: { schemaId: 'student_structured_report', payload: { status: 'ok' } },
      }),
    );
    expect(message.typedPayload?.schemaId).toBe('student_structured_report');
  });
});

describe('collaboration v2 contracts: deliveries, receipts, turns, gates, artifacts', () => {
  it('enforces delivery status timestamp/reason refinements', () => {
    const base = {
      deliveryId: 'dlv-1',
      runId: 'run-1',
      messageId: 'msg-1',
      seq: 1,
      recipientKey: 'session:sess-student',
      recipient: { kind: 'student', branchId: 'branch-a', sessionId: 'sess-student' },
      createdAt: NOW,
      updatedAt: NOW,
    };
    const pending = CollaborationDeliverySchema.parse({ ...base, status: 'pending' });
    expect(isTerminalDeliveryStatus(pending.status)).toBe(false);

    expect(() =>
      CollaborationDeliverySchema.parse({ ...base, status: 'claimed' }),
    ).toThrow(/claimedAt/);
    const claimed = CollaborationDeliverySchema.parse({
      ...base,
      status: 'claimed',
      turnId: 'turn-1',
      claimedAt: NOW,
    });
    expect(claimed.turnId).toBe('turn-1');

    expect(() => CollaborationDeliverySchema.parse({ ...base, status: 'acked' })).toThrow(
      /ackedAt/,
    );
    expect(() =>
      CollaborationDeliverySchema.parse({ ...base, status: 'failed', failedAt: NOW }),
    ).toThrow(/reason/);
    expect(() =>
      CollaborationDeliverySchema.parse({ ...base, status: 'cancelled', reason: 'closed' }),
    ).toThrow(/cancelledAt/);
    expect(() =>
      CollaborationDeliverySchema.parse({
        ...base,
        status: 'pending',
        claimedAt: NOW,
      }),
    ).toThrow(/Pending delivery/);

    expect(isTerminalDeliveryStatus('acked')).toBe(true);
    expect(isTerminalDeliveryStatus('failed')).toBe(true);
    expect(isTerminalDeliveryStatus('cancelled')).toBe(true);
    expect(isTerminalDeliveryStatus('unknown')).toBe(false);
  });

  it('validates command receipts', () => {
    const receipt = CollaborationCommandReceiptSchema.parse({
      receiptId: 'rcpt-1',
      runId: 'run-1',
      actor: 'leader',
      operation: 'send',
      requestId: 'req-1',
      requestHash: SHA,
      result: { ok: true },
      createdAt: NOW,
    });
    expect(receipt.relatedDeliveryIds).toEqual([]);
    expect(receipt.relatedArtifactIds).toEqual([]);
    expect(() =>
      CollaborationCommandReceiptSchema.parse({
        ...receipt,
        requestHash: 'not-a-sha',
      }),
    ).toThrow();
  });

  it('validates turns and gates', () => {
    const turn = CollaborationTurnSchema.parse({
      turnId: 'turn-1',
      runId: 'run-1',
      sessionId: 'sess-leader',
      inputDeliveryIds: ['dlv-1'],
      inputSummary: 'one pending message',
      providerTurnId: null,
      status: 'open',
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(turn.outputRefs).toEqual([]);
    expect(() =>
      CollaborationTurnSchema.parse({ ...turn, status: 'completed' }),
    ).toThrow(/finishedAt/);
    const finished = CollaborationTurnSchema.parse({
      ...turn,
      status: 'completed',
      finishedAt: NOW,
    });
    expect(finished.status).toBe('completed');

    const gate = CollaborationGateSchema.parse({
      gateId: 'gate-1',
      runId: 'run-1',
      taskId: 'task-1',
      stageRevision: 1,
      kind: 'question',
      target: { kind: 'leader', sessionId: 'sess-leader' },
      scopeKind: 'assignment',
      scopeId: 'asgn-1',
      allowedResponders: ['user'],
      options: ['yes', 'no'],
      status: 'pending',
      version: 1,
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(gate.allowedResponders).toEqual(['user']);

    expect(() =>
      CollaborationGateSchema.parse({ ...gate, status: 'resolved' }),
    ).toThrow(/resolution/);
    expect(() =>
      CollaborationGateSchema.parse({ ...gate, status: 'resolved', resolution: { decision: 'yes', responder: 'user', resolvedAt: NOW } }),
    ).toThrow(/resolvedAt/);
    expect(() =>
      CollaborationGateSchema.parse({ ...gate, status: 'cancelled' }),
    ).toThrow(/statusReason/);
    expect(() =>
      CollaborationGateSchema.parse({
        ...gate,
        resolution: { decision: 'yes', responder: 'user', resolvedAt: NOW },
      }),
    ).toThrow(/Unresolved gate/);
    expect(() => CollaborationGateSchema.parse({ ...gate, version: 0 })).toThrow();
  });

  it('validates artifacts, references and safe kinds', () => {
    const artifact = CollaborationArtifactSchema.parse({
      artifactId: 'art-1',
      runId: 'run-1',
      taskId: 'task-1',
      stageRevision: 1,
      kind: 'student_report',
      name: 'report.md',
      mime: 'text/markdown',
      bytes: 12,
      sha256: SHA,
      relativePath: 'objects/art-1.blob',
      origin: 'v2',
      createdAt: NOW,
    });
    expect(artifact.sha256).toHaveLength(64);

    const ref = CollaborationArtifactRefSchema.parse({
      artifactId: 'art-1',
      sha256: SHA,
      bytes: 12,
      mime: 'text/markdown',
      name: 'report.md',
      kind: 'student_report',
    });
    expect(ref.artifactId).toBe('art-1');

    expect(() => CollaborationArtifactRefSchema.parse({ ...ref, sha256: 'xyz' })).toThrow();
    expect(() => CollaborationArtifactKindSchema.parse('../escape')).toThrow();
    expect(() => CollaborationArtifactKindSchema.parse('nested/path')).toThrow();
  });
});

describe('collaboration v2 contracts: send / read / import envelopes', () => {
  it('parses send request envelopes with defaults', () => {
    const request = CollaborationSendRequestSchema.parse({
      runId: 'run-1',
      actor: 'leader',
      requestId: 'req-1',
      message: {
        messageId: 'msg-1',
        from: { role: 'user', userId: 'u-1' },
        to: { kind: 'leader' },
        kind: 'steering',
        branchId: 'branch-a',
        subject: 'Steer',
        body: 'focus on vector path',
      },
    });
    expect(request.operation).toBe('send');

    const response = CollaborationSendResponseSchema.parse({
      message: baseMessage(),
      deliveries: [
        {
          deliveryId: 'dlv-1',
          runId: 'run-1',
          messageId: 'msg-1',
          seq: 1,
          recipientKey: 'session:sess-student',
          recipient: { kind: 'student', branchId: 'branch-a', sessionId: 'sess-student' },
          status: 'pending',
          createdAt: NOW,
          updatedAt: NOW,
        },
      ],
      receipt: {
        receiptId: 'rcpt-1',
        runId: 'run-1',
        actor: 'leader',
        operation: 'send',
        requestId: 'req-1',
        requestHash: SHA,
        result: {},
        createdAt: NOW,
      },
      replayed: false,
    });
    expect(response.replayed).toBe(false);
  });

  it('parses read requests/responses and legacy import envelopes', () => {
    const readReq = CollaborationReadRequestSchema.parse({ runId: 'run-1' });
    expect(readReq.view).toBe('messages');
    const inboxReq = CollaborationReadRequestSchema.parse({
      runId: 'run-1',
      view: 'inbox',
      afterSeq: 5,
      recipientKey: 'session:sess-leader',
      status: 'pending',
      limit: 20,
    });
    expect(inboxReq.view).toBe('inbox');

    const readRes = CollaborationReadResponseSchema.parse({
      runId: 'run-1',
      nextSeq: 5,
      hasMore: false,
    });
    expect(readRes.messages).toEqual([]);
    expect(readRes.deliveries).toEqual([]);
    expect(readRes.events).toEqual([]);

    const importReq = CollaborationLegacyImportRequestSchema.parse({ runId: 'run-1' });
    expect(importReq.legacyFilePath).toBeUndefined();
    const importRes = CollaborationLegacyImportResponseSchema.parse({
      runId: 'run-1',
      total: 3,
      imported: 2,
      alreadyPresent: 1,
      skippedOtherRevision: 0,
      skippedInvalid: 0,
    });
    expect(importRes.imported).toBe(2);

    expect(
      CollaborationReceiptQuerySchema.parse({
        runId: 'run-1',
        actor: 'leader',
        operation: 'send',
        requestId: 'req-1',
      }).requestId,
    ).toBe('req-1');
    expect(
      CollaborationArtifactReadRequestSchema.parse({ runId: 'run-1', artifactId: 'art-1' })
        .artifactId,
    ).toBe('art-1');
  });

  it('validates events and event types', () => {
    const event = CollaborationEventSchema.parse({
      streamSeq: 1,
      runId: 'run-1',
      taskId: 'task-1',
      type: 'message.appended',
      payload: { messageId: 'msg-1' },
      createdAt: NOW,
    });
    expect(event.type).toBe('message.appended');
    expect(() =>
      CollaborationEventSchema.parse({ ...event, type: 'message.unknown' }),
    ).toThrow();
    expect(() => CollaborationEventSchema.parse({ ...event, streamSeq: 0 })).toThrow();
  });
});
