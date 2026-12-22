import { describe, expect, it } from 'vitest';
import {
  MultiOpsRpcClient,
  extractStage2PublicSnapshot,
  type Stage2PublicSnapshot,
  type TaskStage2StateResult,
} from '../src/renderer/lib/rpc-client.js';
import { OPERATOR_TEMPLATES, parseInitialInputsText } from '../src/renderer/lib/task-inputs.js';

function makeStateResult(overrides: Record<string, unknown> = {}): TaskStage2StateResult {
  return {
    taskId: 'task-tier2',
    trajectoryEvents: [],
    ...overrides,
  } as TaskStage2StateResult;
}

const FULL_SNAPSHOT: Stage2PublicSnapshot = {
  strategyId: 'leader-subagent-dual-loop',
  activeBranchId: 'arch-1',
  branches: [
    {
      branchId: 'arch-0',
      status: 'open',
      priorityScore: 0.81,
      bestLatencyUs: 120.5,
      bestCandidateRef: 'cand-0',
      stagnationCount: 0,
    },
    { branchId: 'arch-1', status: 'stagnated', priorityScore: 0.42, stagnationCount: 2 },
    { branchId: 'arch-2', status: 'pruned', priorityScore: 0.1 },
  ],
  rungStats: {
    rung0Attempted: 10,
    rung0Passed: 8,
    rung1Passed: 5,
    rung2Passed: 4,
    rung3Passed: 3,
    earlyPrunedCount: 2,
  },
  dagNodes: [
    {
      id: 'M0',
      title: 'M0: scaffold architecture',
      status: 'kept',
      milestoneType: 'architecture',
      dependsOn: [],
      outcome: 'kept',
    },
    {
      id: 'M1',
      title: 'M1: enable double buffering',
      status: 'dead_end',
      milestoneType: 'pipeline',
      dependsOn: ['M0'],
      outcome: 'dead_end',
    },
  ],
  deadEnds: [
    { direction: 'use TQue depth 4 for input', reason: 'UB overflow on 4099 tail block', round: 2 },
  ],
  triageHistory: [
    {
      round: 2,
      branchId: 'arch-1',
      failureClass: 'compile_error',
      action: 'debug_resume',
      summary: 'fixed missing kernel_operator include',
    },
    {
      round: 3,
      branchId: 'arch-0',
      failureClass: 'near_miss_accuracy',
      action: 'debug_resume',
      summary: 'tightened FP32 accumulation tail mask',
    },
  ],
};

describe('@multiops/desktop task-inputs parseInitialInputsText', () => {
  it('parses comma-separated mixed-precision overrides per input', () => {
    const specs = parseInitialInputsText('x: [128, 4096] float16, w: [4096] float32', 'FP64');

    expect(specs).toHaveLength(2);
    expect(specs![0]).toMatchObject({
      name: 'x',
      dtype: 'FP16',
      format: 'ND',
      targetShapes: [[128, 4096]],
    });
    expect(specs![1]).toMatchObject({
      name: 'w',
      dtype: 'FP32',
      format: 'ND',
      targetShapes: [[4096]],
    });
  });

  it('parses multi-input BF16 FlashAttention syntax', () => {
    const specs = parseInitialInputsText(
      'Q: [2, 8, 128, 64] bfloat16, K: [2, 8, 128, 64] bfloat16, V: [2, 8, 128, 64] bfloat16',
      'FP16',
    );

    expect(specs).toHaveLength(3);
    expect(specs!.map((s) => s.name)).toEqual(['Q', 'K', 'V']);
    expect(specs!.map((s) => s.dtype)).toEqual(['BF16', 'BF16', 'BF16']);
    expect(specs!.map((s) => s.targetShapes)).toEqual([
      [[2, 8, 128, 64]],
      [[2, 8, 128, 64]],
      [[2, 8, 128, 64]],
    ]);
  });

  it('falls back to the global default dtype and supports semicolon-separated multi-shape entries', () => {
    const specs = parseInitialInputsText(
      'x: [128, 4096], [33, 4099]; weight: [4096], [4099]',
      'FP16',
    );

    expect(specs).toHaveLength(2);
    expect(specs![0]).toMatchObject({
      name: 'x',
      dtype: 'FP16',
      targetShapes: [
        [128, 4096],
        [33, 4099],
      ],
    });
    expect(specs![1]).toMatchObject({
      name: 'weight',
      dtype: 'FP16',
      targetShapes: [
        [4096],
        [4099],
      ],
    });
  });

  it('resolves integer and boolean dtype aliases', () => {
    const specs = parseInitialInputsText(
      'idx: [4] int32, ids: [4] int64, mask: [4] bool',
      'FP16',
    );

    expect(specs).toHaveLength(3);
    expect(specs!.map((s) => s.dtype)).toEqual(['INT32', 'INT64', 'BOOL']);
  });

  it('rejects empty or shape-less text gracefully', () => {
    expect(parseInitialInputsText('', 'FP16')).toBeUndefined();
    expect(parseInitialInputsText('x: not-a-shape', 'FP16')).toBeUndefined();
  });

  it('parses all five OPERATOR_TEMPLATES into valid non-empty TensorSpec arrays', () => {
    expect(OPERATOR_TEMPLATES).toHaveLength(5);

    for (const template of OPERATOR_TEMPLATES) {
      const specs = parseInitialInputsText(template.shapesText, template.dtype);
      expect(specs, template.label).toBeDefined();
      expect(specs!.length, template.label).toBeGreaterThan(0);

      for (const spec of specs!) {
        expect(spec.name.length).toBeGreaterThan(0);
        expect(spec.format).toBe('ND');
        expect(spec.targetShapes.length).toBeGreaterThan(0);
        for (const dims of spec.targetShapes) {
          expect(dims.length).toBeGreaterThan(0);
          for (const dim of dims) {
            expect(Number.isInteger(dim)).toBe(true);
            expect(dim).toBeGreaterThan(0);
          }
        }
      }
    }
  });

  it('keeps the FlashAttention preset as three BF16 inputs', () => {
    const template = OPERATOR_TEMPLATES.find((t) => t.label === 'FlashAttention');
    expect(template).toBeDefined();

    const specs = parseInitialInputsText(template!.shapesText, template!.dtype);
    expect(specs).toHaveLength(3);
    expect(specs!.map((s) => s.name)).toEqual(['Q', 'K', 'V']);
    expect(specs!.every((s) => s.dtype === 'BF16')).toBe(true);
  });
});

describe('@multiops/desktop extractStage2PublicSnapshot', () => {
  it('extracts the full snapshot from top-level res.publicSnapshot', () => {
    const id = extractStage2PublicSnapshot(makeStateResult({ publicSnapshot: FULL_SNAPSHOT }));

    expect(id).toEqual(FULL_SNAPSHOT);
    expect(id!.branches).toHaveLength(3);
    expect(id!.rungStats).toEqual(FULL_SNAPSHOT.rungStats);
    expect(id!.dagNodes).toHaveLength(2);
    expect(id!.deadEnds).toHaveLength(1);
    expect(id!.triageHistory).toHaveLength(2);
  });

  it('prefers top-level publicSnapshot over nested strategyState.publicSnapshot', () => {
    const id = extractStage2PublicSnapshot(
      makeStateResult({
        publicSnapshot: { strategyId: 'top-level' },
        strategyState: { publicSnapshot: { strategyId: 'nested' } },
      }),
    );

    expect(id).toEqual({ strategyId: 'top-level' });
  });

  it('falls back to nested res.strategyState.publicSnapshot when top-level is absent', () => {
    const id = extractStage2PublicSnapshot(
      makeStateResult({ strategyState: { publicSnapshot: FULL_SNAPSHOT } }),
    );

    expect(id).toEqual(FULL_SNAPSHOT);
  });

  it('returns undefined gracefully for empty or legacy strategyState payloads', () => {
    expect(extractStage2PublicSnapshot(undefined)).toBeUndefined();
    expect(extractStage2PublicSnapshot(null)).toBeUndefined();
    expect(extractStage2PublicSnapshot(makeStateResult())).toBeUndefined();
    expect(
      extractStage2PublicSnapshot(makeStateResult({ strategyState: { phase: 'S3' } })),
    ).toBeUndefined();
    expect(
      extractStage2PublicSnapshot(
        makeStateResult({ strategyState: { publicSnapshot: {} } }),
      ),
    ).toBeUndefined();
  });

  it('drops malformed entries without throwing and keeps valid siblings', () => {
    const id = extractStage2PublicSnapshot(
      makeStateResult({
        publicSnapshot: {
          branches: [{ branchId: 'arch-0' }, { branchId: 'arch-1', status: 'open' }],
          dagNodes: [{ id: 'M0' }, { id: 'M1', title: 'valid', status: 'pending' }],
          deadEnds: [{ direction: 'no reason' }],
          triageHistory: [
            { round: 1, branchId: 'arch-0' },
            {
              round: 2,
              branchId: 'arch-1',
              failureClass: 'compile_error',
              action: 'debug_resume',
              summary: 'ok',
            },
          ],
        },
      }),
    );

    expect(id).toEqual({
      branches: [{ branchId: 'arch-1', status: 'open' }],
      dagNodes: [{ id: 'M1', title: 'valid', status: 'pending' }],
      triageHistory: [
        {
          round: 2,
          branchId: 'arch-1',
          failureClass: 'compile_error',
          action: 'debug_resume',
          summary: 'ok',
        },
      ],
    });
  });
});

describe('@multiops/desktop MultiOpsRpcClient getStage2State', () => {
  it('calls task.stage2.state over HTTP and extracts the returned snapshot', async () => {
    const calls: Array<{ url: string; body: { method?: string; params?: unknown } }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as {
          method?: string;
          params?: unknown;
        },
      });
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: makeStateResult({
            taskId: 'task-tier2',
            strategyState: { publicSnapshot: FULL_SNAPSHOT },
          }),
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      );
    }) as typeof fetch;

    const client = new MultiOpsRpcClient({
      baseUrl: 'http://127.0.0.1:4210',
      fetchImpl,
      autoReconnect: false,
    });

    const res = await client.getStage2State('task-tier2');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://127.0.0.1:4210/rpc');
    expect(calls[0]!.body.method).toBe('task.stage2.state');
    expect(calls[0]!.body.params).toEqual({ taskId: 'task-tier2' });

    const snapshot = extractStage2PublicSnapshot(res);
    expect(snapshot).toEqual(FULL_SNAPSHOT);
  });
});

describe('@multiops/desktop MultiOpsRpcClient collaboration methods', () => {
  it('sends task.collaboration.* RPCs over HTTP with the v2 method names', async () => {
    const calls: Array<{ url: string; body: { method?: string; params?: unknown } }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as {
          method?: string;
          params?: unknown;
        },
      });
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: calls.length,
          result: {
            taskId: 'task-collab',
            runId: 'run-1',
            ok: true,
          },
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      );
    }) as typeof fetch;

    const client = new MultiOpsRpcClient({
      baseUrl: 'http://127.0.0.1:4210',
      fetchImpl,
      autoReconnect: false,
    });

    await client.collaborationSnapshot({ taskId: 'task-collab', afterSeq: 3 });
    await client.collaborationList({ taskId: 'task-collab', view: 'inbox' });
    await client.collaborationSend({
      taskId: 'task-collab',
      requestId: 'req-1',
      to: { kind: 'role', role: 'stage2_leader' },
      kind: 'steering',
      subject: 'stage',
      body: 'continue',
    });
    await client.collaborationArtifact({ taskId: 'task-collab', artifactId: 'art-1' });
    await client.collaborationInteractions({ taskId: 'task-collab' });
    await client.collaborationAnswerQuestion({
      taskId: 'task-collab',
      questionMessageId: 'msg-q1',
      answer: 'use bf16',
    });
    await client.collaborationResolveGate({
      taskId: 'task-collab',
      gateId: 'gate-1',
      decision: 'resume',
    });
    await client.collaborationPostSteering({
      taskId: 'task-collab',
      instruction: 'focus on latency',
      targetRole: 'leader',
    });

    expect(calls.map((call) => call.body.method)).toEqual([
      'task.collaboration.snapshot',
      'task.collaboration.list',
      'task.collaboration.send',
      'task.collaboration.artifact',
      'task.collaboration.interactions',
      'task.collaboration.answerQuestion',
      'task.collaboration.resolveGate',
      'task.collaboration.postSteering',
    ]);
    expect(calls[0]!.url).toBe('http://127.0.0.1:4210/rpc');
    expect(calls[0]!.body.params).toEqual({ taskId: 'task-collab', afterSeq: 3 });
  });
});

describe('responsive workbench layout', () => {
  it('declares narrow 1440px and 1100px layouts without fixed horizontal overflow', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const cssPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../src/renderer/styles.css',
    );
    const css = await fs.readFile(cssPath, 'utf8');
    expect(css).toContain('@media (max-width: 1440px)');
    expect(css).toContain('@media (max-width: 1100px)');
    const narrow = css.slice(css.indexOf('@media (max-width: 1100px)'));
    expect(narrow).toContain('grid-template-columns: minmax(0, 1fr)');
    expect(narrow).toContain('.workspace-body.with-drawer > .live-drawer');
    expect(narrow).toContain('overflow-x: hidden');
    expect(narrow).toContain('flex-direction: column');
  });
});

describe('simplified create modal and detected harness picker', () => {
  it('removes preset chips/default precision and renders detected model choices', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const modalPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../src/renderer/components/CreateTaskModal.tsx',
    );
    const source = await fs.readFile(modalPath, 'utf8');
    expect(source).not.toContain('OPERATOR_TEMPLATES');
    expect(source).not.toContain('DTYPE_OPTIONS');
    expect(source).not.toContain('默认精度');
    expect(source).not.toContain('handleApplyTemplate');
    expect(source).not.toContain('chip-btn');
    expect(source).not.toContain('claude-sonnet-4-5');
    expect(source).toContain('例如：Softmax、RmsNorm 或自定义算子名称');
    expect(source).not.toContain('结构化输入张量');
    expect(source).toContain('工作目录');
    expect(source).toContain('当前未连接到后端 Daemon');
    expect(source).toContain('双循环多分支（Dual-Loop）');
    expect(source).toContain('ForgeKernel（M0 架构优先）');
    expect(source).toContain('自动优化（默认）');
    expect(source).toContain('策略配置');
    expect(source).not.toContain('预算内求最优');
    expect(source).not.toContain('策略与预算');
    expect(source).not.toContain('评测次数上限');
    expect(source).not.toContain('超时 (s)');
    expect(source).not.toContain('maxEvals');
    expect(source).not.toContain('maxWallClockSec');
    expect(source).toContain('专家与消融开关');
    expect(source).not.toContain('directory-picker');
    expect(source).not.toContain('数学规格与需求描述');
    expect(source).not.toContain('requirementPrompt');
    expect(source).toContain('onPickDirectory');
    expect(source).toContain('workspace-picker-row');
    expect(source).toContain('选择目录…');
    expect(source).toContain('等待选择…');
    expect(source).toContain('role-detected-summary');
    expect(source).toContain('harness.displayName');
    expect(source).toContain('探测本机 CLI 与模型中…');
    expect(source).toContain('!model.label.includes(model.id)');
    expect(source).toContain('重新检测');
    expect(source).toContain('跟随 CLI 默认（');
    expect(source).toContain('detected?.models');
    expect(source).not.toContain('自定义模型 ID');
    expect(source).not.toContain('__custom__');
    expect(source).not.toContain('customModelRoles');
    expect(source).toContain('role-effort-picker');
    expect(source).toContain('supportedReasoningEfforts');
    expect(source).toContain('随模型内置');
    expect(source).toContain('不支持单独设置');
    expect(source).toContain('reasoningEffort');
  });

  it('removes start/freeze/revision buttons and drives Stage 1 through chat', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const root = path.dirname(fileURLToPath(import.meta.url));
    const stage1 = await fs.readFile(
      path.resolve(root, '../src/renderer/components/Stage1SpecPanel.tsx'),
      'utf8',
    );
    expect(stage1).toContain('原始需求');
    expect(stage1).toContain('requirementPrompt');
    expect(stage1).toContain('在下方对话框直接输入算子需求');
    expect(stage1).not.toContain('生成规格草案（运行 Stage 1）');
    expect(stage1).not.toContain('onRunStage1');
    expect(stage1).not.toContain('onReviseStage1');
    expect(stage1).not.toContain('onFreezeStage1');
    expect(stage1).not.toContain('提交修订');
    expect(stage1).not.toContain('Ctrl+Enter');
    expect(stage1).not.toContain('textarea');

    const stage2 = await fs.readFile(
      path.resolve(root, '../src/renderer/components/Stage2WorkbenchPanel.tsx'),
      'utf8',
    );
    expect(stage2).not.toContain('onRunTask');
    expect(stage2).not.toContain('onInterruptTask');
    expect(stage2).not.toContain('onRecoverTask');
    expect(stage2).not.toContain('onSteerTask');
    expect(stage2).not.toContain('启动 / 继续');
    expect(stage2).not.toContain('向主控 Leader 发送任务级调整指令');
    expect(stage2).toContain('在下方对话中发送「开始」启动演进流程');

    const app = await fs.readFile(
      path.resolve(root, '../src/renderer/App.tsx'),
      'utf8',
    );
    expect(app).toContain('client.pickDirectory');
    expect(app).toContain('selectDirectoryWithBridge');
    expect(app).toContain('requirementPrompt');
    expect(app).toContain('handleStage1ChatSubmit');
    expect(app).toContain('handleStage2ChatSubmit');
    expect(app).toContain('fallbackSubmit={chatFallbackSubmit}');
    expect(app).not.toContain('handleInterruptTask');
  });
});

describe('agent communications panel wiring', () => {
  it('exposes structured mailbox cards, reply targeting and steering send controls', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const root = path.dirname(fileURLToPath(import.meta.url));
    const panel = await fs.readFile(
      path.resolve(root, '../src/renderer/components/AgentCommsPanel.tsx'),
      'utf8',
    );
    expect(panel).toContain('fromRole');
    expect(panel).toContain('toRole');
    expect(panel).toContain('简报');
    expect(panel).toContain('裁定');
    expect(panel).toContain('回复');
    expect(panel).toContain('steering');
    const client = await fs.readFile(path.resolve(root, '../src/renderer/lib/rpc-client.ts'), 'utf8');
    expect(client).toContain('EVENT_AGENT_MESSAGE');
    expect(client).toContain('listAgentComms');
    expect(client).toContain('sendAgentComms');
  });

  it('mounts the real Stage 2 collaboration Inbox with capability-gated v2 fallback', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const root = path.dirname(fileURLToPath(import.meta.url));

    const app = await fs.readFile(path.resolve(root, '../src/renderer/App.tsx'), 'utf8');
    expect(app).toContain('<AgentCommsPanel');
    expect(app).toContain('systemInfo?.collaboration');
    expect(app).toContain('handleCollaborationSnapshot');
    expect(app).toContain('handleCollaborationArtifact');
    expect(app).toContain('handleCollaborationInteractions');
    expect(app).toContain('handleCollaborationAnswerQuestion');
    expect(app).toContain('handleCollaborationResolveGate');
    expect(app).toContain('handleCollaborationPostSteering');
    expect(app).toContain('loadInteractions: handleCollaborationInteractions');
    expect(app).toContain('resolveGate: handleCollaborationResolveGate');
    expect(app).toContain('subscribeCollaborationEvents');
    expect(app).toContain('NOTIFICATION_METHODS.EVENT_AGENT_MESSAGE');

    const panel = await fs.readFile(
      path.resolve(root, '../src/renderer/components/AgentCommsPanel.tsx'),
      'utf8',
    );
    expect(panel).toContain('collaboration?.capability?.v2');
    expect(panel).toContain('loadSnapshot');
    expect(panel).toContain('readArtifact');
    expect(panel).toContain('subscribeNotifications');
    expect(panel).toContain('isCollaborationV2UnavailableError');
    expect(panel).toContain('mergeCollaborationSnapshot');
    expect(panel).toContain('applyCollaborationNotification');
    expect(panel).toContain('onList');
    expect(panel).toContain('onSend');
    expect(panel).toContain('pendingHumanGateEntries');
    expect(panel).toContain('answerableQuestionEntries');
    expect(panel).toContain('buildCollaborationResolveGateParams');
    expect(panel).toContain('buildCollaborationAnswerQuestionParams');
    expect(panel).toContain('buildCollaborationPostSteeringParams');
    expect(panel).toContain('eventAffectsCollaborationInteractions');
    expect(panel).toContain('override_instruction');
    expect(panel).toContain('resume');
    expect(panel).toContain('abort');
    expect(panel).toContain('协作 v2 · 可交互');
    expect(panel).not.toContain('只读 Inbox');

    const helper = await fs.readFile(
      path.resolve(root, '../src/renderer/lib/collaboration-inbox.ts'),
      'utf8',
    );
    expect(helper).toContain('buildCollaborationSnapshotRequest');
    expect(helper).toContain('afterSeq');
    expect(helper).toContain('deliveriesAfterSeq');
    expect(helper).toContain('eventsAfterSeq');
    expect(helper).toContain('applyCollaborationGateSnapshot');
    expect(helper).toContain('mergeCollaborationInteractions');
    expect(helper).toContain('pendingHumanGateEntries');
    expect(helper).toContain('answerableQuestionEntries');
    expect(helper).toContain('eventAffectsCollaborationInteractions');

    const client = await fs.readFile(
      path.resolve(root, '../src/renderer/lib/rpc-client.ts'),
      'utf8',
    );
    expect(client).toContain('TASK_COLLABORATION_SNAPSHOT');
    expect(client).toContain('TASK_COLLABORATION_INTERACTIONS');
    expect(client).toContain('TASK_COLLABORATION_ANSWER_QUESTION');
    expect(client).toContain('TASK_COLLABORATION_RESOLVE_GATE');
    expect(client).toContain('TASK_COLLABORATION_POST_STEERING');
    expect(client).toContain('EVENT_COLLABORATION');
    expect(client).toContain('collaborationSnapshot');
    expect(client).toContain('collaborationArtifact');
    expect(client).toContain('collaborationInteractions');
    expect(client).toContain('collaborationAnswerQuestion');
    expect(client).toContain('collaborationResolveGate');
    expect(client).toContain('collaborationPostSteering');
  });
});

describe('token usage display and budget-free task creation payload', () => {
  it('formats token counts and surfaces live token telemetry', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const { formatTokenCount } = await import('../src/renderer/lib/formatters.js');
    expect(formatTokenCount(undefined)).toBe('—');
    expect(formatTokenCount(950)).toBe('950');
    expect(formatTokenCount(1500)).toBe('1.5k');
    expect(formatTokenCount(2_340_000)).toBe('2.34M');

    const root = path.dirname(fileURLToPath(import.meta.url));
    const topbar = await fs.readFile(
      path.resolve(root, '../src/renderer/components/TopBar.tsx'),
      'utf8',
    );
    expect(topbar).toContain('formatTokenCount');
    expect(topbar).toContain('tokens');
    expect(topbar).toContain('Token 消耗');
    const coordinator = await fs.readFile(
      path.resolve(root, '../src/renderer/components/CoordinatorPanel.tsx'),
      'utf8',
    );
    expect(coordinator).toContain('Token 消耗');
    expect(coordinator).toContain('tokenUsage?.cachedTokens');
    const app = await fs.readFile(path.resolve(root, '../src/renderer/App.tsx'), 'utf8');
    expect(app).toContain("entry.kind === 'usage'");
    expect(app).toContain('totalTokens: inputTokens + outputTokens');
  });

  it('omits budgetLimit and carries maxBranchesK as a strategy option', async () => {
    const { buildTaskCreateParams } = await import(
      '../src/renderer/lib/task-create-payload.js'
    );
    const role = { presetId: 'claude-code', model: '', reasoningEffort: '' };
    const params = buildTaskCreateParams({
      operatorName: 'RmsNorm',
      requirementPrompt: 'Implement RmsNorm',
      workspaceDir: '/tmp/workspace',
      stage2StrategyId: 'leader-subagent-dual-loop',
      roleConfig: {
        coordinator: role,
        stage1_design: role,
        stage2_leader: role,
        stage2_subagent: role,
        stage3_verify: role,
      },
      presets: [{ profileId: 'claude-code', protocolDriver: 'cli' }],
      enableOuterLoop: true,
      enableRag: true,
      enableStageSkills: false,
      stagnationWindowW: 2,
      parallelBranches: 2,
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
    });
    expect(params).not.toHaveProperty('budgetLimit');
    expect((params.strategyOptions as Record<string, unknown>).maxBranchesK).toBe(4);
  });
});

describe('ForgeKernel phase 3 evidence extraction and controls', () => {
  it('extracts campaign, M0, SASS and correctness monitor snapshot fields', () => {
    const snapshot = extractStage2PublicSnapshot(
      makeStateResult({
        publicSnapshot: {
          strategyId: 'forge-ascend-loop',
          campaign: {
            campaignId: 'campaign-1',
            taskId: 'task-tier2',
            generations: [],
            budget: { maxGenerations: 3 },
            status: 'running',
          },
          m0Status: {
            frozen: true,
            version: 2,
            audited: true,
            lastAuditVerdict: 'OK',
            contractSummary: 'tile | blockDim',
          },
          refInspection: {
            tool: 'msobjdump',
            available: true,
            verdict: 'ASM-OK',
            kernelSymbols: ['kernel'],
            sections: ['.text'],
            totalInstructions: 8,
            opcodeHistogram: { MOV: 2 },
            isaCategoryCounts: {
              cube: 0,
              vector: 1,
              mte: 0,
              scalar: 5,
              sync: 0,
              memory: 2,
              other: 0,
            },
            syncFlags: { pipeBarrierAllCount: 0, setWaitFlagCount: 2 },
            sourceLeakFree: true,
          },
          monitorStatus: {
            verdict: 'Warn',
            checkedProfiles: ['base', 'repeat'],
            alarms: [],
            warnings: ['near threshold'],
            checkedAt: '2026-12-09T00:00:00.000Z',
          },
        },
      }),
    );
    expect(snapshot?.campaign?.campaignId).toBe('campaign-1');
    expect(snapshot?.m0Status).toMatchObject({
      frozen: true,
      version: 2,
      lastAuditVerdict: 'OK',
    });
    expect(snapshot?.refInspection).toMatchObject({
      verdict: 'ASM-OK',
      totalInstructions: 8,
      sourceLeakFree: true,
    });
    expect(snapshot?.monitorStatus).toMatchObject({
      verdict: 'Warn',
      checkedProfiles: ['base', 'repeat'],
    });
  });

  it('renders the ForgeKernel controls in the task creation modal source', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const root = path.dirname(fileURLToPath(import.meta.url));
    const modal = await fs.readFile(
      path.resolve(root, '../src/renderer/components/CreateTaskModal.tsx'),
      'utf8',
    );
    expect(modal).toContain('referenceMode');
    expect(modal).toContain('generationStartMode');
    expect(modal).toContain('maxGenerations');
    expect(modal).toContain('enableM0HardFreeze');
    expect(modal).toContain('空骨架从零重写');
    expect(modal).toContain('全员黑盒');
  });
});

describe('coordinator briefing compact display', () => {
  it('shows MFU/MBU with expandable component shares and keeps milestone reports compact', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const root = path.dirname(fileURLToPath(import.meta.url));
    const source = await fs.readFile(
      path.resolve(root, '../src/renderer/components/CoordinatorPanel.tsx'),
      'utf8',
    );
    expect(source).toContain('coordinator-perf-rail');
    expect(source).toContain('原始需求');
    expect(source).toContain('task.meta.requirementPrompt');
    expect(source).toContain('MFU');
    expect(source).toContain('MBU');
    expect(source).toContain('元件耗时占比');
    expect(source).toContain('AIC Cube');
    expect(source).toContain('AIV Vector');
    expect(source).toContain('formatPct(roofline.computeUtil)');
    expect(source).not.toContain('coordinator-status-table');
    expect(source).not.toContain('并行分支');
    expect(source).not.toContain('墙钟耗时');
    expect(source).not.toContain('生成汇报');
    expect(source).not.toContain('生成首份汇报');
    expect(source).toContain('briefing-line');
    expect(source).toContain('里程碑汇报');
    expect(source).toContain("briefing.kind === 'milestone_report'");
  });

  it('puts harness, model and reasoning effort beside the composer send button', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const root = path.dirname(fileURLToPath(import.meta.url));
    const source = await fs.readFile(
      path.resolve(root, '../src/renderer/components/StageAgentChat.tsx'),
      'utf8',
    );
    expect(source).toContain('composer-harness-controls');
    expect(source).toContain('composer-config-select');
    expect(source).toContain('onUpdateRoleBinding');
    expect(source).toContain('默认思考强度');
    expect(source).not.toContain('stage-chat-harness');
    expect(source).toContain('Escape');
    expect(source).toContain('onAbortSession');
    expect(source).not.toContain('Square');
    expect(source).not.toContain("'停止'");

    const app = await fs.readFile(path.resolve(root, '../src/renderer/App.tsx'), 'utf8');
    expect(app).toContain('client.updateRoleBinding');
    expect(app).toContain('detectedHarnesses={systemInfo?.detectedHarnesses');
  });

  it('keeps Esc from aborting the agent when a UI layer already consumed it', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const root = path.dirname(fileURLToPath(import.meta.url));
    const overlay = await fs.readFile(
      path.resolve(root, '../src/renderer/components/CodeWorkbenchOverlay.tsx'),
      'utf8',
    );
    expect(overlay).toContain("e.key === 'Escape'");
    expect(overlay).toContain('e.preventDefault();');
    const topbar = await fs.readFile(
      path.resolve(root, '../src/renderer/components/TopBar.tsx'),
      'utf8',
    );
    expect(topbar).toContain("e.key === 'Escape'");
    expect(topbar).toContain('e.preventDefault();');
    const chat = await fs.readFile(
      path.resolve(root, '../src/renderer/components/StageAgentChat.tsx'),
      'utf8',
    );
    expect(chat).toContain('e.defaultPrevented');
  });
});

describe('Agent Mesh Phase M3 workbench wiring', () => {
  it('routes mesh projects into MeshWorkbench, subscribes to event.mesh and exposes mesh fields in task summaries', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const root = path.dirname(fileURLToPath(import.meta.url));

    const app = await fs.readFile(path.resolve(root, '../src/renderer/App.tsx'), 'utf8');
    expect(app).toContain("import { MeshWorkbench } from './components/MeshWorkbench'");
    expect(app).toContain(
      "import { MeshSpawnModal, type MeshSpawnInput } from './components/MeshSpawnModal'",
    );
    expect(app).toContain('NOTIFICATION_METHODS.EVENT_MESH');
    expect(app).toContain('applyMeshEvent');
    expect(app).toContain('selectedTaskIsMesh');
    expect(app).toContain('(selectedTask.meta.config.executionMode ?? \'workflow\') === \'mesh\'');
    expect(app).toContain('<MeshWorkbench');
    expect(app).toContain('onRefresh={handleMeshRefresh}');
    expect(app).toContain('client.meshSnapshot');
    expect(app).toContain('client.meshPost');
    expect(app).toContain('client.meshSpawnMember');
    expect(app).toContain('client.meshStopMember');
    expect(app).toContain('client.meshPause');
    expect(app).toContain('client.meshResume');
    expect(app).toContain("event.kind.startsWith('gate.')");
    expect(app).toContain("event.kind.startsWith('member.')");
    expect(app).toContain('isMeshSession(session)');
    // Legacy workflow tabs/chat stay mounted for non-mesh projects.
    expect(app).toContain('fallbackSubmit={chatFallbackSubmit}');
    expect(app).toContain('规格契约');
    expect(app).toContain('演进对比');
    expect(app).toContain('复验交付');

    const protocol = await fs.readFile(
      path.resolve(root, '../../daemon/src/rpc-protocol.ts'),
      'utf8',
    );
    expect(protocol).toContain("executionMode: ProjectExecutionModeSchema.default('workflow')");
    expect(protocol).toContain("meshTemplate: MeshTemplateIdSchema.default('standard-operator')");
    expect(protocol).toContain("kernelLanguage: z.string().min(1).default('ascendc')");
    const server = await fs.readFile(path.resolve(root, '../../daemon/src/server.ts'), 'utf8');
    expect(server).toContain('executionMode: meta.config.executionMode');
    expect(server).toContain('meshTemplate: meta.config.meshTemplate');
    expect(server).toContain('kernelLanguage: meta.config.kernelLanguage');
  });

  it('renders the three-column mesh workbench, sidebar roster and spawn modal', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const root = path.dirname(fileURLToPath(import.meta.url));

    const app = await fs.readFile(path.resolve(root, '../src/renderer/App.tsx'), 'utf8');
    expect(app).toContain('<TaskSidebar');
    expect(app).toContain('meshSelected={selectedTaskIsMesh}');
    expect(app).toContain('meshSnapshot={selectedTaskIsMesh ? meshSnapshot : undefined}');
    expect(app).toContain('onOpenSpawnModal={() => setMeshSpawnModalOpen(true)}');
    expect(app).toContain('<MeshSpawnModal');
    expect(app).toContain('existingAgentIds={meshSnapshot?.members.map((member) => member.agentId) ?? []}');

    const sidebar = await fs.readFile(
      path.resolve(root, '../src/renderer/components/TaskSidebar.tsx'),
      'utf8',
    );
    expect(sidebar).toContain('# 公共留言板');
    expect(sidebar).toContain('getPendingHumanQuestions');
    expect(sidebar).toContain('formatMemberState');
    expect(sidebar).toContain('mesh-unread-badge');
    expect(sidebar).toContain('statusLine');
    expect(sidebar).toContain('添加成员');
    expect(sidebar).toContain('暂停全部');
    expect(sidebar).toContain('恢复全部');
    expect(sidebar).toContain("task.executionMode === 'mesh'");
    expect(sidebar).toContain('task-mode-badge mesh');
    expect(sidebar).toContain('mesh-member-state');

    const workbench = await fs.readFile(
      path.resolve(root, '../src/renderer/components/MeshWorkbench.tsx'),
      'utf8',
    );
    expect(workbench).toContain('mesh-gate-bar');
    expect(workbench).toContain('mesh-candidates');
    expect(workbench).toContain('mesh-question-banner');
    expect(workbench).toContain('buildHumanQuestionReplyPayload');
    expect(workbench).toContain('mesh-composer-reply');
    expect(workbench).toContain('公共留言板');
    expect(workbench).toContain('mesh-composer');
    expect(workbench).toContain('mesh-mention-chip');
    expect(workbench).toContain('实时执行流');
    expect(workbench).toContain('停止成员');
    expect(workbench).toContain('groupMeshTranscriptsByAgent');
    expect(workbench).toContain("const QUICK_MENTIONS = ['coordinator', 'spec', 'coder-1', 'verifier', 'all']");
    expect(workbench).toContain('@coordinator');
    expect(workbench).toContain('@all');
    expect(workbench).toContain('Esc 暂停');
    expect(workbench).toContain('event.defaultPrevented');
    expect(workbench).toContain('mesh-ref-badge');
    expect(workbench).toContain('权威门禁');
    expect(workbench).toContain("templateId === 'forgekernel-whitebox'");
    expect(workbench).toContain('ForgeKernel 明盒');
    expect(workbench).toContain('明盒基线（源码可读）');
    // Phase M4 self-iteration status, candidate lineage/fidelity and RAG experience list.
    expect(workbench).toContain('mesh-iteration-bar');
    expect(workbench).toContain('自迭代状态');
    expect(workbench).toContain('连续无进展');
    expect(workbench).toContain('recommendedActionLabel');
    expect(workbench).toContain('外层循环重构');
    expect(workbench).toContain('封存并推进交付');
    expect(workbench).toContain('iterationLayerLabel');
    expect(workbench).toContain('M0 架构');
    expect(workbench).toContain('M1 调优');
    expect(workbench).toContain('fidelityTierLabel');
    expect(workbench).toContain('parentCandidateId');
    expect(workbench).toContain('hypothesis');
    expect(workbench).toContain('bottleneckType');
    expect(workbench).toContain('dead_end');
    expect(workbench).toContain('RAG 经验沉淀');
    expect(workbench).toContain('mesh-rag-events');
    expect(workbench).toContain('recentRagEvents');
    expect(workbench).toContain('stagnation');
    const meshHelpers = await fs.readFile(
      path.resolve(root, '../src/renderer/lib/mesh-workbench.ts'),
      'utf8',
    );
    expect(meshHelpers).toContain("case 'gate.rag_recorded'");
    expect(meshHelpers).toContain('recentRagEvents');
    const daemonProtocol = await fs.readFile(
      path.resolve(root, '../../daemon/src/rpc-protocol.ts'),
      'utf8',
    );
    expect(daemonProtocol).toContain('stagnation: MeshStagnationSummarySchema.optional()');
    expect(daemonProtocol).toContain('recentRagEvents: z.array(MeshRecentRagEventSchema).optional()');
    expect(daemonProtocol).toContain('kernelLanguage: z.string().min(1).optional()');

    const spawn = await fs.readFile(
      path.resolve(root, '../src/renderer/components/MeshSpawnModal.tsx'),
      'utf8',
    );
    for (const token of [
      'agentId',
      'roleSummary',
      'brief',
      'branchId',
      'harnessPresetId',
      'reasoningEffort',
      'detectedHarnesses',
      'supportedReasoningEfforts',
      'coder-2',
      'Escape',
      'mergeRoleDefaults',
      'modal-backdrop',
    ]) {
      expect(spawn).toContain(token);
    }

    const client = await fs.readFile(
      path.resolve(root, '../src/renderer/lib/rpc-client.ts'),
      'utf8',
    );
    for (const token of [
      'MESH_SNAPSHOT',
      'MESH_ROSTER',
      'MESH_POST',
      'MESH_MEMBER_SPAWN',
      'MESH_MEMBER_STOP',
      'MESH_PAUSE',
      'MESH_RESUME',
      'EVENT_MESH',
      'meshSnapshot',
      'meshRoster',
      'meshPost',
      'meshSpawnMember',
      'meshStopMember',
      'meshPause',
      'meshResume',
    ]) {
      expect(client).toContain(token);
    }

    const css = await fs.readFile(path.resolve(root, '../src/renderer/styles.css'), 'utf8');
    for (const token of [
      '.mode-switch',
      '.sidebar-mesh',
      '.mesh-workbench',
      '.mesh-gate-bar',
      '.mesh-question-banner',
      '.mesh-composer',
      '.mesh-transcript',
      '.mesh-mention',
    ]) {
      expect(css).toContain(token);
    }
  });

  it('defaults CreateTaskModal to mesh with language/template selectors and keeps workflow options', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const root = path.dirname(fileURLToPath(import.meta.url));
    const modal = await fs.readFile(
      path.resolve(root, '../src/renderer/components/CreateTaskModal.tsx'),
      'utf8',
    );
    expect(modal).toContain("useState<'mesh' | 'workflow'>('mesh')");
    expect(modal).toContain('Agent Mesh 自由协作（默认）');
    expect(modal).toContain('旧版固定流程编排（兼容）');
    expect(modal).toContain('协作模式与内核语言');
    expect(modal).toContain('kernelLanguages');
    expect(modal).toContain('FALLBACK_KERNEL_LANGUAGES');
    expect(modal).toContain('团队模板');
    expect(modal).toContain('standard-operator');
    expect(modal).toContain('forgekernel-whitebox');
    expect(modal).toContain('forgekernel-blackbox');
    expect(modal).toContain('标准团队（自由协作 + 权威门禁）');
    expect(modal).toContain('ForgeKernel 明盒（允许读上一代源码 + 跨代基线对齐）');
    expect(modal).toContain('ForgeKernel 黑盒（禁读上一代源码 + 二进制/反汇编对齐）');
    expect(modal).toContain("meshTemplate === 'forgekernel-whitebox'");
    expect(modal).toContain('Teacher 参考模式');
    expect(modal).toContain('source · 允许参考源码');
    expect(modal).toContain('blackbox · 全员黑盒');
    expect(modal).toContain('@coordinator · 总控');
    expect(modal).toContain('@spec · 规格');
    expect(modal).toContain('@coder-1 · 算子实现');
    expect(modal).toContain('@verifier · 验收审计');
    expect(modal).toContain('4 成员默认编队与 Harness 配置');
    expect(modal).toContain('5 角色异构 Harness 与模型配置');
    expect(modal).toContain('executionMode === \'workflow\' && (');
    expect(modal).toContain('双循环多分支（Dual-Loop）');
    expect(modal).toContain('ForgeKernel（M0 架构优先）');
  });
});

describe('Agent Mesh Phase M5 flexibility wiring', () => {
  it('exposes roleProfile/workspaceMode/permissions, member config strip and hop-fuse recovery UI', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const root = path.dirname(fileURLToPath(import.meta.url));

    const spawn = await fs.readFile(
      path.resolve(root, '../src/renderer/components/MeshSpawnModal.tsx'),
      'utf8',
    );
    for (const token of [
      '角色档案与工作区隔离',
      '角色档案 (roleProfile)',
      '工作区模式 (workspaceMode)',
      'ROLE_PROFILE_OPTIONS',
      'WORKSPACE_MODE_OPTIONS',
      'PERMISSION_CHECKBOXES',
      'canInitWorkspace',
      'canBuildVerify',
      'canSealBaseline',
      'canRecordRag',
      'workspaceWrite',
      'isolationLevel',
      '黑盒隔离',
      "id: 'profiler'",
      'profiler · 性能剖析',
    ]) {
      expect(spawn).toContain(token);
    }

    const workbench = await fs.readFile(
      path.resolve(root, '../src/renderer/components/MeshWorkbench.tsx'),
      'utf8',
    );
    for (const token of [
      'hasActiveHopFuseAlert',
      'mesh-fuse-banner',
      '继续 +8 跳',
      '恢复中…',
      'handleExtendRouter',
      'handleSaveMemberConfig',
      'onExtendRouter(8)',
      'mesh-member-config-strip',
      '保存切换',
      '保存中…',
      '切换 Harness',
      '切换模型',
      '切换思考强度',
      '成员工作中，请等待当前轮次结束后再切换配置',
      "member?.state === 'working'",
      'roleProfile: {member.roleProfile',
      'workspaceMode: {member.workspaceMode',
      'branchId: {member.branchId}',
    ]) {
      expect(workbench).toContain(token);
    }

    const app = await fs.readFile(path.resolve(root, '../src/renderer/App.tsx'), 'utf8');
    for (const token of [
      'handleMeshUpdateMember',
      'handleMeshExtendRouter',
      'client.meshUpdateMember',
      'client.meshExtendRouter',
      'onUpdateMember={handleMeshUpdateMember}',
      'onExtendRouter={handleMeshExtendRouter}',
    ]) {
      expect(app).toContain(token);
    }

    const sidebar = await fs.readFile(
      path.resolve(root, '../src/renderer/components/TaskSidebar.tsx'),
      'utf8',
    );
    expect(sidebar).toContain('member.roleProfile');
    expect(sidebar).toContain('member.workspaceMode');

    const helpers = await fs.readFile(
      path.resolve(root, '../src/renderer/lib/mesh-workbench.ts'),
      'utf8',
    );
    expect(helpers).toContain('export function hasActiveHopFuseAlert');
    expect(helpers).toContain('自动唤醒已恢复');

    const client = await fs.readFile(
      path.resolve(root, '../src/renderer/lib/rpc-client.ts'),
      'utf8',
    );
    for (const token of [
      'MESH_MEMBER_UPDATE',
      'MESH_ROUTER_EXTEND',
      "'mesh.member.update'",
      "'mesh.router.extend'",
      'meshUpdateMember',
      'meshExtendRouter',
      'MeshMemberUpdateParams',
      'MeshRouterExtendParams',
    ]) {
      expect(client).toContain(token);
    }

    const daemonProtocol = await fs.readFile(
      path.resolve(root, '../../daemon/src/rpc-protocol.ts'),
      'utf8',
    );
    for (const token of [
      "MESH_MEMBER_UPDATE: 'mesh.member.update'",
      "MESH_ROUTER_EXTEND: 'mesh.router.extend'",
      'MeshMemberUpdateParamsSchema',
      'MeshRouterExtendParamsSchema',
      'MeshPermissionPatchSchema',
    ]) {
      expect(daemonProtocol).toContain(token);
    }

    const css = await fs.readFile(path.resolve(root, '../src/renderer/styles.css'), 'utf8');
    for (const token of [
      '.mesh-spawn-role-row',
      '.mesh-spawn-perm-item',
      '.mesh-fuse-banner',
      '.mesh-member-config-strip',
      '.mesh-template-badge.whitebox',
    ]) {
      expect(css).toContain(token);
    }
  });
});
