import {
  DEFAULT_ACCURACY_POLICY_BY_DTYPE,
  RuntimeProfileSchema,
  type AntiPatternDraft,
  type BudgetSnapshot,
  type FrozenSpecContract,
  type RagKnowledgeSnippet,
  type RagRefactorCase,
  type RuntimeProfile,
  type Stage2DomainEvent,
  type StandardAgentEvent,
} from '@multiops/contracts';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  Stage2OutcomeSchema,
  Stage2PublicSnapshotSchema,
  Stage2StrategyCapabilitiesSchema,
  Stage2StrategyRegistry,
  type AbortReason,
  type AgentExecutionResult,
  type AgentHarnessInstance,
  type AgentSessionHandle,
  type AgentTaskEnvelope,
  type BranchWorkspaceHandle,
  type CandidateSnapshot,
  type HarnessProtocolDriver,
  type HumanSteeringMessage,
  type RagSnippet,
  type ScopedMcpEndpoint,
  type ScopedMcpToolCall,
  type Stage2HostContext,
  type Stage2Outcome,
  type Stage2PublicSnapshot,
  type Stage2RagPort,
  type Stage2StrategyCapabilities,
  type Stage2StrategyPlugin,
} from '../src/index.js';

const BASE_CAPABILITIES: Stage2StrategyCapabilities = {
  supportsReworkResume: true,
  supportsMultiBranch: false,
  supportsLiveSteering: false,
  supportsCheckpointResume: true,
  supportsRagToggle: true,
  supportsOuterLoopToggle: false,
};

function makeMinimalPlugin(
  overrides: Partial<Stage2StrategyPlugin<Record<string, unknown>>> = {},
): Stage2StrategyPlugin<Record<string, unknown>> {
  return {
    id: 'minimal-strategy',
    displayName: 'Minimal Strategy',
    version: '0.1.0',
    capabilities: { ...BASE_CAPABILITIES },
    async execute() {
      return {
        kind: 'interrupted',
        checkpointSaved: false,
      };
    },
    ...overrides,
  };
}

describe('Stage2StrategyRegistry', () => {
  it('enforces capability consistency when supportsLiveSteering is true', () => {
    const registry = new Stage2StrategyRegistry();

    const invalidPlugin = makeMinimalPlugin({
      id: 'missing-steering-hook',
      capabilities: {
        ...BASE_CAPABILITIES,
        supportsLiveSteering: true,
      },
    });

    expect(() => registry.register(invalidPlugin)).toThrow(/supportsLiveSteering=true/);
    expect(() => new Stage2StrategyRegistry([invalidPlugin])).toThrow(/supportsLiveSteering=true/);

    const validSteeringPlugin = makeMinimalPlugin({
      id: 'with-steering-hook',
      capabilities: {
        ...BASE_CAPABILITIES,
        supportsLiveSteering: true,
      },
      async onHumanSteering() {},
    });

    expect(registry.register(validSteeringPlugin)).toBe(registry);
    expect(registry.require('with-steering-hook').id).toBe('with-steering-hook');
  });

  it('rejects duplicate registrations, empty IDs, and invalid capability payloads', () => {
    const registry = new Stage2StrategyRegistry();
    registry.register(makeMinimalPlugin({ id: 'alpha' }));

    expect(() => registry.register(makeMinimalPlugin({ id: 'alpha' }))).toThrow(
      /already registered/,
    );
    expect(() => registry.register(makeMinimalPlugin({ id: '   ' }))).toThrow(/non-empty/);
    expect(() => registry.register(makeMinimalPlugin({ id: ' bad-id ' }))).toThrow(/whitespace/);

    const malformedCapsPlugin = makeMinimalPlugin({
      id: 'bad-caps',
      capabilities: {
        ...BASE_CAPABILITIES,
        supportsLiveSteering: 'yes' as unknown as boolean,
      },
    });
    expect(() => registry.register(malformedCapsPlugin)).toThrow(/invalid capabilities/);

    expect(registry.list().map((p) => p.id)).toEqual(['alpha']);
    expect(registry.get('missing')).toBeUndefined();
    expect(() => registry.require('missing')).toThrow(/not registered/);

    expect(registry.unregister('alpha')).toBe(true);
    expect(registry.unregister('alpha')).toBe(false);
    expect(registry.list()).toHaveLength(0);

    // Re-registering after unregister succeeds
    registry.register(makeMinimalPlugin({ id: 'alpha' }));
    expect(registry.get('alpha')?.id).toBe('alpha');
  });

  it('validates plugin configuration with Zod schemas including defaults', () => {
    const DualLoopConfigSchema = z.object({
      maxBranchesK: z.number().int().positive().default(4),
      stagnationWindowW: z.number().int().positive().default(3),
      enableRag: z.boolean().default(true),
    });
    type DualLoopConfig = z.infer<typeof DualLoopConfigSchema>;

    const plugin: Stage2StrategyPlugin<DualLoopConfig> = {
      id: 'dual-loop',
      displayName: 'Dual Loop',
      version: '0.1.0',
      capabilities: {
        ...BASE_CAPABILITIES,
        supportsMultiBranch: true,
        supportsOuterLoopToggle: true,
      },
      configSchema: DualLoopConfigSchema,
      async execute(_ctx, config) {
        return {
          kind: 'budget_exhausted',
          summary: `k=${config.maxBranchesK},w=${config.stagnationWindowW},rag=${config.enableRag}`,
        };
      },
    };

    const registry = new Stage2StrategyRegistry([plugin, makeMinimalPlugin({ id: 'no-schema' })]);

    const defaulted = registry.validateConfig<DualLoopConfig>('dual-loop', {});
    expect(defaulted).toEqual({
      maxBranchesK: 4,
      stagnationWindowW: 3,
      enableRag: true,
    });

    const customized = registry.validateConfig<DualLoopConfig>('dual-loop', {
      maxBranchesK: 6,
      enableRag: false,
    });
    expect(customized).toEqual({
      maxBranchesK: 6,
      stagnationWindowW: 3,
      enableRag: false,
    });

    expect(() =>
      registry.validateConfig('dual-loop', {
        maxBranchesK: 0,
      }),
    ).toThrow(/Invalid config for Stage2StrategyPlugin "dual-loop"/);

    expect(registry.validateConfig('no-schema', undefined)).toEqual({});
    expect(registry.validateConfig('no-schema', { customFlag: true })).toEqual({
      customFlag: true,
    });
    expect(() => registry.validateConfig('no-schema', 'not-an-object')).toThrow(
      /expected object or undefined/,
    );
  });
});

describe('Stage2 schemas', () => {
  it('validates all six Stage2Outcome discriminated union variants and capabilities', () => {
    expect(Stage2StrategyCapabilitiesSchema.safeParse(BASE_CAPABILITIES).success).toBe(true);

    const outcomes: Stage2Outcome[] = [
      {
        kind: 'candidate_ready',
        candidateId: 'cand-1',
        branchId: 'arch-0',
        candidateRef: 'refs/multiops/candidates/cand-1',
        metricsSummary: {
          accuracyPassed: true,
          sanitizerZeroError: true,
          medianLatencyUs: 42.5,
          speedupVsBase: 1.85,
          gainVsFirst: 1.4,
          etaHw: 0.72,
        },
        experienceDraft: {
          taskId: 'task-001',
          operatorName: 'RmsNorm',
          operatorCategory: 'normalization',
          inputShapeSummary: '[128, 4096] FP16',
          initialBottleneck: 'memory_gm_ub',
          refactorAction: 'Double-buffered 32B-aligned UB tiling',
          architectureSummary: 'Ping-pong TQue<2> pipeline',
          etaHwBefore: 0.35,
          etaHwAfter: 0.72,
          gainOpt: 1.4,
          speedupVsBase: 1.85,
          tags: ['double-buffer', 'ub-align'],
        },
      },
      {
        kind: 'budget_exhausted',
        bestCandidateRef: 'refs/multiops/candidates/cand-0',
        summary: 'Eval budget exhausted before hitting explicit speedup target.',
      },
      {
        kind: 'blocked_needs_human',
        reason: 'Ambiguous tail-block rounding behavior in spec.',
        suggestedActions: ['Clarify rounding rule', 'Abort task'],
      },
      {
        kind: 'interrupted',
        checkpointSaved: true,
      },
      {
        kind: 'failed',
        errorCode: 'TOOLCHAIN_BUILD_ERROR',
        retryable: true,
        message: 'bisheng failed unexpectedly',
      },
      {
        kind: 'escalated_to_coordinator',
        feedbackId: 'fb-test-1',
        fromRole: 'stage2_leader',
        category: 'spec_contract',
        reason: 'Spec contract missing explicit outputShapes for non-default T',
        details: 'Case manifest derives qr as input x shape and swa/q from targetShapes[0].',
        suggestedActions: ['Reopen Stage 1 and declare outputShapes per test case'],
      },
    ];

    for (const outcome of outcomes) {
      expect(Stage2OutcomeSchema.parse(outcome).kind).toBe(outcome.kind);
    }

    const escalatedDefaults = Stage2OutcomeSchema.parse({
      kind: 'escalated_to_coordinator',
      feedbackId: 'fb-test-defaults',
      fromRole: 'stage2_runtime',
      category: 'other',
      reason: 'Runtime stopped without candidate',
    });
    expect(escalatedDefaults).toMatchObject({
      kind: 'escalated_to_coordinator',
      suggestedActions: [],
    });

    expect(
      Stage2OutcomeSchema.safeParse({
        kind: 'candidate_ready',
        candidateId: '',
      }).success,
    ).toBe(false);
  });
});

interface InMemoryHostHarness {
  context: Stage2HostContext;
  emittedEvents: Stage2DomainEvent[];
  recordedAntiPatterns: AntiPatternDraft[];
  mcpInvocations: ScopedMcpToolCall[];
  revokedEndpoints: string[];
  getCheckpoint<T>(): T | undefined;
  getSnapshots(): CandidateSnapshot[];
  getBudget(): BudgetSnapshot;
}

function createInMemoryHostContext(): InMemoryHostHarness {
  const branches = new Map<string, BranchWorkspaceHandle>();
  const snapshots: CandidateSnapshot[] = [];
  const emittedEvents: Stage2DomainEvent[] = [];
  const recordedAntiPatterns: AntiPatternDraft[] = [];
  const mcpInvocations: ScopedMcpToolCall[] = [];
  const revokedEndpoints: string[] = [];
  const abortController = new AbortController();

  let opaqueCheckpoint: unknown;
  let evalsUsed = 0;
  const totalEvals = 10;
  const maxBranchesK = 3;

  const frozenContract: FrozenSpecContract = {
    schemaVersion: '1.0',
    taskId: 'task-rmsnorm-spi',
    operatorName: 'RmsNorm',
    operatorCategory: 'normalization',
    mathSpec: 'y = x / sqrt(mean(x^2) + eps) * weight',
    inputs: [
      {
        name: 'x',
        dtype: 'FP16',
        format: 'ND',
        targetShapes: [[128, 4096]],
      },
    ],
    outputs: [
      {
        name: 'y',
        dtype: 'FP16',
        format: 'ND',
        targetShapes: [[128, 4096]],
      },
    ],
    attributes: { eps: 1e-6 },
    theoreticalCost: {
      ops: 2_097_152,
      minBytes: 2_097_152,
      dominantUnit: 'vector',
    },
    accuracyPolicy: DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP16,
    deliveryMode: { kind: 'budget_optimal' },
    frozenFiles: {
      goldenScriptRelPath: 'golden_reference.py',
      testCasesRelPath: 'test_cases.json',
      manifestSha256: 'b'.repeat(64),
    },
  };

  const mockSubagentHarness: AgentHarnessInstance = {
    instanceId: 'mock-codex-subagent',
    presetId: 'codex',
    protocolDriver: 'app-server',
    getCapabilities() {
      return {
        supportsSessionResume: true,
        supportsActiveSteering: true,
        supportsStructuredOutput: true,
        supportsMcpInjection: true,
        supportsToolApprovalHooks: false,
        maxContextTokens: 128_000,
      };
    },
    async healthCheck() {
      return { ok: true, version: 'mock-1.0.0' };
    },
    async execute<TOutput = unknown>(
      envelope: AgentTaskEnvelope,
    ): Promise<AgentSessionHandle<TOutput>> {
      const endpoint = envelope.mcpEndpoints?.[0];
      const streamEvents: StandardAgentEvent[] = [
        { type: 'session.started', providerSessionId: `sess-${envelope.dispatchId}`, pid: 4242 },
      ];

      // Simulate hybrid mode: subagent calls scoped MCP tools during its turn
      if (endpoint) {
        const buildCall: ScopedMcpToolCall = {
          callId: 'call-build-1',
          toolName: 'ascend_build',
          arguments: { branchId: endpoint.branchId },
        };
        const buildRes = await endpoint.invokeTool(buildCall);
        streamEvents.push({
          type: 'tool.started',
          callId: 'call-build-1',
          toolName: 'ascend_build',
          argsSummary: endpoint.branchId,
        });
        streamEvents.push({
          type: 'tool.finished',
          callId: 'call-build-1',
          ok: buildRes.ok,
          resultSummary: buildRes.textSummary ?? 'built',
          durationMs: buildRes.durationMs ?? 5,
        });
      }

      streamEvents.push({
        type: 'usage.updated',
        inputTokens: 800,
        outputTokens: 250,
        cachedTokens: 400,
      });
      streamEvents.push({
        type: 'turn.terminal',
        status: 'completed',
      });

      const resultPayload: AgentExecutionResult<TOutput> = {
        status: 'completed',
        outputText: 'Applied steering optimization and compiled kernel cleanly.',
        structuredOutput: { appliedPrompt: envelope.perTurnPrompt } as TOutput,
        providerSessionId: `sess-${envelope.dispatchId}`,
        usage: { inputTokens: 800, outputTokens: 250, cachedTokens: 400 },
      };

      return {
        dispatchId: envelope.dispatchId,
        events: {
          async *[Symbol.asyncIterator]() {
            for (const ev of streamEvents) {
              yield ev;
            }
          },
        },
        result: Promise.resolve(resultPayload),
        async abort() {},
      };
    },
  };

  function getBudget(): BudgetSnapshot {
    const remainingEvals = Math.max(0, totalEvals - evalsUsed);
    return {
      totalEvals,
      usedEvals: evalsUsed,
      remainingEvals,
      maxWallClockMs: 600_000,
      elapsedWallClockMs: 1_500,
      remainingWallClockMs: 598_500,
      maxBranchesK,
      branchesCreated: branches.size,
      remainingBranchesK: Math.max(0, maxBranchesK - branches.size),
      exhausted: remainingEvals === 0,
      exhaustedReason: remainingEvals === 0 ? 'evals' : undefined,
    };
  }

  const context: Stage2HostContext = {
    taskId: frozenContract.taskId,
    stageRevision: 1,
    frozenContract,
    frozenDirReadOnlyPath: '/tmp/tasks/task-rmsnorm-spi/frozen',
    abortSignal: abortController.signal,
    workspace: {
      async createBranch(branchId, fromCandidateRef) {
        const handle: BranchWorkspaceHandle = {
          branchId,
          worktreePath: `/tmp/tasks/task-rmsnorm-spi/stage2/branches/${branchId}`,
          baseCandidateRef: fromCandidateRef,
          createdAt: '2026-11-28T16:50:00.000Z',
        };
        branches.set(branchId, handle);
        return handle;
      },
      async listBranches() {
        return Array.from(branches.values());
      },
      async commitCandidate(branchId, meta) {
        const candidateId = meta.candidateId ?? `cand-${snapshots.length + 1}`;
        const snapshot: CandidateSnapshot = {
          candidateId,
          branchId,
          candidateRef: `refs/multiops/candidates/${candidateId}`,
          commitSha: `${snapshots.length + 1}`.padStart(40, '0'),
          summary: meta.summary,
          metrics: meta.metrics,
          createdAt: '2026-11-28T16:50:05.000Z',
        };
        snapshots.push(snapshot);
        const existing = branches.get(branchId);
        if (existing) {
          existing.headCandidateRef = snapshot.candidateRef;
        }
        return snapshot;
      },
      async rollbackBranch(branchId, toCandidateRef) {
        const existing = branches.get(branchId);
        if (existing) {
          existing.headCandidateRef = toCandidateRef;
        }
      },
      async diffCandidates(baseRef, targetRef) {
        return {
          baseRef,
          targetRef,
          patch: '@@ -1,1 +1,1 @@\n-old\n+new',
          filesChanged: ['op_kernel/rms_norm.cpp'],
          insertions: 1,
          deletions: 1,
        };
      },
    },
    toolchain: {
      async initOperatorProject(branchId) {
        return {
          ok: true,
          branchId,
          projectPath: `/tmp/tasks/task-rmsnorm-spi/stage2/branches/${branchId}`,
          generatedFiles: ['op_kernel/rms_norm.cpp', 'op_host/rms_norm_tiling.h'],
        };
      },
      async build() {
        return {
          ok: true,
          durationMs: 120,
          exitCode: 0,
          diagnostics: [],
          rawLogRef: 'stage2/dispatches/build.log',
        };
      },
      async verifyAccuracyAndMemory() {
        evalsUsed += 1;
        return {
          ok: true,
          accuracy: {
            passed: true,
            cases: [
              {
                caseId: 'case-128x4096',
                passed: true,
                totalElements: 524_288,
                hasNanOrInf: false,
                elementwiseFailCount: 0,
                maxRelError: 4e-4,
                maxAbsError: 1e-4,
                rmse: 2e-4,
                rmseBaseline: 3e-4,
                errorBalance: 1e-5,
              },
            ],
            worstMaxRelError: 4e-4,
            worstMaxAbsError: 1e-4,
            worstRmse: 2e-4,
            worstAbsErrorBalance: 1e-5,
            failedCaseIds: [],
          },
          sanitizer: {
            passed: true,
            zeroError: true,
            issueCount: 0,
            issues: [],
          },
          evalConsumed: 1,
          durationMs: 45,
          rawLogRef: 'stage2/dispatches/verify.log',
        };
      },
      async benchmarkAndProfile() {
        evalsUsed += 1;
        return {
          ok: true,
          medianLatencyUs: 41.2,
          speedupVsBase: 1.9,
          gainVsFirst: 1.35,
          bottleneck: {
            medianLatencyUs: 41.2,
            cubeUtil: 0,
            vectorUtil: 0.72,
            scalarRatio: 0.05,
            mteRatio: 0.44,
            bubbleRatio: 0.08,
            memoryAmplification: 1.02,
            primaryBottleneck: 'balanced',
          },
          evalConsumed: 1,
          durationMs: 38,
          rawLogRef: 'stage2/dispatches/profile.log',
        };
      },
      async issueBranchMcpRelay(branchId, opts) {
        let isRevoked = false;
        let quotaRemaining = opts.maxEvalQuota;
        const endpoint: ScopedMcpEndpoint = {
          endpointId: `mcp-${branchId}`,
          url: `http://127.0.0.1:49000/mcp/${branchId}`,
          bearerToken: 'ephemeral-token',
          branchId,
          allowedTools: opts.allowRag
            ? ['ascend_build', 'ascend_verify', 'ascend_profile', 'rag_query']
            : ['ascend_build', 'ascend_verify', 'ascend_profile'],
          maxEvalQuota: opts.maxEvalQuota,
          allowRag: opts.allowRag,
          async invokeTool(call) {
            if (isRevoked) {
              return {
                ok: false,
                errorCode: 'PERMISSION_DENIED',
                errorMessage: 'Endpoint has been revoked',
              };
            }
            if (quotaRemaining <= 0) {
              return {
                ok: false,
                errorCode: 'QUOTA_EXCEEDED',
                errorMessage: 'Local eval quota exceeded',
              };
            }
            quotaRemaining -= 1;
            mcpInvocations.push(call);
            return {
              ok: true,
              textSummary: `Executed ${call.toolName} on ${branchId}`,
              durationMs: 12,
            };
          },
          async revoke() {
            isRevoked = true;
            revokedEndpoints.push(endpoint.endpointId);
          },
        };
        return endpoint;
      },
    },
    harnesses: {
      resolveForRole() {
        return mockSubagentHarness;
      },
    },
    rag: {
      enabled: true,
      async queryStaticSpecs() {
        const snippet: RagKnowledgeSnippet = {
          id: 'cann-ub-32b',
          collection: 'cann_static_specs',
          title: 'UB 32-Byte Alignment',
          content: 'Ensure DataCopy offsets align to 32 bytes.',
          score: 0.94,
        };
        return [snippet];
      },
      async queryRefactorCases() {
        const refactorCase: RagRefactorCase = {
          id: 'case-norm-1',
          title: 'Two-pass RmsNorm UB tiling',
          operatorCategory: 'normalization',
          bottleneckType: 'memory_gm_ub',
          refactorAction: 'Double-buffer ping-pong TQue',
          etaHwBefore: 0.35,
          etaHwAfter: 0.72,
          gainOpt: 1.5,
          content: 'Overlap CopyIn and VectorCompute.',
        };
        return [refactorCase];
      },
      async recordAntiPattern(record) {
        recordedAntiPatterns.push(record);
      },
    },
    budget: {
      getSnapshot: getBudget,
      hasEvalBudget(needed = 1) {
        return getBudget().remainingEvals >= needed;
      },
    },
    state: {
      async saveStrategyCheckpoint(opaqueState) {
        opaqueCheckpoint = opaqueState;
      },
      async loadStrategyCheckpoint<T>() {
        return opaqueCheckpoint as T | undefined;
      },
      async emitEvent(event) {
        emittedEvents.push(event);
      },
      async requestHumanAssistance(req) {
        return {
          requestId: req.requestId,
          decision: 'resume',
          respondedAt: '2026-11-28T16:50:10.000Z',
        };
      },
    },
  };

  return {
    context,
    emittedEvents,
    recordedAntiPatterns,
    mcpInvocations,
    revokedEndpoints,
    getCheckpoint<T>() {
      return opaqueCheckpoint as T | undefined;
    },
    getSnapshots() {
      return [...snapshots];
    },
    getBudget,
  };
}

describe('Stage2StrategyPlugin end-to-end lifecycle with in-memory Stage2HostContext', () => {
  it('executes a custom steering-capable strategy to candidate_ready and supports onAbort', async () => {
    const StrategyConfigSchema = z.object({
      branchName: z.string().min(1).default('arch-0'),
      localEvalQuota: z.number().int().positive().default(3),
    });
    type StrategyConfig = z.infer<typeof StrategyConfigSchema>;

    const steeringInbox: HumanSteeringMessage[] = [];
    const abortHistory: AbortReason[] = [];

    const customPlugin: Stage2StrategyPlugin<StrategyConfig> = {
      id: 'custom-hybrid-test',
      displayName: 'Custom Hybrid Test Strategy',
      version: '0.1.0',
      capabilities: {
        supportsReworkResume: true,
        supportsMultiBranch: true,
        supportsLiveSteering: true,
        supportsCheckpointResume: true,
        supportsRagToggle: true,
        supportsOuterLoopToggle: false,
      },
      configSchema: StrategyConfigSchema,
      async onHumanSteering(message) {
        steeringInbox.push(message);
      },
      async onAbort(reason) {
        abortHistory.push(reason);
      },
      async execute(ctx, config) {
        // 1. Create branch & initialize operator skeleton
        const branch = await ctx.workspace.createBranch(config.branchName);
        await ctx.state.emitEvent({
          kind: 'branch.created',
          branchId: branch.branchId,
          reason: 'Initial architecture branch',
        });

        await ctx.toolchain.initOperatorProject(branch.branchId);

        // 2. Query RAG if enabled
        const specs = ctx.rag.enabled
          ? await ctx.rag.queryStaticSpecs({
              queryText: `${ctx.frozenContract.operatorName} UB alignment`,
              topK: 3,
            })
          : [];
        await ctx.state.emitEvent({
          kind: 'rag.hit',
          queryKind: 'static_specs',
          hitCount: specs.length,
          snippetIds: specs.map((s) => s.id),
        });

        // 3. Issue scoped MCP relay and dispatch subagent via Layer 2 harness
        const mcpRelay = await ctx.toolchain.issueBranchMcpRelay(branch.branchId, {
          maxEvalQuota: config.localEvalQuota,
          allowRag: ctx.rag.enabled,
        });

        const steeringGuidance =
          steeringInbox.map((m) => m.instruction).join('; ') || 'Implement baseline kernel';

        const subagent = ctx.harnesses.resolveForRole('stage2_subagent');
        const session = await subagent.execute<{ appliedPrompt: string }>({
          dispatchId: 'disp-001',
          role: 'stage2_subagent',
          workingDirectory: branch.worktreePath,
          readOnlyPaths: [ctx.frozenDirReadOnlyPath],
          permissionMode: 'workspace_write',
          staticBriefMarkdown: '# Static Ascend C Rules',
          perTurnPrompt: steeringGuidance,
          mcpEndpoints: [mcpRelay],
          timeoutMs: 30_000,
          abortSignal: ctx.abortSignal,
        });

        const observedEvents: StandardAgentEvent[] = [];
        for await (const ev of session.events) {
          observedEvents.push(ev);
        }
        const execResult = await session.result;
        await mcpRelay.revoke();

        if (execResult.status !== 'completed') {
          return {
            kind: 'failed',
            errorCode: execResult.errorCode ?? 'UNKNOWN',
            retryable: true,
            message: execResult.errorMessage ?? 'Subagent execution failed',
          };
        }

        // 4. Deterministic build + verify + profile on host
        if (!ctx.budget.hasEvalBudget(2)) {
          return { kind: 'budget_exhausted', summary: 'Insufficient budget for verify+profile' };
        }

        const buildRes = await ctx.toolchain.build(branch.branchId);
        if (!buildRes.ok) {
          return {
            kind: 'failed',
            errorCode: 'TOOLCHAIN_BUILD_ERROR',
            retryable: true,
            message: 'Host build failed',
          };
        }

        const verifyRes = await ctx.toolchain.verifyAccuracyAndMemory(branch.branchId);
        const profileRes = await ctx.toolchain.benchmarkAndProfile(branch.branchId);

        const metrics = {
          accuracyPassed: verifyRes.accuracy.passed,
          sanitizerZeroError: verifyRes.sanitizer.zeroError,
          medianLatencyUs: profileRes.medianLatencyUs,
          speedupVsBase: profileRes.speedupVsBase,
          gainVsFirst: profileRes.gainVsFirst,
          etaHw: 0.72,
        };

        const snapshot = await ctx.workspace.commitCandidate(branch.branchId, {
          candidateId: 'cand-001',
          summary: `Applied: ${execResult.structuredOutput?.appliedPrompt ?? ''}`,
          metrics,
        });

        await ctx.state.emitEvent({
          kind: 'candidate.committed',
          branchId: branch.branchId,
          candidateId: snapshot.candidateId,
          candidateRef: snapshot.candidateRef,
          metrics,
        });

        await ctx.state.saveStrategyCheckpoint({
          lastCandidateRef: snapshot.candidateRef,
          observedAgentEventCount: observedEvents.length,
        });

        return {
          kind: 'candidate_ready',
          candidateId: snapshot.candidateId,
          branchId: branch.branchId,
          candidateRef: snapshot.candidateRef,
          metricsSummary: metrics,
        };
      },
    };

    const registry = new Stage2StrategyRegistry([customPlugin]);
    const validatedConfig = registry.validateConfig<StrategyConfig>('custom-hybrid-test', {
      branchName: 'arch-0',
    });
    expect(validatedConfig.localEvalQuota).toBe(3);

    const host = createInMemoryHostContext();

    // Deliver live steering prior to execution turn
    await customPlugin.onHumanSteering?.({
      messageId: 'steer-1',
      taskId: host.context.taskId,
      branchId: 'arch-0',
      instruction: 'Use double-buffer ping-pong TQue<2> in UB',
      annotations: [
        {
          file: 'op_kernel/rms_norm.cpp',
          lineStart: 20,
          lineEnd: 35,
          comment: 'Align DataCopy to 32B',
        },
      ],
      createdAt: '2026-11-28T16:50:01.000Z',
    });

    const outcome = await customPlugin.execute(host.context, validatedConfig);

    expect(Stage2OutcomeSchema.parse(outcome)).toEqual({
      kind: 'candidate_ready',
      candidateId: 'cand-001',
      branchId: 'arch-0',
      candidateRef: 'refs/multiops/candidates/cand-001',
      metricsSummary: {
        accuracyPassed: true,
        sanitizerZeroError: true,
        medianLatencyUs: 41.2,
        speedupVsBase: 1.9,
        gainVsFirst: 1.35,
        etaHw: 0.72,
      },
    });

    expect(host.mcpInvocations).toHaveLength(1);
    expect(host.mcpInvocations[0]?.toolName).toBe('ascend_build');
    expect(host.revokedEndpoints).toEqual(['mcp-arch-0']);
    expect(host.getSnapshots()).toHaveLength(1);
    expect(host.getSnapshots()[0]?.summary).toContain('Use double-buffer ping-pong TQue<2> in UB');
    expect(host.emittedEvents.map((e) => e.kind)).toEqual([
      'branch.created',
      'rag.hit',
      'candidate.committed',
    ]);
    expect(host.getBudget().usedEvals).toBe(2);
    expect(host.getCheckpoint<{ lastCandidateRef: string; observedAgentEventCount: number }>()).toEqual({
      lastCandidateRef: 'refs/multiops/candidates/cand-001',
      observedAgentEventCount: 5,
    });

    // Verify revoked MCP endpoint rejects subsequent calls
    const relayAfter = await host.context.toolchain.issueBranchMcpRelay('arch-1', {
      maxEvalQuota: 1,
      allowRag: false,
    });
    await relayAfter.revoke();
    const denied = await relayAfter.invokeTool({
      toolName: 'ascend_build',
      arguments: {},
    });
    expect(denied.ok).toBe(false);
    expect(denied.errorCode).toBe('PERMISSION_DENIED');

    // Verify optional onAbort hook
    await customPlugin.onAbort?.({
      code: 'user_paused',
      message: 'User requested pause from desktop workbench',
      budgetSnapshot: host.getBudget(),
    });
    expect(abortHistory).toHaveLength(1);
    expect(abortHistory[0]?.code).toBe('user_paused');
  });

  it('supports HarnessProtocolDriver factory for preset and zero-code custom profiles', async () => {
    const customDriver: HarnessProtocolDriver = {
      protocolDriver: 'custom',
      createInstance(instanceId: string, profile: RuntimeProfile): AgentHarnessInstance {
        return {
          instanceId,
          presetId: profile.profileId,
          protocolDriver: profile.protocolDriver,
          profile,
          getCapabilities: () => ({
            supportsSessionResume: profile.resumeStrategy?.mode !== 'none',
            supportsActiveSteering: false,
            supportsStructuredOutput: true,
            supportsMcpInjection: profile.mcpInjection?.mode !== 'unsupported',
            supportsToolApprovalHooks: false,
          }),
          async execute() {
            throw new Error('Not invoked in factory contract test');
          },
          async healthCheck() {
            return { ok: true, version: 'custom-0.1.0' };
          },
        };
      },
    };

    const profile = RuntimeProfileSchema.parse({
      profileId: 'my-custom-cli',
      protocolDriver: 'custom',
      executable: 'my-custom-cli',
      mcpInjection: { mode: 'cli-json-file', flag: '--mcp-config' },
      resumeStrategy: { mode: 'cli-flag', flag: '--resume' },
    });

    const instance = customDriver.createInstance('custom-inst-1', profile);
    expect(instance.instanceId).toBe('custom-inst-1');
    expect(instance.presetId).toBe('my-custom-cli');
    expect(instance.protocolDriver).toBe('custom');
    expect(instance.profile?.executable).toBe('my-custom-cli');
    expect(instance.getCapabilities().supportsMcpInjection).toBe(true);
    expect(instance.getCapabilities().supportsSessionResume).toBe(true);
    await expect(instance.healthCheck()).resolves.toEqual({ ok: true, version: 'custom-0.1.0' });
  });
});

describe('Wave 1 Stage2 SPI extensions (multi-fidelity, anti-patterns, Stage2PublicSnapshot)', () => {
  it('supports optional queryAntiPatterns on Stage2RagPort and multi-fidelity options on Stage2ToolchainPort', async () => {
    const host = createInMemoryHostContext();
    // Existing host mock without queryAntiPatterns remains valid
    expect(host.context.rag.queryAntiPatterns).toBeUndefined();

    // Passing multi-fidelity options to existing toolchain methods remains backward compatible
    const verifyRes = await host.context.toolchain.verifyAccuracyAndMemory('arch-0', {
      smokeOnly: true,
      maxRung: 'rung1_smoke',
      skipSanitizer: true,
    });
    expect(verifyRes.ok).toBe(true);

    const profileRes = await host.context.toolchain.benchmarkAndProfile('arch-0', {
      warmupRuns: 2,
      repeatRuns: 5,
      smokeOnly: false,
      maxRung: 'rung3_profile',
      skipSanitizer: false,
    });
    expect(profileRes.ok).toBe(true);

    const extendedRag: Stage2RagPort = {
      ...host.context.rag,
      async queryAntiPatterns(query) {
        const snippet: RagSnippet = {
          id: 'ap-spi-1',
          collection: 'anti_patterns',
          title: `Anti-pattern for ${query.operatorName}`,
          content: 'Avoid unaligned UB DataCopy',
          failureClass: query.failureClass,
          hardwareValidity: {
            targetSoc: query.targetSoc,
            cannVersion: query.cannVersion,
            socMatched: true,
            cannMatched: true,
            validityScore: 1,
          },
        };
        return [snippet];
      },
    };

    const hits = await extendedRag.queryAntiPatterns?.({
      operatorName: 'RmsNorm',
      failureClass: 'memory_violation',
      bottleneck: 'memory_gm_ub',
      targetSoc: 'Ascend910B',
      cannVersion: '8.5.0',
      topK: 3,
    });
    expect(hits).toHaveLength(1);
    expect(hits?.[0]?.collection).toBe('anti_patterns');
    expect(hits?.[0]?.failureClass).toBe('memory_violation');
    expect(hits?.[0]?.hardwareValidity?.validityScore).toBe(1);
  });

  it('validates Stage2PublicSnapshotSchema for empty and populated snapshots', () => {
    expect(Stage2PublicSnapshotSchema.parse({})).toEqual({});

    const snapshot: Stage2PublicSnapshot = {
      strategyId: 'forge-ascend-loop',
      activeBranchId: 'arch-1',
      branches: [
        {
          branchId: 'arch-0',
          status: 'pruned',
          priorityScore: 0.42,
          bestLatencyUs: 84.5,
          bestCandidateRef: 'refs/multiops/candidates/c-1',
          stagnationCount: 2,
          bottleneck: 'memory_gm_ub',
          mechanismSummary: 'Single-buffer UB',
        },
        {
          branchId: 'arch-1',
          status: 'active',
          priorityScore: 0.91,
          bestLatencyUs: 41.2,
          bestCandidateRef: 'refs/multiops/candidates/c-2',
          stagnationCount: 0,
          bottleneck: 'balanced',
          mechanismSummary: 'Double-buffer TQue<2>',
        },
      ],
      rungStats: {
        rung0Attempted: 6,
        rung0Passed: 5,
        rung1Passed: 4,
        rung2Passed: 3,
        rung3Passed: 2,
        earlyPrunedCount: 3,
      },
      deadEnds: [
        {
          direction: 'Vectorize without 32B align',
          reason: 'Triggered msSanitizer misaligned_access',
          round: 2,
        },
      ],
      dagNodes: [
        {
          id: 'M0-1',
          title: 'Baseline UB kernel',
          status: 'kept',
          milestoneType: 'M0',
          dependsOn: [],
          outcome: 'passed',
        },
      ],
      triageHistory: [
        {
          round: 2,
          branchId: 'arch-0',
          failureClass: 'memory_violation',
          action: 'revert_and_replan',
          summary: 'Reverted unaligned copy and switched to 32B aligned stride',
        },
      ],
    };

    const parsed = Stage2PublicSnapshotSchema.parse(snapshot);
    expect(parsed.strategyId).toBe('forge-ascend-loop');
    expect(parsed.branches).toHaveLength(2);
    expect(parsed.rungStats?.earlyPrunedCount).toBe(3);
    expect(parsed.triageHistory?.[0]?.action).toBe('revert_and_replan');

    expect(() =>
      Stage2PublicSnapshotSchema.parse({
        triageHistory: [
          {
            round: 1,
            branchId: 'arch-0',
            failureClass: 'invalid_class',
            action: 'debug_resume',
            summary: 'bad',
          },
        ],
      }),
    ).toThrow();
  });
});
