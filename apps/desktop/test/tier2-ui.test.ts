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
    expect(source).toContain('预算内求最优（默认）');
    expect(source).toContain('策略与预算');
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

  it('collects the requirement prompt in Stage 1 and wires the native picker through App', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const root = path.dirname(fileURLToPath(import.meta.url));
    const stage1 = await fs.readFile(
      path.resolve(root, '../src/renderer/components/Stage1SpecPanel.tsx'),
      'utf8',
    );
    expect(stage1).toContain('输入算子需求与数学规格');
    expect(stage1).toContain('生成规格草案（运行 Stage 1）');
    expect(stage1).toContain('requirementPrompt');
    expect(stage1).toContain('onRunStage1(prompt)');
    expect(stage1).toContain('Ctrl+Enter');

    const app = await fs.readFile(
      path.resolve(root, '../src/renderer/App.tsx'),
      'utf8',
    );
    expect(app).toContain('client.pickDirectory');
    expect(app).toContain('selectDirectoryWithBridge');
    expect(app).toContain('requirementPrompt');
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
    const app = await fs.readFile(path.resolve(root, '../src/renderer/App.tsx'), 'utf8');
    expect(app).toContain('AgentCommsPanel');
    expect(app).toContain('EVENT_AGENT_MESSAGE');
    expect(app).toContain('listAgentComms');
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

  it('renders all ForgeKernel controls and evidence labels in the renderer source', async () => {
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

    const panel = await fs.readFile(
      path.resolve(root, '../src/renderer/components/Stage2WorkbenchPanel.tsx'),
      'utf8',
    );
    expect(panel).toContain('ForgeKernel 证据与跨代进化');
    expect(panel).toContain('跨代进化');
    expect(panel).toContain('M0 硬冻结与审计');
    expect(panel).toContain('Ascend SASS 反汇编画像');
    expect(panel).toContain('Correctness Monitor');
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
    expect(source).toContain('coordinator-perf-panel');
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
    expect(source).toContain('isCompactMilestone');
    expect(source).toContain('briefing-item-compact');
    expect(source).toContain('阶段已完成');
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

    const app = await fs.readFile(path.resolve(root, '../src/renderer/App.tsx'), 'utf8');
    expect(app).toContain('client.updateRoleBinding');
    expect(app).toContain('detectedHarnesses={systemInfo?.detectedHarnesses');
  });
});
