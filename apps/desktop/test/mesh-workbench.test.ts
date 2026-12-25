import { describe, expect, it } from 'vitest';
import {
  applyMeshEvent,
  buildHumanQuestionReplyPayload,
  buildMeshComposerPayload,
  buildOrcaAgentTimeline,
  computeOperatorProgress,
  filterMeshMessages,
  formatCompactToolName,
  formatMemberState,
  getPendingHumanQuestions,
  groupMeshTranscriptsByAgent,
  groupTasksByProject,
  hasActiveHopFuseAlert,
  isMeshSession,
  LONG_USER_INPUT_CHARS,
  LONG_USER_INPUT_LINES,
  transcriptAgentId,
  type OrcaTimelineItem,
} from '../src/renderer/lib/mesh-workbench.js';
import {
  buildTaskCreateParams,
  type TaskCreatePayloadInput,
} from '../src/renderer/lib/task-create-payload.js';
import type {
  MeshCandidateRecord,
  MeshEvent,
  MeshMessage,
  MeshSnapshotResult,
  MeshSpecVersionSummary,
  ProjectMember,
  SessionTranscriptEntry,
  TaskSummary,
} from '../src/renderer/lib/rpc-client.js';

const PROJECT_ID = 'proj-mesh-1';
const CREATED_AT = '2026-12-16T00:00:00.000Z';

function makeMember(agentId: string, overrides: Partial<ProjectMember> = {}): ProjectMember {
  return {
    agentId,
    displayName: agentId,
    roleSummary: `${agentId} 职责`,
    harnessPresetId: 'claude-code',
    worktreePath: `/tmp/mesh/${agentId}`,
    state: 'waiting',
    statusLine: '',
    permissions: {
      canSpawn: false,
      canFreezeSpec: false,
      canDeliver: false,
    },
    unreadCount: 0,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...overrides,
  };
}

function makeMessage(
  overrides: Partial<MeshMessage> & { messageId: string; seq: number },
): MeshMessage {
  return {
    projectId: PROJECT_ID,
    channel: 'board',
    fromAgentId: 'coordinator',
    toAgentIds: [],
    mentions: [],
    body: '消息正文',
    refs: [],
    hopCount: 0,
    createdAt: CREATED_AT,
    ...overrides,
  };
}

function makeCandidate(
  candidateId: string,
  overrides: Partial<MeshCandidateRecord> = {},
): MeshCandidateRecord {
  return {
    candidateId,
    agentId: 'coder-1',
    branchId: `mesh/${PROJECT_ID}/coder-1`,
    specVersion: 2,
    kernelLanguage: 'ascendc',
    buildOk: true,
    verifyOk: true,
    antiCheatClean: true,
    createdAt: CREATED_AT,
    ...overrides,
  };
}

function makeSpec(
  version: number,
  overrides: Partial<MeshSpecVersionSummary> = {},
): MeshSpecVersionSummary {
  return {
    version,
    operatorName: 'TestOp',
    kernelLanguage: 'ascendc',
    frozenAt: CREATED_AT,
    frozenByAgentId: 'spec',
    contractSha256: 'abc123',
    caseCount: 8,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<MeshSnapshotResult> = {}): MeshSnapshotResult {
  return {
    projectId: PROJECT_ID,
    routerState: { maxConcurrentAgents: 4, maxAutoHops: 16, paused: false },
    members: [],
    messages: [],
    nextSeq: 1,
    templateId: 'standard-operator',
    candidates: [],
    ...overrides,
  };
}

function eventOf<K extends MeshEvent['kind']>(
  kind: K,
  eventSeq: number,
  payload: Omit<Extract<MeshEvent, { kind: K }>, 'kind' | 'eventSeq' | 'projectId' | 'createdAt'>,
): Extract<MeshEvent, { kind: K }> {
  return {
    kind,
    eventSeq,
    projectId: PROJECT_ID,
    createdAt: CREATED_AT,
    ...payload,
  } as Extract<MeshEvent, { kind: K }>;
}

describe('@multiops/desktop mesh-workbench pure helpers', () => {
  it('formats member states with Chinese labels, tones and liveness', () => {
    expect(formatMemberState('working')).toEqual({ label: '工作中', tone: 'emerald', live: true });
    expect(formatMemberState('waiting')).toEqual({ label: '待命', tone: 'slate', live: false });
    expect(formatMemberState('paused')).toEqual({ label: '已暂停', tone: 'amber', live: false });
    expect(formatMemberState('stopped')).toEqual({ label: '已停止', tone: 'slate', live: false });
    expect(formatMemberState('error')).toEqual({ label: '异常', tone: 'rose', live: false });
  });

  it('ignores undefined snapshots and events for other projects', () => {
    const snapshot = makeSnapshot();
    const paused = eventOf('router.paused', 1, {});
    expect(applyMeshEvent(undefined, paused)).toBeUndefined();
    expect(
      applyMeshEvent(snapshot, { ...paused, projectId: 'other-project' } as MeshEvent),
    ).toBe(snapshot);
  });

  it('incrementally merges member added, updated and removed events', () => {
    const initial = makeSnapshot({ members: [makeMember('coordinator')] });
    const added = applyMeshEvent(
      initial,
      eventOf('member.added', 1, {
        member: makeMember('coder-1', { state: 'working', statusLine: '正在实现 Kernel' }),
      }),
    );
    expect(added?.members.map((member) => member.agentId)).toEqual(['coordinator', 'coder-1']);

    const updated = applyMeshEvent(
      added,
      eventOf('member.updated', 2, {
        member: makeMember('coder-1', { state: 'waiting', unreadCount: 3 }),
        previousState: 'working',
      }),
    );
    expect(updated?.members).toHaveLength(2);
    expect(updated?.members.find((member) => member.agentId === 'coder-1')).toMatchObject({
      state: 'waiting',
      unreadCount: 3,
    });

    const removed = applyMeshEvent(
      updated,
      eventOf('member.removed', 3, { agentId: 'coder-1' }),
    );
    expect(removed?.members.map((member) => member.agentId)).toEqual(['coordinator']);
  });

  it('appends posted messages in seq order and dedupes duplicates without allocating', () => {
    const m1 = makeMessage({ messageId: 'm1', seq: 1 });
    const snapshot = makeSnapshot({ messages: [m1], nextSeq: 2 });
    const m2 = makeMessage({
      messageId: 'm2',
      seq: 2,
      body: '@coder-1 请汇报进展',
      mentions: ['coder-1'],
    });
    const postedEvent = eventOf('message.posted', 1, { message: m2, deliveries: [] });
    const next = applyMeshEvent(snapshot, postedEvent);
    expect(next?.messages.map((message) => message.messageId)).toEqual(['m1', 'm2']);
    expect(next?.nextSeq).toBe(3);

    expect(applyMeshEvent(next, eventOf('message.posted', 2, { message: m2, deliveries: [] }))).toBe(
      next,
    );
    const duplicateSeq = makeMessage({ messageId: 'm2-dup', seq: 2, body: '重复序号' });
    expect(
      applyMeshEvent(next, eventOf('message.posted', 3, { message: duplicateSeq, deliveries: [] })),
    ).toBe(next);
  });

  it('merges router.paused and router.resumed events idempotently', () => {
    const snapshot = makeSnapshot();
    const paused = applyMeshEvent(snapshot, eventOf('router.paused', 1, { reason: '用户暂停' }));
    expect(paused?.routerState).toEqual({ maxConcurrentAgents: 4, maxAutoHops: 16, paused: true });
    expect(applyMeshEvent(paused, eventOf('router.paused', 2, {}))).toBe(paused);

    const resumed = applyMeshEvent(paused, eventOf('router.resumed', 3, {}));
    expect(resumed?.routerState.paused).toBe(false);
    expect(applyMeshEvent(resumed, eventOf('router.resumed', 4, {}))).toBe(resumed);
  });

  it('merges gate events and recomputes bestCandidate across spec versions and anti-cheat', () => {
    const oldCandidate = makeCandidate('cand-old', {
      specVersion: 1,
      medianLatencyUs: 50,
    });
    const initial = makeSnapshot({ candidates: [oldCandidate] });

    const spec = makeSpec(2, { caseCount: 12 });
    const frozen = applyMeshEvent(initial, eventOf('gate.spec_frozen', 1, { specVersion: spec }));
    expect(frozen?.latestSpecVersion).toEqual(spec);
    expect(frozen?.bestCandidate).toBeUndefined();

    const green = makeCandidate('cand-green', {
      specVersion: 2,
      medianLatencyUs: 95,
      speedupVsBase: 1.4,
    });
    const verified = applyMeshEvent(
      frozen,
      eventOf('gate.verified', 2, { candidate: green }),
    );
    expect(verified?.candidates.map((candidate) => candidate.candidateId)).toEqual([
      'cand-old',
      'cand-green',
    ]);
    expect(verified?.bestCandidate?.candidateId).toBe('cand-green');

    const dirty = makeCandidate('cand-dirty', {
      specVersion: 2,
      medianLatencyUs: 20,
      antiCheatClean: false,
    });
    const unknown = makeCandidate('cand-unknown', {
      specVersion: 2,
      medianLatencyUs: 10,
      verifyOk: false,
    });
    const afterDirty = applyMeshEvent(
      verified,
      eventOf('gate.verified', 3, { candidate: dirty }),
    );
    const afterUnknown = applyMeshEvent(
      afterDirty,
      eventOf('gate.verified', 4, { candidate: unknown }),
    );
    expect(afterUnknown?.bestCandidate?.candidateId).toBe('cand-green');

    const sealed = applyMeshEvent(
      afterUnknown,
      eventOf('gate.sealed', 5, {
        candidateId: 'cand-green',
        genId: 'gen-7',
        disasmVerdict: 'ASM-OK',
      }),
    );
    expect(sealed?.candidates.find((candidate) => candidate.candidateId === 'cand-green')).toMatchObject({
      sealedGenId: 'gen-7',
      disasmVerdict: 'ASM-OK',
    });
    expect(sealed?.bestCandidate?.sealedGenId).toBe('gen-7');

    const missingSeal = applyMeshEvent(
      sealed,
      eventOf('gate.sealed', 6, { candidateId: 'cand-missing', genId: 'gen-x' }),
    );
    expect(missingSeal).toBe(sealed);

    const fasterGreen = { ...green, medianLatencyUs: 80 };
    const reVerified = applyMeshEvent(
      sealed,
      eventOf('gate.verified', 7, { candidate: fasterGreen }),
    );
    expect(
      reVerified?.candidates.filter((candidate) => candidate.candidateId === 'cand-green'),
    ).toHaveLength(1);
    expect(reVerified?.bestCandidate?.medianLatencyUs).toBe(80);
  });

  it('leaves snapshot untouched for transient router and delivery events', () => {
    const snapshot = makeSnapshot();
    const wakeup = eventOf('router.wakeup_started', 1, {
      agentId: 'coder-1',
      messageIds: ['m1'],
    });
    expect(applyMeshEvent(snapshot, wakeup)).toBe(snapshot);
    const delivered = eventOf('gate.delivered', 2, {
      candidateId: 'cand-green',
      agentId: 'verifier',
      specVersion: 2,
      deliveryDir: '/tmp/delivery',
    });
    expect(applyMeshEvent(snapshot, delivered)).toBe(snapshot);
    const progressReset = eventOf('router.progress_reset', 3, {
      reason: 'ascend_verify',
      agentId: 'coder-1',
    });
    expect(applyMeshEvent(snapshot, progressReset)).toBe(snapshot);
  });

  it('incrementally appends gate.rag_recorded experiences and dedupes duplicate event seqs', () => {
    const initial = makeSnapshot();
    const first = eventOf('gate.rag_recorded', 5, {
      collection: 'refactor_experiences',
      docId: 'doc-speedup-1',
      title: '双缓冲流水线重构',
      reason: 'profile_speedup',
      agentId: 'verifier',
      candidateId: 'cand-green',
    });
    const next = applyMeshEvent(initial, first);
    expect(next?.recentRagEvents).toEqual([
      {
        eventSeq: 5,
        collection: 'refactor_experiences',
        docId: 'doc-speedup-1',
        title: '双缓冲流水线重构',
        reason: 'profile_speedup',
        agentId: 'verifier',
        candidateId: 'cand-green',
        createdAt: CREATED_AT,
      },
    ]);
    expect(applyMeshEvent(next, first)).toBe(next);

    const second = eventOf('gate.rag_recorded', 3, {
      collection: 'anti_patterns',
      docId: 'doc-anti-1',
      title: '尾块越界反模式',
      reason: 'verify_failure',
      agentId: 'coder-1',
    });
    const merged = applyMeshEvent(next, second);
    expect(merged?.recentRagEvents?.map((entry) => entry.eventSeq)).toEqual([3, 5]);
    expect(merged?.recentRagEvents?.map((entry) => entry.docId)).toEqual([
      'doc-anti-1',
      'doc-speedup-1',
    ]);
  });
});

describe('@multiops/desktop mesh hop-fuse alert helper', () => {
  const alert = (seq: number, overrides: Partial<MeshMessage> = {}) =>
    makeMessage({
      messageId: `fuse-${seq}`,
      seq,
      fromAgentId: 'system',
      subject: '自动唤醒跳数熔断',
      body: '@user 检测到 Agent 自动唤醒达到上限（16 跳，来自 spec → coder-1）。已停止自动唤醒，请人工介入后继续。',
      requiresHumanReply: true,
      ...overrides,
    });

  it('detects an active fuse alert and clears it on later user or recovery notices', () => {
    expect(hasActiveHopFuseAlert([])).toBe(false);
    expect(
      hasActiveHopFuseAlert([
        makeMessage({
          messageId: 'agent-mimic',
          seq: 1,
          fromAgentId: 'coordinator',
          subject: '自动唤醒跳数熔断',
          body: '并非系统熔断提示',
        }),
      ]),
    ).toBe(false);

    const active = [makeMessage({ messageId: 'm0', seq: 0, fromAgentId: 'user', body: '开始' }), alert(1)];
    expect(hasActiveHopFuseAlert(active)).toBe(true);
    // Unrelated agent messages do not clear the alert.
    expect(
      hasActiveHopFuseAlert([
        ...active,
        makeMessage({ messageId: 'm2', seq: 2, fromAgentId: 'verifier', body: '仍需人工处理' }),
      ]),
    ).toBe(true);
    // A later user message clears it.
    expect(
      hasActiveHopFuseAlert([
        ...active,
        makeMessage({ messageId: 'm3', seq: 3, fromAgentId: 'user', body: '继续' }),
      ]),
    ).toBe(false);
    // A later system recovery notice clears it.
    expect(
      hasActiveHopFuseAlert([
        ...active,
        makeMessage({
          messageId: 'm4',
          seq: 4,
          fromAgentId: 'system',
          subject: '自动唤醒已恢复',
          body: '@user 已放行继续自动唤醒',
        }),
      ]),
    ).toBe(false);
    // A recovery notice before a newer fuse alert does not clear the newer alert.
    expect(
      hasActiveHopFuseAlert([
        makeMessage({
          messageId: 'm1',
          seq: 1,
          fromAgentId: 'system',
          subject: '自动唤醒已恢复',
          body: '恢复',
        }),
        alert(2),
      ]),
    ).toBe(true);
  });
});

describe('@multiops/desktop mesh message views', () => {
  const messages: MeshMessage[] = [
    makeMessage({
      messageId: 'm5',
      seq: 5,
      fromAgentId: 'verifier',
      body: '验证报告已更新',
    }),
    makeMessage({
      messageId: 'm1',
      seq: 1,
      fromAgentId: 'coordinator',
      mentions: ['spec'],
      body: '@spec 请冻结规格',
    }),
    makeMessage({
      messageId: 'm4',
      seq: 4,
      channel: 'direct',
      fromAgentId: 'coder-1',
      toAgentIds: ['user'],
      body: '请确认取舍',
    }),
    makeMessage({
      messageId: 'm3',
      seq: 3,
      fromAgentId: 'spec',
      mentions: ['coder-1'],
      body: '@coder-1 开始实现',
    }),
    makeMessage({
      messageId: 'm2',
      seq: 2,
      channel: 'direct',
      fromAgentId: 'spec',
      toAgentIds: ['coordinator'],
      body: '规格草案已提交',
    }),
  ];

  it('filters board view to board messages plus direct messages addressed to user, sorted by seq', () => {
    expect(filterMeshMessages(messages, { kind: 'board' }).map((message) => message.messageId)).toEqual([
      'm1',
      'm3',
      'm4',
      'm5',
    ]);
  });

  it('filters member view to messages sent by, directly addressed to, or mentioning that agent', () => {
    expect(
      filterMeshMessages(messages, { kind: 'member', agentId: 'spec' }).map(
        (message) => message.messageId,
      ),
    ).toEqual(['m1', 'm2', 'm3']);
    expect(
      filterMeshMessages(messages, { kind: 'member', agentId: 'coder-1' }).map(
        (message) => message.messageId,
      ),
    ).toEqual(['m3', 'm4']);
    expect(
      filterMeshMessages(messages, { kind: 'member', agentId: 'coordinator' }).map(
        (message) => message.messageId,
      ),
    ).toEqual(['m1', 'm2']);
    expect(filterMeshMessages(messages, { kind: 'member', agentId: 'verifier' }).map((m) => m.messageId)).toEqual([
      'm5',
    ]);
  });

  it('builds board and direct composer payloads and drops blank drafts', () => {
    expect(buildMeshComposerPayload('   ', { kind: 'board' })).toBeUndefined();
    expect(buildMeshComposerPayload('  @coordinator 请汇总进展  ', { kind: 'board' })).toEqual({
      channel: 'board',
      body: '@coordinator 请汇总进展',
    });
    expect(buildMeshComposerPayload('收到，继续', { kind: 'member', agentId: 'coder-1' })).toEqual({
      channel: 'direct',
      to: ['coder-1'],
      body: '收到，继续',
    });
    expect(
      buildMeshComposerPayload('选择方案 A', { kind: 'member', agentId: ' spec ' }, {
        subject: '  回答人工确认 ',
        replyToMessageId: 'q-1',
      }),
    ).toEqual({
      channel: 'direct',
      to: ['spec'],
      body: '选择方案 A',
      subject: '回答人工确认',
      replyToMessageId: 'q-1',
    });
    expect(buildMeshComposerPayload('hello', { kind: 'member', agentId: '   ' })).toEqual({
      channel: 'board',
      body: 'hello',
    });
  });

  it('builds one-click board replies that @mention the asker and thread to the question', () => {
    expect(
      buildHumanQuestionReplyPayload({ messageId: 'q-1', fromAgentId: 'verifier' }, ' 方案 A '),
    ).toEqual({
      channel: 'board',
      body: '@verifier 方案 A',
      replyToMessageId: 'q-1',
    });
    expect(
      buildHumanQuestionReplyPayload({ messageId: 'q-2', fromAgentId: 'system' }, '继续'),
    ).toEqual({
      channel: 'board',
      body: '继续',
      replyToMessageId: 'q-2',
    });
    expect(
      buildHumanQuestionReplyPayload({ messageId: 'q-3', fromAgentId: 'user' }, '   '),
    ).toBeUndefined();
  });

  it('lists unanswered requiresHumanReply messages in seq order', () => {
    const list: MeshMessage[] = [
      makeMessage({
        messageId: 'q1',
        seq: 1,
        channel: 'direct',
        fromAgentId: 'spec',
        toAgentIds: ['user'],
        requiresHumanReply: true,
      }),
      makeMessage({
        messageId: 'a1',
        seq: 2,
        fromAgentId: 'user',
        replyToMessageId: 'q1',
        body: '1',
      }),
      makeMessage({
        messageId: 'q3',
        seq: 3,
        fromAgentId: 'coder-1',
        requiresHumanReply: true,
      }),
      makeMessage({
        messageId: 'q2',
        seq: 4,
        fromAgentId: 'system',
        requiresHumanReply: true,
      }),
      makeMessage({ messageId: 'n1', seq: 5 }),
    ];
    expect(getPendingHumanQuestions(list).map((message) => message.messageId)).toEqual([
      'q3',
      'q2',
    ]);
  });
});

describe('@multiops/desktop mesh transcript grouping', () => {
  function entry(
    index: number,
    role: string,
    overrides: Partial<SessionTranscriptEntry> = {},
  ): SessionTranscriptEntry {
    return {
      index,
      dispatchId: 'mesh-turn-1',
      taskId: PROJECT_ID,
      role,
      timestamp: CREATED_AT,
      kind: 'thinking',
      content: `entry-${index}`,
      ...overrides,
    };
  }

  it('identifies mesh sessions from role prefix or router wakeup dispatch id', () => {
    expect(isMeshSession({ dispatchId: 'mesh-turn-abc', role: 'stage2_subagent' })).toBe(true);
    expect(isMeshSession({ dispatchId: 'x', role: 'mesh:coder-1' })).toBe(true);
    expect(isMeshSession({ dispatchId: 'stage2-1', role: 'stage2_subagent' })).toBe(false);
    expect(isMeshSession({ dispatchId: 'stage1-1', role: 'stage1_design' })).toBe(false);
  });

  it('resolves mesh agent id from meta.meshAgentId or the mesh:<id> role prefix', () => {
    expect(transcriptAgentId(entry(1, 'mesh:coder-1'))).toBe('coder-1');
    expect(
      transcriptAgentId(entry(2, 'mesh:coder-1', { meta: { meshAgentId: 'spec' } })),
    ).toBe('spec');
    expect(transcriptAgentId(entry(3, 'stage2_subagent'))).toBeUndefined();
    expect(transcriptAgentId(entry(4, 'mesh:'))).toBeUndefined();
  });

  it('groups live transcript chunks by agent and sorts by time, dispatch and entry index', () => {
    const grouped = groupMeshTranscriptsByAgent({
      'mesh-turn-2': [entry(2, 'mesh:coder-1', { dispatchId: 'mesh-turn-2' })],
      'mesh-turn-1': [entry(3, 'mesh:coder-1'), entry(1, 'mesh:coder-1')],
      other: [entry(1, 'stage2_subagent')],
    });
    expect(Object.keys(grouped)).toEqual(['coder-1']);
    expect(grouped['coder-1']?.map((chunk) => `${chunk.dispatchId}:${chunk.entry.index}`)).toEqual([
      'mesh-turn-1:1',
      'mesh-turn-1:3',
      'mesh-turn-2:2',
    ]);
  });
});

describe('@multiops/desktop buildTaskCreateParams pure mesh payload', () => {
  const role = { presetId: 'claude-code', model: '', reasoningEffort: '' };
  const baseInput: TaskCreatePayloadInput = {
    operatorName: 'Add',
    requirementPrompt: 'Implement Add kernel',
    workspaceDir: '/tmp/add-workspace',
    meshTemplate: 'standard-operator',
    kernelLanguage: 'ascendc',
    roleConfig: {
      coordinator: role,
      stage1_design: role,
      stage2_leader: { presetId: 'claude-code', model: 'opus-4.5', reasoningEffort: 'high' },
      stage2_subagent: { presetId: 'codex-exec', model: 'gpt-5-mini', reasoningEffort: 'high' },
      stage3_verify: { presetId: 'qoder', model: 'qwen3-coder-plus', reasoningEffort: '' },
    },
    presets: [
      { profileId: 'claude-code', protocolDriver: 'stream-json' },
      { profileId: 'codex-exec', protocolDriver: 'jsonl-cli' },
      { profileId: 'qoder', protocolDriver: 'acp' },
    ],
  };

  it('builds a pure mesh task.create payload with template, language, workspace and only the 5 mesh role bindings', () => {
    const params = buildTaskCreateParams({
      ...baseInput,
      meshTemplate: 'standard-operator',
      kernelLanguage: 'tilelang',
    });
    expect(params).not.toHaveProperty('executionMode');
    expect(params).not.toHaveProperty('stage2StrategyId');
    expect(params).not.toHaveProperty('strategyOptions');
    expect(params).not.toHaveProperty('budgetLimit');
    expect(params.operatorName).toBe('Add');
    expect(params.requirementPrompt).toBe('Implement Add kernel');
    expect(params.workspaceDir).toBe('/tmp/add-workspace');
    expect(params.meshTemplate).toBe('standard-operator');
    expect(params.kernelLanguage).toBe('tilelang');
    expect(params.roleBindings.map((binding) => binding.role)).toEqual([
      'coordinator',
      'stage1_design',
      'stage2_leader',
      'stage2_subagent',
      'stage3_verify',
    ]);
    expect(params.roleBindings.find((binding) => binding.role === 'coordinator')).toMatchObject({
      instanceId: 'coordinator-claude-code',
      presetId: 'claude-code',
      protocolDriver: 'stream-json',
    });
    expect(params.roleBindings.find((binding) => binding.role === 'coordinator')).not.toHaveProperty(
      'model',
    );
    expect(
      params.roleBindings.find((binding) => binding.role === 'stage2_subagent'),
    ).toMatchObject({
      instanceId: 'stage2_subagent-codex-exec',
      presetId: 'codex-exec',
      protocolDriver: 'jsonl-cli',
      model: 'gpt-5-mini',
      reasoningEffort: 'high',
    });
    expect(params.roleBindings.find((binding) => binding.role === 'stage3_verify')).toMatchObject({
      instanceId: 'stage3_verify-qoder',
      presetId: 'qoder',
      protocolDriver: 'acp',
      model: 'qwen3-coder-plus',
    });
    expect(params.roleBindings.find((binding) => binding.role === 'stage2_leader')).toMatchObject({
      instanceId: 'stage2_leader-claude-code',
      presetId: 'claude-code',
      protocolDriver: 'stream-json',
      model: 'opus-4.5',
      reasoningEffort: 'high',
    });
  });

  it('passes referenceMode through strategyOptions only for ForgeKernel templates', () => {
    const blackbox = buildTaskCreateParams({
      ...baseInput,
      meshTemplate: 'forgekernel-blackbox',
    });
    expect(blackbox.meshTemplate).toBe('forgekernel-blackbox');
    expect(blackbox.strategyOptions).toEqual({ referenceMode: 'blackbox' });
    expect(blackbox).not.toHaveProperty('executionMode');
    expect(blackbox).not.toHaveProperty('stage2StrategyId');

    const whitebox = buildTaskCreateParams({
      ...baseInput,
      meshTemplate: 'forgekernel-whitebox',
    });
    expect(whitebox.meshTemplate).toBe('forgekernel-whitebox');
    expect(whitebox.strategyOptions).toEqual({ referenceMode: 'source' });

    const standard = buildTaskCreateParams(baseInput);
    expect(standard).not.toHaveProperty('strategyOptions');
  });

  it('trims form fields, applies defaults and omits blank optional values', () => {
    const params = buildTaskCreateParams({
      ...baseInput,
      operatorName: '  RmsNorm  ',
      requirementPrompt: '  Implement tail handling  ',
      workspaceDir: '   ',
      meshTemplate: undefined,
      kernelLanguage: '   ',
      roleConfig: {
        coordinator: { presetId: 'claude-code', model: '   ', reasoningEffort: '  ' },
        stage1_design: { presetId: 'claude-code', model: '', reasoningEffort: '' },
        stage2_leader: { presetId: 'claude-code', model: '   ', reasoningEffort: '  ' },
        stage2_subagent: { presetId: 'codex-exec', model: ' gpt-5 ', reasoningEffort: ' high ' },
        stage3_verify: {
          presetId: 'unknown-preset',
          model: 'custom-model',
          reasoningEffort: 'max',
        },
      },
    });
    expect(params.operatorName).toBe('RmsNorm');
    expect(params.requirementPrompt).toBe('Implement tail handling');
    expect(params).not.toHaveProperty('workspaceDir');
    expect(params.meshTemplate).toBe('standard-operator');
    expect(params.kernelLanguage).toBe('ascendc');
    const coordinator = params.roleBindings.find((binding) => binding.role === 'coordinator');
    expect(coordinator).not.toHaveProperty('model');
    expect(coordinator).not.toHaveProperty('reasoningEffort');
    expect(
      params.roleBindings.find((binding) => binding.role === 'stage2_subagent'),
    ).toMatchObject({ model: 'gpt-5', reasoningEffort: 'high' });
    expect(
      params.roleBindings.find((binding) => binding.role === 'stage3_verify'),
    ).toMatchObject({
      presetId: 'unknown-preset',
      model: 'custom-model',
      reasoningEffort: 'max',
    });
    expect(
      params.roleBindings.find((binding) => binding.role === 'stage3_verify'),
    ).not.toHaveProperty('protocolDriver');
  });

  it('defaults the requirement prompt to an empty string when omitted', () => {
    const params = buildTaskCreateParams({
      ...baseInput,
      requirementPrompt: undefined,
    });
    expect(params.requirementPrompt).toBe('');
  });
});


function makeTaskSummary(
  taskId: string,
  operatorName: string,
  workspaceDir?: string,
): TaskSummary {
  return {
    taskId,
    operatorName,
    state: 'S1_SPEC_DESIGNING',
    stageRevision: 0,
    executionMode: 'mesh',
    meshTemplate: 'standard-operator',
    kernelLanguage: 'ascendc',
    isActive: false,
    budgetUsage: { evalsUsed: 0, wallClockElapsedMs: 0, branchesCreated: 0 },
    budgetLimit: { maxEvals: 4, maxWallClockMs: 60_000, maxBranchesK: 1 },
    ...(workspaceDir !== undefined ? { workspaceDir } : {}),
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
  };
}

describe('@multiops/desktop Orca project grouping', () => {
  it('groups tasks by normalized workspaceDir and falls back to the default project', () => {
    const tasks = [
      makeTaskSummary('t1', 'RmsNorm', '/work\\ProjA\\'),
      makeTaskSummary('t2', 'Softmax'),
      makeTaskSummary('t3', 'LayerNorm', '/work/ProjA'),
      makeTaskSummary('t4', 'MatMul', '/work/ProjB'),
      makeTaskSummary('t5', 'Silu', '   '),
    ];
    const groups = groupTasksByProject(tasks);
    expect(groups.map((group) => group.projectName)).toEqual(['ProjA', '默认项目', 'ProjB']);
    expect(groups.map((group) => group.tasks.map((task) => task.taskId))).toEqual([
      ['t1', 't3'],
      ['t2', 't5'],
      ['t4'],
    ]);
    expect(groups[0]?.projectKey).toBe('/work/ProjA');
    expect(groups[0]?.workspaceDir).toBe('/work\\ProjA\\');
    expect(groups[1]?.projectKey).toBe('__default__');
    expect(groups[1]?.workspaceDir).toBeUndefined();
  });

  it('keeps first-seen project order and returns an empty list for no tasks', () => {
    expect(groupTasksByProject([])).toEqual([]);
    const groups = groupTasksByProject([
      makeTaskSummary('a1', 'A', '/home/dev/alpha/'),
      makeTaskSummary('b1', 'B', '/home/dev/beta'),
      makeTaskSummary('a2', 'A2', '/home/dev/alpha'),
    ]);
    expect(groups.map((group) => group.projectKey)).toEqual([
      '/home/dev/alpha',
      '/home/dev/beta',
    ]);
    expect(groups[0]?.tasks).toHaveLength(2);
  });
});

describe('@multiops/desktop Orca agent timeline folding', () => {
  function transcriptEntry(
    index: number,
    overrides: Partial<SessionTranscriptEntry> = {},
  ): SessionTranscriptEntry {
    return {
      index,
      dispatchId: 'dispatch-1',
      taskId: PROJECT_ID,
      role: 'mesh:executor',
      timestamp: `2026-12-16T00:00:${String(index).padStart(2, '0')}.000Z`,
      kind: 'thinking',
      content: `chunk-${index}`,
      ...overrides,
    };
  }

  it('folds all same-dispatch thinking/tool/status/runtime entries into one tool group and keeps the reply', () => {
    const entries: SessionTranscriptEntry[] = [
      transcriptEntry(1, { kind: 'thinking', content: '先分析算子瓶颈' }),
      transcriptEntry(2, { kind: 'thinking', content: '，然后编译' }),
      transcriptEntry(3, {
        kind: 'tool_started',
        content: 'op_spec_get',
        meta: { toolName: 'op_spec_get', callId: 'c1' },
      }),
      transcriptEntry(4, { kind: 'tool_finished', content: 'ok', meta: { ok: true, durationMs: 120 } }),
      transcriptEntry(5, {
        kind: 'tool_started',
        content: 'ascend_verify',
        meta: { toolName: 'ascend_verify', callId: 'c2' },
      }),
      transcriptEntry(6, { kind: 'tool_finished', content: 'ok', meta: { ok: true, durationMs: 380 } }),
      transcriptEntry(7, { kind: 'runtime_request', meta: { requestKind: 'npu_lease' } }),
      transcriptEntry(8, { kind: 'status', content: 'turn 完成', meta: { eventType: 'turn.terminal', status: 'completed' } }),
      transcriptEntry(9, { kind: 'assistant_text', content: '已完成验证，' }),
      transcriptEntry(10, { kind: 'assistant_text', content: '中位延迟 42.5 μs。' }),
      transcriptEntry(11, { kind: 'assistant_text', content: '   ' }),
      transcriptEntry(12, { kind: 'usage', meta: { inputTokens: 10 } }),
    ];

    const timeline = buildOrcaAgentTimeline('executor', [], entries);
    expect(timeline).toHaveLength(2);
    const [group, reply] = timeline;
    expect(group?.kind).toBe('tool_group');
    if (!group || group.kind !== 'tool_group') throw new Error('expected tool group');
    expect(group.dispatchId).toBe('dispatch-1');
    expect(group.status).toBe('done');
    expect(group.toolCount).toBe(2);
    expect(group.toolNames).toEqual(['op_spec_get', 'ascend_verify']);
    expect(group.durationMs).toBe(500);
    expect(group.steps.map((step) => step.kind)).toEqual([
      'thinking',
      'tool_started',
      'tool_finished',
      'tool_started',
      'tool_finished',
      'runtime_request',
      'status',
    ]);
    expect(group.steps[0]?.content).toBe('先分析算子瓶颈，然后编译');
    expect(group.steps.some((step) => step.label === '调用 op_spec_get')).toBe(true);
    expect(group.steps.some((step) => step.label === '运行时请求 · npu_lease')).toBe(true);
    expect(group.steps.some((step) => step.label === 'turn 完成')).toBe(true);
    expect(reply?.kind).toBe('assistant_reply');
    if (!reply || reply.kind !== 'assistant_reply') throw new Error('expected reply');
    expect(reply.content).toBe('已完成验证，中位延迟 42.5 μs。');
  });

  it('marks in-flight tool groups as running and failed tools as error', () => {
    const running = buildOrcaAgentTimeline('executor', [], [
      transcriptEntry(1, {
        kind: 'tool_started',
        dispatchId: 'dispatch-run',
        meta: { toolName: 'ascend_verify' },
      }),
    ]);
    expect(running).toHaveLength(1);
    expect(running[0]).toMatchObject({
      kind: 'tool_group',
      status: 'running',
      toolCount: 1,
      toolNames: ['ascend_verify'],
    });

    const failed = buildOrcaAgentTimeline('executor', [], [
      transcriptEntry(1, {
        kind: 'tool_started',
        dispatchId: 'dispatch-err',
        meta: { toolName: 'ascend_build' },
      }),
      transcriptEntry(2, {
        kind: 'tool_finished',
        dispatchId: 'dispatch-err',
        meta: { ok: false, durationMs: 90 },
        content: 'compile error',
      }),
      transcriptEntry(3, {
        kind: 'status',
        dispatchId: 'dispatch-err',
        content: 'failed',
        meta: { eventType: 'turn.terminal', status: 'failed' },
      }),
    ]);
    expect(failed[0]).toMatchObject({ kind: 'tool_group', status: 'error' });
  });

  it('filters messages by agent visibility and surfaces user board posts on the coordinator tab', () => {
    const messages: MeshMessage[] = [
      makeMessage({
        messageId: 'u1',
        seq: 1,
        channel: 'board',
        fromAgentId: 'user',
        body: '请优先优化 Softmax',
        createdAt: '2026-12-16T00:00:01.000Z',
      }),
      makeMessage({
        messageId: 'd1',
        seq: 2,
        channel: 'direct',
        fromAgentId: 'user',
        toAgentIds: ['executor'],
        body: '直接指令',
        createdAt: '2026-12-16T00:00:02.000Z',
      }),
      makeMessage({
        messageId: 'm1',
        seq: 3,
        fromAgentId: 'spec',
        mentions: ['executor'],
        body: '@executor 规格已冻结',
        createdAt: '2026-12-16T00:00:03.000Z',
      }),
      makeMessage({
        messageId: 'x1',
        seq: 4,
        fromAgentId: 'leader',
        toAgentIds: ['verifier'],
        body: '仅发给 verifier',
        createdAt: '2026-12-16T00:00:04.000Z',
      }),
    ];

    const coordinatorKeys = buildOrcaAgentTimeline('coordinator', messages, [])
      .filter((item) => item.kind === 'message')
      .map((item) => item.key);
    expect(coordinatorKeys).toEqual(['msg:u1']);

    const executorKeys = buildOrcaAgentTimeline('executor', messages, [])
      .filter((item) => item.kind === 'message')
      .map((item) => item.key);
    expect(executorKeys).toEqual(['msg:d1', 'msg:m1']);

    const verifierKeys = buildOrcaAgentTimeline('verifier', messages, [])
      .filter((item) => item.kind === 'message')
      .map((item) => item.key);
    expect(verifierKeys).toEqual(['msg:x1']);
  });

  it('drops a streamed assistant reply already sent as a message in the same turn', () => {
    const messages: MeshMessage[] = [
      makeMessage({
        messageId: 'reply-msg',
        seq: 1,
        fromAgentId: 'executor',
        body: '已完成验证，中位延迟 42.5 μs。',
        createdAt: '2026-12-16T00:00:10.000Z',
      }),
    ];
    const entries: SessionTranscriptEntry[] = [
      transcriptEntry(1, { kind: 'thinking', content: '整理结论' }),
      transcriptEntry(2, { kind: 'assistant_text', content: '已完成验证，' }),
      transcriptEntry(3, { kind: 'assistant_text', content: '中位延迟 42.5 μs。' }),
    ];
    const timeline = buildOrcaAgentTimeline('executor', messages, entries);
    expect(timeline.map((item) => item.kind)).toEqual(['tool_group', 'message']);
  });

  function itemByKey(timeline: OrcaTimelineItem[], key: string): OrcaTimelineItem {
    const found = timeline.find((item) => item.key === key);
    if (!found) throw new Error(`missing timeline item ${key}`);
    return found;
  }

  it('strips MCP namespace prefixes from compact tool names and tool group labels', () => {
    expect(formatCompactToolName('mcp__multiops_toolset_6f3a1c2b__team_send')).toBe('team_send');
    expect(formatCompactToolName('mcp__other__ascend_profile')).toBe('ascend_profile');
    expect(formatCompactToolName('mcp__any_server__op_deliver')).toBe('op_deliver');
    expect(formatCompactToolName('op_spec_get')).toBe('op_spec_get');
    expect(formatCompactToolName('ascend_verify')).toBe('ascend_verify');

    const timeline = buildOrcaAgentTimeline('executor', [], [
      transcriptEntry(1, {
        kind: 'tool_started',
        meta: { toolName: 'mcp__multiops_toolset_6f3a1c2b__team_send', callId: 'c1' },
      }),
      transcriptEntry(2, { kind: 'tool_finished', meta: { ok: true, durationMs: 20 } }),
      transcriptEntry(3, {
        kind: 'tool_started',
        meta: { toolName: 'mcp__other__ascend_profile', callId: 'c2' },
      }),
    ]);
    const group = timeline.find((item) => item.kind === 'tool_group');
    if (!group || group.kind !== 'tool_group') throw new Error('expected tool group');
    expect(group.toolNames).toEqual(['team_send', 'ascend_profile']);
    expect(group.steps[0]?.label).toBe('调用 team_send');
    expect(group.steps[2]?.label).toBe('调用 ascend_profile');
  });

  it('collapses agent comms, system notices and intermediate replies, expanding only the final report', () => {
    const messages: MeshMessage[] = [
      makeMessage({
        messageId: 'u1',
        seq: 1,
        channel: 'board',
        fromAgentId: 'user',
        body: '请优化 Softmax',
        createdAt: '2026-12-16T00:00:01.000Z',
      }),
      makeMessage({
        messageId: 'sys1',
        seq: 2,
        channel: 'direct',
        fromAgentId: 'system',
        toAgentIds: ['coordinator'],
        subject: '自动唤醒已恢复',
        body: '已恢复自动唤醒，继续协作',
        createdAt: '2026-12-16T00:00:02.000Z',
      }),
      makeMessage({
        messageId: 'c1',
        seq: 3,
        fromAgentId: 'coordinator',
        toAgentIds: ['executor'],
        mentions: ['executor'],
        body: '@executor 请先跑通基线',
        createdAt: '2026-12-16T00:00:03.000Z',
      }),
      makeMessage({
        messageId: 'c2',
        seq: 4,
        channel: 'board',
        fromAgentId: 'coordinator',
        toAgentIds: ['user'],
        mentions: ['user'],
        subject: '阶段汇报',
        body: '@user 当前已完成验证',
        createdAt: '2026-12-16T00:00:04.000Z',
      }),
      makeMessage({
        messageId: 'c3',
        seq: 5,
        channel: 'board',
        fromAgentId: 'coordinator',
        toAgentIds: ['user'],
        mentions: ['user'],
        subject: '权威交付完成',
        body: '@user 最终交付已完成，中位延迟 42.5 μs',
        createdAt: '2026-12-16T00:00:05.000Z',
      }),
    ];
    const entries: SessionTranscriptEntry[] = [
      transcriptEntry(1, {
        dispatchId: 'dispatch-1',
        role: 'mesh:coordinator',
        kind: 'assistant_text',
        content: '第一阶段中间回复',
      }),
      transcriptEntry(2, {
        dispatchId: 'dispatch-2',
        role: 'mesh:coordinator',
        kind: 'assistant_text',
        content: '第二阶段中间回复',
      }),
    ];
    const timeline = buildOrcaAgentTimeline('coordinator', messages, entries);

    expect(itemByKey(timeline, 'msg:u1')).toMatchObject({
      kind: 'message',
      foldKind: 'user_input',
      collapsedByDefault: false,
      summaryPreview: '请优化 Softmax',
    });
    expect(itemByKey(timeline, 'msg:sys1')).toMatchObject({
      kind: 'message',
      foldKind: 'system_notice',
      collapsedByDefault: true,
    });
    expect(itemByKey(timeline, 'msg:c1')).toMatchObject({
      kind: 'message',
      foldKind: 'agent_comm',
      collapsedByDefault: true,
    });
    expect(itemByKey(timeline, 'msg:c2')).toMatchObject({
      kind: 'message',
      foldKind: 'agent_comm',
      collapsedByDefault: true,
    });
    expect(itemByKey(timeline, 'msg:c3')).toMatchObject({
      kind: 'message',
      foldKind: 'final_report',
      collapsedByDefault: false,
    });
    expect(itemByKey(timeline, 'reply:dispatch-1')).toMatchObject({
      kind: 'assistant_reply',
      foldKind: 'intermediate_reply',
      collapsedByDefault: true,
    });
    expect(itemByKey(timeline, 'reply:dispatch-2')).toMatchObject({
      kind: 'assistant_reply',
      foldKind: 'intermediate_reply',
      collapsedByDefault: true,
    });

    const expandedNonUser = timeline.filter(
      (item) =>
        item.kind !== 'tool_group' &&
        !(item.kind === 'message' && item.isUser) &&
        !item.collapsedByDefault,
    );
    expect(expandedNonUser.map((item) => item.key)).toEqual(['msg:c3']);
  });

  it('expands only the last assistant reply when the timeline has no user-facing final report', () => {
    const messages: MeshMessage[] = [
      makeMessage({
        messageId: 'u1',
        seq: 1,
        channel: 'direct',
        fromAgentId: 'user',
        toAgentIds: ['executor'],
        body: '请继续优化',
        createdAt: '2026-12-16T00:00:01.000Z',
      }),
      makeMessage({
        messageId: 's1',
        seq: 2,
        fromAgentId: 'spec',
        toAgentIds: ['executor'],
        mentions: ['executor'],
        body: '@executor 规格已冻结',
        createdAt: '2026-12-16T00:00:02.000Z',
      }),
      makeMessage({
        messageId: 'e1',
        seq: 3,
        fromAgentId: 'executor',
        toAgentIds: ['leader'],
        mentions: ['leader'],
        body: '@leader 已完成 r1 验证',
        createdAt: '2026-12-16T00:00:03.000Z',
      }),
    ];
    const entries: SessionTranscriptEntry[] = [
      transcriptEntry(10, {
        dispatchId: 'dispatch-a',
        role: 'mesh:executor',
        kind: 'assistant_text',
        content: '中间回复 A',
      }),
      transcriptEntry(11, {
        dispatchId: 'dispatch-b',
        role: 'mesh:executor',
        kind: 'assistant_text',
        content: '最终回复 B',
      }),
    ];
    const timeline = buildOrcaAgentTimeline('executor', messages, entries);

    expect(itemByKey(timeline, 'msg:u1')).toMatchObject({
      foldKind: 'user_input',
      collapsedByDefault: false,
    });
    expect(itemByKey(timeline, 'msg:s1')).toMatchObject({
      foldKind: 'agent_comm',
      collapsedByDefault: true,
    });
    expect(itemByKey(timeline, 'msg:e1')).toMatchObject({
      foldKind: 'agent_comm',
      collapsedByDefault: true,
    });
    expect(itemByKey(timeline, 'reply:dispatch-a')).toMatchObject({
      foldKind: 'intermediate_reply',
      collapsedByDefault: true,
    });
    expect(itemByKey(timeline, 'reply:dispatch-b')).toMatchObject({
      foldKind: 'final_report',
      collapsedByDefault: false,
    });
  });

  it('folds long user inputs by character count or line count and keeps short ones visible', () => {
    const exactChars = 'a'.repeat(LONG_USER_INPUT_CHARS);
    const overChars = 'a'.repeat(LONG_USER_INPUT_CHARS + 1);
    const exactLines = Array.from({ length: LONG_USER_INPUT_LINES }, (_, i) => `line-${i + 1}`).join('\n');
    const overLines = Array.from(
      { length: LONG_USER_INPUT_LINES + 1 },
      (_, i) => `line-${i + 1}`,
    ).join('\n');
    const messages: MeshMessage[] = [
      makeMessage({
        messageId: 'short',
        seq: 1,
        channel: 'board',
        fromAgentId: 'user',
        body: '简短提问',
        createdAt: '2026-12-16T00:00:01.000Z',
      }),
      makeMessage({
        messageId: 'chars-ok',
        seq: 2,
        channel: 'board',
        fromAgentId: 'user',
        body: exactChars,
        createdAt: '2026-12-16T00:00:02.000Z',
      }),
      makeMessage({
        messageId: 'chars-long',
        seq: 3,
        channel: 'board',
        fromAgentId: 'user',
        body: overChars,
        createdAt: '2026-12-16T00:00:03.000Z',
      }),
      makeMessage({
        messageId: 'lines-ok',
        seq: 4,
        channel: 'board',
        fromAgentId: 'user',
        body: exactLines,
        createdAt: '2026-12-16T00:00:04.000Z',
      }),
      makeMessage({
        messageId: 'lines-long',
        seq: 5,
        channel: 'board',
        fromAgentId: 'user',
        body: overLines,
        createdAt: '2026-12-16T00:00:05.000Z',
      }),
    ];
    const timeline = buildOrcaAgentTimeline('coordinator', messages, []);

    expect(itemByKey(timeline, 'msg:short')).toMatchObject({
      foldKind: 'user_input',
      collapsedByDefault: false,
    });
    expect(itemByKey(timeline, 'msg:chars-ok')).toMatchObject({ collapsedByDefault: false });
    expect(itemByKey(timeline, 'msg:lines-ok')).toMatchObject({ collapsedByDefault: false });

    const charsLong = itemByKey(timeline, 'msg:chars-long');
    expect(charsLong).toMatchObject({ foldKind: 'user_input', collapsedByDefault: true });
    if (charsLong.kind === 'message') {
      expect(charsLong.summaryPreview.length).toBeLessThanOrEqual(72);
      expect(charsLong.summaryPreview.endsWith('…')).toBe(true);
    }

    const linesLong = itemByKey(timeline, 'msg:lines-long');
    expect(linesLong).toMatchObject({ foldKind: 'user_input', collapsedByDefault: true });
    if (linesLong.kind === 'message') {
      expect(linesLong.summaryPreview).not.toContain('\n');
      expect(linesLong.summaryPreview.startsWith('line-1 line-2')).toBe(true);
    }
  });

  it('strips markdown markers from timeline summary previews', () => {
    const body = [
      '## 最终汇报',
      '',
      '**交付已完成并核验**，核心指标见 `bench.ts`：',
      '- 延迟：42.5 μs',
      '- 加速比：2.1x',
    ].join('\n');
    const messages: MeshMessage[] = [
      makeMessage({
        messageId: 'md-final',
        seq: 1,
        channel: 'board',
        fromAgentId: 'coordinator',
        toAgentIds: ['user'],
        mentions: ['user'],
        subject: '权威交付完成',
        body,
        createdAt: '2026-12-16T00:00:01.000Z',
      }),
    ];
    const timeline = buildOrcaAgentTimeline('coordinator', messages, []);
    const item = itemByKey(timeline, 'msg:md-final');
    expect(item).toMatchObject({ foldKind: 'final_report', collapsedByDefault: false });
    if (item.kind === 'message') {
      expect(item.summaryPreview).toBe(
        '最终汇报 交付已完成并核验，核心指标见 bench.ts： 延迟：42.5 μs 加速比：2.1x',
      );
      for (const token of ['**', '`', '#', '|', '\n']) {
        expect(item.summaryPreview).not.toContain(token);
      }
    }
  });

  it('does not treat a closing mutual ack that incidentally mentions @user as the final report', () => {
    const messages: MeshMessage[] = [
      makeMessage({
        messageId: 'ack',
        seq: 1,
        fromAgentId: 'executor',
        toAgentIds: ['leader'],
        mentions: ['leader', 'user'],
        body: '@leader 收到，最终结果稍后发给 @user',
        createdAt: '2026-12-16T00:00:10.000Z',
      }),
    ];
    const entries: SessionTranscriptEntry[] = [
      transcriptEntry(20, {
        dispatchId: 'dispatch-final',
        role: 'mesh:executor',
        kind: 'assistant_text',
        content: '本轮最终回复',
        timestamp: '2026-12-16T00:00:20.000Z',
      }),
    ];
    const timeline = buildOrcaAgentTimeline('executor', messages, entries);

    expect(itemByKey(timeline, 'msg:ack')).toMatchObject({
      foldKind: 'agent_comm',
      collapsedByDefault: true,
    });
    expect(itemByKey(timeline, 'reply:dispatch-final')).toMatchObject({
      foldKind: 'final_report',
      collapsedByDefault: false,
    });
  });

  it('treats a final-summary subject as the default expanded final report', () => {
    const messages: MeshMessage[] = [
      makeMessage({
        messageId: 'summary',
        seq: 1,
        fromAgentId: 'coordinator',
        toAgentIds: ['leader'],
        mentions: ['leader'],
        subject: '任务总结',
        body: '本轮优化已收敛，最优延迟 42.5 μs',
        createdAt: '2026-12-16T00:00:10.000Z',
      }),
    ];
    const timeline = buildOrcaAgentTimeline('coordinator', messages, []);

    expect(itemByKey(timeline, 'msg:summary')).toMatchObject({
      foldKind: 'final_report',
      collapsedByDefault: false,
    });
  });
});

describe('@multiops/desktop operator progress computation', () => {
  it('returns five stages with the first unfinished stage active', () => {
    const empty = computeOperatorProgress();
    expect(empty.map((step) => step.label)).toEqual([
      '规格冻结',
      'Roofline',
      '实现编译',
      '验证剖析',
      '最终交付',
    ]);
    expect(empty.map((step) => step.status)).toEqual([
      'active',
      'pending',
      'pending',
      'pending',
      'pending',
    ]);

    const snapshot = makeSnapshot({
      messages: [makeMessage({ messageId: 'm1', seq: 1, body: 'Roofline 估算 MBU 72%' })],
    });
    expect(computeOperatorProgress(snapshot).map((step) => step.status)).toEqual([
      'active',
      'done',
      'pending',
      'pending',
      'pending',
    ]);
  });

  it('completes stages from candidates and delivery markers', () => {
    const partial = makeSnapshot({
      latestSpecVersion: makeSpec(1),
      candidates: [makeCandidate('c1', { verifyOk: false, medianLatencyUs: undefined })],
    });
    expect(computeOperatorProgress(partial).map((step) => step.status)).toEqual([
      'done',
      'done',
      'done',
      'active',
      'pending',
    ]);

    const delivered = makeSnapshot({
      latestSpecVersion: makeSpec(1),
      candidates: [
        makeCandidate('c2', { verifyOk: true, medianLatencyUs: 42.5, statusTag: 'delivered' }),
      ],
    });
    expect(computeOperatorProgress(delivered).map((step) => step.status)).toEqual([
      'done',
      'done',
      'done',
      'done',
      'done',
    ]);

    const deliveredByMessage = makeSnapshot({
      latestSpecVersion: makeSpec(1),
      candidates: [makeCandidate('c3', { verifyOk: true, medianLatencyUs: 50 })],
      messages: [makeMessage({ messageId: 'm2', seq: 2, body: '权威交付完成' })],
    });
    expect(computeOperatorProgress(deliveredByMessage).at(-1)?.status).toBe('done');
  });
});
