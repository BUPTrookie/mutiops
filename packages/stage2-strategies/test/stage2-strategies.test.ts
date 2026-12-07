import {
  DEFAULT_ACCURACY_POLICY_BY_DTYPE,
  RefactorExperienceDraftSchema,
  type AntiPatternDraft,
  type BudgetSnapshot,
  type FrozenSpecContract,
  type PrimaryBottleneck,
  type RagBottleneckQuery,
  type RagKnowledgeSnippet,
  type RagRefactorCase,
  type RagSpecQuery,
  type RejectionDiagnostic,
  type RooflineMetrics,
  type Stage2DomainEvent,
  type StandardAgentEvent,
} from '@multiops/contracts';
import {
  Stage2OutcomeSchema,
  Stage2PublicSnapshotSchema,
  type AgentExecutionResult,
  type AgentHarnessInstance,
  type AgentSessionHandle,
  type AgentTaskEnvelope,
  type BranchWorkspaceHandle,
  type BuildResult,
  type CandidateSnapshot,
  type ProfileResult,
  type ScopedMcpEndpoint,
  type ScopedMcpToolCall,
  type Stage2HostContext,
  type VerifyResult,
} from '@multiops/stage2-spi';
import { describe, expect, it } from 'vitest';
import {
  analyzeStagnation,
  buildSubagentTurnPrompt,
  classifyFailure,
  computeBranchPriority,
  createDefaultStage2Registry,
  decideTriageAction,
  guardLeaderDecision,
  LeaderDecisionSchema,
  LeaderSubagentConfigSchema,
  LeaderSubagentDualLoopStrategy,
  runSubagentBrief,
  SingleHarnessBaselineStrategy,
  type LeaderDecision,
  type LeaderStrategyCheckpoint,
  type RoundHistoryEntry,
} from '../src/index.js';

interface ScriptedHostOptions {
  totalEvals?: number;
  maxBranchesK?: number;
  stageRevision?: number;
  deliveryMode?: FrozenSpecContract['deliveryMode'];
  reworkDiagnostic?: RejectionDiagnostic;
  ragEnabled?: boolean;
  subagentHandler: (
    envelope: AgentTaskEnvelope,
    callIndex: number,
  ) => Promise<{
    outputText: string;
    structuredOutput?: unknown;
    status?: AgentExecutionResult['status'];
    errorCode?: AgentExecutionResult['errorCode'];
    errorMessage?: string;
    invokeMcpTool?: ScopedMcpToolCall;
    onWaitBeforeFinish?: (session: AgentSessionHandle) => Promise<void>;
  }>;
  leaderHandler?: (
    envelope: AgentTaskEnvelope,
    callIndex: number,
  ) => Promise<{
    decision?: LeaderDecision;
    outputText?: string;
    status?: AgentExecutionResult['status'];
    errorCode?: AgentExecutionResult['errorCode'];
    errorMessage?: string;
  }>;
  buildHandler?: (branchId: string, callIndex: number) => Promise<BuildResult>;
  verifyHandler?: (
    branchId: string,
    callIndex: number,
    opts?: { smokeOnly?: boolean; maxRung?: string; skipSanitizer?: boolean },
  ) => Promise<VerifyResult>;
  profileHandler?: (
    branchId: string,
    callIndex: number,
    opts?: { maxRung?: string },
  ) => Promise<ProfileResult>;
  antiPatternSnippets?: import('@multiops/contracts').RagSnippet[];
}

function makeDefaultVerifyResult(passed = true): VerifyResult {
  return {
    ok: passed,
    accuracy: {
      passed,
      cases: [
        {
          caseId: 'case-128x4096',
          passed,
          totalElements: 524_288,
          hasNanOrInf: false,
          elementwiseFailCount: passed ? 0 : 128,
          maxRelError: passed ? 3e-4 : 0.25,
          maxAbsError: passed ? 1e-4 : 0.1,
          rmse: passed ? 1.5e-4 : 0.12,
          rmseBaseline: 3e-4,
          errorBalance: 1e-5,
        },
      ],
      worstMaxRelError: passed ? 3e-4 : 0.25,
      worstMaxAbsError: passed ? 1e-4 : 0.1,
      worstRmse: passed ? 1.5e-4 : 0.12,
      worstAbsErrorBalance: 1e-5,
      failedCaseIds: passed ? [] : ['case-128x4096'],
    },
    sanitizer: {
      passed: true,
      zeroError: true,
      issueCount: 0,
      issues: [],
    },
    evalConsumed: 1,
    durationMs: 30,
    rawLogRef: 'stage2/logs/verify-raw-huge.log',
  };
}

function makeProfileResult(
  medianLatencyUs: number,
  options?: {
    speedupVsBase?: number;
    gainVsFirst?: number;
    etaHw?: number;
    primaryBottleneck?: PrimaryBottleneck;
  },
): ProfileResult {
  const etaHw = options?.etaHw ?? Math.min(0.95, 30 / medianLatencyUs);
  const speedupVsBase = options?.speedupVsBase ?? Number((100 / medianLatencyUs).toFixed(3));
  const gainVsFirst = options?.gainVsFirst ?? Number((100 / medianLatencyUs).toFixed(3));
  const primaryBottleneck = options?.primaryBottleneck ?? 'memory_gm_ub';
  const roofline: RooflineMetrics = {
    speedup: speedupVsBase,
    gainOpt: gainVsFirst,
    etaHw,
    computeUtil: etaHw * 0.8,
    bandwidthUtil: etaHw,
    achievedOpsPerSec: 1e12,
    achievedBytesPerSec: 5e11,
    operationalIntensity: 2,
    ridgePoint: 10,
    regime: 'memory_bound',
  };

  return {
    ok: true,
    medianLatencyUs,
    speedupVsBase,
    gainVsFirst,
    roofline,
    bottleneck: {
      medianLatencyUs,
      cubeUtil: 0,
      vectorUtil: etaHw * 0.8,
      scalarRatio: 0.08,
      mteRatio: 0.55,
      bubbleRatio: 0.18,
      memoryAmplification: 1.3,
      primaryBottleneck,
    },
    evalConsumed: 1,
    durationMs: 25,
    rawLogRef: 'stage2/logs/msprof-raw-50mb.log',
  };
}

function createScriptedHost(options: ScriptedHostOptions) {
  const branches = new Map<string, BranchWorkspaceHandle>();
  const persistBaselineCalls: number[] = [];
  let fixedBaseline:
    | { baselineLatencyUs: number; firstCandidateLatencyUs: number }
    | undefined;
  const snapshots: CandidateSnapshot[] = [];
  const rollbacks: Array<{ branchId: string; toCandidateRef: string }> = [];
  const emittedEvents: Stage2DomainEvent[] = [];
  const recordedAntiPatterns: AntiPatternDraft[] = [];
  const specQueries: RagSpecQuery[] = [];
  const refactorQueries: RagBottleneckQuery[] = [];
  const mcpInvocations: ScopedMcpToolCall[] = [];
  const issuedRelays: ScopedMcpEndpoint[] = [];
  const revokedEndpoints: string[] = [];
  const subagentEnvelopes: AgentTaskEnvelope[] = [];
  const verifyCallsWithOpts: Array<{ branchId: string; opts?: unknown }> = [];
  const profileCallsWithOpts: Array<{ branchId: string; opts?: unknown }> = [];
  const antiPatternQueries: import('@multiops/stage2-spi').RagAntiPatternQuery[] = [];
  const leaderEnvelopes: AgentTaskEnvelope[] = [];
  const steeredMessages: string[] = [];

  let abortController = new AbortController();
  let opaqueCheckpoint: unknown;
  let evalsUsed = 0;
  let totalEvals = options.totalEvals ?? 30;
  const maxBranchesK = options.maxBranchesK ?? 4;
  let subagentCalls = 0;
  let leaderCalls = 0;
  let buildCalls = 0;
  let verifyCalls = 0;
  let profileCalls = 0;

  const frozenContract: FrozenSpecContract = {
    schemaVersion: '1.0',
    taskId: 'task-rmsnorm-001',
    operatorName: 'RmsNorm',
    operatorCategory: 'normalization',
    mathSpec: 'y = x / sqrt(mean(x^2) + eps) * gamma',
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
    deliveryMode: options.deliveryMode ?? { kind: 'budget_optimal' },
    frozenFiles: {
      goldenScriptRelPath: 'golden_reference.py',
      testCasesRelPath: 'test_cases.json',
      manifestSha256: 'a'.repeat(64),
    },
  };

  function getBudget(): BudgetSnapshot {
    const remainingEvals = Math.max(0, totalEvals - evalsUsed);
    return {
      totalEvals,
      usedEvals: evalsUsed,
      remainingEvals,
      maxWallClockMs: 600_000,
      elapsedWallClockMs: 1_000,
      remainingWallClockMs: 599_000,
      maxBranchesK,
      branchesCreated: branches.size,
      remainingBranchesK: Math.max(0, maxBranchesK - branches.size),
      exhausted: remainingEvals === 0,
      exhaustedReason: remainingEvals === 0 ? 'evals' : undefined,
    };
  }

  const subagentHarness: AgentHarnessInstance = {
    instanceId: 'mock-subagent',
    presetId: 'codex',
    protocolDriver: 'app-server',
    getCapabilities: () => ({
      supportsSessionResume: true,
      supportsActiveSteering: true,
      supportsStructuredOutput: true,
      supportsMcpInjection: true,
      supportsToolApprovalHooks: false,
      maxContextTokens: 128_000,
    }),
    async healthCheck() {
      return { ok: true };
    },
    async execute<TOutput = unknown>(
      envelope: AgentTaskEnvelope,
    ): Promise<AgentSessionHandle<TOutput>> {
      subagentCalls += 1;
      const callIdx = subagentCalls;
      subagentEnvelopes.push(envelope);

      let abortedByHost = false;
      let resolveResult!: (res: AgentExecutionResult<TOutput>) => void;
      const resultPromise = new Promise<AgentExecutionResult<TOutput>>((resolve) => {
        resolveResult = resolve;
      });

      const session: AgentSessionHandle<TOutput> = {
        dispatchId: envelope.dispatchId,
        events: {
          async *[Symbol.asyncIterator]() {
            const ev: StandardAgentEvent = {
              type: 'session.started',
              providerSessionId: `sub-sess-${callIdx}`,
            };
            yield ev;
          },
        },
        result: resultPromise,
        async steer(guidance) {
          steeredMessages.push(guidance);
        },
        async abort() {
          abortedByHost = true;
          resolveResult({
            status: 'interrupted',
            outputText: 'Aborted by host',
            providerSessionId: `sub-sess-${callIdx}`,
          });
        },
      };

      void (async () => {
        const res = await options.subagentHandler(envelope, callIdx);
        if (res.onWaitBeforeFinish) {
          await res.onWaitBeforeFinish(session);
        }
        if (abortedByHost) {
          return;
        }
        if (res.invokeMcpTool && envelope.mcpEndpoints?.[0]) {
          await envelope.mcpEndpoints[0].invokeTool(res.invokeMcpTool);
        }
        resolveResult({
          status: res.status ?? 'completed',
          outputText: res.outputText,
          structuredOutput: res.structuredOutput as TOutput,
          providerSessionId: `sub-sess-${callIdx}`,
          errorCode: res.errorCode,
          errorMessage: res.errorMessage,
        });
      })();

      return session;
    },
  };

  const leaderHarness: AgentHarnessInstance = {
    instanceId: 'mock-leader',
    presetId: 'claude-code',
    protocolDriver: 'acp',
    getCapabilities: () => ({
      supportsSessionResume: false,
      supportsActiveSteering: false,
      supportsStructuredOutput: true,
      supportsMcpInjection: false,
      supportsToolApprovalHooks: false,
      maxContextTokens: 200_000,
    }),
    async healthCheck() {
      return { ok: true };
    },
    async execute<TOutput = unknown>(
      envelope: AgentTaskEnvelope,
    ): Promise<AgentSessionHandle<TOutput>> {
      leaderCalls += 1;
      const callIdx = leaderCalls;
      leaderEnvelopes.push(envelope);

      const scripted = options.leaderHandler
        ? await options.leaderHandler(envelope, callIdx)
        : {
            decision: {
              action: 'converge',
              reason: 'Default converge',
            } satisfies LeaderDecision,
          };

      const resultPayload: AgentExecutionResult<TOutput> = {
        status: scripted.status ?? 'completed',
        outputText:
          scripted.outputText ?? (scripted.decision ? JSON.stringify(scripted.decision) : ''),
        structuredOutput: scripted.decision as TOutput,
        errorCode: scripted.errorCode,
        errorMessage: scripted.errorMessage,
      };

      return {
        dispatchId: envelope.dispatchId,
        events: {
          async *[Symbol.asyncIterator]() {
            yield { type: 'turn.terminal', status: resultPayload.status };
          },
        },
        result: Promise.resolve(resultPayload),
        async abort() {},
      };
    },
  };

  function makeContext(overrides?: {
    stageRevision?: number;
    reworkDiagnostic?: RejectionDiagnostic;
  }): Stage2HostContext {
    return {
      taskId: frozenContract.taskId,
      stageRevision: overrides?.stageRevision ?? options.stageRevision ?? 1,
      frozenContract,
      frozenDirReadOnlyPath: '/tmp/task-rmsnorm-001/frozen',
      reworkDiagnostic: overrides?.reworkDiagnostic ?? options.reworkDiagnostic,
      abortSignal: abortController.signal,
      workspace: {
        async createBranch(branchId, fromCandidateRef) {
          const handle: BranchWorkspaceHandle = {
            branchId,
            worktreePath: `/tmp/task-rmsnorm-001/stage2/branches/${branchId}`,
            baseCandidateRef: fromCandidateRef,
            createdAt: '2026-11-29T00:00:00.000Z',
          };
          branches.set(branchId, handle);
          return handle;
        },
        async listBranches() {
          return Array.from(branches.values());
        },
        async commitCandidate(branchId, meta) {
          const candidateId = meta.candidateId ?? `cand-${snapshots.length + 1}`;
          const snap: CandidateSnapshot = {
            candidateId,
            branchId,
            candidateRef: `refs/multiops/candidates/${candidateId}`,
            commitSha: `${snapshots.length + 1}`.padStart(40, '0'),
            summary: meta.summary,
            metrics: meta.metrics,
            createdAt: '2026-11-29T00:00:01.000Z',
          };
          snapshots.push(snap);
          const b = branches.get(branchId);
          if (b) {
            b.headCandidateRef = snap.candidateRef;
          }
          return snap;
        },
        async rollbackBranch(branchId, toCandidateRef) {
          rollbacks.push({ branchId, toCandidateRef });
          const b = branches.get(branchId);
          if (b) {
            b.headCandidateRef = toCandidateRef;
          }
        },
        async diffCandidates(baseRef, targetRef) {
          return {
            baseRef,
            targetRef,
            patch: '',
            filesChanged: [],
            insertions: 0,
            deletions: 0,
          };
        },
      },
      toolchain: {
        async initOperatorProject(branchId) {
          return {
            ok: true,
            branchId,
            projectPath: `/tmp/task-rmsnorm-001/stage2/branches/${branchId}`,
            generatedFiles: ['op_kernel/rms_norm.cpp'],
          };
        },
        async build(branchId) {
          buildCalls += 1;
          if (options.buildHandler) {
            return options.buildHandler(branchId, buildCalls);
          }
          return {
            ok: true,
            durationMs: 40,
            exitCode: 0,
            diagnostics: [],
            rawLogRef: 'stage2/logs/build-raw.log',
          };
        },
        async verifyAccuracyAndMemory(branchId, opts) {
          verifyCalls += 1;
          verifyCallsWithOpts.push({ branchId, opts });
          evalsUsed += 1;
          if (options.verifyHandler) {
            return options.verifyHandler(branchId, verifyCalls, opts);
          }
          return makeDefaultVerifyResult(true);
        },
        async benchmarkAndProfile(branchId, opts) {
          profileCalls += 1;
          profileCallsWithOpts.push({ branchId, opts });
          evalsUsed += 1;
          if (options.profileHandler) {
            return options.profileHandler(branchId, profileCalls, opts);
          }
          return makeProfileResult(45);
        },
        async persistBaselineSample(latencyUs) {
          persistBaselineCalls.push(latencyUs);
          if (fixedBaseline === undefined) {
            fixedBaseline = {
              baselineLatencyUs: latencyUs,
              firstCandidateLatencyUs: latencyUs,
            };
          }
          return fixedBaseline;
        },
        async issueBranchMcpRelay(branchId, opts) {
          let revoked = false;
          let quota = opts.maxEvalQuota;
          const endpoint: ScopedMcpEndpoint = {
            endpointId: `mcp-${branchId}-${issuedRelays.length + 1}`,
            url: `http://127.0.0.1:49999/mcp/${branchId}`,
            bearerToken: 'secret-token',
            branchId,
            allowedTools: opts.allowRag
              ? ['ascend_build', 'ascend_verify', 'ascend_profile', 'rag_query']
              : ['ascend_build', 'ascend_verify', 'ascend_profile'],
            maxEvalQuota: opts.maxEvalQuota,
            allowRag: opts.allowRag,
            async invokeTool(call) {
              if (revoked) {
                return { ok: false, errorCode: 'PERMISSION_DENIED', errorMessage: 'Revoked' };
              }
              if (quota <= 0) {
                return { ok: false, errorCode: 'QUOTA_EXCEEDED', errorMessage: 'Quota exceeded' };
              }
              quota -= 1;
              mcpInvocations.push(call);
              return { ok: true, textSummary: `MCP ${call.toolName} ok`, durationMs: 5 };
            },
            async revoke() {
              revoked = true;
              revokedEndpoints.push(endpoint.endpointId);
            },
          };
          issuedRelays.push(endpoint);
          return endpoint;
        },
      },
      harnesses: {
        resolveForRole(role) {
          return role === 'stage2_leader' ? leaderHarness : subagentHarness;
        },
      },
      rag: {
        enabled: options.ragEnabled ?? true,
        async queryStaticSpecs(query) {
          specQueries.push(query);
          return [
            {
              id: 'cann-ub-32b',
              collection: 'cann_static_specs',
              title: 'UB 32-Byte Alignment',
              content: 'Align GM-to-UB DataCopy length and offsets to 32 bytes.',
              score: 0.95,
            },
          ];
        },
        async queryRefactorCases(query) {
          refactorQueries.push(query);
          return [
            {
              id: 'case-rmsnorm-pingpong',
              title: 'Two-Pass Ping-Pong UB Tiling',
              operatorCategory: 'normalization',
              bottleneckType: 'memory_gm_ub',
              refactorAction: 'Double-buffer TQue<2> + Vector reduce overlap',
              etaHwBefore: 0.32,
              etaHwAfter: 0.78,
              gainOpt: 2.1,
              content: 'Split row reduction into vectorized UB tiles overlapped with CopyIn.',
            },
          ];
        },
        async recordAntiPattern(record) {
          recordedAntiPatterns.push(record);
        },
        ...(options.antiPatternSnippets
          ? {
              async queryAntiPatterns(query: import('@multiops/stage2-spi').RagAntiPatternQuery) {
                antiPatternQueries.push(query);
                return options.antiPatternSnippets!;
              },
            }
          : {}),
      },
      budget: {
        getSnapshot: getBudget,
        hasEvalBudget(needed = 1) {
          return getBudget().remainingEvals >= needed;
        },
      },
      state: {
        async saveStrategyCheckpoint(opaqueState) {
          opaqueCheckpoint = structuredClone(opaqueState);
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
            respondedAt: '2026-11-29T00:01:00.000Z',
          };
        },
      },
    };
  }

  return {
    context: makeContext(),
    makeContext,
    triggerAbort() {
      abortController.abort();
    },
    resetAbortController() {
      abortController = new AbortController();
    },
    setTotalEvals(nextTotal: number) {
      totalEvals = nextTotal;
    },
    branches,
    snapshots,
    rollbacks,
    emittedEvents,
    recordedAntiPatterns,
    specQueries,
    refactorQueries,
    mcpInvocations,
    issuedRelays,
    revokedEndpoints,
    subagentEnvelopes,
    leaderEnvelopes,
    steeredMessages,
    verifyCallsWithOpts,
    profileCallsWithOpts,
    persistBaselineCalls,
    getFixedBaseline() {
      return fixedBaseline;
    },
    antiPatternQueries,
    getCheckpoint<T>() {
      return opaqueCheckpoint as T | undefined;
    },
    getBudget,
  };
}

describe('createDefaultStage2Registry', () => {
  it('registers baseline-single, leader-subagent-dual-loop, and forge-ascend-loop with valid Zod configs', () => {
    const registry = createDefaultStage2Registry();
    expect(registry.list().map((p) => p.id)).toEqual([
      'baseline-single',
      'leader-subagent-dual-loop',
      'forge-ascend-loop',
    ]);

    const baselineCfg = registry.validateConfig('baseline-single', {});
    expect(baselineCfg).toEqual({
      maxRounds: 5,
      localEvalQuotaPerRound: 4,
      enableRag: true,
      subagentTimeoutMs: 300_000,
    });

    const dualCfg = registry.validateConfig('leader-subagent-dual-loop', {
      enableOuterLoop: false,
      stagnationWindowW: 2,
    });
    expect(dualCfg).toMatchObject({
      enableOuterLoop: false,
      enableRag: true,
      stagnationWindowW: 2,
      minGainThreshold: 0.03,
      maxBranchesK: 4,
    });

    const forgeCfg = registry.validateConfig('forge-ascend-loop', {
      enableOuterLoop: true,
      plateauWindowW: 3,
      minGainPct: 1.5,
    });
    expect(forgeCfg).toMatchObject({
      enableOuterLoop: true,
      enableRag: true,
      enableM0AuditOnGreen: true,
      enableCompanionPackageExemption: true,
      plateauWindowW: 3,
      minGainPct: 1.5,
      maxFruitlessReopens: 2,
      pPeakOpsPerSec: 8e14,
      bPeakBytesPerSec: 3.2e12,
    });
  });
});

  it('creates an isolated execution instance per task revision', () => {
    const registry = createDefaultStage2Registry();
    for (const id of [
      'baseline-single',
      'leader-subagent-dual-loop',
      'forge-ascend-loop',
    ]) {
      const first = registry.createForExecution(id);
      const second = registry.createForExecution(id);
      expect(first.id).toBe(id);
      expect(second).not.toBe(first);
      // Display/validation callers still share the registered descriptor.
      expect(registry.require(id)).not.toBe(first);
    }
  });

describe('SingleHarnessBaselineStrategy', () => {
  it('completes normal delivery, injects live steering, and revokes scoped MCP relay', async () => {
    const strategy = new SingleHarnessBaselineStrategy();
    const host = createScriptedHost({
      totalEvals: 10,
      subagentHandler: async () => ({
        outputText: 'Implemented vectorized RmsNorm with 32B aligned DataCopy',
        invokeMcpTool: {
          callId: 'mcp-1',
          toolName: 'ascend_build',
          arguments: { branchId: 'arch-0' },
        },
      }),
      profileHandler: async () => makeProfileResult(42, { speedupVsBase: 2.38, etaHw: 0.71 }),
    });

    await strategy.onHumanSteering({
      messageId: 'steer-1',
      taskId: host.context.taskId,
      branchId: 'arch-0',
      instruction: 'Prefer VecAdd/VecMul intrinsics with 32B alignment',
      annotations: [{ file: 'op_kernel/rms_norm.cpp', lineStart: 12, lineEnd: 24, comment: 'Use TQue<2>' }],
      createdAt: '2026-11-29T00:00:00.000Z',
    });

    const config = strategy.configSchema.parse({ maxRounds: 2, localEvalQuotaPerRound: 3 });
    const outcome = await strategy.execute(host.context, config);

    expect(Stage2OutcomeSchema.parse(outcome)).toMatchObject({
      kind: 'candidate_ready',
      branchId: 'arch-0',
      metricsSummary: {
        accuracyPassed: true,
        sanitizerZeroError: true,
        medianLatencyUs: 42,
        speedupVsBase: 1,
      },
    });
    expect(host.specQueries).toHaveLength(1);
    expect(host.mcpInvocations).toHaveLength(2);
    expect(host.revokedEndpoints).toHaveLength(2);
    expect(host.subagentEnvelopes[0]?.perTurnPrompt).toContain(
      'Prefer VecAdd/VecMul intrinsics with 32B alignment',
    );
    expect(host.subagentEnvelopes[0]?.perTurnPrompt).toContain('op_kernel/rms_norm.cpp:12-24');
    expect(host.getCheckpoint()).toBeDefined();
  });

  it('handles Stage 3 rejection reworkDiagnostic and commits a new fixed candidate', async () => {
    const strategy = new SingleHarnessBaselineStrategy();
    const host = createScriptedHost({
      totalEvals: 10,
      subagentHandler: async (_env, callIdx) => ({
        outputText: callIdx === 1 ? 'Initial impl' : 'Replaced high-level API with custom UB kernel',
      }),
      profileHandler: async (_branch, callIdx) => makeProfileResult(callIdx === 1 ? 50 : 48),
    });

    const cfg = strategy.configSchema.parse({ maxRounds: 1 });
    const firstOutcome = await strategy.execute(host.context, cfg);
    expect(firstOutcome.kind).toBe('candidate_ready');
    if (firstOutcome.kind !== 'candidate_ready') throw new Error('expected candidate_ready');

    const reworkCtx = host.makeContext({
      stageRevision: 2,
      reworkDiagnostic: {
        attempt: 1,
        candidateRef: firstOutcome.candidateRef,
        failedGates: ['semantic_audit'],
        deterministicFindings: { measuredLatencyUs: 50 },
        semanticAuditFindings: {
          verdict: 'reject',
          violations: [
            {
              rule: 'high_level_api_bypass',
              file: 'op_kernel/rms_norm.cpp',
              lineRange: [30, 42],
              explanation: 'Called RmsNorm high-level API instead of custom kernel',
            },
          ],
        },
        rawReportRef: 'stage3/rejection-1.json',
      },
    });

    const reworkOutcome = await strategy.execute(reworkCtx, cfg);
    expect(reworkOutcome.kind).toBe('candidate_ready');
    if (reworkOutcome.kind !== 'candidate_ready') throw new Error('expected candidate_ready');
    expect(reworkOutcome.candidateRef).not.toBe(firstOutcome.candidateRef);
    expect(host.subagentEnvelopes[1]?.perTurnPrompt).toContain('high_level_api_bypass');
    expect(host.subagentEnvelopes[1]?.perTurnPrompt).toContain(firstOutcome.candidateRef);
  });

  it('returns budget_exhausted when eval budget runs out before target or rounds complete', async () => {
    const strategy = new SingleHarnessBaselineStrategy();
    const host = createScriptedHost({
      totalEvals: 2,
      deliveryMode: { kind: 'explicit_target', targetSpeedup: 10 },
      subagentHandler: async () => ({ outputText: 'Round attempt' }),
      profileHandler: async () => makeProfileResult(50, { speedupVsBase: 2.0 }),
    });

    const outcome = await strategy.execute(
      host.context,
      strategy.configSchema.parse({ maxRounds: 4 }),
    );

    expect(Stage2OutcomeSchema.parse(outcome)).toMatchObject({
      kind: 'budget_exhausted',
      bestCandidateRef: 'refs/multiops/candidates/cand-1',
    });
  });
});

describe('LeaderSubagentDualLoopStrategy policy helpers', () => {
  it('analyzeStagnation detects trailing W rounds below minGainThreshold', () => {
    const history: RoundHistoryEntry[] = [
      {
        round: 1,
        branchId: 'arch-0',
        loopKind: 'initial_impl',
        summary: {
          briefId: 'b1',
          dispatchId: 'd1',
          branchId: 'arch-0',
          outcome: 'promoted',
          candidateRef: 'ref-1',
          changeSummary: 'init',
          metrics: { accuracyPassed: true, sanitizerZeroError: true, medianLatencyUs: 100 },
          evalsConsumed: 2,
          rawLogRef: 'l1',
        },
      },
      {
        round: 2,
        branchId: 'arch-0',
        loopKind: 'inner_tuning',
        summary: {
          briefId: 'b2',
          dispatchId: 'd2',
          branchId: 'arch-0',
          outcome: 'promoted',
          candidateRef: 'ref-2',
          changeSummary: 'tune 1',
          metrics: { accuracyPassed: true, sanitizerZeroError: true, medianLatencyUs: 70 },
          evalsConsumed: 2,
          rawLogRef: 'l2',
        },
      },
      {
        round: 3,
        branchId: 'arch-0',
        loopKind: 'inner_tuning',
        summary: {
          briefId: 'b3',
          dispatchId: 'd3',
          branchId: 'arch-0',
          outcome: 'reverted_perf_regression',
          changeSummary: 'bad tune',
          evalsConsumed: 2,
          rawLogRef: 'l3',
        },
      },
      {
        round: 4,
        branchId: 'arch-0',
        loopKind: 'inner_tuning',
        summary: {
          briefId: 'b4',
          dispatchId: 'd4',
          branchId: 'arch-0',
          outcome: 'promoted',
          candidateRef: 'ref-3',
          changeSummary: 'tiny gain',
          metrics: { accuracyPassed: true, sanitizerZeroError: true, medianLatencyUs: 69.3 },
          evalsConsumed: 2,
          rawLogRef: 'l4',
        },
      },
    ];

    const resW2 = analyzeStagnation(history, 2, 0.03);
    expect(resW2.stagnationRounds).toBe(2);
    expect(resW2.isStagnant).toBe(true);
    expect(resW2.bestLatencyOnBranchUs).toBe(69.3);

    const resW3 = analyzeStagnation(history, 3, 0.03);
    expect(resW3.isStagnant).toBe(false);
  });

  it('guardLeaderDecision enforces enableOuterLoop=false and maxBranchesK ceiling', () => {
    const host = createScriptedHost({
      maxBranchesK: 2,
      subagentHandler: async () => ({ outputText: 'noop' }),
    });

    const outerDecision = LeaderDecisionSchema.parse({
      action: 'trigger_outer_refactor',
      newBranchName: 'arch-1',
      reason: 'Stagnant on arch-0',
      taskBrief: {
        loopKind: 'outer_refactor',
        objective: 'Refactor UB layout',
      },
    });

    const baseState = {
      stageRevision: 1,
      currentRound: 3,
      roundsInRevision: 3,
      activeBranchId: 'arch-0',
      nextBranchIndex: 1,
      existingBranchIds: ['arch-0'],
      branchesCount: 1,
      globalBest: {
        candidateId: 'cand-1',
        branchId: 'arch-0',
        candidateRef: 'refs/multiops/candidates/cand-1',
        metrics: { accuracyPassed: true, sanitizerZeroError: true, medianLatencyUs: 70 },
        summary: 'init',
      },
      reworkResolvedInRevision: true,
      history: [],
    };

    const disabledCfg = LeaderSubagentConfigSchema.parse({
      enableOuterLoop: false,
      maxBranchesK: 4,
    });
    const guardedDisabled = guardLeaderDecision(outerDecision, host.context, baseState, disabledCfg);
    expect(guardedDisabled.action).toBe('dispatch_inner');
    expect(guardedDisabled.taskBrief?.branchId).toBe('arch-0');
    expect(guardedDisabled.guardApplied).toBe(true);

    const ceilingCfg = LeaderSubagentConfigSchema.parse({
      enableOuterLoop: true,
      maxBranchesK: 2,
    });
    const guardedCeiling = guardLeaderDecision(
      outerDecision,
      host.context,
      { ...baseState, existingBranchIds: ['arch-0', 'arch-1'], branchesCount: 2, nextBranchIndex: 2 },
      ceilingCfg,
    );
    expect(guardedCeiling.action).toBe('dispatch_inner');
    expect(guardedCeiling.guardNotes.join(' ')).toContain('branch limit reached');
  });
});

describe('LeaderSubagentDualLoopStrategy end-to-end trajectories', () => {
  it('executes full dual-loop trajectory: init -> promote -> rollback+antiPattern -> stagnation -> outer RAG + arch-1 -> converge with experienceDraft', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const host = createScriptedHost({
      totalEvals: 30,
      maxBranchesK: 4,
      subagentHandler: async (env) => ({
        outputText: `Executed ${env.perTurnPrompt.slice(0, 60)}`,
        structuredOutput: { changeSummary: `Subagent change for ${env.dispatchId}` },
        invokeMcpTool: {
          callId: `call-${env.dispatchId}`,
          toolName: 'ascend_build',
          arguments: { dispatchId: env.dispatchId },
        },
      }),
      verifyHandler: async (_branchId, verifyIdx) => {
        // Round 3 fails double-golden accuracy; all others pass.
        return makeDefaultVerifyResult(verifyIdx !== 3);
      },
      profileHandler: async (_branchId, profileIdx) => {
        // Profile calls happen for Round 1 (100us), Round 2 (70us), Round 4 (69us -> <3% gain), Round 5 on arch-1 (32us)
        if (profileIdx === 1) {
          return makeProfileResult(100, {
            speedupVsBase: 1.0,
            gainVsFirst: 1.0,
            etaHw: 0.32,
            primaryBottleneck: 'memory_gm_ub',
          });
        }
        if (profileIdx === 2) {
          return makeProfileResult(70, {
            speedupVsBase: 1.43,
            gainVsFirst: 1.43,
            etaHw: 0.45,
            primaryBottleneck: 'memory_gm_ub',
          });
        }
        if (profileIdx === 3) {
          // Round 4: tiny 1.4% gain (< 3% minGainThreshold) -> triggers stagnation with W=2 (Round 3 fail + Round 4 tiny gain)
          return makeProfileResult(69, {
            speedupVsBase: 1.45,
            gainVsFirst: 1.45,
            etaHw: 0.46,
            primaryBottleneck: 'memory_gm_ub',
          });
        }
        return makeProfileResult(32, {
          speedupVsBase: 3.125,
          gainVsFirst: 3.125,
          etaHw: 0.81,
          primaryBottleneck: 'balanced',
        });
      },
      leaderHandler: async (env, callIdx) => {
        if (callIdx === 1) {
          return {
            decision: {
              action: 'dispatch_inner',
              reason: 'Implement baseline kernel on arch-0',
              taskBrief: {
                loopKind: 'initial_impl',
                objective: 'Implement baseline RmsNorm kernel',
                ragSnippets: [],
                constraints: [],
              },
            },
          };
        }
        if (callIdx <= 4) {
          return {
            decision: {
              action: 'dispatch_inner',
              reason: `Inner tuning step ${callIdx}`,
              taskBrief: {
                loopKind: 'inner_tuning',
                objective: `Tune vector tiling step ${callIdx}`,
                ragSnippets: [],
                constraints: [],
              },
            },
          };
        }
        if (callIdx === 5) {
          // By call 5, Round 3 failed + Round 4 had <3% gain -> stagnation=2 >= W=2 -> refactorCases retrieved!
          expect(env.perTurnPrompt).toContain('Retrieved Outer-Loop Refactor Cases');
          expect(env.perTurnPrompt).toContain('case-rmsnorm-pingpong');
          return {
            decision: {
              action: 'trigger_outer_refactor',
              newBranchName: 'arch-1',
              reason: 'Local tuning stagnated on memory_gm_ub; switch to ping-pong UB tiling',
              taskBrief: {
                loopKind: 'outer_refactor',
                objective: 'Refactor RmsNorm to double-buffered TQue<2> UB tiling',
                architecturePlan: {
                  tilingStrategy: 'Row-wise 4-row tiles',
                  ubLayoutAndReuse: 'Ping-pong TQue<2> buffers',
                  pipelineStages: 'CopyIn -> VecSquare/Reduce -> CopyOut',
                  syncStrategy: 'EnQue/DeQue double buffer sync',
                  computeInstructions: 'WholeReduceSum + Mul',
                },
                ragSnippets: [],
                constraints: ['Align all DataCopy to 32B'],
              },
            },
          };
        }
        return {
          decision: {
            action: 'converge',
            reason: 'Outer refactor achieved 3.125x speedup and eta_hw=0.81',
            experienceDraft: {
              taskId: 'task-rmsnorm-001',
              operatorName: 'RmsNorm',
              operatorCategory: 'normalization',
              inputShapeSummary: '[128, 4096] FP16',
              initialBottleneck: 'memory_gm_ub',
              refactorAction: 'Double-buffered TQue<2> UB tiling on arch-1',
              architectureSummary: 'Ping-pong CopyIn/VectorCompute overlap',
              etaHwBefore: 0.32,
              etaHwAfter: 0.81,
              gainOpt: 3.125,
              speedupVsBase: 3.125,
              tags: ['ping-pong', 'ub-tiling'],
            },
          },
        };
      },
    });

    const config = strategy.configSchema.parse({
      enableOuterLoop: true,
      enableRag: true,
      enableMultiFidelity: false,
      enableFailureTriage: false,
      stagnationWindowW: 2,
      minGainThreshold: 0.03,
      maxBranchesK: 4,
      maxTotalRounds: 10,
    });

    const outcome = await strategy.execute(host.context, config);

    expect(Stage2OutcomeSchema.parse(outcome)).toMatchObject({
      kind: 'candidate_ready',
      branchId: 'arch-1',
      metricsSummary: {
        medianLatencyUs: 32,
        speedupVsBase: 3.125,
        etaHw: 0.81,
      },
    });
    if (outcome.kind !== 'candidate_ready') throw new Error('expected candidate_ready');
    expect(RefactorExperienceDraftSchema.parse(outcome.experienceDraft)).toMatchObject({
      initialBottleneck: 'memory_gm_ub',
      etaHwAfter: 0.81,
    });

    expect(Array.from(host.branches.keys())).toEqual(['arch-0', 'arch-1']);
    expect(host.rollbacks).toHaveLength(1);
    expect(host.rollbacks[0]?.branchId).toBe('arch-0');
    expect(host.recordedAntiPatterns).toHaveLength(1);
    expect(host.specQueries).toHaveLength(1);
    expect(host.refactorQueries).toHaveLength(1);
    expect(host.emittedEvents.some((e) => e.kind === 'outer_loop.triggered')).toBe(true);
    expect(host.revokedEndpoints).toHaveLength(5);
    // Leader permissionMode must stay read_only and never see raw massive profiler log content
    for (const env of host.leaderEnvelopes) {
      expect(env.permissionMode).toBe('read_only');
      expect(env.perTurnPrompt).not.toContain('msprof-raw-50mb.log');
    }
  });

  it('ablation enableOuterLoop=false strictly prevents creating new branches', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const host = createScriptedHost({
      totalEvals: 20,
      subagentHandler: async () => ({ outputText: 'Tuned kernel' }),
      profileHandler: async (_b, idx) => makeProfileResult(idx === 1 ? 80 : 79.5),
      leaderHandler: async (_env, callIdx) => {
        if (callIdx === 1) {
          return {
            decision: {
              action: 'dispatch_inner',
              reason: 'Initial impl',
              taskBrief: { loopKind: 'initial_impl', objective: 'Init', ragSnippets: [], constraints: [] },
            },
          };
        }
        if (callIdx === 2) {
          // Even if Leader tries to trigger outer refactor, guardrail must keep it on arch-0
          return {
            decision: {
              action: 'trigger_outer_refactor',
              newBranchName: 'arch-1',
              reason: 'Try branching',
              taskBrief: { loopKind: 'outer_refactor', objective: 'Branch out', ragSnippets: [], constraints: [] },
            },
          };
        }
        return {
          decision: { action: 'converge', reason: 'Converged on single branch' },
        };
      },
    });

    const config = strategy.configSchema.parse({
      enableOuterLoop: false,
      enableRag: true,
      stagnationWindowW: 1,
      maxTotalRounds: 5,
    });

    const outcome = await strategy.execute(host.context, config);
    expect(outcome.kind).toBe('candidate_ready');
    expect(Array.from(host.branches.keys())).toEqual(['arch-0']);
    expect(host.emittedEvents.some((e) => e.kind === 'outer_loop.triggered')).toBe(false);
    expect(host.refactorQueries).toHaveLength(0);
  });

  it('ablation enableRag=false makes zero RAG calls even on regression and stagnation', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const host = createScriptedHost({
      totalEvals: 20,
      subagentHandler: async () => ({ outputText: 'Tried change' }),
      // Round 1: 50us, Round 2: 65us (perf regression -> rollback, but no RAG write)
      profileHandler: async (_b, idx) => makeProfileResult(idx === 1 ? 50 : 65),
      leaderHandler: async (_env, callIdx) => {
        if (callIdx === 1) {
          return {
            decision: {
              action: 'dispatch_inner',
              reason: 'Initial',
              taskBrief: { loopKind: 'initial_impl', objective: 'Init', ragSnippets: [], constraints: [] },
            },
          };
        }
        if (callIdx === 2) {
          return {
            decision: {
              action: 'dispatch_inner',
              reason: 'Tune',
              taskBrief: { loopKind: 'inner_tuning', objective: 'Tune', ragSnippets: [], constraints: [] },
            },
          };
        }
        if (callIdx === 3) {
          return {
            decision: {
              action: 'trigger_outer_refactor',
              newBranchName: 'arch-1',
              reason: 'Outer refactor without RAG',
              taskBrief: { loopKind: 'outer_refactor', objective: 'Refactor', ragSnippets: [], constraints: [] },
            },
          };
        }
        return {
          decision: { action: 'converge', reason: 'Done without RAG' },
        };
      },
    });

    const config = strategy.configSchema.parse({
      enableOuterLoop: true,
      enableRag: false,
      stagnationWindowW: 1,
      maxTotalRounds: 6,
    });

    const outcome = await strategy.execute(host.context, config);
    expect(outcome.kind).toBe('candidate_ready');
    expect(host.rollbacks).toHaveLength(1);
    expect(host.specQueries).toHaveLength(0);
    expect(host.refactorQueries).toHaveLength(0);
    expect(host.recordedAntiPatterns).toHaveLength(0);
    expect(host.issuedRelays.every((r) => r.allowRag === false)).toBe(true);
  });

  it('supports checkpoint resume after mid-run abort without re-executing completed round 1', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const executedSubagentRounds: number[] = [];

    const host = createScriptedHost({
      totalEvals: 20,
      subagentHandler: async (env, callIdx) => {
        const roundMatch = env.perTurnPrompt.match(/Round (\d+)/);
        executedSubagentRounds.push(Number(roundMatch?.[1] ?? callIdx));

        if (callIdx === 2) {
          // Abort mid-turn during round 2 in the first execution
          return {
            outputText: 'Interrupted mid-turn',
            onWaitBeforeFinish: async () => {
              await strategy.onAbort({
                code: 'user_paused',
                message: 'User paused during round 2',
              });
            },
          };
        }

        return { outputText: `Completed subagent call ${callIdx}` };
      },
      profileHandler: async (_b, idx) => makeProfileResult(idx === 1 ? 80 : 40),
      leaderHandler: async (_env, callIdx) => {
        if (callIdx <= 3) {
          return {
            decision: {
              action: 'dispatch_inner',
              reason: `Step ${callIdx}`,
              taskBrief: {
                loopKind: callIdx === 1 ? 'initial_impl' : 'inner_tuning',
                objective: `Step ${callIdx}`,
                ragSnippets: [],
                constraints: [],
              },
            },
          };
        }
        return {
          decision: { action: 'converge', reason: 'Finished after resume' },
        };
      },
    });

    const config = strategy.configSchema.parse({ maxTotalRounds: 6 });

    // Run 1: finishes round 1 (saves checkpoint), aborts during round 2
    const interruptedOutcome = await strategy.execute(host.context, config);
    expect(interruptedOutcome).toEqual({ kind: 'interrupted', checkpointSaved: true });
    expect(executedSubagentRounds).toEqual([1, 2]);
    expect(host.snapshots).toHaveLength(1);

    // Run 2: resume with fresh AbortController; must NOT repeat round 1
    host.resetAbortController();
    const resumedCtx = host.makeContext();
    const finalOutcome = await strategy.execute(resumedCtx, config);

    expect(finalOutcome.kind).toBe('candidate_ready');
    if (finalOutcome.kind !== 'candidate_ready') throw new Error('expected candidate_ready');
    expect(finalOutcome.metricsSummary.medianLatencyUs).toBe(40);
    // Round 1 ran only once across both executions; round 2 resumed cleanly and completed
    expect(executedSubagentRounds).toEqual([1, 2, 2]);
    expect(host.snapshots).toHaveLength(2);
    expect(host.specQueries).toHaveLength(1);
  });

  it('prioritizes rework_fix TaskBrief on Stage 3 rejection and blocks premature converge', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const host = createScriptedHost({
      totalEvals: 20,
      subagentHandler: async () => ({ outputText: 'Fixed semantic audit violation' }),
      profileHandler: async (_b, idx) => makeProfileResult(idx === 1 ? 45 : 46),
      leaderHandler: async (_env, callIdx) => {
        if (callIdx === 1) {
          return {
            decision: {
              action: 'dispatch_inner',
              reason: 'Initial impl',
              taskBrief: { loopKind: 'initial_impl', objective: 'Init', ragSnippets: [], constraints: [] },
            },
          };
        }
        if (callIdx === 2) {
          return { decision: { action: 'converge', reason: 'First delivery' } };
        }
        if (callIdx === 3) {
          // Even if Leader prematurely asks to converge on rework, guardLeaderDecision forces rework_fix
          return { decision: { action: 'converge', reason: 'Attempt premature converge' } };
        }
        return { decision: { action: 'converge', reason: 'Rework fixed and verified' } };
      },
    });

    const cfg = strategy.configSchema.parse({ maxTotalRounds: 6 });
    const initialOutcome = await strategy.execute(host.context, cfg);
    expect(initialOutcome.kind).toBe('candidate_ready');
    if (initialOutcome.kind !== 'candidate_ready') throw new Error('expected candidate_ready');

    const reworkCtx = host.makeContext({
      stageRevision: 2,
      reworkDiagnostic: {
        attempt: 1,
        candidateRef: initialOutcome.candidateRef,
        failedGates: ['semantic_audit'],
        deterministicFindings: { measuredLatencyUs: 45 },
        semanticAuditFindings: {
          verdict: 'reject',
          violations: [
            {
              rule: 'input_hardcoding',
              file: 'op_host/rms_norm_tiling.h',
              explanation: 'Hardcoded 128x4096 shape in host tiling',
            },
          ],
        },
        rawReportRef: 'stage3/rejection-1.json',
      },
    });

    const reworkOutcome = await strategy.execute(reworkCtx, cfg);
    expect(reworkOutcome.kind).toBe('candidate_ready');
    if (reworkOutcome.kind !== 'candidate_ready') throw new Error('expected candidate_ready');
    expect(reworkOutcome.candidateRef).not.toBe(initialOutcome.candidateRef);
    expect(host.subagentEnvelopes[1]?.perTurnPrompt).toContain('Loop Kind: rework_fix');
    expect(host.subagentEnvelopes[1]?.perTurnPrompt).toContain('input_hardcoding');
  });

  it('injects ForgeKernel msprof trace table, Roofline floor, reflect summary, part k of n exemption, and constant_output_flag into leader-subagent-dual-loop', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const host = createScriptedHost({
      totalEvals: 30,
      subagentHandler: async (_env, callIdx) => {
        if (callIdx === 2) {
          // part 1 of 2 with slower latency (55us vs 50us) -> exempted from rollback!
          return {
            outputText: 'Restructured UB queue layout part 1 of 2',
            structuredOutput: {
              changeSummary: 'Restructured UB queue layout part 1 of 2',
              packageProgress: { k: 1, n: 2 },
            },
          };
        }
        if (callIdx === 3) {
          // part 2 of 2 improves latency (30us < 50us) -> promoted!
          return {
            outputText: 'Completed double-buffered loop part 2 of 2',
            structuredOutput: {
              changeSummary: 'Completed double-buffered loop part 2 of 2',
              packageProgress: { k: 2, n: 2 },
            },
          };
        }
        return { outputText: `Tuning edit ${callIdx}` };
      },
      verifyHandler: async (_branchId, verifyIdx) => {
        // Rounds 1..3 pass accuracy; rounds 4..6 fail identically to trigger constant_output_flag!
        if (verifyIdx <= 3) {
          return makeDefaultVerifyResult(true);
        }
        return makeDefaultVerifyResult(false);
      },
      profileHandler: async (_branchId, profileIdx) => {
        const lats = [50, 55, 30];
        return makeProfileResult(lats[profileIdx - 1] ?? 30);
      },
      leaderHandler: async (_env, callIdx) => {
        if (callIdx <= 6) {
          return {
            decision: {
              action: 'dispatch_inner',
              reason: `Step ${callIdx}`,
              taskBrief: {
                loopKind: callIdx === 1 ? 'initial_impl' : 'inner_tuning',
                objective: `Step ${callIdx}`,
                ragSnippets: [],
                constraints: [],
              },
            },
          };
        }
        return {
          decision: { action: 'converge', reason: 'Observed diagnostics and converged' },
        };
      },
    });

    const config = strategy.configSchema.parse({
      maxTotalRounds: 8,
      stagnationWindowW: 5,
      enableMultiFidelity: false,
      enableFailureTriage: false,
    });
    const outcome = await strategy.execute(host.context, config);

    expect(outcome.kind).toBe('candidate_ready');
    if (outcome.kind !== 'candidate_ready') throw new Error('expected candidate_ready');
    expect(outcome.metricsSummary.medianLatencyUs).toBe(30);

    // Part 1 of 2 (round 2) was exempted from rollback; only rounds 4..6 rolled back!
    expect(host.rollbacks).toHaveLength(3);

    // Leader static brief specifies msprof attribution priority.
    const staticBrief = host.leaderEnvelopes[0]?.staticBriefMarkdown ?? '';
    expect(staticBrief).toContain('msprof Attribution Priority');
    expect(staticBrief).toContain('sanitizerZeroError');

    // Subsequent Leader prompts contain objective msprof trace table, Roofline floor, [dead end], and constant_output_flag!
    const finalLeaderPrompt = host.leaderEnvelopes[6]?.perTurnPrompt ?? '';
    expect(finalLeaderPrompt).toContain(
      '| Round | Branch | Decisions | lat_us | etaHw | Cube% | Vec% | MTE% | Scalar% | Bubble% | MemAmp | Verdict |',
    );
    expect(finalLeaderPrompt).toContain('t_floor_us');
    expect(finalLeaderPrompt).toContain('[dead end]');
    expect(finalLeaderPrompt).toContain('constant_output_flag');
  });
});

describe('Wave 2 DRDebug triage, KernelBrain multi-fidelity, and K-Search parallel exploration', () => {
  it('classifyFailure and decideTriageAction classify all failure modes and bound debug_resume retries', () => {
    const okBuild: BuildResult = {
      ok: true,
      durationMs: 10,
      exitCode: 0,
      diagnostics: [],
      rawLogRef: 'b.log',
    };
    const failBuild: BuildResult = {
      ok: false,
      durationMs: 10,
      exitCode: 1,
      diagnostics: [{ severity: 'error', file: 'k.cpp', line: 12, message: 'undeclared id' }],
      rawLogRef: 'b-fail.log',
    };
    expect(classifyFailure({ build: failBuild })).toBe('compile_error');
    expect(classifyFailure({ build: okBuild, timedOut: true })).toBe('timeout');

    const sanitizerFail = makeDefaultVerifyResult(true);
    sanitizerFail.ok = false;
    sanitizerFail.sanitizer = {
      passed: false,
      zeroError: false,
      issueCount: 1,
      issues: [{ kind: 'out_of_bounds', message: 'UB overflow', sourceLocation: 'k.cpp:44' }],
    };
    expect(classifyFailure({ build: okBuild, verify: sanitizerFail })).toBe('memory_violation');

    const nearMissFinite = makeDefaultVerifyResult(false); // worstMaxRelError=0.25 < 0.5
    expect(classifyFailure({ build: okBuild, verify: nearMissFinite })).toBe('near_miss_accuracy');

    const boundaryOnlyFail = makeDefaultVerifyResult(false);
    boundaryOnlyFail.accuracy.worstMaxRelError = 0.8;
    boundaryOnlyFail.accuracy.failedCaseIds = ['case-tail-17'];
    expect(classifyFailure({ build: okBuild, verify: boundaryOnlyFail })).toBe('near_miss_accuracy');

    const nanFail = makeDefaultVerifyResult(false);
    nanFail.accuracy.cases[0]!.hasNanOrInf = true;
    expect(classifyFailure({ build: okBuild, verify: nanFail })).toBe('systematic_accuracy');

    const collapseFail = makeDefaultVerifyResult(false);
    collapseFail.accuracy.worstMaxRelError = 1.0;
    collapseFail.accuracy.failedCaseIds = ['case-128x4096'];
    expect(classifyFailure({ build: okBuild, verify: collapseFail })).toBe('systematic_accuracy');

    const regressedProfile = makeProfileResult(65);
    expect(
      classifyFailure({
        build: okBuild,
        verify: makeDefaultVerifyResult(true),
        profile: regressedProfile,
        previousBestUs: 40,
      }),
    ).toBe('perf_regression');
    expect(
      classifyFailure({
        build: okBuild,
        verify: makeDefaultVerifyResult(true),
        profile: makeProfileResult(35),
        previousBestUs: 40,
      }),
    ).toBeUndefined();

    expect(
      decideTriageAction({
        failureClass: 'compile_error',
        consecutiveDebugRetries: 0,
        maxDebugRetries: 2,
        enableFailureTriage: true,
        hasResumeSession: true,
      }),
    ).toBe('debug_resume');
    expect(
      decideTriageAction({
        failureClass: 'near_miss_accuracy',
        consecutiveDebugRetries: 1,
        maxDebugRetries: 2,
        enableFailureTriage: true,
        hasResumeSession: true,
      }),
    ).toBe('debug_resume');
    expect(
      decideTriageAction({
        failureClass: 'memory_violation',
        consecutiveDebugRetries: 2,
        maxDebugRetries: 2,
        enableFailureTriage: true,
        hasResumeSession: true,
      }),
    ).toBe('revert_and_replan');
    expect(
      decideTriageAction({
        failureClass: 'systematic_accuracy',
        consecutiveDebugRetries: 0,
        maxDebugRetries: 2,
        enableFailureTriage: true,
        hasResumeSession: true,
        canOuterRefactor: true,
      }),
    ).toBe('outer_refactor');
    expect(
      decideTriageAction({
        failureClass: 'compile_error',
        consecutiveDebugRetries: 0,
        maxDebugRetries: 2,
        enableFailureTriage: false,
        hasResumeSession: true,
      }),
    ).toBe('revert_and_replan');
  });

  it('DRDebug preserves worktree on compile_error debug_resume with resumeSessionId, then rolls back and records anti-pattern (including compile_error) when retries exhaust', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const host = createScriptedHost({
      totalEvals: 30,
      buildHandler: async (_branchId, callIdx) => {
        // Round 1 succeeds; Rounds 2, 3, 4 fail compile_error (2 debug_resume + 1 exhausted revert); Round 5 succeeds.
        if (callIdx === 1 || callIdx === 5) {
          return { ok: true, durationMs: 10, exitCode: 0, diagnostics: [], rawLogRef: 'ok.log' };
        }
        return {
          ok: false,
          durationMs: 10,
          exitCode: 1,
          diagnostics: [
            { severity: 'error', file: 'op_kernel/rms_norm.cpp', line: 42, message: 'missing semicolon' },
          ],
          rawLogRef: `build-fail-${callIdx}.log`,
        };
      },
      profileHandler: async (_b, idx) => makeProfileResult(idx === 1 ? 60 : 40),
      leaderHandler: async (_env, callIdx) => {
        if (callIdx <= 2) {
          return {
            decision: {
              action: 'dispatch_inner',
              reason: `Step ${callIdx}`,
              taskBrief: {
                loopKind: callIdx === 1 ? 'initial_impl' : 'inner_tuning',
                objective: `Implement/tune step ${callIdx}`,
                ragSnippets: [],
                constraints: [],
              },
            },
          };
        }
        if (callIdx === 3) {
          return {
            decision: {
              action: 'dispatch_inner',
              reason: 'Replan after exhausted compile_error',
              taskBrief: {
                loopKind: 'inner_tuning',
                objective: 'Cleanly re-implement vector loop',
                ragSnippets: [],
                constraints: [],
              },
            },
          };
        }
        return { decision: { action: 'converge', reason: 'Recovered and converged' } };
      },
      subagentHandler: async (_env, callIdx) => ({
        outputText: `Subagent attempt ${callIdx}`,
        structuredOutput: { changeSummary: `Edit attempt ${callIdx}` },
      }),
    });

    const cfg = strategy.configSchema.parse({
      enableOuterLoop: false,
      enableFailureTriage: true,
      maxDebugRetries: 2,
      maxTotalRounds: 8,
    });
    const outcome = await strategy.execute(host.context, cfg);
    expect(outcome.kind).toBe('candidate_ready');

    // Call 2 failed compile -> debug_resume -> Call 3 received resumeSessionId='sub-sess-2' and triageFeedback
    expect(host.subagentEnvelopes[2]?.resumeSessionId).toBe('sub-sess-2');
    expect(host.subagentEnvelopes[2]?.perTurnPrompt).toContain('DRDebug Failure Triage');
    expect(host.subagentEnvelopes[2]?.perTurnPrompt).toContain('op_kernel/rms_norm.cpp:42');
    // Call 4 received resumeSessionId='sub-sess-3'
    expect(host.subagentEnvelopes[3]?.resumeSessionId).toBe('sub-sess-3');
    // Call 4 exhausted retries -> rolled back once, cleared resumeSessionId for Call 5, recorded compile_error anti-pattern
    expect(host.rollbacks).toHaveLength(1);
    expect(host.subagentEnvelopes[4]?.resumeSessionId).toBeUndefined();
    expect(host.recordedAntiPatterns).toHaveLength(1);
    expect(host.recordedAntiPatterns[0]?.failureClass).toBe('compile_error');

    const cp = host.getCheckpoint<LeaderStrategyCheckpoint>();
    expect(cp?.deadEndDirections).toHaveLength(1);
    expect(cp?.triageHistory.map((t) => t.action)).toEqual([
      'debug_resume',
      'debug_resume',
      'revert_and_replan',
    ]);
  });

  it('KernelBrain multi-fidelity funnel prunes Rung 0 and Rung 1 early and records rungStats in publicSnapshot', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const host = createScriptedHost({
      totalEvals: 30,
      buildHandler: async (_b, callIdx) => ({
        ok: callIdx !== 1, // Round 1 fails Rung 0 compile
        durationMs: 10,
        exitCode: callIdx !== 1 ? 0 : 1,
        diagnostics: callIdx !== 1 ? [] : [{ severity: 'error', file: 'k.cpp', message: 'syntax error' }],
        rawLogRef: 'build.log',
      }),
      verifyHandler: async (_b, verifyIdx) => {
        // verifyIdx 1 = Round 2 Rung 1 smoke -> FAIL! (no Rung 2 or Rung 3)
        // verifyIdx 2 = Round 3 Rung 1 smoke -> PASS
        // verifyIdx 3 = Round 3 Rung 2 full -> PASS
        return makeDefaultVerifyResult(verifyIdx !== 1);
      },
      profileHandler: async () => makeProfileResult(35),
      leaderHandler: async (_env, callIdx) => {
        if (callIdx <= 3) {
          return {
            decision: {
              action: 'dispatch_inner',
              reason: `Step ${callIdx}`,
              taskBrief: {
                loopKind: 'initial_impl',
                objective: `Kernel attempt ${callIdx}`,
                ragSnippets: [],
                constraints: [],
              },
            },
          };
        }
        return { decision: { action: 'converge', reason: 'Passed all rungs' } };
      },
      subagentHandler: async (_env, idx) => ({ outputText: `Attempt ${idx}` }),
    });

    const cfg = strategy.configSchema.parse({
      enableMultiFidelity: true,
      enableFailureTriage: false, // immediate prune on each round to test funnel cleanly
      maxTotalRounds: 6,
    });
    const outcome = await strategy.execute(host.context, cfg);
    expect(outcome.kind).toBe('candidate_ready');

    // Verify exact multi-fidelity toolchain options passed
    expect(host.verifyCallsWithOpts).toHaveLength(3);
    expect(host.verifyCallsWithOpts[0]?.opts).toEqual({
      smokeOnly: true,
      skipSanitizer: true,
      maxRung: 'rung1_smoke',
    });
    expect(host.verifyCallsWithOpts[1]?.opts).toEqual({
      smokeOnly: true,
      skipSanitizer: true,
      maxRung: 'rung1_smoke',
    });
    expect(host.verifyCallsWithOpts[2]?.opts).toEqual({
      smokeOnly: false,
      maxRung: 'rung2_full_verify',
    });
    expect(host.profileCallsWithOpts).toHaveLength(1);
    expect(host.profileCallsWithOpts[0]?.opts).toEqual({ maxRung: 'rung3_profile' });

    const cp = host.getCheckpoint<LeaderStrategyCheckpoint>();
    const snap = Stage2PublicSnapshotSchema.parse(cp?.publicSnapshot);
    expect(snap.rungStats).toEqual({
      rung0Attempted: 3,
      rung0Passed: 2,
      rung1Passed: 1,
      rung2Passed: 1,
      rung3Passed: 1,
      earlyPrunedCount: 2,
    });
  });

  it('K-Search computes UCB branch priority, executes parallelBranches>1 via Promise.allSettled, and injects ASCENDEVOLVE crossover + anti-patterns + dead-ends into Subagent prompts', async () => {
    expect(
      computeBranchPriority(
        { status: 'pruned', attempts: 2, stagnationCount: 0, bestLatencyUs: 30 },
        30,
        5,
      ),
    ).toBe(Number.NEGATIVE_INFINITY);
    const fastScore = computeBranchPriority(
      { status: 'open', attempts: 2, stagnationCount: 0, bestLatencyUs: 30 },
      30,
      5,
    );
    const slowStagScore = computeBranchPriority(
      { status: 'stagnated', attempts: 2, stagnationCount: 3, bestLatencyUs: 80 },
      30,
      5,
    );
    expect(fastScore).toBeGreaterThan(slowStagScore);

    let inFlight = 0;
    let maxInFlight = 0;
    let arch1VerifyCalls = 0;
    const strategy = new LeaderSubagentDualLoopStrategy();
    const host = createScriptedHost({
      totalEvals: 40,
      maxBranchesK: 4,
      antiPatternSnippets: [
        {
          id: 'ap-unaligned-ub',
          collection: 'anti_patterns',
          title: 'Unaligned DataCopy',
          content: 'Never issue DataCopy with non-32B stride.',
          failureClass: 'memory_violation',
        },
      ],
      subagentHandler: async (env, callIdx) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 15));
        inFlight -= 1;
        const isArch0 = env.workingDirectory.endsWith('arch-0');
        return {
          outputText: isArch0
            ? `Vectorized 4-row ping-pong on arch-0 (#${callIdx})`
            : `Cube-assisted split on arch-1 (#${callIdx})`,
        };
      },
      verifyHandler: async (branchId) => {
        // Make arch-1 fail verify once on wave 1 so a dead-end is recorded, while arch-0 succeeds!
        if (branchId === 'arch-1') {
          arch1VerifyCalls += 1;
          if (arch1VerifyCalls === 1) {
            return makeDefaultVerifyResult(false);
          }
        }
        return makeDefaultVerifyResult(true);
      },
      profileHandler: async (branchId) =>
        makeProfileResult(branchId === 'arch-0' ? 28 : 42, {
          primaryBottleneck: branchId === 'arch-0' ? 'balanced' : 'memory_gm_ub',
        }),
      leaderHandler: async (_env, callIdx) => {
        if (callIdx <= 2) {
          return {
            decision: {
              action: 'dispatch_inner',
              reason: `Parallel wave ${callIdx}`,
              taskBrief: {
                loopKind: callIdx === 1 ? 'initial_impl' : 'inner_tuning',
                objective: `Parallel step ${callIdx}`,
                ragSnippets: [],
                constraints: [],
              },
            },
          };
        }
        return { decision: { action: 'converge', reason: 'Best parallel branch converged' } };
      },
    });

    const cfg = strategy.configSchema.parse({
      parallelBranches: 2,
      enableMultiFidelity: true,
      enableFailureTriage: false,
      enableCrossBranchCrossover: true,
      maxBranchesK: 4,
      maxTotalRounds: 6,
    });
    const outcome = await strategy.execute(host.context, cfg);

    expect(outcome.kind).toBe('candidate_ready');
    expect(maxInFlight).toBe(2);
    expect(Array.from(host.branches.keys())).toEqual(['arch-0', 'arch-1']);
    expect(host.antiPatternQueries.length).toBeGreaterThanOrEqual(1);

    // Wave 2 Subagent on arch-1 must receive crossoverHints from arch-0, dead-ends, and anti-patterns!
    const arch1Wave2 = host.subagentEnvelopes.filter((e) =>
      e.workingDirectory.endsWith('arch-1'),
    )[1];
    expect(arch1Wave2?.perTurnPrompt).toContain('Cross-Branch Best Mechanisms (ASCENDEVOLVE Crossover)');
    expect(arch1Wave2?.perTurnPrompt).toContain('arch-0');
    expect(arch1Wave2?.perTurnPrompt).toContain('Known Anti-Patterns to Avoid');
    expect(arch1Wave2?.perTurnPrompt).toContain('ap-unaligned-ub');
    expect(arch1Wave2?.perTurnPrompt).toContain('Dead-End Directions');

    const cp = host.getCheckpoint<LeaderStrategyCheckpoint>();
    const pub = Stage2PublicSnapshotSchema.parse(cp?.publicSnapshot);
    expect(pub.branches).toHaveLength(2);
    expect(pub.deadEnds?.length).toBeGreaterThanOrEqual(1);
  });

  it('fixes the wave baseline in plan order even when arch-1 finishes first', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const host = createScriptedHost({
      totalEvals: 40,
      maxBranchesK: 4,
      subagentHandler: async (env) => {
        // arch-1 completes first, but plan order (arch-0) must own the baseline.
        await new Promise((resolve) =>
          setTimeout(resolve, env.workingDirectory.endsWith('arch-0') ? 30 : 5),
        );
        return { outputText: 'optimized kernel' };
      },
      verifyHandler: async () => makeDefaultVerifyResult(true),
      profileHandler: async (branchId) =>
        makeProfileResult(branchId === 'arch-0' ? 10 : 5),
      leaderHandler: async (_env, callIdx) =>
        callIdx <= 2
          ? {
              decision: {
                action: 'dispatch_inner',
                reason: `Parallel wave ${callIdx}`,
                taskBrief: {
                  loopKind: callIdx === 1 ? 'initial_impl' : 'inner_tuning',
                  objective: `Parallel step ${callIdx}`,
                  ragSnippets: [],
                  constraints: [],
                },
              },
            }
          : { decision: { action: 'converge', reason: 'Converged' } },
    });
    const cfg = strategy.configSchema.parse({
      parallelBranches: 2,
      enableMultiFidelity: true,
      enableFailureTriage: false,
      maxBranchesK: 4,
      maxTotalRounds: 3,
    });
    const outcome = await strategy.execute(host.context, cfg);
    expect(outcome.kind).toBe('candidate_ready');
    if (outcome.kind !== 'candidate_ready') {
      return;
    }
    expect(host.persistBaselineCalls[0]).toBe(10);
    expect(host.getFixedBaseline()).toEqual({
      baselineLatencyUs: 10,
      firstCandidateLatencyUs: 10,
    });
    expect(outcome.metricsSummary.medianLatencyUs).toBe(5);
    expect(outcome.metricsSummary.speedupVsBase).toBe(2);
    expect(outcome.metricsSummary.gainVsFirst).toBe(2);
    const finalCandidateEvent = [...host.emittedEvents]
      .reverse()
      .find(
        (event) =>
          event.kind === 'candidate.committed' &&
          event.metrics?.medianLatencyUs === 5,
      );
    expect(finalCandidateEvent?.metrics?.speedupVsBase).toBe(2);
    expect(finalCandidateEvent?.metrics?.roofline?.speedup).toBe(2);
    expect(finalCandidateEvent?.metrics?.roofline?.gainOpt).toBe(2);
  });
});


describe('SingleHarnessBaselineStrategy fixed baseline', () => {
  it('keeps the first valid sample as denominator for a later 5us candidate', async () => {
    let profileCalls = 0;
    const strategy = new SingleHarnessBaselineStrategy();
    const host = createScriptedHost({
      totalEvals: 10,
      subagentHandler: async () => ({ outputText: 'optimized kernel' }),
      profileHandler: async () => {
        profileCalls += 1;
        return makeProfileResult(profileCalls === 1 ? 10 : 5);
      },
    });
    const config = strategy.configSchema.parse({ maxRounds: 2, localEvalQuotaPerRound: 3 });
    const outcome = await strategy.execute(host.context, config);
    expect(outcome.kind).toBe('candidate_ready');
    if (outcome.kind !== 'candidate_ready') {
      return;
    }
    expect(outcome.metricsSummary.medianLatencyUs).toBe(5);
    expect(outcome.metricsSummary.speedupVsBase).toBe(2);
    expect(outcome.metricsSummary.gainVsFirst).toBe(2);
    const finalCandidateEvent = [...host.emittedEvents]
      .reverse()
      .find(
        (event) =>
          event.kind === 'candidate.committed' &&
          event.metrics?.medianLatencyUs === 5,
      );
    expect(finalCandidateEvent?.metrics?.speedupVsBase).toBe(2);
    expect(finalCandidateEvent?.metrics?.roofline?.speedup).toBe(2);
    expect(finalCandidateEvent?.metrics?.roofline?.gainOpt).toBe(2);
  });
});

describe('resolveStage2Config', () => {
  it('shares one resolver across defaults, explicit false and capability clamping', async () => {
    const { resolveStage2Config, createDefaultStage2Registry } = await import('../src/index.js');
    const registry = createDefaultStage2Registry();
    const leader = resolveStage2Config(registry, 'leader-subagent-dual-loop', {
      enableMultiFidelity: true,
      parallelBranches: 3,
    });
    expect(leader.effective).toMatchObject({ enableMultiFidelity: true, parallelBranches: 3 });
    expect(leader.adjustments).toEqual([]);

    const explicitOff = resolveStage2Config(registry, 'leader-subagent-dual-loop', {
      enableMultiFidelity: false,
    });
    expect(explicitOff.effective).toMatchObject({ enableMultiFidelity: false });

    const baseline = resolveStage2Config(registry, 'baseline-single', {
      parallelBranches: 4,
      enableMultiFidelity: true,
      unknownOption: 1,
    });
    expect(baseline.effective).not.toHaveProperty('parallelBranches');
    expect(baseline.requested.parallelBranches).toBe(4);
    expect(baseline.adjustments.join(';')).toContain('unsupported option');
    expect(baseline.adjustments.join(';')).toContain('parallelBranches');

    const forge = resolveStage2Config(registry, 'forge-ascend-loop', {
      parallelBranches: 4,
    });
    expect(forge.effective).toMatchObject({ parallelBranches: 1 });
    expect(forge.requested.parallelBranches).toBe(4);
    expect(forge.adjustments.join(';')).toContain('clamped');

    const capped = resolveStage2Config(registry, 'leader-subagent-dual-loop', {
      parallelBranches: 4,
      maxBranchesK: 2,
    });
    expect(capped.effective).toMatchObject({ parallelBranches: 2 });
    expect(capped.requested.parallelBranches).toBe(4);
    expect(capped.adjustments.join(';')).toContain('maxBranchesK=2');

    expect(() =>
      resolveStage2Config(
        registry,
        'leader-subagent-dual-loop',
        { strategyOptions: { wrongOpt: true } },
        'strict',
      ),
    ).toThrow(/Unsupported Stage 2 option "wrongOpt"/);
  });
});

describe('tool/infrastructure failure separation', () => {
  it('baseline verify tool failure yields retryable tool_error without rollback or anti-pattern', async () => {
    const strategy = new SingleHarnessBaselineStrategy();
    const host = createScriptedHost({
      totalEvals: 10,
      subagentHandler: async () => ({ outputText: 'Edited kernel' }),
      verifyHandler: async () => ({
        ...makeDefaultVerifyResult(false),
        failureSource: 'tool',
        toolFailure: { phase: 'verify', reason: 'ssh: connect to host: Connection timed out' },
      }),
    });
    const outcome = await strategy.execute(
      host.context,
      strategy.configSchema.parse({ maxRounds: 2, localEvalQuotaPerRound: 2 }),
    );
    expect(outcome).toMatchObject({
      kind: 'failed',
      errorCode: 'TOOLCHAIN_TOOL_ERROR',
      retryable: true,
    });
    expect(host.rollbacks).toHaveLength(0);
    expect(host.recordedAntiPatterns).toHaveLength(0);
    expect(host.profileCallsWithOpts).toHaveLength(0);
    expect(
      host.emittedEvents.some((e) => e.kind === 'branch.rolled_back'),
    ).toBe(false);
  });

  it('subagent build tool failure emits tool_error and preserves the working tree', async () => {
    const host = createScriptedHost({
      subagentHandler: async () => ({ outputText: 'Edited kernel' }),
      buildHandler: async () => ({
        ok: false,
        durationMs: 10,
        exitCode: 255,
        diagnostics: [],
        rawLogRef: 'stage2/logs/build-tool.log',
        failureSource: 'tool',
        toolFailure: { phase: 'build', reason: 'ssh connection reset' },
      }),
    });
    const branch = await host.context.workspace.createBranch('arch-tool', undefined);
    const brief = {
      briefId: 'brief-tool',
      branchId: branch.branchId,
      loopKind: 'initial_impl' as const,
      objective: 'Implement RmsNorm',
      ragSnippets: [],
      constraints: [],
      maxLocalEvalBudget: 2,
    };
    const result = await runSubagentBrief(
      host.context,
      brief,
      LeaderSubagentConfigSchema.parse({ maxRounds: 1 }),
      { round: 1, branchWorkspace: branch, pendingSteering: [] },
    );
    expect(result.summary.outcome).toBe('tool_error');
    expect(result.summary.toolFailure).toEqual({
      phase: 'build',
      reason: 'ssh connection reset',
    });
    expect(result.summary.evalsConsumed).toBe(0);
    expect(result.deadEndRecorded).toBeUndefined();
    expect(host.rollbacks).toHaveLength(0);
    expect(host.recordedAntiPatterns).toHaveLength(0);
    expect(host.getBudget().usedEvals).toBe(0);
  });
});

describe('subagent prompt without injectable MCP', () => {
  it('hands A5 evaluation to the host and omits MCP quota/tool claims', () => {
    const prompt = buildSubagentTurnPrompt(
      {
        briefId: 'brief-no-mcp',
        branchId: 'arch-0',
        loopKind: 'initial_impl',
        objective: 'Implement Softmax',
        ragSnippets: [],
        constraints: [],
        maxLocalEvalBudget: 3,
      },
      {
        round: 1,
        worktreePath: '/tmp/branch',
        operatorName: 'Softmax',
        pendingSteering: [],
        hasInjectableMcp: false,
      },
    );
    expect(prompt).not.toContain('Local MCP Eval Budget');
    expect(prompt).toContain('The host will run the authoritative A5 remote build');
    expect(prompt).toContain('Skip local CANN/MCP probing');
  });
});

describe('driver compile failure and failed profile guards', () => {
  it('classifies a trusted driver candidate compile failure as compile_error, not memory_violation', () => {
    const verify: VerifyResult = {
      ...makeDefaultVerifyResult(false),
      failureSource: 'candidate',
      failurePhase: 'compile',
      compileDiagnostics: [
        {
          severity: 'error',
          file: 'op_kernel/softmax_kernel.cpp',
          line: 42,
          column: 7,
          message: "no member named 'NotARealAPI' in namespace 'AscendC'",
        },
      ],
    };
    expect(classifyFailure({ verify })).toBe('compile_error');
  });

  it('does not publish sampling or promote a candidate when profile.ok is false', async () => {
    const host = createScriptedHost({
      subagentHandler: async () => ({ outputText: 'Edited kernel' }),
      profileHandler: async () => ({
        ...makeProfileResult(1),
        ok: false,
        failureSource: 'candidate',
        failurePhase: 'compile',
        compileDiagnostics: [
          {
            severity: 'error',
            file: 'op_kernel/softmax_kernel.cpp',
            line: 42,
            column: 7,
            message: "no member named 'NotARealAPI' in namespace 'AscendC'",
          },
        ],
      }),
    });
    const branch = await host.context.workspace.createBranch('arch-profile-fail', undefined);
    const result = await runSubagentBrief(
      host.context,
      {
        briefId: 'brief-profile-fail',
        branchId: branch.branchId,
        loopKind: 'initial_impl' as const,
        objective: 'Implement Softmax',
        ragSnippets: [],
        constraints: [],
        maxLocalEvalBudget: 2,
      },
      LeaderSubagentConfigSchema.parse({ maxRounds: 1 }),
      { round: 1, branchWorkspace: branch, pendingSteering: [] },
    );
    expect(result.summary.outcome).not.toBe('promoted');
    expect(result.failureClass).toBe('compile_error');
    expect(result.promotedSnapshot).toBeUndefined();
    expect(host.snapshots).toHaveLength(0);
    expect(host.emittedEvents.some((e) => e.kind === 'profiling.collected')).toBe(false);
    expect(host.emittedEvents.some((e) => e.kind === 'candidate.committed')).toBe(false);
  });
});

describe('trusted driver compile diagnostics in feedback and RAG writeback', () => {
  const compileVerify = (): VerifyResult => ({
    ...makeDefaultVerifyResult(false),
    failureSource: 'candidate',
    failurePhase: 'compile',
    failureExitCode: 1,
    compileDiagnostics: [
      {
        severity: 'error',
        file: 'op_kernel/softmax_kernel.cpp',
        line: 42,
        column: 7,
        message: "no member named 'NotARealAPI' in namespace 'AscendC'",
      },
    ],
  });

  it('builds a debug_resume prompt from the real compile diagnostics', async () => {
    const host = createScriptedHost({
      subagentHandler: async () => ({ outputText: 'Edited kernel' }),
      verifyHandler: async () => compileVerify(),
    });
    const branch = await host.context.workspace.createBranch('arch-compile-resume', undefined);
    const result = await runSubagentBrief(
      host.context,
      {
        briefId: 'brief-compile-resume',
        branchId: branch.branchId,
        loopKind: 'initial_impl' as const,
        objective: 'Implement Softmax',
        ragSnippets: [],
        constraints: [],
        maxLocalEvalBudget: 2,
      },
      LeaderSubagentConfigSchema.parse({ maxRounds: 2, maxDebugRetries: 2 }),
      { round: 1, branchWorkspace: branch, pendingSteering: [] },
    );
    expect(result.summary.outcome).toBe('build_failed');
    expect(result.triageAction).toBe('debug_resume');
    expect(result.triageFeedback).toContain('softmax_kernel.cpp');
    expect(result.triageFeedback).toContain("NotARealAPI");
    expect(result.triageFeedback).not.toContain('msSanitizer');
    expect(result.triageFeedback).not.toContain('Double-Golden');
    expect(host.snapshots).toHaveLength(0);
  });

  it('writes anti-patterns from compile diagnostics after debug retries are exhausted', async () => {
    const host = createScriptedHost({
      ragEnabled: true,
      subagentHandler: async () => ({ outputText: 'Edited kernel' }),
      verifyHandler: async () => compileVerify(),
    });
    const branch = await host.context.workspace.createBranch('arch-compile-ap', undefined);
    const result = await runSubagentBrief(
      host.context,
      {
        briefId: 'brief-compile-ap',
        branchId: branch.branchId,
        loopKind: 'initial_impl' as const,
        objective: 'Implement Softmax',
        ragSnippets: [],
        constraints: [],
        maxLocalEvalBudget: 2,
      },
      LeaderSubagentConfigSchema.parse({ maxRounds: 2, maxDebugRetries: 0 }),
      { round: 1, branchWorkspace: branch, pendingSteering: [] },
    );
    expect(result.summary.outcome).toBe('build_failed');
    expect(result.triageAction).not.toBe('debug_resume');
    expect(host.recordedAntiPatterns).toHaveLength(1);
    const anti = host.recordedAntiPatterns[0]!;
    expect(`${anti.symptom} ${anti.rootCause}`).toContain('softmax_kernel.cpp');
    expect(`${anti.symptom} ${anti.rootCause}`).not.toContain('exitCode=0');
    expect(anti.tags ?? []).toContain('compile_failed');
    expect(anti.tags ?? []).not.toContain('accuracy_or_sanitizer_fail');
  });
});
