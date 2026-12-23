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
  type RagSnippet,
  type RagSpecQuery,
  type RejectionDiagnostic,
  type RooflineMetrics,
  type Stage2DomainEvent,
  type StandardAgentEvent,
} from '@multiops/contracts';
import {
  Stage2OutcomeSchema,
  Stage2PublicSnapshotSchema,
  Stage2StrategyRegistry,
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
  computeReopenClosure,
  computeRooflineFloorUs,
  detectConstantOutputError,
  detectSegmentPlateau,
  ForgeAscendConfigSchema,
  ForgeAscendLoopStrategy,
  hasUnresolvedPlaceholders,
  judgePendingPatch,
  pickReadyDecisionBatch,
  renderMsprofTraceTable,
  renderReflectSummary,
  renderRooflineAnalysis,
  type AscendDecisionNode,
  type AscendRoundTraceEntry,
  type ForgeAscendCheckpoint,
} from '../src/forge-ascend/index.js';

function makeNode(
  partial: Partial<AscendDecisionNode> & Pick<AscendDecisionNode, 'id' | 'phase'>,
): AscendDecisionNode {
  return {
    id: partial.id,
    phase: partial.phase,
    action: partial.action ?? `Execute ${partial.id}`,
    purpose: partial.purpose ?? `Optimize ${partial.id}`,
    triggerCondition: partial.triggerCondition ?? 'always',
    cost: partial.cost ?? 'low',
    dependsOn: partial.dependsOn ?? [],
    companions: partial.companions ?? [],
    verifyTag: partial.verifyTag ?? 'msprof',
    status: partial.status ?? 'pending',
    placeholderNote: partial.placeholderNote,
  };
}

function makeContract(overrides?: Partial<FrozenSpecContract>): FrozenSpecContract {
  return {
    schemaVersion: '1.0',
    taskId: 'task-forge-rmsnorm-001',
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
    deliveryMode: { kind: 'budget_optimal' },
    frozenFiles: {
      goldenScriptRelPath: 'golden_reference.py',
      testCasesRelPath: 'test_cases.json',
      manifestSha256: 'a'.repeat(64),
    },
    ...overrides,
  };
}

function makeVerifyResult(passed = true, sanitizerPassed = true): VerifyResult {
  return {
    ok: passed && sanitizerPassed,
    accuracy: {
      passed,
      cases: [
        {
          caseId: 'case-128x4096',
          passed,
          totalElements: 524_288,
          hasNanOrInf: false,
          elementwiseFailCount: passed ? 0 : 64,
          maxRelError: passed ? 2e-4 : 0.35,
          maxAbsError: passed ? 1e-4 : 0.15,
          rmse: passed ? 1.2e-4 : 0.18,
          rmseBaseline: 3e-4,
          errorBalance: 1e-5,
        },
      ],
      worstMaxRelError: passed ? 2e-4 : 0.35,
      worstMaxAbsError: passed ? 1e-4 : 0.15,
      worstRmse: passed ? 1.2e-4 : 0.18,
      worstAbsErrorBalance: 1e-5,
      failedCaseIds: passed ? [] : ['case-128x4096'],
    },
    sanitizer: {
      passed: sanitizerPassed,
      zeroError: sanitizerPassed,
      issueCount: sanitizerPassed ? 0 : 1,
      issues: sanitizerPassed
        ? []
        : [{ kind: 'out_of_bounds', message: 'UB write overflow by 32 bytes' }],
    },
    evalConsumed: 1,
    durationMs: 20,
    rawLogRef: 'stage2/logs/verify.log',
  };
}

function makeProfileResult(
  medianLatencyUs: number,
  options?: {
    etaHw?: number;
    primaryBottleneck?: PrimaryBottleneck;
    cubeUtil?: number;
    vectorUtil?: number;
    scalarRatio?: number;
    mteRatio?: number;
    bubbleRatio?: number;
    memoryAmplification?: number;
  },
): ProfileResult {
  const etaHw = options?.etaHw ?? Math.min(0.95, 25 / medianLatencyUs);
  const speedupVsBase = Number((100 / medianLatencyUs).toFixed(3));
  const gainVsFirst = Number((50 / medianLatencyUs).toFixed(3));
  const primaryBottleneck = options?.primaryBottleneck ?? 'memory_gm_ub';

  const roofline: RooflineMetrics = {
    speedup: speedupVsBase,
    gainOpt: gainVsFirst,
    etaHw,
    computeUtil: etaHw * 0.75,
    bandwidthUtil: etaHw,
    achievedOpsPerSec: 1.5e12,
    achievedBytesPerSec: 6e11,
    operationalIntensity: 2.5,
    ridgePoint: 250,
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
      cubeUtil: options?.cubeUtil ?? 0.0,
      vectorUtil: options?.vectorUtil ?? etaHw * 0.8,
      scalarRatio: options?.scalarRatio ?? 0.08,
      mteRatio: options?.mteRatio ?? 0.52,
      bubbleRatio: options?.bubbleRatio ?? 0.16,
      memoryAmplification: options?.memoryAmplification ?? 1.25,
      primaryBottleneck,
    },
    evalConsumed: 1,
    durationMs: 25,
    rawLogRef: 'stage2/logs/msprof.log',
  };
}

interface ForgeScriptedHostOptions {
  totalEvals?: number;
  maxBranchesK?: number;
  ragEnabled?: boolean;
  stageRevision?: number;
  reworkDiagnostic?: RejectionDiagnostic;
  generatedFiles?: string[];
  antiPatternSnippets?: RagSnippet[];
  contractOverrides?: Partial<FrozenSpecContract>;
  initialCheckpoint?: ForgeAscendCheckpoint;
  leaderHandler: (
    envelope: AgentTaskEnvelope,
    callIndex: number,
  ) => Promise<{
    structuredOutput?: unknown;
    outputText?: string;
    status?: AgentExecutionResult['status'];
    errorCode?: AgentExecutionResult['errorCode'];
    errorMessage?: string;
  }>;
  subagentHandler: (
    envelope: AgentTaskEnvelope,
    callIndex: number,
  ) => Promise<{
    outputText: string;
    structuredOutput?: unknown;
    status?: AgentExecutionResult['status'];
    errorCode?: AgentExecutionResult['errorCode'];
    errorMessage?: string;
    onWaitBeforeFinish?: (session: AgentSessionHandle) => Promise<void>;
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
}

function createForgeScriptedHost(options: ForgeScriptedHostOptions) {
  const branches = new Map<string, BranchWorkspaceHandle>();
  const snapshots: CandidateSnapshot[] = [];
  const rollbacks: Array<{ branchId: string; toCandidateRef: string }> = [];
  const emittedEvents: Stage2DomainEvent[] = [];
  const recordedAntiPatterns: AntiPatternDraft[] = [];
  const specQueries: RagSpecQuery[] = [];
  const refactorQueries: RagBottleneckQuery[] = [];
  const leaderEnvelopes: AgentTaskEnvelope[] = [];
  const subagentEnvelopes: AgentTaskEnvelope[] = [];
  const revokedEndpoints: string[] = [];
  const verifyCallsWithOpts: Array<{ branchId: string; opts?: unknown }> = [];
  const profileCallsWithOpts: Array<{ branchId: string; opts?: unknown }> = [];
  const persistBaselineCalls: number[] = [];
  let fixedBaseline:
    | { baselineLatencyUs: number; firstCandidateLatencyUs: number }
    | undefined;

  const abortController = new AbortController();
  let opaqueCheckpoint: unknown = options.initialCheckpoint;
  let evalsUsed = 0;
  const totalEvals = options.totalEvals ?? 40;
  const maxBranchesK = options.maxBranchesK ?? 4;
  let leaderCalls = 0;
  let subagentCalls = 0;
  let buildCalls = 0;
  let verifyCalls = 0;
  let profileCalls = 0;

  const frozenContract = makeContract(options.contractOverrides);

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

  const leaderHarness: AgentHarnessInstance = {
    instanceId: 'mock-forge-leader',
    presetId: 'claude-code',
    protocolDriver: 'stream-json',
    getCapabilities: () => ({
      supportsSessionResume: true,
      supportsActiveSteering: true,
      supportsStructuredOutput: true,
      supportsMcpInjection: false,
      supportsToolApprovalHooks: false,
    }),
    healthCheck: async () => ({ ok: true }),
    execute: async <TOutput = unknown>(
      envelope: AgentTaskEnvelope,
    ): Promise<AgentSessionHandle<TOutput>> => {
      const idx = ++leaderCalls;
      leaderEnvelopes.push(envelope);
      let aborted = false;

      const session: AgentSessionHandle<TOutput> = {
        dispatchId: envelope.dispatchId,
        events: (async function* (): AsyncIterable<StandardAgentEvent> {
          yield { type: 'session.started', providerSessionId: `leader-sess-${idx}` };
          yield { type: 'turn.terminal', status: aborted ? 'interrupted' : 'completed' };
        })(),
        result: (async (): Promise<AgentExecutionResult<TOutput>> => {
          const res = await options.leaderHandler(envelope, idx);
          if (aborted || envelope.abortSignal.aborted) {
            return { status: 'interrupted', outputText: '' };
          }
          return {
            status: res.status ?? 'completed',
            outputText:
              res.outputText ??
              (res.structuredOutput ? JSON.stringify(res.structuredOutput) : ''),
            structuredOutput: res.structuredOutput as TOutput | undefined,
            providerSessionId: `leader-sess-${idx}`,
            errorCode: res.errorCode,
            errorMessage: res.errorMessage,
          };
        })(),
        abort: async () => {
          aborted = true;
        },
      };
      return session;
    },
  };

  const subagentHarness: AgentHarnessInstance = {
    instanceId: 'mock-forge-subagent',
    presetId: 'codex',
    protocolDriver: 'app-server',
    getCapabilities: () => ({
      supportsSessionResume: true,
      supportsActiveSteering: true,
      supportsStructuredOutput: true,
      supportsMcpInjection: true,
      supportsToolApprovalHooks: true,
    }),
    healthCheck: async () => ({ ok: true }),
    execute: async <TOutput = unknown>(
      envelope: AgentTaskEnvelope,
    ): Promise<AgentSessionHandle<TOutput>> => {
      const idx = ++subagentCalls;
      subagentEnvelopes.push(envelope);
      let aborted = false;

      let session!: AgentSessionHandle<TOutput>;
      const resultPromise = (async (): Promise<AgentExecutionResult<TOutput>> => {
        const res = await options.subagentHandler(envelope, idx);
        if (res.onWaitBeforeFinish) {
          await res.onWaitBeforeFinish(session);
        }
        if (aborted || envelope.abortSignal.aborted) {
          return { status: 'interrupted', outputText: '' };
        }
        return {
          status: res.status ?? 'completed',
          outputText: res.outputText,
          structuredOutput: res.structuredOutput as TOutput | undefined,
          errorCode: res.errorCode,
          errorMessage: res.errorMessage,
        };
      })();

      session = {
        dispatchId: envelope.dispatchId,
        events: (async function* (): AsyncIterable<StandardAgentEvent> {
          yield { type: 'session.started', providerSessionId: `sub-sess-${idx}` };
          yield { type: 'turn.terminal', status: aborted ? 'interrupted' : 'completed' };
        })(),
        result: resultPromise,
        abort: async () => {
          aborted = true;
        },
      };
      return session;
    },
  };

  const ctx: Stage2HostContext = {
    taskId: frozenContract.taskId,
    stageRevision: options.stageRevision ?? 1,
    frozenContract,
    frozenDirReadOnlyPath: '/tmp/frozen',
    reworkDiagnostic: options.reworkDiagnostic,
    abortSignal: abortController.signal,
    workspace: {
      createBranch: async (branchId, fromCandidateRef) => {
        const handle: BranchWorkspaceHandle = {
          branchId,
          worktreePath: `/tmp/wt/${branchId}`,
          baseCandidateRef: fromCandidateRef,
          headCandidateRef: fromCandidateRef,
          createdAt: new Date().toISOString(),
        };
        branches.set(branchId, handle);
        return handle;
      },
      listBranches: async () => Array.from(branches.values()),
      commitCandidate: async (branchId, meta) => {
        const snap: CandidateSnapshot = {
          candidateId: meta.candidateId ?? `cand-${snapshots.length + 1}`,
          branchId,
          candidateRef: `refs/multiops/${branchId}/c${snapshots.length + 1}`,
          commitSha: `${snapshots.length + 1}`.padStart(40, '0'),
          summary: meta.summary,
          metrics: meta.metrics,
          createdAt: new Date().toISOString(),
        };
        snapshots.push(snap);
        const br = branches.get(branchId);
        if (br) {
          br.headCandidateRef = snap.candidateRef;
        }
        return snap;
      },
      rollbackBranch: async (branchId, toCandidateRef) => {
        rollbacks.push({ branchId, toCandidateRef });
        const br = branches.get(branchId);
        if (br) {
          br.headCandidateRef = toCandidateRef;
        }
      },
      diffCandidates: async (baseRef, targetRef) => ({
        baseRef,
        targetRef,
        patch: '',
        filesChanged: [],
        insertions: 0,
        deletions: 0,
      }),
    },
    toolchain: {
      initOperatorProject: async (branchId) => ({
        ok: true,
        branchId,
        projectPath: `/tmp/wt/${branchId}`,
        generatedFiles: options.generatedFiles ?? ['op_kernel/rms_norm_kernel.cpp'],
      }),
      build: async (branchId) => {
        buildCalls += 1;
        if (options.buildHandler) {
          return options.buildHandler(branchId, buildCalls);
        }
        return {
          ok: true,
          durationMs: 15,
          exitCode: 0,
          diagnostics: [],
          rawLogRef: `stage2/logs/build-${buildCalls}.log`,
        };
      },
      verifyAccuracyAndMemory: async (branchId, opts) => {
        verifyCalls += 1;
        verifyCallsWithOpts.push({ branchId, opts });
        evalsUsed += 1;
        if (options.verifyHandler) {
          return options.verifyHandler(branchId, verifyCalls, opts);
        }
        return makeVerifyResult(true, true);
      },
      benchmarkAndProfile: async (branchId, opts) => {
        profileCalls += 1;
        profileCallsWithOpts.push({ branchId, opts });
        evalsUsed += 1;
        if (options.profileHandler) {
          return options.profileHandler(branchId, profileCalls, opts);
        }
        return makeProfileResult(40);
      },
      persistBaselineSample: async (latencyUs) => {
        persistBaselineCalls.push(latencyUs);
        if (fixedBaseline === undefined) {
          fixedBaseline = {
            baselineLatencyUs: latencyUs,
            firstCandidateLatencyUs: latencyUs,
          };
        }
        return fixedBaseline;
      },
      issueBranchMcpRelay: async (branchId, opts) => {
        const endpoint: ScopedMcpEndpoint = {
          endpointId: `mcp-${branchId}-${Math.random().toString(36).slice(2, 6)}`,
          url: 'http://127.0.0.1:0/mcp',
          bearerToken: 'secret-token',
          branchId,
          allowedTools: opts.allowRag
            ? ['ascend_build', 'ascend_verify', 'ascend_profile', 'rag_query']
            : ['ascend_build', 'ascend_verify', 'ascend_profile'],
          maxEvalQuota: opts.maxEvalQuota,
          allowRag: opts.allowRag,
          invokeTool: async (_call: ScopedMcpToolCall) => ({ ok: true }),
          revoke: async () => {
            revokedEndpoints.push(endpoint.endpointId);
          },
        };
        return endpoint;
      },
    },
    harnesses: {
      resolveForRole: (role) => (role === 'stage2_leader' ? leaderHarness : subagentHarness),
    },
    rag: {
      enabled: options.ragEnabled ?? true,
      queryStaticSpecs: async (query) => {
        specQueries.push(query);
        const snippets: RagKnowledgeSnippet[] = [
          {
            id: 'cann-ub-32b',
            collection: 'cann_static_specs',
            title: 'Ascend UB 32-Byte Alignment',
            content: 'Ensure DataCopy blockLen aligns to 32 bytes and use FP32 accumulators.',
          },
        ];
        return snippets;
      },
      queryRefactorCases: async (query) => {
        refactorQueries.push(query);
        const cases: RagRefactorCase[] = [
          {
            id: 'case-vec-double-buf',
            title: 'Vector Double-Buffer UB Overlap',
            operatorCategory: 'normalization',
            bottleneckType: 'memory_gm_ub',
            refactorAction: 'Split UB TQue into DoubleBuffer ping-pong slices',
            etaHwBefore: 0.42,
            etaHwAfter: 0.78,
            gainOpt: 1.85,
            content: 'Enable TQue<QuePosition::VECIN, 2> ping-pong buffering.',
          },
        ];
        return cases;
      },
      recordAntiPattern: async (draft) => {
        recordedAntiPatterns.push(draft);
      },
      ...(options.antiPatternSnippets
        ? {
            queryAntiPatterns: async () => options.antiPatternSnippets!,
          }
        : {}),
    },
    budget: {
      getSnapshot: getBudget,
      hasEvalBudget: (needed = 1) => totalEvals - evalsUsed >= needed,
    },
    state: {
      saveStrategyCheckpoint: async (opaqueState) => {
        opaqueCheckpoint = structuredClone(opaqueState);
      },
      loadStrategyCheckpoint: async <T>() => opaqueCheckpoint as T | undefined,
      emitEvent: async (ev) => {
        emittedEvents.push(ev);
      },
      requestHumanAssistance: async (req) => ({
        requestId: req.requestId,
        decision: 'abort',
        respondedAt: new Date().toISOString(),
      }),
    },
  };

  return {
    ctx,
    abortController,
    branches,
    snapshots,
    rollbacks,
    emittedEvents,
    recordedAntiPatterns,
    specQueries,
    refactorQueries,
    leaderEnvelopes,
    subagentEnvelopes,
    revokedEndpoints,
    verifyCallsWithOpts,
    profileCallsWithOpts,
    persistBaselineCalls,
    getFixedBaseline: () => fixedBaseline,
    getCheckpoint: () => opaqueCheckpoint as ForgeAscendCheckpoint | undefined,
  };
}

describe('Forge-Ascend DAG Engine (dag.ts)', () => {
  it('computes transitive reopen closure along dependsOn (⇐) and symmetric companions (⊗) with prefix reuse', () => {
    const decisions: AscendDecisionNode[] = [
      makeNode({ id: 'D0.1', phase: 'M0', status: 'kept' }),
      makeNode({ id: 'D0.2', phase: 'M0', status: 'kept', dependsOn: ['D0.1'] }),
      makeNode({ id: 'D0.3', phase: 'M0', status: 'kept' }),
      makeNode({
        id: 'D1.1',
        phase: 'M1',
        status: 'kept',
        dependsOn: ['D0.2'],
        companions: ['D1.2'],
      }),
      makeNode({ id: 'D1.2', phase: 'M1', status: 'kept', dependsOn: ['D0.3'] }),
      makeNode({ id: 'D1.3', phase: 'M1', status: 'kept', dependsOn: ['D0.3'] }),
      makeNode({ id: 'D2.dead', phase: 'M2', status: 'dead_end', dependsOn: ['D1.1'] }),
    ];

    const reopened = computeReopenClosure(decisions, ['D0.1']);
    const statusOf = Object.fromEntries(reopened.map((n) => [n.id, n.status]));

    expect(statusOf['D0.1']).toBe('reopened');
    expect(statusOf['D0.2']).toBe('reopened');
    expect(statusOf['D1.1']).toBe('reopened');
    expect(statusOf['D1.2']).toBe('reopened');
    // Prefix reuse: unaffected kept nodes stay kept; dead_end stays dead_end.
    expect(statusOf['D0.3']).toBe('kept');
    expect(statusOf['D1.3']).toBe('kept');
    expect(statusOf['D2.dead']).toBe('dead_end');
  });

  it('picks topologically ready decision nodes and automatically packs ready ⊗ companion batches', () => {
    const decisions: AscendDecisionNode[] = [
      makeNode({ id: 'D0.1', phase: 'M0', status: 'kept' }),
      makeNode({ id: 'M0-gate', phase: 'M0', status: 'kept', dependsOn: ['D0.1'] }),
      makeNode({
        id: 'D1.1',
        phase: 'M1',
        status: 'pending',
        dependsOn: ['M0-gate'],
        companions: ['D1.2'],
      }),
      makeNode({ id: 'D1.2', phase: 'M1', status: 'pending', dependsOn: ['M0-gate'] }),
      makeNode({ id: 'D2.1', phase: 'M2', status: 'pending', dependsOn: ['D1.1', 'D1.2'] }),
    ];

    const batch = pickReadyDecisionBatch(decisions);
    expect(batch.map((n) => n.id)).toEqual(['D1.1', 'D1.2']);
  });

  it('detects unresolved [PLACEHOLDER: ...] markers and blocks M0-gate', () => {
    const withPlaceholder = [
      makeNode({
        id: 'D0.1',
        phase: 'M0',
        status: 'scaffold',
        placeholderNote: '[PLACEHOLDER: tail_mask]',
      }),
      makeNode({ id: 'M0-gate', phase: 'M0', status: 'pending', dependsOn: ['D0.1'] }),
    ];
    expect(hasUnresolvedPlaceholders(withPlaceholder)).toBe(true);

    const cleared = [
      makeNode({ id: 'D0.1', phase: 'M0', status: 'scaffold', placeholderNote: undefined }),
      makeNode({ id: 'M0-gate', phase: 'M0', status: 'pending', dependsOn: ['D0.1'] }),
    ];
    expect(hasUnresolvedPlaceholders(cleared)).toBe(false);
  });

  it('triggers constant_output_flag on 3 consecutive REVERTs with the same errorFingerprint', () => {
    const base: AscendRoundTraceEntry = {
      round: 1,
      branchId: 'arch-0',
      decisionIds: ['D0.1'],
      verdict: 'REVERT',
      errorFingerprint: 'accuracy:case-1:0.5000',
    };
    expect(detectConstantOutputError([base, { ...base, round: 2 }], 3)).toBe(false);
    expect(
      detectConstantOutputError(
        [base, { ...base, round: 2 }, { ...base, round: 3 }],
        3,
      ),
    ).toBe(true);
    expect(
      detectConstantOutputError(
        [
          base,
          { ...base, round: 2 },
          { ...base, round: 3, errorFingerprint: 'accuracy:case-1:0.2000' },
        ],
        3,
      ),
    ).toBe(false);
  });

  it('detects segment plateau scoped to startRound while skipping in-flight part k of n entries', () => {
    const trace: AscendRoundTraceEntry[] = [
      {
        round: 1,
        branchId: 'arch-0',
        decisionIds: ['D0.1'],
        verdict: 'KEEP',
        metrics: { accuracyPassed: true, sanitizerZeroError: true, medianLatencyUs: 100 },
      },
      {
        round: 2,
        branchId: 'arch-0',
        decisionIds: ['D1.1'],
        verdict: 'KEEP',
        metrics: { accuracyPassed: true, sanitizerZeroError: true, medianLatencyUs: 99 },
      },
      {
        round: 3,
        branchId: 'arch-0',
        decisionIds: ['D1.1'],
        packageProgress: { k: 1, n: 2 },
        verdict: 'NEUTRAL',
        metrics: { accuracyPassed: true, sanitizerZeroError: true, medianLatencyUs: 104 },
      },
      {
        round: 4,
        branchId: 'arch-0',
        decisionIds: ['D1.2'],
        verdict: 'REVERT',
      },
      {
        round: 5,
        branchId: 'arch-0',
        decisionIds: ['D1.3'],
        verdict: 'KEEP',
        metrics: { accuracyPassed: true, sanitizerZeroError: true, medianLatencyUs: 98.5 },
      },
    ];

    // Round 3 is skipped (part 1 of 2); rounds 2 (1.0%), 4 (REVERT), 5 (0.51%) -> 3 stagnant rounds.
    const plateau = detectSegmentPlateau(trace, 3, 1.5, 1);
    expect(plateau.isPlateau).toBe(true);
    expect(plateau.roundsEvaluated).toBe(4);

    // Scoped from startRound=4 -> only rounds 4 & 5 evaluated -> not plateau yet.
    const freshSeg = detectSegmentPlateau(trace, 3, 1.5, 4);
    expect(freshSeg.isPlateau).toBe(false);
  });

  it('computes Roofline optimistic floor t_floor_us and INFEASIBLE flag accurately', () => {
    const feasibleContract = makeContract({
      theoreticalCost: { ops: 8e10, minBytes: 3.2e7, dominantUnit: 'compute' === 'compute' ? 'cube' : 'vector' },
      deliveryMode: { kind: 'explicit_target', targetLatencyUs: 150 },
    });
    // opsFloor = 8e10 / 8e14 * 1e6 = 100us; bytesFloor = 3.2e7 / 3.2e12 * 1e6 = 10us -> tFloor = 100us <= 150 * 1.2
    const okFloor = computeRooflineFloorUs(feasibleContract, 8e14, 3.2e12);
    expect(okFloor.tFloorUs).toBeCloseTo(100, 3);
    expect(okFloor.infeasible).toBe(false);

    const impossibleContract = makeContract({
      theoreticalCost: { ops: 8e10, minBytes: 3.2e7, dominantUnit: 'cube' },
      deliveryMode: { kind: 'explicit_target', targetLatencyUs: 50 },
    });
    const badFloor = computeRooflineFloorUs(impossibleContract, 8e14, 3.2e12);
    expect(badFloor.infeasible).toBe(true);
  });

  it('judges transactional pending patches as KEEP_PATCH, HOLD_PATCH, or REVERT_PATCH', () => {
    const baseState = {
      openPendingPatch: {
        patchId: 'p1',
        causeClass: 'R1',
        milestoneBefore: 1,
        bestBeforeUs: 50,
        prePatchCandidateRef: 'refs/multiops/arch-0/c1',
        reopenedDecisionIds: ['D1.1'],
        startRound: 4,
        targetBranchId: 'arch-1',
      },
      trace: [] as AscendRoundTraceEntry[],
    };

    const keepJudge = judgePendingPatch(
      {
        ...baseState,
        trace: [
          {
            round: 4,
            branchId: 'arch-1',
            decisionIds: ['D1.1'],
            verdict: 'KEEP',
            metrics: { accuracyPassed: true, sanitizerZeroError: true, medianLatencyUs: 40 },
          },
        ],
      },
      1.5,
    );
    expect(keepJudge.verdict).toBe('KEEP_PATCH');

    const holdJudge = judgePendingPatch(
      {
        ...baseState,
        trace: [
          {
            round: 4,
            branchId: 'arch-1',
            decisionIds: ['D1.1'],
            verdict: 'KEEP',
            metrics: { accuracyPassed: true, sanitizerZeroError: true, medianLatencyUs: 49.6 },
          },
        ],
      },
      1.5,
    );
    expect(holdJudge.verdict).toBe('HOLD_PATCH');

    const revertJudge = judgePendingPatch(
      {
        ...baseState,
        trace: [
          {
            round: 4,
            branchId: 'arch-1',
            decisionIds: ['D1.1'],
            verdict: 'REVERT',
            failureSignature: 'perf_regression',
          },
        ],
      },
      1.5,
    );
    expect(revertJudge.verdict).toBe('REVERT_PATCH');
  });
});

describe('Forge-Ascend Diagnostics (diagnostics.ts)', () => {
  it('renders objective msprof Markdown trace table, compact reflect memory, and Roofline classifications', () => {
    const trace: AscendRoundTraceEntry[] = [
      {
        round: 1,
        branchId: 'arch-0',
        decisionIds: ['D0.1', 'M0-gate'],
        verdict: 'KEEP',
        metrics: {
          accuracyPassed: true,
          sanitizerZeroError: true,
          medianLatencyUs: 50,
          etaHw: 0.48,
          profiling: {
            medianLatencyUs: 50,
            cubeUtil: 0,
            vectorUtil: 0.35,
            scalarRatio: 0.2,
            mteRatio: 0.55,
            bubbleRatio: 0.25,
            memoryAmplification: 2.4,
            primaryBottleneck: 'pipeline_bubble',
          },
        },
      },
    ];

    const table = renderMsprofTraceTable(trace);
    expect(table).toContain(
      '| Round | Branch | Decisions | lat_us | etaHw | Cube% | Vec% | MTE% | Scalar% | Bubble% | MemAmp | Verdict |',
    );
    expect(table).toContain('| 1 | arch-0 | D0.1,M0-gate | 50.00 | 0.480 | 0.0% | 35.0% | 55.0% | 20.0% | 25.0% | 2.40 | KEEP |');

    const reflect = renderReflectSummary(
      [
        {
          locus: 'D1.1',
          direction: 'unroll-8',
          reason: 'UB overflow regression',
          round: 4,
        },
      ],
      1,
    );
    expect(reflect).toContain('[dead end]');
    expect(reflect).toContain('reopened=1');
    expect(reflect).toContain('unroll-8');

    const roofline = renderRooflineAnalysis(makeContract(), trace[0]!.metrics);
    expect(roofline).toContain('OVERLAP-BOUND');
    expect(roofline).toContain('SCALAR-BOUND');
    expect(roofline).toContain('MTE-BOUND');
    expect(roofline).toContain('t_floor_us');
  });
});

describe('ForgeAscendLoopStrategy E2E Lifecycle', () => {
  it('completes full lifecycle: DAG distill -> placeholder bounce & restore -> M0 audit -> companion part 1/2 exemption & part 2/2 promotion -> R1 REVERT_PATCH rollback & deadEnd -> R1 KEEP_PATCH -> candidate_ready', async () => {
    const strategy = new ForgeAscendLoopStrategy();
    const registry = new Stage2StrategyRegistry([strategy]);
    expect(registry.get('forge-ascend-loop')?.id).toBe('forge-ascend-loop');

    let metaCalls = 0;
    const host = createForgeScriptedHost({
      totalEvals: 40,
      leaderHandler: async (envelope) => {
        if (envelope.dispatchId.includes('forge-distill')) {
          return {
            structuredOutput: {
              rationale: 'M0 correctness then companion M1 vector pipeline',
              decisions: [
                makeNode({ id: 'D0.1', phase: 'M0', verifyTag: 'bisheng' }),
                makeNode({
                  id: 'M0-gate',
                  phase: 'M0',
                  dependsOn: ['D0.1'],
                  verifyTag: 'accuracy',
                }),
                makeNode({
                  id: 'D1.1',
                  phase: 'M1',
                  dependsOn: ['M0-gate'],
                  companions: ['D1.2'],
                }),
                makeNode({
                  id: 'D1.2',
                  phase: 'M1',
                  dependsOn: ['M0-gate'],
                  companions: ['D1.1'],
                }),
              ],
            },
          };
        }

        if (envelope.dispatchId.includes('forge-m0audit')) {
          return {
            structuredOutput: {
              verdict: 'OK',
              diagnosis: 'M0 UB 32B alignment and FP32 accumulators verified.',
            },
          };
        }

        // Meta diagnosis calls
        metaCalls += 1;
        if (metaCalls === 1) {
          // First R1 attempt on arch-1 (will regress and trigger REVERT_PATCH)
          return {
            structuredOutput: {
              diagnosisClass: 'R1',
              reason: 'Try speculative 4-stage UB ping-pong on arch-1',
              reopenIds: ['D1.1'],
              newBranchName: 'arch-1',
              targetLocus: 'D1.1,D1.2',
              directionSummary: 'speculative-4stage-ub',
            },
          };
        }

        if (metaCalls === 2) {
          // Leader must see the [dead end] recorded from REVERT_PATCH in prompt!
          expect(envelope.perTurnPrompt).toContain('[dead end]');
          expect(envelope.perTurnPrompt).toContain('speculative-4stage-ub');
          return {
            structuredOutput: {
              diagnosisClass: 'R1',
              reason: 'Switch to fused vector pass with 2-stage double buffer on arch-2',
              reopenIds: ['D1.1'],
              newBranchName: 'arch-2',
              targetLocus: 'D1.1,D1.2',
              directionSummary: 'fused-2stage-double-buffer',
            },
          };
        }

        return {
          structuredOutput: {
            diagnosisClass: 'CONVERGE',
            reason: 'Fused 2-stage double buffer achieved target speedup.',
          },
        };
      },
      subagentHandler: async (_envelope, callIndex) => {
        if (callIndex === 1) {
          // Round 1: Pre-green scaffold with unresolved placeholder -> NEUTRAL
          return {
            outputText: 'Created initial kernel skeleton [PLACEHOLDER: tail_mask]',
            structuredOutput: {
              changeSummary: 'Initial kernel skeleton with tail mask placeholder',
              isScaffold: true,
              placeholders: ['tail_mask'],
            },
          };
        }
        if (callIndex === 2) {
          // Round 2: M0-gate runs WITHOUT restoring placeholder -> bounced (_placeholder_bounce)
          return {
            outputText: 'Attempted M0-gate without restoring tail_mask',
            structuredOutput: { changeSummary: 'Ran verification check' },
          };
        }
        if (callIndex === 3) {
          // Round 3: M0-gate restores placeholder -> passes and turns green!
          return {
            outputText: 'Implemented tail_mask [RESTORED: tail_mask]',
            structuredOutput: {
              changeSummary: 'Restored tail_mask and aligned UB slices',
              restoredPlaceholders: ['tail_mask'],
            },
          };
        }
        if (callIndex === 4) {
          // Round 4: Companion batch part 1 of 2 (slight regression, exempted!)
          return {
            outputText: 'Refactored UB pipe structure part 1 of 2',
            structuredOutput: {
              changeSummary: 'Refactored UB pipe structure (part 1 of 2)',
              packageProgress: { k: 1, n: 2 },
            },
          };
        }
        if (callIndex === 5) {
          // Round 5: Companion batch part 2 of 2 (improves latency!)
          return {
            outputText: 'Completed double-buffered vector loop part 2 of 2',
            structuredOutput: {
              changeSummary: 'Completed double-buffered vector loop (part 2 of 2)',
              packageProgress: { k: 2, n: 2 },
            },
          };
        }
        if (callIndex === 6) {
          // Round 6 (arch-1): Regresses -> causes REVERT_PATCH
          return {
            outputText: 'Applied 4-stage UB ping-pong',
            structuredOutput: { changeSummary: 'Applied 4-stage UB ping-pong' },
          };
        }
        // Round 7 (arch-2): Big speedup -> KEEP_PATCH
        return {
          outputText: 'Applied fused 2-stage double buffer',
          structuredOutput: { changeSummary: 'Applied fused 2-stage double buffer' },
        };
      },
      profileHandler: async (_branchId, profileIdx) => {
        // profileIdx 1 = Round 3 (M0-gate green): 50us
        // profileIdx 2 = Round 4 (part 1 of 2): 54us (regresses vs 50us, exempted!)
        // profileIdx 3 = Round 5 (part 2 of 2): 36us (promotes!)
        // profileIdx 4 = Round 6 (arch-1): 42us (regresses vs 36us -> REVERT + REVERT_PATCH)
        // profileIdx 5 = Round 7 (arch-2): 24us (improves over 36us -> KEEP_PATCH!)
        const latencies = [50, 54, 36, 42, 24];
        const lat = latencies[profileIdx - 1] ?? 24;
        return makeProfileResult(lat);
      },
    });

    const outcome = await strategy.execute(
      host.ctx,
      ForgeAscendConfigSchema.parse({ maxTotalRounds: 12 }),
    );

    expect(Stage2OutcomeSchema.safeParse(outcome).success).toBe(true);
    expect(outcome.kind).toBe('candidate_ready');
    if (outcome.kind === 'candidate_ready') {
      expect(outcome.branchId).toBe('arch-2');
      expect(outcome.metricsSummary.medianLatencyUs).toBe(24);
      // The first valid Forge measurement (50us) fixes the shared denominator.
      expect(host.persistBaselineCalls[0]).toBe(50);
      expect(host.getFixedBaseline()).toEqual({
        baselineLatencyUs: 50,
        firstCandidateLatencyUs: 50,
      });
      expect(outcome.metricsSummary.speedupVsBase).toBeCloseTo(50 / 24, 5);
      expect(outcome.metricsSummary.gainVsFirst).toBeCloseTo(50 / 24, 5);
      expect(RefactorExperienceDraftSchema.safeParse(outcome.experienceDraft).success).toBe(true);
    }

    const cp = host.getCheckpoint()!;
    expect(cp.lineageGreen).toBe(true);
    expect(cp.m0Audited).toBe(true);
    expect(cp.fruitlessReopenStreak).toBe(0); // Reset on KEEP_PATCH!
    expect(cp.deadEndDirections.length).toBe(1);
    expect(cp.deadEndDirections[0]?.direction).toBe('speculative-4stage-ub');

    // Verify placeholder bounce occurred on round 2, part 1/2 was NEUTRAL (not rolled back),
    // and REVERT_PATCH rolled back arch-1.
    const r2 = cp.trace.find((t) => t.round === 2);
    expect(r2?.failureSignature).toBe('_placeholder_bounce');
    const r4 = cp.trace.find((t) => t.round === 4);
    expect(r4?.verdict).toBe('NEUTRAL');
    expect(r4?.packageProgress).toEqual({ k: 1, n: 2 });
    expect(host.rollbacks.some((r) => r.branchId === 'arch-1')).toBe(true);
    expect(host.specQueries.length).toBe(1);
    expect(host.refactorQueries.length).toBeGreaterThanOrEqual(1);
    expect(host.revokedEndpoints.length).toBeGreaterThan(0);
  });

  it('enforces ablation toggles: enableOuterLoop=false forbids R1 reopen and enableRag=false performs zero RAG calls', async () => {
    const strategy = new ForgeAscendLoopStrategy();
    const host = createForgeScriptedHost({
      totalEvals: 20,
      leaderHandler: async (envelope) => {
        if (envelope.dispatchId.includes('forge-distill')) {
          return {
            structuredOutput: {
              decisions: [
                makeNode({ id: 'D0.1', phase: 'M0', verifyTag: 'bisheng' }),
                makeNode({ id: 'M0-gate', phase: 'M0', dependsOn: ['D0.1'], verifyTag: 'accuracy' }),
              ],
            },
          };
        }
        if (envelope.dispatchId.includes('forge-m0audit')) {
          return {
            structuredOutput: {
              verdict: 'R1',
              diagnosis: 'Propose R1 reopen even though disabled',
              reopenIds: ['D0.1'],
              newBranchName: 'arch-1',
            },
          };
        }
        // Meta diagnosis attempts R1 when enableOuterLoop=false -> must be blocked!
        return {
          structuredOutput: {
            diagnosisClass: 'R1',
            reason: 'Try R1 branch fork',
            reopenIds: ['D0.1'],
            newBranchName: 'arch-1',
          },
        };
      },
      subagentHandler: async () => ({
        outputText: 'Implemented baseline kernel',
        structuredOutput: { changeSummary: 'Baseline kernel' },
      }),
      profileHandler: async () => makeProfileResult(45),
    });

    const outcome = await strategy.execute(
      host.ctx,
      ForgeAscendConfigSchema.parse({
        enableOuterLoop: false,
        enableRag: false,
        maxTotalRounds: 6,
      }),
    );

    expect(outcome.kind).toBe('candidate_ready');
    if (outcome.kind === 'candidate_ready') {
      expect(outcome.branchId).toBe('arch-0');
    }
    expect(host.branches.size).toBe(1);
    expect(host.specQueries.length).toBe(0);
    expect(host.refactorQueries.length).toBe(0);
    expect(host.recordedAntiPatterns.length).toBe(0);
    const cp = host.getCheckpoint()!;
    expect(cp.openPendingPatch).toBeUndefined();
    expect(cp.decisions.every((d) => d.status === 'kept')).toBe(true);
  });

  it('hard-rolls back companion package part 1 of 2 on accuracy/sanitizer failure and trips fruitless-reopen fuse', async () => {
    const strategy = new ForgeAscendLoopStrategy();
    let metaCount = 0;

    const host = createForgeScriptedHost({
      totalEvals: 40,
      leaderHandler: async (envelope) => {
        if (envelope.dispatchId.includes('forge-distill')) {
          return {
            structuredOutput: {
              decisions: [
                makeNode({ id: 'D0.1', phase: 'M0', verifyTag: 'accuracy' }),
                makeNode({ id: 'D1.1', phase: 'M1', dependsOn: ['D0.1'] }),
              ],
            },
          };
        }
        if (envelope.dispatchId.includes('forge-m0audit')) {
          return { structuredOutput: { verdict: 'OK', diagnosis: 'OK' } };
        }
        metaCount += 1;
        return {
          structuredOutput: {
            diagnosisClass: 'R1',
            reason: `Attempt R1 #${metaCount}`,
            reopenIds: ['D1.1'],
            directionSummary: `direction-${metaCount}`,
          },
        };
      },
      subagentHandler: async (_env, idx) => {
        if (idx === 2) {
          return {
            outputText: 'Companion part 1 of 2 with bug',
            structuredOutput: {
              changeSummary: 'Companion part 1 of 2',
              packageProgress: { k: 1, n: 2 },
            },
          };
        }
        return {
          outputText: 'Tuning attempt',
          structuredOutput: { changeSummary: `Tuning attempt ${idx}` },
        };
      },
      verifyHandler: async (_branchId, verifyIdx) => {
        // Verify 1 (D0.1): pass
        // Verify 2 (D1.1 part 1 of 2): FAIL accuracy -> must still hard rollback!
        // Verify 3 (R1 #1): fail -> triggers REVERT_PATCH #1 (streak=1), trips fuse at maxFruitlessReopens=1
        if (verifyIdx === 1) {
          return makeVerifyResult(true, true);
        }
        return makeVerifyResult(false, true);
      },
      profileHandler: async () => makeProfileResult(40),
    });

    const outcome = await strategy.execute(
      host.ctx,
      ForgeAscendConfigSchema.parse({
        maxFruitlessReopens: 1,
        maxTotalRounds: 10,
        enableMultiFidelity: false,
        enableFailureTriage: false,
      }),
    );

    expect(outcome.kind).toBe('candidate_ready');
    // Companion part 1 of 2 failed verify -> hard rollback to D0.1 ref!
    expect(host.rollbacks.length).toBeGreaterThanOrEqual(1);
    const cp = host.getCheckpoint()!;
    const r2 = cp.trace.find((t) => t.round === 2);
    expect(r2?.verdict).toBe('REVERT');
    expect(r2?.failureSignature).toBe('accuracy_or_sanitizer_fail');
    expect(cp.fruitlessReopenStreak).toBe(1);
    expect(cp.deadEndDirections.length).toBeGreaterThanOrEqual(1);
    expect(cp.deadEndDirections.some((d) => d.direction === 'direction-1')).toBe(true);

    // Leader static brief, distill DAG, M0 audit, meta diagnose, and subagent turn prompts all demand MFU/MBU Roofline bounds + per-round comparison.
    const forgeStatic = host.leaderEnvelopes[0]?.staticBriefMarkdown ?? '';
    expect(forgeStatic).toContain('MFU / MBU Roofline Ceiling & Per-Round Comparison');
    expect(forgeStatic).toContain('t_floor_us');
    expect(forgeStatic).toContain('MFU%');
    expect(forgeStatic).toContain('MBU%');
    const distillPrompt =
      host.leaderEnvelopes.find((e) => e.dispatchId.includes('forge-distill'))?.perTurnPrompt ?? '';
    expect(distillPrompt).toContain('MFU / MBU Roofline Ceiling (Mandatory)');
    expect(distillPrompt).toContain('t_floor_us');
    const m0AuditPrompt =
      host.leaderEnvelopes.find((e) => e.dispatchId.includes('forge-m0audit'))?.perTurnPrompt ?? '';
    expect(m0AuditPrompt).toContain('MFU / MBU Roofline');
    const metaPrompt =
      host.leaderEnvelopes.find((e) => e.dispatchId.includes('forge-meta'))?.perTurnPrompt ?? '';
    expect(metaPrompt).toContain('MFU / MBU Roofline Comparison (Mandatory)');
    expect(metaPrompt).toContain('MFU%');
    expect(metaPrompt).toContain('MBU%');
    expect(host.subagentEnvelopes[0]?.perTurnPrompt ?? '').toContain('MFU / MBU Roofline Check');
  });

  it('supports S4 checkpoint resume without re-executing completed rounds', async () => {
    const strategy1 = new ForgeAscendLoopStrategy();
    const roundsExecuted: number[] = [];

    const host = createForgeScriptedHost({
      totalEvals: 30,
      leaderHandler: async (envelope) => {
        if (envelope.dispatchId.includes('forge-distill')) {
          return {
            structuredOutput: {
              decisions: [
                makeNode({ id: 'D0.1', phase: 'M0', verifyTag: 'accuracy' }),
                makeNode({ id: 'D1.1', phase: 'M1', dependsOn: ['D0.1'] }),
              ],
            },
          };
        }
        if (envelope.dispatchId.includes('forge-m0audit')) {
          return { structuredOutput: { verdict: 'OK', diagnosis: 'OK' } };
        }
        return {
          structuredOutput: { diagnosisClass: 'CONVERGE', reason: 'Done' },
        };
      },
      subagentHandler: async (_env, idx) => {
        roundsExecuted.push(idx);
        if (idx === 2) {
          // Abort mid-way during Round 2!
          return {
            outputText: 'Interrupted mid-turn',
            onWaitBeforeFinish: async () => {
              await strategy1.onAbort({ code: 'user_paused', message: 'User paused for S4' });
            },
          };
        }
        return {
          outputText: `Completed subagent turn ${idx}`,
          structuredOutput: { changeSummary: `Step ${idx}` },
        };
      },
      profileHandler: async (_branchId, pIdx) => makeProfileResult(pIdx === 1 ? 50 : 35),
    });

    const firstOutcome = await strategy1.execute(
      host.ctx,
      ForgeAscendConfigSchema.parse({ maxTotalRounds: 6 }),
    );
    expect(firstOutcome.kind).toBe('interrupted');
    expect(host.getCheckpoint()?.currentRound).toBe(1);
    expect(host.getCheckpoint()?.decisions.find((d) => d.id === 'D0.1')?.status).toBe('kept');

    // Resume in a brand-new strategy instance using the persisted checkpoint!
    const strategy2 = new ForgeAscendLoopStrategy();
    const resumedSubagentPrompts: string[] = [];
    const resumedHost = createForgeScriptedHost({
      totalEvals: 30,
      initialCheckpoint: host.getCheckpoint(),
      leaderHandler: async (envelope) => {
        if (envelope.dispatchId.includes('forge-m0audit')) {
          return { structuredOutput: { verdict: 'OK', diagnosis: 'OK' } };
        }
        return {
          structuredOutput: { diagnosisClass: 'CONVERGE', reason: 'Resumed and converged' },
        };
      },
      subagentHandler: async (envelope) => {
        resumedSubagentPrompts.push(envelope.perTurnPrompt);
        return {
          outputText: 'Completed D1.1 after S4 resume',
          structuredOutput: { changeSummary: 'Optimized D1.1' },
        };
      },
      profileHandler: async () => makeProfileResult(32),
    });

    const finalOutcome = await strategy2.execute(
      resumedHost.ctx,
      ForgeAscendConfigSchema.parse({ maxTotalRounds: 6 }),
    );
    expect(finalOutcome.kind).toBe('candidate_ready');
    // Round 1 (D0.1) must NOT be re-executed; resumed execution starts directly at Round 2 (D1.1)!
    expect(resumedSubagentPrompts.length).toBe(1);
    expect(resumedSubagentPrompts[0]).toContain('Round 2');
    expect(resumedSubagentPrompts[0]).toContain('D1.1');
    expect(resumedHost.getCheckpoint()?.currentRound).toBe(2);
  });

  it('triggers constant_output_flag after 3 identical REVERT fingerprints and stops on INFEASIBLE_STOP', async () => {
    const strategy = new ForgeAscendLoopStrategy();
    let sawConstantOutputAlert = false;

    const host = createForgeScriptedHost({
      totalEvals: 30,
      contractOverrides: {
        theoreticalCost: { ops: 8e10, minBytes: 3.2e7, dominantUnit: 'cube' },
        deliveryMode: { kind: 'explicit_target', targetLatencyUs: 50 },
      },
      leaderHandler: async (envelope) => {
        if (envelope.dispatchId.includes('forge-distill')) {
          return {
            structuredOutput: {
              decisions: [
                makeNode({ id: 'D0.1', phase: 'M0', verifyTag: 'accuracy' }),
              ],
            },
          };
        }
        if (envelope.perTurnPrompt.includes('constant_output_flag')) {
          sawConstantOutputAlert = true;
        }
        return {
          structuredOutput: {
            diagnosisClass: 'INFEASIBLE_STOP',
            reason: 'Roofline floor exceeds targetLatencyUs by >1.2x after repeated accuracy stalls.',
          },
        };
      },
      subagentHandler: async () => ({
        outputText: 'Attempted kernel fix',
        structuredOutput: { changeSummary: 'Attempted kernel fix' },
      }),
      verifyHandler: async () => makeVerifyResult(false, true),
    });

    const outcome = await strategy.execute(
      host.ctx,
      ForgeAscendConfigSchema.parse({
        plateauWindowW: 5,
        maxTotalRounds: 8,
        enableMultiFidelity: false,
        enableFailureTriage: false,
      }),
    );

    expect(sawConstantOutputAlert).toBe(true);
    expect(outcome.kind).toBe('blocked_needs_human');
    if (outcome.kind === 'blocked_needs_human') {
      expect(outcome.reason).toContain('INFEASIBLE_STOP');
    }
  });

  it('escalates to coordinator with REPORT_COORDINATOR diagnosis and emits coordinator.feedback', async () => {
    const strategy = new ForgeAscendLoopStrategy();
    const host = createForgeScriptedHost({
      totalEvals: 30,
      contractOverrides: {
        theoreticalCost: { ops: 8e10, minBytes: 3.2e7, dominantUnit: 'cube' },
        deliveryMode: { kind: 'explicit_target', targetLatencyUs: 50 },
      },
      leaderHandler: async (envelope) => {
        if (envelope.dispatchId.includes('forge-distill')) {
          return {
            structuredOutput: {
              decisions: [makeNode({ id: 'D0.1', phase: 'M0', verifyTag: 'accuracy' })],
            },
          };
        }
        return {
          structuredOutput: {
            diagnosisClass: 'REPORT_COORDINATOR',
            reason: 'Spec contract misses explicit outputShapes for tail T cases',
            feedbackCategory: 'spec_contract',
            feedbackDetails: 'Add qr/swa/q outputShapes per test case before reevaluation.',
            suggestedActions: ['Reopen Stage 1 to add outputShapes'],
          },
        };
      },
      subagentHandler: async () => ({
        outputText: 'Attempted kernel fix',
        structuredOutput: { changeSummary: 'Attempted kernel fix' },
      }),
      verifyHandler: async () => makeVerifyResult(false, true),
    });

    const outcome = await strategy.execute(
      host.ctx,
      ForgeAscendConfigSchema.parse({
        plateauWindowW: 5,
        maxTotalRounds: 4,
        enableMultiFidelity: false,
        enableFailureTriage: false,
      }),
    );

    expect(outcome).toMatchObject({
      kind: 'escalated_to_coordinator',
      fromRole: 'stage2_leader',
      category: 'spec_contract',
    });
    const feedback = host.emittedEvents.find((e) => e.kind === 'coordinator.feedback');
    expect(feedback).toMatchObject({
      kind: 'coordinator.feedback',
      fromRole: 'stage2_leader',
      category: 'spec_contract',
      blocking: true,
    });
    expect(feedback && feedback.kind === 'coordinator.feedback' ? feedback.summary : '').toContain(
      'outputShapes',
    );
  });
});

describe('Wave 2 Forge-Ascend Audit Fixes, DRDebug & Multi-Fidelity', () => {
  it('Audit Gap 1 & 2: accepts stagnationWindowW and hardwarePeakOps/hardwarePeakBytes and threads custom peaks into Roofline & INFEASIBLE_STOP', async () => {
    const fromStagnation = ForgeAscendConfigSchema.parse({
      stagnationWindowW: 5,
      hardwarePeakOps: 1e13,
      hardwarePeakBytes: 2e11,
      enableMultiFidelity: false,
      enableFailureTriage: false,
      maxDebugRetries: 1,
    });
    expect(fromStagnation.plateauWindowW).toBe(5);
    expect(fromStagnation.pPeakOpsPerSec).toBe(1e13);
    expect(fromStagnation.bPeakBytesPerSec).toBe(2e11);
    expect(fromStagnation.enableMultiFidelity).toBe(false);
    expect(fromStagnation.enableFailureTriage).toBe(false);
    expect(fromStagnation.maxDebugRetries).toBe(1);

    const preferPlateau = ForgeAscendConfigSchema.parse({
      plateauWindowW: 2,
      stagnationWindowW: 6,
    });
    expect(preferPlateau.plateauWindowW).toBe(2);

    // Verify custom hardwarePeakOps/Bytes changes Roofline feasibility from feasible (on 950DT 8e14) to INFEASIBLE_STOP (on 1e13)!
    const strategy = new ForgeAscendLoopStrategy();
    const host = createForgeScriptedHost({
      totalEvals: 20,
      contractOverrides: {
        // On 950DT (8e14), 8e10 / 8e14 * 1e6 = 100us <= 150*1.2 (feasible).
        // On custom 1e14 peak, 8e10 / 1e14 * 1e6 = 800us > 150*1.2 (INFEASIBLE_STOP)!
        theoreticalCost: { ops: 8e10, minBytes: 3.2e7, dominantUnit: 'cube' },
        deliveryMode: { kind: 'explicit_target', targetLatencyUs: 150 },
      },
      leaderHandler: async (envelope) => {
        if (envelope.dispatchId.includes('forge-distill')) {
          return {
            structuredOutput: {
              decisions: [makeNode({ id: 'D0.1', phase: 'M0', verifyTag: 'accuracy' })],
            },
          };
        }
        // Let fallbackMetaDecision run by returning empty text
        return { outputText: '' };
      },
      subagentHandler: async () => ({
        outputText: 'Kernel attempt',
        structuredOutput: { changeSummary: 'Kernel attempt' },
      }),
      verifyHandler: async () => makeVerifyResult(false, true),
    });

    const outcome = await strategy.execute(
      host.ctx,
      ForgeAscendConfigSchema.parse({
        stagnationWindowW: 2,
        hardwarePeakOps: 1e14,
        hardwarePeakBytes: 1e12,
        enableFailureTriage: false,
        maxTotalRounds: 4,
      }),
    );

    expect(outcome.kind).toBe('blocked_needs_human');
    if (outcome.kind === 'blocked_needs_human') {
      expect(outcome.reason).toContain('INFEASIBLE_STOP');
      expect(outcome.reason).toContain('800.00us');
    }
    expect(host.leaderEnvelopes[0]?.staticBriefMarkdown).toContain('1.00e+14');
  });

  it('Audit Gap 3: unconditionally injects high-priority rework-rN node on Stage 3 rejection even when pending DAG nodes exist', async () => {
    const strategy = new ForgeAscendLoopStrategy();
    const existingCheckpoint: ForgeAscendCheckpoint = {
      stageRevision: 1,
      currentRound: 1,
      roundsInRevision: 1,
      segmentStartRound: 1,
      activeBranchId: 'arch-0',
      nextBranchIndex: 1,
      lineageGreen: true,
      m0Audited: true,
      milestoneVersion: 1,
      decisions: [
        makeNode({ id: 'D0.1', phase: 'M0', status: 'kept' }),
        makeNode({ id: 'D1.1', phase: 'M1', status: 'pending', dependsOn: ['D0.1'] }),
        makeNode({ id: 'D1.2', phase: 'M1', status: 'pending', dependsOn: ['D0.1'] }),
      ],
      trace: [],
      branchBestRefs: { 'arch-0': 'refs/multiops/arch-0/c1' },
      branchBestRecords: {
        'arch-0': {
          candidateId: 'cand-1',
          branchId: 'arch-0',
          candidateRef: 'refs/multiops/arch-0/c1',
          metrics: { accuracyPassed: true, sanitizerZeroError: true, medianLatencyUs: 45 },
          summary: 'Initial green',
        },
      },
      branchWorkingRefs: { 'arch-0': 'refs/multiops/arch-0/c1' },
      initializedBranches: ['arch-0'],
      deadEndDirections: [],
      fruitlessReopenStreak: 0,
      staticSpecsQueried: true,
      staticSpecs: [],
      lastRefactorCases: [],
      reworkResolvedInRevision: true,
      rungStats: {
        rung0Attempted: 1,
        rung0Passed: 1,
        rung1Passed: 1,
        rung2Passed: 1,
        rung3Passed: 1,
        earlyPrunedCount: 0,
      },
      triageHistory: [],
      branchSessionIds: {},
      branchDebugRetries: {},
      branchTriageFeedback: {},
      branchWorkspaceFiles: {},
    };
    existingCheckpoint.globalBest = existingCheckpoint.branchBestRecords['arch-0'];

    const host = createForgeScriptedHost({
      totalEvals: 20,
      stageRevision: 2,
      initialCheckpoint: existingCheckpoint,
      reworkDiagnostic: {
        attempt: 1,
        candidateRef: 'refs/multiops/arch-0/c1',
        failedGates: ['semantic_audit'],
        deterministicFindings: { measuredLatencyUs: 45 },
        semanticAuditFindings: {
          verdict: 'reject',
          violations: [
            {
              rule: 'high_level_api_bypass',
              file: 'src/kernel.cpp',
              explanation: 'Avoid high-level op shortcut',
            },
          ],
        },
        rawReportRef: 'stage3/rej.json',
      },
      leaderHandler: async () => ({
        structuredOutput: { diagnosisClass: 'CONVERGE', reason: 'Rework resolved and DAG done' },
      }),
      subagentHandler: async () => ({
        outputText: 'Replaced high-level shortcut with explicit UB kernel',
        structuredOutput: { changeSummary: 'Replaced high-level shortcut' },
      }),
      profileHandler: async () => makeProfileResult(42),
    });

    const outcome = await strategy.execute(
      host.ctx,
      ForgeAscendConfigSchema.parse({ maxTotalRounds: 1 }),
    );
    expect(outcome.kind).toBe('candidate_ready');
    // First subagent turn on revision 2 MUST execute rework-r2 before pending D1.1 / D1.2!
    expect(host.subagentEnvelopes[0]?.perTurnPrompt).toContain('rework-r2');
    expect(host.subagentEnvelopes[0]?.perTurnPrompt).toContain('high_level_api_bypass');
  });

  it('Audit Gap 4 & 5 + DRDebug + KernelBrain: injects dynamic workspaceFiles, refactorCases, antiPatterns, deadEnds, supports debug_resume with resumeSessionId, tracks 4-rung stats, and exposes publicSnapshot', async () => {
    const strategy = new ForgeAscendLoopStrategy();
    const host = createForgeScriptedHost({
      totalEvals: 40,
      generatedFiles: ['kernels/custom_rms_norm.asc', 'tiling/norm_tiling.hpp'],
      antiPatternSnippets: [
        {
          id: 'ap-ub-align',
          collection: 'anti_patterns',
          title: 'UB Alignment Pitfall',
          content: 'Always align DataCopy length to 32 bytes.',
          failureClass: 'memory_violation',
        },
      ],
      leaderHandler: async (envelope) => {
        if (envelope.dispatchId.includes('forge-distill')) {
          return {
            structuredOutput: {
              decisions: [
                makeNode({ id: 'D0.1', phase: 'M0', verifyTag: 'accuracy' }),
                makeNode({ id: 'D1.1', phase: 'M1', dependsOn: ['D0.1'] }),
              ],
            },
          };
        }
        if (envelope.dispatchId.includes('forge-m0audit')) {
          return { structuredOutput: { verdict: 'OK', diagnosis: 'OK' } };
        }
        return { structuredOutput: { diagnosisClass: 'CONVERGE', reason: 'Converged cleanly' } };
      },
      buildHandler: async (_b, callIdx) => {
        // Round 1 fails compile_error -> debug_resume; Rounds 2+ succeed!
        if (callIdx === 1) {
          return {
            ok: false,
            durationMs: 10,
            exitCode: 1,
            diagnostics: [
              { severity: 'error', file: 'kernels/custom_rms_norm.asc', line: 19, message: 'undefined symbol' },
            ],
            rawLogRef: 'build-fail-1.log',
          };
        }
        return { ok: true, durationMs: 10, exitCode: 0, diagnostics: [], rawLogRef: 'build-ok.log' };
      },
      verifyHandler: async (_b, verifyIdx) => {
        // verifyIdx 1 (Round 2, Rung 1 smoke): pass
        // verifyIdx 2 (Round 2, Rung 2 full): pass
        // verifyIdx 3 (Round 3, Rung 1 smoke): fail near_miss_accuracy -> debug_resume
        // verifyIdx 4 (Round 4, Rung 1 smoke): fail near_miss_accuracy -> debug_resume (#2)
        // verifyIdx 5 (Round 5, Rung 1 smoke): fail near_miss_accuracy -> retries exhausted -> revert_and_replan + deadEnd!
        // verifyIdx 6+ (Round 6): pass
        if (verifyIdx >= 3 && verifyIdx <= 5) {
          return makeVerifyResult(false, true);
        }
        return makeVerifyResult(true, true);
      },
      profileHandler: async (_b, pIdx) => makeProfileResult(pIdx === 1 ? 50 : 35),
      subagentHandler: async (_env, idx) => ({
        outputText: `Forge edit #${idx}`,
        structuredOutput: { changeSummary: `Forge edit #${idx}` },
      }),
    });

    const outcome = await strategy.execute(
      host.ctx,
      ForgeAscendConfigSchema.parse({
        enableMultiFidelity: true,
        enableFailureTriage: true,
        maxDebugRetries: 2,
        plateauWindowW: 6,
        maxTotalRounds: 8,
      }),
    );

    expect(outcome.kind).toBe('candidate_ready');

    // Audit Gap 4: dynamic files (no hardcoded op_host/bench_main.cpp or op_kernel/rms_norm_kernel.cpp!)
    const p1 = host.subagentEnvelopes[0]?.perTurnPrompt ?? '';
    expect(p1).toContain('kernels/custom_rms_norm.asc');
    expect(p1).toContain('tiling/norm_tiling.hpp');
    expect(p1).not.toContain('op_host/bench_main.cpp');
    expect(p1).not.toContain('op_kernel/rms_norm_kernel.cpp');
    expect(p1).toContain('Known Anti-Patterns to Avoid');
    expect(p1).toContain('ap-ub-align');

    // DRDebug compile_error debug_resume passed resumeSessionId='sub-sess-1' & triageFeedback to Round 2
    expect(host.subagentEnvelopes[1]?.resumeSessionId).toBe('sub-sess-1');
    expect(host.subagentEnvelopes[1]?.perTurnPrompt).toContain('DRDebug Failure Triage');
    expect(host.subagentEnvelopes[1]?.perTurnPrompt).toContain('kernels/custom_rms_norm.asc:19');

    // Round 5 exhausted 2 debug retries on near_miss_accuracy -> rolled back & recorded deadEnd -> Round 6 prompt sees Dead-End Directions & cleared resumeSessionId
    expect(host.subagentEnvelopes[5]?.resumeSessionId).toBeUndefined();
    expect(host.subagentEnvelopes[5]?.perTurnPrompt).toContain('Dead-End Directions');
    expect(host.rollbacks.length).toBeGreaterThanOrEqual(1);

    // KernelBrain multi-fidelity options verified
    expect(host.verifyCallsWithOpts[0]?.opts).toEqual({
      smokeOnly: true,
      skipSanitizer: true,
      maxRung: 'rung1_smoke',
    });
    expect(host.verifyCallsWithOpts[1]?.opts).toEqual({
      smokeOnly: false,
      maxRung: 'rung2_full_verify',
    });
    expect(host.profileCallsWithOpts[0]?.opts).toEqual({
      maxRung: 'rung3_profile',
      timeoutMs: 600_000,
    });

    // Audit Gap 5: publicSnapshot conforms to Stage2PublicSnapshotSchema with dagNodes, deadEnds, rungStats, branches, triageHistory
    const cp = host.getCheckpoint()!;
    const pub = Stage2PublicSnapshotSchema.parse(cp.publicSnapshot);
    expect(pub.strategyId).toBe('forge-ascend-loop');
    expect(pub.dagNodes?.length).toBeGreaterThanOrEqual(2);
    expect(pub.deadEnds?.length).toBeGreaterThanOrEqual(1);
    expect(pub.branches?.length).toBeGreaterThanOrEqual(1);
    expect(pub.triageHistory?.length).toBeGreaterThanOrEqual(4);
    expect(pub.rungStats).toEqual({
      rung0Attempted: 6,
      rung0Passed: 5,
      rung1Passed: 2,
      rung2Passed: 2,
      rung3Passed: 2,
      earlyPrunedCount: 4,
    });
  });
});
