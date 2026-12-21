import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_ACCURACY_POLICY_BY_DTYPE,
  type StandardAgentEvent,
  type TaskMeta,
} from '@multiops/contracts';
import type {
  AgentExecutionResult,
  AgentHarnessInstance,
  AgentSessionHandle,
  AgentTaskEnvelope,
} from '@multiops/stage2-spi';
import {
  loadFrozenSpec,
  makeWritableRecursive,
  MANIFEST_FILENAME,
  readJsonFile,
  SPEC_CONTRACT_FILENAME,
  verifyFrozenIntegrity,
} from '@multiops/workspace-manager';
import {
  DesignStageRunner,
  DRAFT_FILENAME,
  Stage1DesignDraftSchema,
  Stage1TestCaseSchema,
  Stage1TestCasesSchema,
  Stage1ValidationError,
  validateDesignDraft,
  validateDeviceCaseAdmission,
  type Stage1DesignDraft,
  type Stage1RagPort,
} from '../src/index.js';

const VALID_GOLDEN_SCRIPT = `import torch

def compute_golden(x: torch.Tensor, weight: torch.Tensor, eps: float = 1e-6) -> torch.Tensor:
    x_f64 = x.to(torch.float64)
    w_f64 = weight.to(torch.float64)
    rms = torch.sqrt(torch.mean(x_f64 * x_f64, dim=-1, keepdim=True) + eps)
    return (x_f64 / rms) * w_f64

def compute_baseline(x: torch.Tensor, weight: torch.Tensor, eps: float = 1e-6) -> torch.Tensor:
    rms = torch.sqrt(torch.mean(x.float() * x.float(), dim=-1, keepdim=True) + eps)
    return (x.float() / rms).to(x.dtype) * weight
`;

function createSampleTaskMeta(taskId = 'task-rmsnorm-s1-001'): TaskMeta {
  return {
    schemaVersion: '1.0',
    taskId,
    operatorName: 'RmsNorm',
    requirementPrompt:
      'Design FP16 RmsNorm operator specification for Ascend 910B with non-divisible tail handling.',
    initialInputs: [
      {
        name: 'x',
        dtype: 'FP16',
        format: 'ND',
        targetShapes: [
          [128, 4096],
          [33, 4099],
        ],
      },
      {
        name: 'weight',
        dtype: 'FP16',
        format: 'ND',
        targetShapes: [[4096], [4099]],
      },
    ],
    config: {
      stage2StrategyId: 'leader-subagent-dual-loop',
      roleBindings: [
        {
          role: 'stage1_design',
          instanceId: 'agent1-mock',
          presetId: 'claude-code',
          protocolDriver: 'stream-json',
          model: 'claude-sonnet-4-5',
        },
      ],
      budgetLimit: {
        maxEvals: 20,
        maxWallClockMs: 120_000,
        maxBranchesK: 4,
      },
      deliveryMode: { kind: 'budget_optimal' },
      enableRag: true,
      enableOuterLoop: true,
      stagnationWindowW: 3,
    },
    environment: {
      osPlatform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      cannVersion: '8.5.0-mock',
      npuDeviceName: 'Ascend910B',
      pPeakOpsPerSec: 3.2e14,
      bPeakBytesPerSec: 1.6e12,
      isMockToolchain: true,
    },
    createdAt: '2026-11-29T05:00:00.000Z',
  };
}

function createValidDraft(taskId = 'task-rmsnorm-s1-001'): Stage1DesignDraft {
  return {
    specContract: {
      schemaVersion: '1.0',
      taskId,
      operatorName: 'RmsNorm',
      operatorCategory: 'normalization',
      mathSpec:
        'y = (x / sqrt(mean(x^2, axis=-1) + eps)) * weight; accumulate variance in FP32 and mask tail elements cleanly.',
      inputs: [
        {
          name: 'x',
          dtype: 'FP16',
          format: 'ND',
          targetShapes: [
            [128, 4096],
            [33, 4099],
          ],
        },
        {
          name: 'weight',
          dtype: 'FP16',
          format: 'ND',
          targetShapes: [[4096], [4099]],
        },
      ],
      outputs: [
        {
          name: 'y',
          dtype: 'FP16',
          format: 'ND',
          targetShapes: [
            [128, 4096],
            [33, 4099],
          ],
        },
      ],
      attributes: { eps: 1e-6, axis: -1 },
      theoreticalCost: {
        ops: 2_621_440,
        minBytes: 2_105_344,
        dominantUnit: 'vector',
      },
      accuracyPolicy: { ...DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP16 },
      deliveryMode: { kind: 'budget_optimal' },
    },
    goldenScriptContent: VALID_GOLDEN_SCRIPT,
    testCases: {
      randomSeed: 20261129,
      cases: [
        {
          caseId: 'normal_128x4096',
          category: 'normal',
          description: 'Standard 32B-aligned hidden dimension',
          inputShapes: { x: [128, 4096], weight: [4096] },
          distribution: 'normal',
          seed: 101,
        },
        {
          caseId: 'boundary_1x16',
          category: 'boundary',
          description: 'Single-row minimal vector width boundary',
          inputShapes: { x: [1, 16], weight: [16] },
          distribution: 'near_zero',
          seed: 102,
        },
        {
          caseId: 'tail_33x4099',
          category: 'tail',
          description: 'Non-divisible row count and hidden dimension tail block',
          inputShapes: { x: [33, 4099], weight: [4099] },
          distribution: 'mixed_scale',
          seed: 103,
        },
      ],
    },
    rationale:
      'Vector-dominated normalization op requiring FP32 reduction and non-divisible tail-block masking.',
  };
}

class InMemoryStage1Harness implements AgentHarnessInstance {
  readonly instanceId = 'in-memory-stage1-harness';
  readonly presetId = 'claude-code';
  readonly protocolDriver = 'stream-json' as const;
  readonly envelopes: AgentTaskEnvelope[] = [];

  private readonly supportsResume: boolean;
  private readonly supportsStructuredOutput: boolean;
  private readonly responder: (
    envelope: AgentTaskEnvelope,
    callIndex: number,
  ) => Promise<AgentExecutionResult<unknown>>;

  constructor(
    responder: (
      envelope: AgentTaskEnvelope,
      callIndex: number,
    ) => Promise<AgentExecutionResult<unknown>>,
    opts?: { supportsResume?: boolean; supportsStructuredOutput?: boolean },
  ) {
    this.responder = responder;
    this.supportsResume = opts?.supportsResume ?? true;
    this.supportsStructuredOutput = opts?.supportsStructuredOutput ?? true;
  }

  getCapabilities() {
    return {
      supportsSessionResume: this.supportsResume,
      supportsActiveSteering: false,
      supportsStructuredOutput: this.supportsStructuredOutput,
      supportsMcpInjection: false,
      supportsToolApprovalHooks: false,
    };
  }

  async execute<TOutput = unknown>(
    envelope: AgentTaskEnvelope,
  ): Promise<AgentSessionHandle<TOutput>> {
    const callIndex = this.envelopes.length;
    this.envelopes.push(envelope);

    const events: StandardAgentEvent[] = [
      { type: 'session.started', providerSessionId: `sess-${callIndex}` },
      { type: 'turn.terminal', status: 'completed' },
    ];

    const resultPromise = this.responder(envelope, callIndex) as Promise<
      AgentExecutionResult<TOutput>
    >;

    return {
      dispatchId: envelope.dispatchId,
      events: {
        async *[Symbol.asyncIterator]() {
          for (const ev of events) {
            yield ev;
          }
        },
      },
      result: resultPromise,
      async abort(): Promise<void> {
        // No-op in memory mock.
      },
    };
  }

  async healthCheck() {
    return { ok: true, version: 'mock-1.0.0' };
  }
}

describe('stage1-design', () => {
  const cleanupDirs: Array<{ rootDir: string; frozenDir?: string }> = [];

  async function makeTempDirs(prefix: string) {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    const stage1Dir = path.join(rootDir, 'stage1');
    const frozenDir = path.join(rootDir, 'frozen');
    cleanupDirs.push({ rootDir, frozenDir });
    return { rootDir, stage1Dir, frozenDir };
  }

  afterEach(async () => {
    for (const entry of cleanupDirs.splice(0)) {
      if (entry.frozenDir) {
        await makeWritableRecursive(entry.frozenDir).catch(() => undefined);
      }
      await fs.rm(entry.rootDir, { recursive: true, force: true });
    }
  });

  describe('validateDesignDraft', () => {
    it('rejects zero theoreticalCost.ops, missing double-golden signatures, and missing boundary/tail cases', () => {
      const broken = createValidDraft();
      broken.specContract.theoreticalCost.ops = 0;
      broken.goldenScriptContent = 'def helper_only(x):\n    return x\n';
      broken.testCases.cases = [broken.testCases.cases[0]!];

      const result = validateDesignDraft(broken);
      expect(result.ok).toBe(false);
      expect(result.errors.some((e) => e.includes('theoreticalCost.ops'))).toBe(true);
      expect(result.errors.some((e) => e.includes('boundary') || e.includes('tail'))).toBe(true);
      expect(result.errors.some((e) => e.includes('compute_golden'))).toBe(true);
      expect(result.errors.some((e) => e.includes('compute_baseline'))).toBe(true);
    });

    it('emits warning when boundary case exists without explicit tail case', () => {
      const draft = createValidDraft();
      draft.testCases.cases = draft.testCases.cases.filter((c) => c.category !== 'tail');

      const result = validateDesignDraft(draft);
      expect(result.ok).toBe(true);
      expect(result.warnings.some((w) => w.includes('tail'))).toBe(true);
    });
  });

  describe('DesignStageRunner', () => {
    it('generates valid draft in read_only stage1Dir, persists draft.json, and freezes read-only frozen/ passing verifyFrozenIntegrity', async () => {
      const { stage1Dir, frozenDir } = await makeTempDirs('multiops-s1-happy-');
      const taskMeta = createSampleTaskMeta();
      const expectedDraft = createValidDraft(taskMeta.taskId);

      const observedEvents: StandardAgentEvent[] = [];
      const harness = new InMemoryStage1Harness(async () => ({
        status: 'completed',
        outputText: JSON.stringify(expectedDraft),
        structuredOutput: expectedDraft,
        providerSessionId: 'prov-sess-1',
      }));

      const runner = new DesignStageRunner();
      const ac = new AbortController();

      const genResult = await runner.generateDraft({
        taskMeta,
        stage1Dir,
        harness,
        abortSignal: ac.signal,
        onEvent: (ev) => observedEvents.push(ev),
      });

      expect(genResult.roundsUsed).toBe(1);
      expect(genResult.validation.ok).toBe(true);
      expect(genResult.draftPath).toBe(path.join(path.resolve(stage1Dir), DRAFT_FILENAME));
      expect(observedEvents.length).toBe(2);

      // Verify strict read_only isolation on stage1Dir
      expect(harness.envelopes).toHaveLength(1);
      const env = harness.envelopes[0]!;
      expect(env.role).toBe('stage1_design');
      expect(env.permissionMode).toBe('read_only');
      expect(env.workingDirectory).toBe(path.resolve(stage1Dir));
      expect(env.modelOverride).toBe('claude-sonnet-4-5');
      expect(env.staticBriefMarkdown).toContain('Eq. 4-1');
      expect(env.staticBriefMarkdown).toContain('Roofline');

      // Persisted stage1/draft.json is valid
      const persisted = await readJsonFile(genResult.draftPath, Stage1DesignDraftSchema);
      expect(persisted.specContract.operatorName).toBe('RmsNorm');

      // Confirm and freeze Payload 1
      const freezeResult = await runner.confirmAndFreeze({
        frozenDir,
        draft: genResult.draft,
      });

      expect(freezeResult.frozenDir).toBe(path.resolve(frozenDir));
      expect(freezeResult.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(freezeResult.entries.map((e) => e.relPath)).toEqual([
        'golden_reference.py',
        SPEC_CONTRACT_FILENAME,
        'test_cases.json',
      ]);

      const integrity = await verifyFrozenIntegrity(frozenDir, {
        expectedManifestSha256: freezeResult.manifestSha256,
      });
      expect(integrity.ok).toBe(true);
      expect(integrity.violations).toEqual([]);

      const loadedSpec = await loadFrozenSpec(frozenDir, {
        expectedManifestSha256: freezeResult.manifestSha256,
      });
      expect(loadedSpec.taskId).toBe(taskMeta.taskId);
      expect(loadedSpec.theoreticalCost.ops).toBe(2_621_440);
      expect(loadedSpec.frozenFiles.goldenScriptRelPath).toBe('golden_reference.py');
      expect(loadedSpec.frozenFiles.testCasesRelPath).toBe('test_cases.json');

      // Confirm manifest.sha256 exists
      const manifestStat = await fs.stat(path.join(frozenDir, MANIFEST_FILENAME));
      expect(manifestStat.isFile()).toBe(true);
    });

    it('freezes the task kernel language into a 1.1 execution plan the draft cannot override', async () => {
      const { frozenDir } = await makeTempDirs('multiops-s1-tilelang-');
      const taskMeta = createSampleTaskMeta();
      const runner = new DesignStageRunner();

      const freezeResult = await runner.confirmAndFreeze({
        frozenDir,
        draft: createValidDraft(taskMeta.taskId),
        taskId: taskMeta.taskId,
        kernelLanguage: 'tilelang',
      });

      const loaded = await loadFrozenSpec(frozenDir, {
        expectedManifestSha256: freezeResult.manifestSha256,
      });
      expect(loaded.schemaVersion).toBe('1.1');
      expect(loaded.executionPlan).toMatchObject({
        planVersion: 1,
        language: { id: 'tilelang' },
        invocation: { adapter: 'python-callable', entryPoint: expect.stringContaining('::run') },
        sanitizer: { mode: 'unavailable' },
        sealing: { mode: 'source-bundle' },
      });
    }, 30_000);

    it('defaults a freeze without a task language to the legacy Ascend C plan', async () => {
      const { frozenDir } = await makeTempDirs('multiops-s1-legacy-');
      const taskMeta = createSampleTaskMeta();
      const runner = new DesignStageRunner();

      const freezeResult = await runner.confirmAndFreeze({
        frozenDir,
        draft: createValidDraft(taskMeta.taskId),
        taskId: taskMeta.taskId,
      });

      const loaded = await loadFrozenSpec(frozenDir, {
        expectedManifestSha256: freezeResult.manifestSha256,
      });
      expect(loaded.executionPlan?.language.id).toBe('ascendc');
      expect(loaded.executionPlan?.invocation.adapter).toBe('abi-so');
    }, 30_000);

    it('rejects an unknown kernel language before writing the frozen directory', async () => {
      const { frozenDir } = await makeTempDirs('multiops-s1-unknown-lang-');
      const runner = new DesignStageRunner();

      await expect(
        runner.confirmAndFreeze({
          frozenDir,
          draft: createValidDraft(),
          kernelLanguage: 'triton-x',
        }),
      ).rejects.toThrow(/triton-x/);
    }, 30_000);

    it('intercepts draft missing non-divisible tail/boundary case via validateDesignDraft and auto-repairs in next round', async () => {
      const { stage1Dir } = await makeTempDirs('multiops-s1-repair-');
      const taskMeta = createSampleTaskMeta();

      const incompleteDraft = createValidDraft(taskMeta.taskId);
      incompleteDraft.testCases.cases = [
        {
          caseId: 'normal_128x4096',
          category: 'normal',
          inputShapes: { x: [128, 4096], weight: [4096] },
          distribution: 'normal',
          seed: 101,
        },
      ];

      const repairedDraft = createValidDraft(taskMeta.taskId);

      const harness = new InMemoryStage1Harness(async (envelope, callIndex) => {
        if (callIndex === 0) {
          return {
            status: 'completed',
            outputText: '```json\n' + JSON.stringify(incompleteDraft) + '\n```',
            providerSessionId: 'prov-repair-session',
          };
        }

        // Verify repair prompt carries deterministic validator error feedback
        expect(envelope.perTurnPrompt).toContain('Auto-Repair Round 1');
        expect(envelope.perTurnPrompt).toContain('tail');
        expect(envelope.resumeSessionId).toBe('prov-repair-session');

        return {
          status: 'completed',
          outputText: JSON.stringify(repairedDraft),
          providerSessionId: 'prov-repair-session',
        };
      }, { supportsStructuredOutput: false });

      const runner = new DesignStageRunner();
      const ac = new AbortController();

      const result = await runner.generateDraft({
        taskMeta,
        stage1Dir,
        harness,
        abortSignal: ac.signal,
        maxAutoRepairRounds: 2,
      });

      expect(result.roundsUsed).toBe(2);
      expect(result.dispatchIds).toHaveLength(2);
      expect(result.validation.ok).toBe(true);
      expect(result.draft.testCases.cases.some((c) => c.category === 'tail')).toBe(true);
      expect(harness.envelopes).toHaveLength(2);

      // Also verify exhaustion throws Stage1ValidationError when maxAutoRepairRounds is 0
      const failingHarness = new InMemoryStage1Harness(async () => ({
        status: 'completed',
        outputText: JSON.stringify(incompleteDraft),
        structuredOutput: incompleteDraft,
      }));
      await expect(
        runner.generateDraft({
          taskMeta,
          stage1Dir,
          harness: failingHarness,
          abortSignal: ac.signal,
          maxAutoRepairRounds: 0,
        }),
      ).rejects.toThrow(Stage1ValidationError);
    });

    it('revises draft from human Batch annotations via reviseDraft and freezes with explicit_target deliveryMode override', async () => {
      const { stage1Dir, frozenDir } = await makeTempDirs('multiops-s1-revise-');
      const taskMeta = createSampleTaskMeta();
      const initialDraft = createValidDraft(taskMeta.taskId);

      const revisedDraft = createValidDraft(taskMeta.taskId);
      revisedDraft.testCases.cases.push({
        caseId: 'tail_17x513_extreme',
        category: 'tail',
        description: 'Added per human batch annotation for prime tail width',
        inputShapes: { x: [17, 513], weight: [513] },
        distribution: 'mixed_scale',
        seed: 999,
      });
      revisedDraft.rationale =
        'Updated with prime tail shape [17, 513] and tighter eps=1e-5 per human review.';
      revisedDraft.specContract.attributes = { eps: 1e-5, axis: -1 };

      const harness = new InMemoryStage1Harness(async (envelope) => {
        expect(envelope.permissionMode).toBe('read_only');
        expect(envelope.perTurnPrompt).toContain('Batch Review Annotations');
        expect(envelope.perTurnPrompt).toContain('test_cases.json');
        expect(envelope.perTurnPrompt).toContain('[17, 513]');
        expect(envelope.perTurnPrompt).toContain('golden_reference.py');

        return {
          status: 'completed',
          outputText: JSON.stringify(revisedDraft),
          structuredOutput: revisedDraft,
          providerSessionId: 'prov-revise-1',
        };
      });

      const runner = new DesignStageRunner();
      const ac = new AbortController();

      const revResult = await runner.reviseDraft({
        taskMeta,
        currentDraft: initialDraft,
        humanFeedback: {
          instruction: 'Add a prime non-divisible tail shape and tighten eps to 1e-5.',
          annotations: [
            {
              target: 'test_cases.json',
              lineStart: 22,
              lineEnd: 30,
              comment: 'Add tail case with shape [17, 513] under mixed_scale distribution.',
            },
            {
              target: 'golden_reference.py',
              lineStart: 3,
              comment: 'Ensure default eps aligns with 1e-5 contract attribute.',
            },
          ],
        },
        stage1Dir,
        harness,
        abortSignal: ac.signal,
      });

      expect(revResult.validation.ok).toBe(true);
      expect(revResult.draft.testCases.cases.some((c) => c.caseId === 'tail_17x513_extreme')).toBe(
        true,
      );

      // Freeze with deliveryMode overridden to explicit_target and accuracyPolicy.eta tweaked
      const freezeResult = await runner.confirmAndFreeze({
        frozenDir,
        draft: revResult.draft,
        overrides: {
          deliveryMode: {
            kind: 'explicit_target',
            targetSpeedup: 2.5,
            targetLatencyUs: 40,
          },
          accuracyPolicy: {
            eta: 5e-4,
          },
        },
      });

      const integrity = await verifyFrozenIntegrity(frozenDir, {
        expectedManifestSha256: freezeResult.manifestSha256,
      });
      expect(integrity.ok).toBe(true);

      const loaded = await loadFrozenSpec(frozenDir, {
        expectedManifestSha256: freezeResult.manifestSha256,
      });
      expect(loaded.deliveryMode).toEqual({
        kind: 'explicit_target',
        targetSpeedup: 2.5,
        targetLatencyUs: 40,
      });
      expect(loaded.accuracyPolicy.eta).toBe(5e-4);
      expect(loaded.accuracyPolicy.tau).toBe(DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP16.tau);
      expect(loaded.attributes).toEqual({ eps: 1e-5, axis: -1 });
    });

    it('falls back cleanly when provider rejects session resumption during auto-repair', async () => {
      const { stage1Dir } = await makeTempDirs('multiops-s1-resume-fallback-');
      const taskMeta = createSampleTaskMeta();

      const badDraft = createValidDraft(taskMeta.taskId);
      badDraft.specContract.theoreticalCost.minBytes = 0; // fails validator
      const goodDraft = createValidDraft(taskMeta.taskId);

      const harness = new InMemoryStage1Harness(async (envelope, callIndex) => {
        if (callIndex === 0) {
          return {
            status: 'completed',
            outputText: JSON.stringify(badDraft),
            structuredOutput: badDraft,
            providerSessionId: 'stale-session-id',
          };
        }
        if (callIndex === 1 && envelope.resumeSessionId === 'stale-session-id') {
          return {
            status: 'failed',
            outputText: '',
            resumeRejected: true,
            errorCode: 'RESUME_REJECTED',
            errorMessage: 'Session expired',
          };
        }
        expect(envelope.resumeSessionId).toBeUndefined();
        return {
          status: 'completed',
          outputText: JSON.stringify(goodDraft),
          structuredOutput: goodDraft,
          providerSessionId: 'fresh-session-id',
        };
      });

      const runner = new DesignStageRunner();
      const result = await runner.generateDraft({
        taskMeta,
        stage1Dir,
        harness,
        abortSignal: new AbortController().signal,
      });

      expect(result.validation.ok).toBe(true);
      expect(result.roundsUsed).toBe(2);
      expect(harness.envelopes).toHaveLength(3);
    });

    it('recalls Top-4 static specs and Top-3 anti-patterns into Stage 1 prompts when enabled', async () => {
      const { stage1Dir } = await makeTempDirs('multiops-s1-rag-');
      const taskMeta = createSampleTaskMeta('task-rmsnorm-rag-01');
      taskMeta.environment.npuDeviceName = 'Ascend950DT';
      taskMeta.environment.cannVersion = '9.3.0';

      const validDraft = createValidDraft(taskMeta.taskId);
      const seenStaticQueries: Array<{ queryText: string; dtypes?: string[]; topK?: number }> = [];
      const seenAntiQueries: Array<{
        queryText: string;
        operatorName?: string;
        targetSoc?: string;
        cannVersion?: string;
        topK?: number;
      }> = [];

      const ragPort: Stage1RagPort = {
        isEnabled: () => true,
        async queryStaticSpecs(query) {
          seenStaticQueries.push(query);
          return [
            {
              id: 'cann-spec-ub-32b-align',
              collection: 'cann_static_specs',
              title: 'DaVinci UB 32B 对齐约束',
              content: '非 32B 对齐尾块使用 DataCopyPad 与掩码截断。',
            },
            {
              id: 'ascend-vec-reduce-fp32-cast-norm',
              collection: 'cann_static_specs',
              title: 'Norm FP32 累加规范',
              content: 'FP16 输入必须在 UB 内 Cast 至 FP32 完成归约。',
            },
          ];
        },
        async queryAntiPatterns(query) {
          seenAntiQueries.push(query);
          return [
            {
              id: 'ascend-ap-tail-unzeroed-reduce-poison',
              collection: 'anti_patterns',
              title: '[反模式] 非整除尾块未清零填充区',
              content: '归约前需将尾块无效填充区置 0。',
            },
          ];
        },
      };

      const harness = new InMemoryStage1Harness(async () => ({
        status: 'completed',
        outputText: JSON.stringify(validDraft),
        structuredOutput: validDraft,
      }));

      const runner = new DesignStageRunner({ ragEngine: ragPort });
      const result = await runner.generateDraft({
        taskMeta,
        stage1Dir,
        harness,
        abortSignal: new AbortController().signal,
      });

      expect(result.validation.ok).toBe(true);
      expect(seenStaticQueries).toHaveLength(1);
      expect(seenStaticQueries[0]?.topK).toBe(4);
      expect(seenStaticQueries[0]?.queryText).toContain('RmsNorm');
      expect(seenStaticQueries[0]?.queryText).toContain('Ascend950DT');
      expect(seenStaticQueries[0]?.dtypes).toEqual(['FP16']);

      expect(seenAntiQueries).toHaveLength(1);
      expect(seenAntiQueries[0]?.topK).toBe(3);
      expect(seenAntiQueries[0]?.operatorName).toBe('RmsNorm');
      expect(seenAntiQueries[0]?.targetSoc).toBe('Ascend950DT');

      const prompt = harness.envelopes[0]!.perTurnPrompt;
      expect(prompt).toContain('Ascend Hardware & CANN Engineering Knowledge (RAG)');
      expect(prompt).toContain('cann-spec-ub-32b-align');
      expect(prompt).toContain('ascend-vec-reduce-fp32-cast-norm');
      expect(prompt).toContain('ascend-ap-tail-unzeroed-reduce-poison');

      // When enableRag is false, RAG queries are skipped
      taskMeta.config.enableRag = false;
      await runner.generateDraft({
        taskMeta,
        stage1Dir,
        harness,
        abortSignal: new AbortController().signal,
      });
      expect(seenStaticQueries).toHaveLength(1);
      expect(harness.envelopes[1]!.perTurnPrompt).not.toContain(
        'Ascend Hardware & CANN Engineering Knowledge (RAG)',
      );
    });
  });
});

describe('Stage1TestCase schema (G2 unified frozen cases)', () => {
  it('preserves legacy inputShapes plus new typed/typed-output records through parse', () => {
    const parsed = Stage1TestCasesSchema.parse({
      randomSeed: 7,
      cases: [
        {
          caseId: 'legacy',
          category: 'normal',
          inputShapes: { x: [16, 1024], weight: [1024] },
        },
        {
          caseId: 'explicit',
          category: 'tail',
          inputs: [
            { name: 'x', shape: [7, 4099], dtype: 'FP16', layout: 'ND', attrs: { tile: 32 } },
            { name: 'weight', shape: [4099], dtype: 'FP32' },
          ],
          outputs: [{ name: 'y', shape: [7, 4099], dtype: 'FP16' }],
          inputDtypes: { x: 'FP16', weight: 'FP32' },
          outputDtypes: { y: 'FP16' },
          outputShapes: { y: [7, 4099] },
          seed: 11,
          attributesOverride: { eps: 1e-5 },
        },
      ],
    });

    const legacy = parsed.cases[0]!;
    expect(legacy.inputShapes).toEqual({ x: [16, 1024], weight: [1024] });
    expect(legacy.distribution).toBe('uniform');

    const explicit = parsed.cases[1]!;
    expect(explicit.inputs?.[0]).toMatchObject({
      name: 'x',
      shape: [7, 4099],
      dtype: 'FP16',
      layout: 'ND',
      attrs: { tile: 32 },
    });
    expect(explicit.inputDtypes).toEqual({ x: 'FP16', weight: 'FP32' });
    expect(explicit.outputDtypes).toEqual({ y: 'FP16' });
    expect(explicit.outputShapes).toEqual({ y: [7, 4099] });
    expect(explicit.seed).toBe(11);
  });

  it('still accepts legacy cases but requires at least one shape source', () => {
    expect(() => Stage1TestCaseSchema.parse({ caseId: 'empty', category: 'normal' })).toThrow(
      /inputShapes or inputs/,
    );
    expect(
      Stage1TestCaseSchema.parse({
        caseId: 'ok',
        category: 'boundary',
        inputs: [{ name: 'x', shape: [1] }],
      }).caseId,
    ).toBe('ok');
  });

  it('validator rejects explicit output records whose arity differs from the contract', () => {
    const draft = {
      specContract: {
        schemaVersion: '1.0',
        operatorName: 'RmsNorm',
        mathSpec: 'y = x * weight',
        inputs: [
          { name: 'x', dtype: 'FP16', format: 'ND', targetShapes: [[16, 1024]] },
          { name: 'weight', dtype: 'FP32', format: 'ND', targetShapes: [[1024]] },
        ],
        outputs: [{ name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [[16, 1024]] }],
        attributes: {},
        theoreticalCost: { ops: 1, minBytes: 1, dominantUnit: 'vector' },
        accuracyPolicy: DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP16,
        deliveryMode: { kind: 'budget_optimal' },
      },
      goldenScriptContent: VALID_GOLDEN_SCRIPT,
      testCases: {
        randomSeed: 1,
        cases: [
          {
            caseId: 'n',
            category: 'normal',
            inputShapes: { x: [16, 1024], weight: [1024] },
            outputs: [
              { name: 'y', shape: [16, 1024], dtype: 'FP16' },
              { name: 'extra', shape: [16, 1024], dtype: 'FP16' },
            ],
          },
          {
            caseId: 't',
            category: 'tail',
            inputShapes: { x: [7, 4099], weight: [4099] },
            outputs: [{ name: 'u', shape: [7, 4099], dtype: 'FP16' }],
          },
        ],
      },
      rationale: 'test',
    };

    const result = validateDesignDraft(draft);
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toMatch(/declares 2 output tensor\(s\) but the contract has 1/);
    expect(result.errors.join('\n')).toMatch(/declares unknown output tensor "u"/);
  });
});

describe('Stage 1 device admission before freeze (recheck #5)', () => {
  it('rejects FP64 / rank-9 / overflowing frozen cases before writing frozen/', () => {
    const baseDraft = {
      specContract: {
        schemaVersion: '1.0',
        operatorName: 'RmsNorm',
        mathSpec: 'y = x',
        inputs: [
          { name: 'x', dtype: 'FP16', format: 'ND', targetShapes: [[16, 1024]] },
          { name: 'weight', dtype: 'FP32', format: 'ND', targetShapes: [[1024]] },
        ],
        outputs: [{ name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [[16, 1024]] }],
        attributes: {},
        theoreticalCost: { ops: 1, minBytes: 1, dominantUnit: 'vector' },
        accuracyPolicy: DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP16,
        deliveryMode: { kind: 'budget_optimal' },
      },
      goldenScriptContent: VALID_GOLDEN_SCRIPT,
      rationale: 'r',
    } as never;
    const withCase = (testCase: unknown) => ({
      ...baseDraft,
      testCases: { randomSeed: 1, cases: [testCase] },
    });
    expect(
      validateDeviceCaseAdmission(
        withCase({ caseId: 'n', category: 'normal', inputShapes: { x: [16, 1024], weight: [1024] } }),
      ),
    ).toEqual([]);
    expect(
      validateDeviceCaseAdmission(
        withCase({
          caseId: 'fp64',
          category: 'normal',
          inputShapes: { x: [16, 1024], weight: [1024] },
          inputDtypes: { x: 'FP64' },
        }),
      ).join('\n'),
    ).toContain('FP64');
    expect(
      validateDeviceCaseAdmission(
        withCase({
          caseId: 'r9',
          category: 'normal',
          inputShapes: { x: [1, 1, 1, 1, 1, 1, 1, 1, 1], weight: [1024] },
        }),
      ).join('\n'),
    ).toContain('rank 9');
  });
});
