import { describe, expect, it } from 'vitest';
import {
  applyMeshEvent,
  buildHumanQuestionReplyPayload,
  buildMeshComposerPayload,
  filterMeshMessages,
  formatMemberState,
  getPendingHumanQuestions,
  groupMeshTranscriptsByAgent,
  hasActiveHopFuseAlert,
  isMeshSession,
  transcriptAgentId,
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

describe('@multiops/desktop buildTaskCreateParams mesh/workflow modes', () => {
  const role = { presetId: 'claude-code', model: '', reasoningEffort: '' };
  const baseInput: TaskCreatePayloadInput = {
    operatorName: 'Add',
    requirementPrompt: 'Implement Add kernel',
    workspaceDir: '/tmp/add-workspace',
    stage2StrategyId: 'leader-subagent-dual-loop',
    roleConfig: {
      coordinator: role,
      stage1_design: role,
      stage2_leader: { presetId: 'codex-exec', model: '', reasoningEffort: '' },
      stage2_subagent: { presetId: 'claude-code', model: 'sonnet', reasoningEffort: 'high' },
      stage3_verify: role,
    },
    presets: [
      { profileId: 'claude-code', protocolDriver: 'stream-json' },
      { profileId: 'codex-exec', protocolDriver: 'jsonl-cli' },
    ],
    enableOuterLoop: true,
    enableRag: true,
    enableStageSkills: false,
    stagnationWindowW: 2,
    parallelBranches: 3,
    enableMultiFidelity: true,
    enableFailureTriage: true,
    enableCrossBranchCrossover: true,
    supportsParallelBranches: true,
    supportsMultiFidelity: true,
    referenceMode: 'source',
    generationStartMode: 'clean-slate',
    maxGenerations: 3,
    enableM0HardFreeze: false,
    enableM0AuditOnGreen: false,
    enableCompanionPackageExemption: false,
    maxBranchesK: 4,
    deliveryKind: 'budget_optimal',
    targetSpeedup: 0,
    targetLatencyUs: '',
  };

  it('builds mesh payloads with executionMode, template, language and only the 4 mesh role bindings', () => {
    const params = buildTaskCreateParams({
      ...baseInput,
      executionMode: 'mesh',
      meshTemplate: 'standard-operator',
      kernelLanguage: 'tilelang',
      stage2StrategyId: 'forge-ascend-loop',
      referenceMode: 'blackbox',
    });
    expect(params.executionMode).toBe('mesh');
    expect(params.meshTemplate).toBe('standard-operator');
    expect(params.kernelLanguage).toBe('tilelang');
    expect(params.stage2StrategyId).toBe('leader-subagent-dual-loop');
    expect(params.roleBindings.map((binding) => binding.role)).toEqual([
      'coordinator',
      'stage1_design',
      'stage2_subagent',
      'stage3_verify',
    ]);
    expect(
      params.roleBindings.find((binding) => binding.role === 'stage2_subagent'),
    ).toMatchObject({
      presetId: 'claude-code',
      protocolDriver: 'stream-json',
      model: 'sonnet',
      reasoningEffort: 'high',
    });
    expect(params.roleBindings.find((binding) => binding.role === 'stage2_leader')).toBeUndefined();
    const strategyOptions = params.strategyOptions as Record<string, unknown>;
    expect(strategyOptions.maxBranchesK).toBe(4);
    expect(strategyOptions).not.toHaveProperty('referenceMode');
    expect(strategyOptions).not.toHaveProperty('maxGenerations');
  });

  it('maps forgekernel-blackbox mesh to forge-ascend-loop with reference mode and clamped generations', () => {
    const params = buildTaskCreateParams({
      ...baseInput,
      executionMode: 'mesh',
      meshTemplate: 'forgekernel-blackbox',
      kernelLanguage: 'ascendc',
      referenceMode: 'blackbox',
      maxGenerations: 99,
      enableM0HardFreeze: true,
    });
    expect(params.executionMode).toBe('mesh');
    expect(params.meshTemplate).toBe('forgekernel-blackbox');
    expect(params.stage2StrategyId).toBe('forge-ascend-loop');
    expect(params.strategyOptions).toMatchObject({
      referenceMode: 'blackbox',
      generationStartMode: 'clean-slate',
      maxGenerations: 6,
      enableM0HardFreeze: true,
      enableM0AuditOnGreen: false,
      enableCompanionPackageExemption: false,
      maxBranchesK: 4,
    });
    expect(params.enableM0AuditOnGreen).toBe(false);
    expect(params.enableCompanionPackageExemption).toBe(false);
  });

  it('maps forgekernel-whitebox mesh to forge-ascend-loop with source reference mode', () => {
    const params = buildTaskCreateParams({
      ...baseInput,
      executionMode: 'mesh',
      meshTemplate: 'forgekernel-whitebox',
      kernelLanguage: 'ascendc',
      referenceMode: 'blackbox',
      maxGenerations: 99,
      enableM0HardFreeze: true,
      enableM0AuditOnGreen: true,
      enableCompanionPackageExemption: true,
    });
    expect(params.executionMode).toBe('mesh');
    expect(params.meshTemplate).toBe('forgekernel-whitebox');
    expect(params.stage2StrategyId).toBe('forge-ascend-loop');
    expect(params.strategyOptions).toMatchObject({
      referenceMode: 'source',
      generationStartMode: 'clean-slate',
      maxGenerations: 6,
      enableM0HardFreeze: true,
      enableM0AuditOnGreen: true,
      enableCompanionPackageExemption: true,
      maxBranchesK: 4,
    });
    expect(params.enableM0AuditOnGreen).toBe(true);
    expect(params.enableCompanionPackageExemption).toBe(true);
  });

  it('keeps forgekernel-blackbox mesh reference mode pinned to blackbox', () => {
    const params = buildTaskCreateParams({
      ...baseInput,
      executionMode: 'mesh',
      meshTemplate: 'forgekernel-blackbox',
      referenceMode: 'source',
    });
    expect(params.stage2StrategyId).toBe('forge-ascend-loop');
    expect(params.strategyOptions).toMatchObject({ referenceMode: 'blackbox' });
  });

  it('keeps legacy workflow payloads backward compatible', () => {
    const params = buildTaskCreateParams(baseInput);
    expect(params.executionMode).toBe('workflow');
    expect(params.meshTemplate).toBe('standard-operator');
    expect(params.kernelLanguage).toBe('ascendc');
    expect(params.stage2StrategyId).toBe('leader-subagent-dual-loop');
    expect(params.roleBindings.map((binding) => binding.role)).toEqual([
      'coordinator',
      'stage1_design',
      'stage2_leader',
      'stage2_subagent',
      'stage3_verify',
    ]);
    expect(params.strategyOptions as Record<string, unknown>).not.toHaveProperty('referenceMode');

    const forge = buildTaskCreateParams({
      ...baseInput,
      stage2StrategyId: 'forge-ascend-loop',
      referenceMode: 'source',
      maxGenerations: 2,
    });
    expect(forge.executionMode).toBe('workflow');
    expect(forge.stage2StrategyId).toBe('forge-ascend-loop');
    expect(forge.strategyOptions).toMatchObject({
      referenceMode: 'source',
      generationStartMode: 'clean-slate',
      maxGenerations: 2,
    });
  });
});
