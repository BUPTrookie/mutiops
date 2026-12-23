import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_ACCURACY_POLICY_BY_DTYPE,
  RefactorExperienceDraftSchema,
  type AntiPatternDraft,
  type AgentCommsMessage,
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
  type Stage2CollabArtifactRef,
  type Stage2HostContext,
  type VerifyResult,
} from '@multiops/stage2-spi';
import { describe, expect, it } from 'vitest';
import { buildTaskCreateParams } from '../../../apps/desktop/src/renderer/lib/task-create-payload.js';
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
  type LeaderDecision,
  type LeaderQuestionAnswerTurn,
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
  subagentSupportsMcpInjection?: boolean;
  failMcpRelayIssuance?: boolean;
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
    /** Structured reply of the dedicated `leader-answer-*` turn (阶段3). */
    answerTurn?: LeaderQuestionAnswerTurn;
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
  /** Durable v2 mailbox port; absent keeps the strategy on the legacy JSONL path. */
  collaborationV2?: import('@multiops/stage2-spi').Stage2CollaborationV2Port;
  /** Hook used by the v2 tests to interleave strategy/port calls in one ordered log. */
  callLog?: string[];
  /** Human wait stub; defaults to an immediate `resume` (no Inbox attached). */
  humanAssistanceHandler?: (
    req: import('@multiops/stage2-spi').HumanAssistanceRequest,
  ) => import('@multiops/stage2-spi').HumanAssistanceResponse;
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
  const humanRequests: import('@multiops/stage2-spi').HumanAssistanceRequest[] = [];
  const collabMessages: AgentCommsMessage[] = [];
  const collabArtifacts: Array<Stage2CollabArtifactRef & { content: string }> = [];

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
      supportsMcpInjection: options.subagentSupportsMcpInjection ?? true,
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
        options.callLog?.push(`student_harness:${callIdx}`);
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

      const payload = scripted.answerTurn ?? scripted.decision;
      const resultPayload: AgentExecutionResult<TOutput> = {
        status: scripted.status ?? 'completed',
        outputText: scripted.outputText ?? (payload ? JSON.stringify(payload) : ''),
        structuredOutput: payload as TOutput,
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
          if (options.failMcpRelayIssuance) {
            throw new Error('relay issuance unavailable');
          }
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
          humanRequests.push(req);
          const response = options.humanAssistanceHandler?.(req) ?? {
            requestId: req.requestId,
            decision: 'resume' as const,
            respondedAt: '2026-11-29T00:01:00.000Z',
          };
          return response;
        },
      },
      collaboration: {
        async postMessage(input) {
          const seq = collabMessages.length + 1;
          const message: AgentCommsMessage = {
            messageId: `msg-${seq}`,
            seq,
            taskId: frozenContract.taskId,
            stageRevision: overrides?.stageRevision ?? options.stageRevision ?? 1,
            fromRole: input.fromRole,
            toRole: input.toRole,
            kind: input.kind,
            subject: input.subject,
            body: input.body,
            ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
            ...(input.replyToId !== undefined ? { replyToId: input.replyToId } : {}),
            ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
            timestamp: '2026-11-29T00:00:02.000Z',
          };
          collabMessages.push(message);
          return message;
        },
        async saveArtifact(input) {
          const n = collabArtifacts.length + 1;
          const extension = input.extension?.startsWith('.')
            ? input.extension
            : `.${input.extension ?? 'md'}`;
          const artifact = {
            artifactId: `art-${n}`,
            kind: input.kind,
            name: input.name,
            path: `/tmp/task-rmsnorm-001/stage2/collaboration/artifacts/${input.kind}/${input.name}${extension}`,
            createdAt: '2026-11-29T00:00:02.000Z',
            bytes: Buffer.byteLength(input.content, 'utf8'),
            sha256: 'b'.repeat(64),
            content: input.content,
          };
          collabArtifacts.push(artifact);
          return artifact;
        },
      },
      ...(options.collaborationV2 !== undefined
        ? { collaborationV2: options.collaborationV2 }
        : {}),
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
    humanRequests,
    collabMessages,
    collabArtifacts,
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
  it('registers only leader-subagent-dual-loop and forge-ascend-loop with valid Zod configs', () => {
    const registry = createDefaultStage2Registry();
    expect(registry.list().map((p) => p.id)).toEqual([
      'leader-subagent-dual-loop',
      'forge-ascend-loop',
    ]);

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

  it('guardLeaderDecision preserves report_coordinator decisions with feedback defaults', () => {
    const host = createScriptedHost({
      maxBranchesK: 2,
      subagentHandler: async () => ({ outputText: 'noop' }),
    });
    const decision = LeaderDecisionSchema.parse({
      action: 'report_coordinator',
      reason: 'Platform test manifest has wrong output shapes for non-default T',
      feedbackCategory: 'test_manifest',
      feedbackDetails: 'qr derives [T,5120] instead of [T,1280].',
    });
    const guarded = guardLeaderDecision(
      decision,
      host.context,
      {
        stageRevision: 1,
        currentRound: 0,
        roundsInRevision: 0,
        activeBranchId: 'arch-0',
        nextBranchIndex: 0,
        existingBranchIds: [],
        branchesCount: 0,
        reworkResolvedInRevision: true,
        history: [],
      },
      LeaderSubagentConfigSchema.parse({}),
    );
    expect(guarded.action).toBe('report_coordinator');
    expect(guarded.feedbackCategory).toBe('test_manifest');
    expect(guarded.feedbackDetails).toBe('qr derives [T,5120] instead of [T,1280].');
    expect(guarded.suggestedActions.length).toBeGreaterThan(0);
    expect(guarded.taskBrief).toBeUndefined();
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
    // Leader may author dispatches/design docs but must never see raw massive profiler log content
    for (const env of host.leaderEnvelopes) {
      expect(env.permissionMode).toBe('workspace_write');
      expect(env.perTurnPrompt).not.toContain('msprof-raw-50mb.log');
      expect(env.staticBriefMarkdown).toContain('You are the Stage 2 Leader');
      expect(env.staticBriefMarkdown).toContain('must NOT implement or edit kernel candidate source');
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

  it('escalates directly to coordinator with coordinator.feedback when Leader reports a blocker', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const host = createScriptedHost({
      totalEvals: 10,
      subagentHandler: async () => ({ outputText: 'must not be dispatched' }),
      leaderHandler: async () => ({
        decision: {
          action: 'report_coordinator',
          reason: 'Test manifest outputShapes are missing; platform guesses wrong buffers',
          feedbackCategory: 'test_manifest',
          feedbackDetails: 'qr should be [T,1280], swa [T,512], q [T,64,512].',
          suggestedActions: ['Reopen Stage 1 and declare outputShapes for every case'],
        },
      }),
    });

    const config = strategy.configSchema.parse({
      enableOuterLoop: false,
      maxTotalRounds: 3,
    });
    const outcome = await strategy.execute(host.context, config);
    expect(outcome).toMatchObject({
      kind: 'escalated_to_coordinator',
      fromRole: 'stage2_leader',
      category: 'test_manifest',
    });
    const feedback = host.emittedEvents.find((e) => e.kind === 'coordinator.feedback');
    expect(feedback).toMatchObject({
      kind: 'coordinator.feedback',
      fromRole: 'stage2_leader',
      category: 'test_manifest',
      blocking: true,
    });
    expect(host.subagentEnvelopes).toHaveLength(0);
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
    expect(staticBrief).toContain('MFU / MBU Roofline Ceiling & Per-Round Comparison');
    expect(staticBrief).toContain('t_floor_us');
    expect(staticBrief).toContain('MFU%');
    expect(staticBrief).toContain('MBU%');

    // Round 1 Leader prompt demands computing the MFU/MBU Roofline ceiling first.
    expect(
      host.leaderEnvelopes.some((env) =>
        env.perTurnPrompt.includes('MFU / MBU Roofline Ceiling (Round 1 Mandatory)'),
      ),
    ).toBe(true);

    // Subsequent Leader prompts contain objective msprof trace table, Roofline floor, [dead end], and constant_output_flag!
    const finalLeaderPrompt = host.leaderEnvelopes[6]?.perTurnPrompt ?? '';
    expect(finalLeaderPrompt).toContain(
      '| Round | Branch | Decisions | lat_us | etaHw | Cube% | Vec% | MTE% | Scalar% | Bubble% | MemAmp | Verdict |',
    );
    expect(finalLeaderPrompt).toContain('t_floor_us');
    expect(finalLeaderPrompt).toContain('MFU / MBU Roofline Comparison (Mandatory)');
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
    expect(host.profileCallsWithOpts[0]?.opts).toEqual({
      maxRung: 'rung3_profile',
      timeoutMs: 600_000,
    });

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

describe('strategy optionKeys drift and frontend payload RPC', () => {
  it('keeps optionKeys aligned with every schema and accepts both modal payloads', async () => {
    const { resolveStage2Config } = await import('../src/index.js');
    const registry = createDefaultStage2Registry();

    const schemaKeys = (schema: unknown): string[] => {
      let current = schema as
        | {
            _def?: {
              shape?: (() => Record<string, unknown>) | Record<string, unknown>;
              schema?: unknown;
            };
          }
        | undefined;
      while (current?._def) {
        const def = current._def;
        if (def.shape) {
          const shape = typeof def.shape === 'function' ? def.shape() : def.shape;
          return Object.keys(shape);
        }
        if (def.schema) {
          current = def.schema as typeof current;
          continue;
        }
        break;
      }
      return [];
    };
    const acceptedAliases: Record<string, ReadonlySet<string>> = {
      'forge-ascend-loop': new Set([
        'stagnationWindowW',
        'hardwarePeakOps',
        'hardwarePeakBytes',
      ]),
    };

    for (const plugin of registry.list()) {
      const shapeKeys = schemaKeys(plugin.configSchema);
      expect(shapeKeys.length, `${plugin.id} schema must expose object keys`).toBeGreaterThan(0);
      const optionKeys = new Set(plugin.optionKeys ?? []);
      expect(
        shapeKeys.filter((key) => !optionKeys.has(key)),
        `${plugin.id} optionKeys missing schema keys`,
      ).toEqual([]);
      const aliases = acceptedAliases[plugin.id] ?? new Set<string>();
      expect(
        [...optionKeys].filter((key) => !shapeKeys.includes(key) && !aliases.has(key)),
        `${plugin.id} optionKeys contains unknown keys`,
      ).toEqual([]);
    }

    const roleConfig = {
      coordinator: { presetId: 'claude-code', model: '', reasoningEffort: '' },
      stage1_design: { presetId: 'claude-code', model: '', reasoningEffort: '' },
      stage2_leader: { presetId: 'direct-llm-api', model: '', reasoningEffort: '' },
      stage2_subagent: { presetId: 'qoder', model: '', reasoningEffort: '' },
      stage3_verify: { presetId: 'workbuddy', model: '', reasoningEffort: '' },
    };
    const presets = [
      { profileId: 'claude-code', protocolDriver: 'stream-json' },
      { profileId: 'direct-llm-api', protocolDriver: 'direct-llm-api' },
      { profileId: 'qoder', protocolDriver: 'acp' },
      { profileId: 'workbuddy', protocolDriver: 'acp' },
    ] as const;
    const makePayload = (stage2StrategyId: string, supportsParallelBranches: boolean) =>
      buildTaskCreateParams({
        operatorName: 'RmsNorm',
        requirementPrompt: 'Implement RmsNorm with Ascend C.',
        stage2StrategyId,
        roleConfig,
        presets,
        enableOuterLoop: true,
        enableRag: true,
        enableStageSkills: true,
        stagnationWindowW: 3,
        parallelBranches: supportsParallelBranches ? 2 : 1,
        enableMultiFidelity: true,
        enableFailureTriage: true,
        enableCrossBranchCrossover: true,
        supportsParallelBranches,
        supportsMultiFidelity: true,
        referenceMode: 'source',
        generationStartMode: 'clean-slate',
        maxGenerations: 3,
        enableM0HardFreeze: true,
        enableM0AuditOnGreen: true,
        enableCompanionPackageExemption: true,
        maxEvals: 24,
        maxBranchesK: 4,
        maxWallClockSec: 300,
        deliveryKind: 'budget_optimal',
        targetSpeedup: 2.5,
        targetLatencyUs: '',
      });

    const payloads = [
      makePayload('leader-subagent-dual-loop', true),
      makePayload('forge-ascend-loop', false),
    ];
    for (const payload of payloads) {
      expect(() =>
        resolveStage2Config(
          registry,
          payload.stage2StrategyId!,
          {
            strategyOptions: payload.strategyOptions,
            enableRag: payload.enableRag,
            enableOuterLoop: payload.enableOuterLoop,
            stagnationWindowW: payload.stagnationWindowW,
            parallelBranches: payload.parallelBranches,
            enableMultiFidelity: payload.enableMultiFidelity,
            enableFailureTriage: payload.enableFailureTriage,
            enableCrossBranchCrossover: payload.enableCrossBranchCrossover,
            maxDebugRetries: payload.maxDebugRetries,
            enableM0AuditOnGreen: payload.enableM0AuditOnGreen,
            enableCompanionPackageExemption: payload.enableCompanionPackageExemption,
            maxBranchesK: payload.budgetLimit?.maxBranchesK,
          },
          'strict',
        ),
      ).not.toThrow();
    }

    const { getDefaultDaemonConfig, startDaemonServer } = await import('@multiops/daemon');
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-payload-rpc-'));
    const { server, address } = await startDaemonServer({
      config: getDefaultDaemonConfig({
        homeDir: home,
        host: '127.0.0.1',
        port: 0,
        toolchainMode: 'mock',
        npuDeviceIds: [0],
      }),
    });
    try {
      for (const [index, payload] of payloads.entries()) {
        const response = await fetch(`${address.httpUrl}/rpc`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: index + 1,
            method: 'task.create',
            params: payload,
          }),
        });
        expect(response.status).toBe(200);
        const body = (await response.json()) as {
          error?: unknown;
          result?: { meta: { config: { stage2StrategyId: string } } };
        };
        expect(body.error).toBeUndefined();
        expect(body.result?.meta.config.stage2StrategyId).toBe(payload.stage2StrategyId);
      }
    } finally {
      await server.close();
      await fs.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 30_000);
});

describe('tool/infrastructure failure separation', () => {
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

describe('direct Leader-Student communication and structured artifacts', () => {
  it('persists Leader dispatch, delivers it verbatim to Student, and feeds Student structured report + artifact back to Leader', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const studentReportJson = JSON.stringify({
      status: 'completed',
      changeSummary: 'Added double-buffered UB tiling',
      leaderReport:
        'Implemented double-buffer tiling and vectorized reduce. Ready for latency measurement.',
      filesChanged: ['op_kernel/rms_norm.cpp'],
      designDecisions: ['Double-buffered TQue<2>'],
      verificationNotes: 'Compiled cleanly locally; host evaluation pending.',
      openIssues: ['Scalar overhead remains'],
      nextStep: 'Tune vector unroll factor',
    });
    const host = createScriptedHost({
      totalEvals: 20,
      subagentHandler: async () => ({ outputText: studentReportJson }),
      profileHandler: async () => makeProfileResult(45),
      leaderHandler: async (_env, callIdx) => {
        if (callIdx === 1) {
          return {
            decision: {
              action: 'dispatch_inner',
              reason: 'Initial implementation requires double-buffered pipeline',
              messageToSubagent:
                'DIRECT-LEADER-MSG: implement double-buffered UB tiling on arch-0.',
              designDocument:
                '# ARCH-DESIGN-42\nUse TQue<2> double buffering and vectorized reduce.',
              taskBrief: {
                loopKind: 'initial_impl',
                objective: 'Implement RmsNorm baseline',
                ragSnippets: [],
                constraints: ['Preserve frozen semantics'],
              },
            },
          };
        }
        return { decision: { action: 'converge', reason: 'Done' } };
      },
    });
    const config = strategy.configSchema.parse({
      maxTotalRounds: 4,
      enableMultiFidelity: false,
      stagnationWindowW: 3,
    });

    const outcome = await strategy.execute(host.context, config);
    expect(outcome.kind).toBe('candidate_ready');

    const leaderDispatch = host.collabArtifacts.find((a) => a.kind === 'leader_dispatch');
    expect(leaderDispatch).toBeDefined();
    expect(leaderDispatch!.content).toContain('DIRECT-LEADER-MSG');
    expect(leaderDispatch!.content).toContain('# ARCH-DESIGN-42');

    const briefMsg = host.collabMessages.find((m) => m.kind === 'brief');
    expect(briefMsg).toMatchObject({
      fromRole: 'stage2_leader',
      toRole: 'stage2_subagent',
      branchId: 'arch-0',
    });
    expect(briefMsg!.body).toContain('DIRECT-LEADER-MSG');
    expect(briefMsg!.metadata?.artifactPath).toBe(leaderDispatch!.path);

    const studentPrompt = host.subagentEnvelopes[0]!.perTurnPrompt;
    expect(studentPrompt).toContain('## Direct Dispatch from Leader');
    expect(studentPrompt).toContain('DIRECT-LEADER-MSG');
    expect(studentPrompt).toContain('## Leader Design Document');
    expect(studentPrompt).toContain('# ARCH-DESIGN-42');
    expect(studentPrompt).toContain(leaderDispatch!.path);
    expect(host.subagentEnvelopes[0]!.staticBriefMarkdown).toContain(
      'Mandatory Reporting Protocol',
    );

    const studentArtifact = host.collabArtifacts.find((a) => a.kind === 'student_report');
    expect(studentArtifact).toBeDefined();
    const payload = JSON.parse(studentArtifact!.content) as {
      parseStatus: string;
      report: Record<string, unknown>;
      rawOutput: string;
    };
    expect(payload.parseStatus).toBe('structured');
    expect(payload.report).toMatchObject({
      filesChanged: ['op_kernel/rms_norm.cpp'],
      designDecisions: ['Double-buffered TQue<2>'],
      openIssues: ['Scalar overhead remains'],
      nextStep: 'Tune vector unroll factor',
    });
    expect(payload.rawOutput).toContain('Double-buffered TQue<2>');

    const reportMsg = host.collabMessages.find((m) => m.kind === 'report');
    expect(reportMsg).toMatchObject({
      fromRole: 'stage2_subagent',
      toRole: 'stage2_leader',
      branchId: 'arch-0',
    });
    expect(reportMsg!.body).toContain('Implemented double-buffer tiling');
    expect(reportMsg!.body).toContain(studentArtifact!.path);
    expect(reportMsg!.metadata?.artifactPath).toBe(studentArtifact!.path);

    const nextLeaderPrompt = host.leaderEnvelopes[1]!.perTurnPrompt;
    expect(nextLeaderPrompt).toContain('## Direct Reports from Student');
    expect(nextLeaderPrompt).toContain('Implemented double-buffer tiling');
    expect(nextLeaderPrompt).toContain(studentArtifact!.path);
  });

  it('synthesizes fallback Leader dispatch/design doc when omitted and preserves text fallback reports', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const rawProse =
      'Plain prose final answer without JSON: edited kernel and added double-buffered tiling.';
    const host = createScriptedHost({
      totalEvals: 20,
      subagentHandler: async () => ({ outputText: rawProse }),
      profileHandler: async () => makeProfileResult(50),
      leaderHandler: async (_env, callIdx) => {
        if (callIdx === 1) {
          return {
            decision: {
              action: 'dispatch_inner',
              reason: 'FALLBACK-REASON-7',
              taskBrief: {
                loopKind: 'initial_impl',
                objective: 'FB-OBJECTIVE-9',
                ragSnippets: [],
                constraints: ['Keep frozen semantics'],
              },
            },
          };
        }
        return { decision: { action: 'converge', reason: 'Done' } };
      },
    });
    const config = strategy.configSchema.parse({
      maxTotalRounds: 4,
      enableMultiFidelity: false,
      stagnationWindowW: 3,
    });

    const outcome = await strategy.execute(host.context, config);
    expect(outcome.kind).toBe('candidate_ready');

    const studentPrompt = host.subagentEnvelopes[0]!.perTurnPrompt;
    expect(studentPrompt).toContain('## Direct Dispatch from Leader');
    expect(studentPrompt).toContain('FB-OBJECTIVE-9');
    expect(studentPrompt).toContain('FALLBACK-REASON-7');
    expect(studentPrompt).toContain('## Leader Design Document');

    const leaderDispatch = host.collabArtifacts.find((a) => a.kind === 'leader_dispatch');
    expect(leaderDispatch).toBeDefined();
    expect(leaderDispatch!.content).toContain('FB-OBJECTIVE-9');
    expect(leaderDispatch!.content).toContain('FALLBACK-REASON-7');

    const studentArtifact = host.collabArtifacts.find((a) => a.kind === 'student_report');
    expect(studentArtifact).toBeDefined();
    const payload = JSON.parse(studentArtifact!.content) as {
      parseStatus: string;
      report: unknown;
      rawOutput: string;
    };
    expect(payload.parseStatus).toBe('text_fallback');
    expect(payload.report).toBeNull();
    expect(payload.rawOutput).toContain(rawProse);

    const reportMsg = host.collabMessages.find((m) => m.kind === 'report');
    expect(reportMsg?.body).toContain('edited kernel and added double-buffered tiling');
    const nextLeaderPrompt = host.leaderEnvelopes[1]!.perTurnPrompt;
    expect(nextLeaderPrompt).toContain('## Direct Reports from Student');
    expect(nextLeaderPrompt).toContain('edited kernel and added double-buffered tiling');
    expect(nextLeaderPrompt).toContain(studentArtifact!.path);
  });
});

// ---------------------------------------------------------------------------
// Collaboration v2 (阶段2): the durable mailbox is the single dispatch/report write
// point. A fake port (the real adapter is covered by
// `packages/workflow-engine/test/collaboration-v2-adapter.test.ts`) proves the strategy
// plans before it starts a harness, replays settled work instead of re-running it, and
// degrades explicitly instead of claiming success when the mailbox cannot prove it.
// ---------------------------------------------------------------------------

type V2Port = import('@multiops/stage2-spi').Stage2CollaborationV2Port;
type V2PlanInput = import('@multiops/stage2-spi').Stage2CollabPlanWaveInput;
type V2ReportEntry = import('@multiops/stage2-spi').Stage2CollabReportEntry;
type V2Turn = import('@multiops/stage2-spi').Stage2CollabTurn;
type V2Outcome = import('@multiops/stage2-spi').Stage2CollabTurnOutcome;
type V2Receipt = import('@multiops/stage2-spi').Stage2CollabWorkerDoneReceipt;
type V2Validation = import('@multiops/stage2-spi').Stage2CollabValidationInput;
type V2DispatchState = import('@multiops/stage2-spi').Stage2CollabDispatchState;

function createFakeCollaborationV2(options: {
  /** `<stepId>|<slot>` → already settled dispatch state (recovery replay). */
  settled?: Record<string, V2DispatchState>;
  seedReports?: V2ReportEntry[];
  failPlanWave?: boolean;
  failBeginTurn?: boolean;
  /** completeTurn answers `committed:false` (the report never became durable). */
  degradeComplete?: boolean;
  /** `submitQuestion` answers `committed:false` (the park never became durable). */
  degradeQuestion?: boolean;
  /** `collectWave` throws (the parked attempt cannot be re-read). */
  failCollectWave?: boolean;
  /** Shared ordered log with the scripted harness so call order can be asserted. */
  callLog?: string[];
} = {}) {
  const calls: string[] = [];
  const record = (entry: string) => {
    calls.push(entry);
    options.callLog?.push(`port:${entry}`);
  };
  const planWaves: V2PlanInput[] = [];
  const completed: Array<{ dispatchId: string; outcome: string; artifactKinds: string[] }> = [];
  const failures: Array<{ dispatchId: string; outcome?: string; reason?: string }> = [];
  const validations: V2Validation[] = [];
  const reports: V2ReportEntry[] = [...(options.seedReports ?? [])];
  const slotByDispatch = new Map<string, string>();
  let seq = 0;

  // --- 阶段3 mailbox state -------------------------------------------------
  // One row per interaction, with the delivery state the real adapter tracks. Reads
  // never mutate; only claim/release/answer/resolve/close change a row.
  type DeliveryState = 'pending' | 'claimed' | 'acked' | 'cancelled' | 'unknown' | 'failed';
  interface FakeSlot {
    stepId: string;
    slot: string;
    branchId: string;
    assignmentId: string;
    dispatchId: string;
    attemptNo: number;
    sessionId: string;
    messageId: string;
    deliveryId: string;
    brief: V2PlanInput['slots'][number]['brief'];
    artifacts: import('@multiops/stage2-spi').Stage2CollabV2ArtifactRef[];
    replayed: boolean;
  }
  interface FakeQuestion {
    questionMessageId: string;
    threadId: string;
    dispatchId: string;
    branchId: string;
    assignmentId: string;
    target: 'leader' | 'human';
    body: string;
    question?: import('@multiops/contracts').StudentQuestionPayload;
    continuation: number;
    turnId: string;
    deliveryId: string;
    state: DeliveryState;
    seq: number;
    createdAt: string;
  }
  interface FakeReply {
    replyMessageId: string;
    questionMessageId: string;
    dispatchId: string;
    branchId: string;
    body: string;
    answer: import('@multiops/contracts').QuestionAnswerPayload;
    deliveryId: string;
    state: DeliveryState;
    seq: number;
    createdAt: string;
  }
  interface FakeGate {
    gateId: string;
    status: 'pending' | 'resolved' | 'cancelled';
    version: number;
    reason: string;
    options: string[];
    branchId?: string;
    dispatchId?: string;
    sourceMessageId?: string;
    assistanceRequestId: string;
    decision?: string;
    responder?: string;
    instruction?: string;
    selectedAction?: string;
    resolvedAt?: string;
    replyMessageId?: string;
  }
  interface FakeSteering {
    messageId: string;
    deliveryId: string;
    targetRole: 'leader' | 'student';
    recipientKey: string;
    branchId?: string;
    dispatchId?: string;
    gateId?: string;
    legacyMessageId?: string;
    instruction: string;
    requestId?: string;
    state: DeliveryState;
    seq: number;
    createdAt: string;
  }
  const slots = new Map<string, FakeSlot>();
  const questions = new Map<string, FakeQuestion>();
  const replies = new Map<string, FakeReply>();
  const gates = new Map<string, FakeGate>();
  const steering = new Map<FakeSteering['deliveryId'], FakeSteering>();
  const dispatchStates = new Map<string, V2DispatchState>();
  const turnStates = new Map<string, string>();
  const terminalStates = new Set<V2DispatchState>(['completed', 'failed', 'cancelled', 'unknown']);
  const stateOf = (dispatchId: string): V2DispatchState =>
    dispatchStates.get(dispatchId) ?? 'planned';
  const live = (entry: FakeSlot) => {
    const state = stateOf(entry.dispatchId);
    return { ...entry, state, settled: terminalStates.has(state) };
  };
  const findQuestionByMessage = (messageId: string) => questions.get(messageId);
  const bySeq = (a: { seq: number }, b: { seq: number }) => a.seq - b.seq;
  /** A Student note is addressable by its branch inbox or by one exact dispatch. */
  const studentKeys = (slot: FakeSlot) =>
    new Set([`branch:${slot.branchId}`, `dispatch:${slot.dispatchId}`, `session:${slot.sessionId}`]);
  const visibleToStudent = (note: FakeSteering, slot: FakeSlot) =>
    studentKeys(slot).has(note.recipientKey);
  const questionEntry = (
    q: FakeQuestion,
  ): import('@multiops/stage2-spi').Stage2CollabInteractionEntry => ({
    kind: 'question',
    state: q.state,
    seq: q.seq,
    createdAt: q.createdAt,
    fromRole: 'student',
    recipientKey: q.target === 'human' ? 'user:human' : 'role:stage2_leader',
    messageId: q.questionMessageId,
    deliveryId: q.deliveryId,
    threadId: q.threadId,
    branchId: q.branchId,
    dispatchId: q.dispatchId,
    assignmentId: q.assignmentId,
    body: q.body,
    question: q.question,
    artifacts: [],
    metadata: {},
  });
  const gateEntry = (gate: FakeGate): import('@multiops/stage2-spi').Stage2CollabHumanGateEntry => ({
    gateId: gate.gateId,
    kind: 'human_assistance',
    status: gate.status,
    version: gate.version,
    createdAt: '2026-12-18T00:00:00.000Z',
    ...(gate.resolvedAt !== undefined ? { resolvedAt: gate.resolvedAt } : {}),
    ...(gate.decision !== undefined ? { decision: gate.decision } : {}),
    ...(gate.responder !== undefined ? { responder: gate.responder } : {}),
    ...(gate.instruction !== undefined ? { instruction: gate.instruction } : {}),
    options: [...gate.options],
    ...(gate.branchId !== undefined ? { branchId: gate.branchId } : {}),
    ...(gate.dispatchId !== undefined ? { dispatchId: gate.dispatchId } : {}),
    ...(gate.sourceMessageId !== undefined ? { sourceMessageId: gate.sourceMessageId } : {}),
    assistanceRequestId: gate.assistanceRequestId,
    ...(gate.replyMessageId !== undefined ? { replyMessageId: gate.replyMessageId } : {}),
  });

  const completeTurn = async (turn: V2Turn, outcome: V2Outcome): Promise<V2Receipt> => {
    record(`completeTurn:${turn.dispatchId}:${outcome.outcome}`);
    turnStates.set(turn.turnId, outcome.outcome);
    dispatchStates.set(turn.dispatchId, options.degradeComplete ? 'unknown' : outcome.outcome);
    completed.push({
      dispatchId: turn.dispatchId,
      outcome: outcome.outcome,
      artifactKinds: (outcome.artifacts ?? []).map((artifact) => artifact.kind),
    });
    const artifacts = (outcome.artifacts ?? []).map((artifact, index) => ({
      artifactId: `art-report-${turn.dispatchId}-${index}`,
      kind: artifact.kind,
      name: artifact.name,
      path: `/mailbox/artifacts/${artifact.kind}/${artifact.name}`,
      sha256: 'c'.repeat(64),
      bytes: artifact.content.length,
      mimeType: artifact.mimeType ?? 'application/json',
      createdAt: '2026-12-18T00:00:00.000Z',
      messageId: `msg-report-${turn.dispatchId}`,
    }));
    if (options.degradeComplete) {
      return {
        dispatchId: turn.dispatchId,
        state: 'unknown',
        turnId: turn.turnId,
        artifacts: [],
        committed: false,
        deliveryUnacked: true,
        error: 'injected report commit failure',
      };
    }
    reports.push({
      slot: slotByDispatch.get(turn.dispatchId) ?? turn.dispatchId,
      dispatchId: turn.dispatchId,
      attemptNo: 1,
      messageId: `msg-report-${turn.dispatchId}`,
      createdAt: '2026-12-18T00:00:00.000Z',
      outcome: outcome.outcome,
      ...(outcome.reportSummary !== undefined ? { summary: outcome.reportSummary } : {}),
      ...(outcome.report !== undefined ? { report: outcome.report } : {}),
      ...(outcome.textReport !== undefined ? { textReport: outcome.textReport } : {}),
      artifacts,
    });
    return {
      dispatchId: turn.dispatchId,
      state: outcome.outcome,
      turnId: turn.turnId,
      reportMessageId: `msg-report-${turn.dispatchId}`,
      workerDoneMessageId: `msg-worker_done-${turn.dispatchId}`,
      artifacts,
      committed: true,
      deliveryUnacked: outcome.outcome !== 'completed',
    };
  };

  const port: V2Port = {
    version: 2,
    async ensureRun() {
      record('ensureRun');
      return { runId: 'run-fake', epoch: 0 };
    },
    async planWave(input) {
      record(`planWave:${input.stepId}`);
      if (options.failPlanWave) {
        throw new Error('injected dispatch commit failure');
      }
      planWaves.push(input);
      return {
        stepId: input.stepId,
        requestId: input.requestId,
        runId: 'run-fake',
        slots: input.slots.map((slotPlan) => {
          // Re-planning the same step replays the committed dispatch (idempotent wave).
          const existing = Array.from(slots.values()).find(
            (entry) => entry.stepId === input.stepId && entry.slot === slotPlan.slot,
          );
          if (existing !== undefined) {
            return { ...live(existing), replayed: true };
          }
          seq += 1;
          const dispatchId = `dsp-${seq}`;
          slotByDispatch.set(dispatchId, slotPlan.slot);
          const settledState = options.settled?.[`${input.stepId}|${slotPlan.slot}`];
          if (settledState !== undefined) dispatchStates.set(dispatchId, settledState);
          slots.set(dispatchId, {
            stepId: input.stepId,
            slot: slotPlan.slot,
            branchId: slotPlan.brief.branchId,
            assignmentId: `asgn-${seq}`,
            dispatchId,
            attemptNo: 1,
            sessionId: `sess-${seq}`,
            messageId: `msg-dispatch-${seq}`,
            deliveryId: `dlv-${seq}`,
            brief: slotPlan.brief,
            artifacts: [
              {
                artifactId: `art-dispatch-${seq}`,
                kind: 'leader_dispatch',
                name: `leader-dispatch-${slotPlan.slot}`,
                path: `/mailbox/artifacts/leader_dispatch/${slotPlan.slot}.md`,
                sha256: 'a'.repeat(64),
                bytes: 64,
                mimeType: 'text/markdown',
                createdAt: '2026-12-18T00:00:00.000Z',
                messageId: `msg-dispatch-${seq}`,
              },
            ],
            replayed: settledState !== undefined,
          });
          return live(slots.get(dispatchId)!);
        }),
      };
    },
    async collectWave(input) {
      record(`collectWave:${input.stepId}`);
      if (options.failCollectWave) {
        throw new Error('injected wave replay failure');
      }
      return {
        stepId: input.stepId,
        requestId: '',
        runId: 'run-fake',
        slots: Array.from(slots.values())
          .filter((entry) => entry.stepId === input.stepId)
          .map((entry) => live(entry)),
      };
    },
    async beginTurn(input) {
      record(`beginTurn:${input.slot.dispatchId}`);
      if (options.failBeginTurn) {
        throw new Error('injected delivery claim failure');
      }
      const dispatchId = input.slot.dispatchId;
      const state = stateOf(dispatchId);
      if (terminalStates.has(state)) {
        throw new Error(`dispatch ${dispatchId} is already ${state}`);
      }
      // A turn claims whatever is addressed to its dispatch: the brief delivery plus the
      // pending replies/steering, which then move to `claimed` (consumed exactly once).
      const claimedMessages: import('@multiops/stage2-spi').Stage2CollabClaimedMessage[] = [];
      for (const reply of Array.from(replies.values())
        .filter((entry) => entry.dispatchId === dispatchId && entry.state === 'pending')
        .sort(bySeq)) {
        reply.state = 'claimed';
        claimedMessages.push({
          deliveryId: reply.deliveryId,
          messageId: reply.replyMessageId,
          kind: 'reply',
          body: reply.body,
          branchId: reply.branchId,
          dispatchId: reply.dispatchId,
          fromRole: 'leader',
          seq: reply.seq,
          answer: reply.answer,
        });
      }
      const turnSlot = slots.get(dispatchId);
      for (const note of Array.from(steering.values())
        .filter(
          (entry) =>
            entry.state === 'pending' &&
            entry.targetRole === 'student' &&
            turnSlot !== undefined &&
            visibleToStudent(entry, turnSlot),
        )
        .sort(bySeq)) {
        note.state = 'claimed';
        claimedMessages.push({
          deliveryId: note.deliveryId,
          messageId: note.messageId,
          kind: 'steering',
          body: note.instruction,
          ...(note.branchId !== undefined ? { branchId: note.branchId } : {}),
          dispatchId: note.dispatchId,
          fromRole: 'human',
          seq: note.seq,
          steering: { instruction: note.instruction },
        });
      }
      dispatchStates.set(dispatchId, 'running');
      return {
        turnId: `turn-${dispatchId}`,
        dispatchId,
        sessionId: input.slot.sessionId,
        claimedDeliveryIds: [input.slot.deliveryId ?? '', ...claimedMessages.map((m) => m.deliveryId)],
        reused: false,
        claimedMessages,
      };
    },
    completeTurn,
    async failTurn(turn, input) {
      record(`failTurn:${turn.dispatchId}:${input?.outcome ?? 'failed'}`);
      turnStates.set(turn.turnId, input?.outcome ?? 'failed');
      dispatchStates.set(turn.dispatchId, input?.outcome ?? 'failed');
      failures.push({ dispatchId: turn.dispatchId, outcome: input?.outcome, reason: input?.reason });
      return {
        dispatchId: turn.dispatchId,
        state: input?.outcome ?? 'failed',
        turnId: turn.turnId,
        artifacts: [],
        committed: true,
        deliveryUnacked: true,
      };
    },
    recordWorkerDone: completeTurn,
    async recordValidation(input) {
      record(`recordValidation:${input.verdict}`);
      validations.push(input);
      return { messageId: `msg-verdict-${validations.length}` };
    },
    async readReports() {
      record('readReports');
      return reports.map((entry) => ({ ...entry, artifacts: [...entry.artifacts] }));
    },

    // --- 阶段3: resumable interactions ---------------------------------------
    async submitQuestion(turn, input) {
      const continuation = input.continuation ?? 1;
      record(`submitQuestion:${turn.dispatchId}:c${continuation}:${input.question.target}`);
      if (options.degradeQuestion) {
        // Persistence failed: the dispatch must stay runnable and the caller degrades.
        return {
          dispatchId: turn.dispatchId,
          assignmentId: slots.get(turn.dispatchId)?.assignmentId ?? '',
          branchId: slots.get(turn.dispatchId)?.branchId ?? '',
          questionMessageId: `msg-void-${turn.dispatchId}`,
          threadId: `thr-void-${turn.dispatchId}`,
          target: input.question.target,
          turnId: turn.turnId,
          state: 'running',
          committed: false,
          replayed: false,
          error: 'injected question commit failure',
        };
      }
      const slot = slots.get(turn.dispatchId);
      const questionMessageId = `msg-q-${turn.dispatchId}-c${continuation}`;
      const existing = questions.get(questionMessageId);
      if (existing !== undefined) {
        return {
          dispatchId: turn.dispatchId,
          assignmentId: existing.assignmentId,
          branchId: existing.branchId,
          questionMessageId,
          threadId: existing.threadId,
          target: existing.target,
          deliveryId: existing.deliveryId,
          ...(existing.target === 'human' ? { gateId: `gate-${questionMessageId.slice(4)}` } : {}),
          turnId: turn.turnId,
          state: stateOf(turn.dispatchId),
          committed: true,
          replayed: true,
        };
      }
      seq += 1;
      const target = input.question.target;
      const gateId = target === 'human' ? `gate-${questionMessageId.slice(4)}` : undefined;
      questions.set(questionMessageId, {
        questionMessageId,
        threadId: `thr-${questionMessageId}`,
        dispatchId: turn.dispatchId,
        branchId: slot?.branchId ?? '',
        assignmentId: slot?.assignmentId ?? '',
        target,
        body: input.question.question,
        question: input.question,
        continuation,
        turnId: turn.turnId,
        deliveryId: `dlv-q-${seq}`,
        state: 'pending',
        seq,
        createdAt: '2026-12-18T00:00:00.000Z',
      });
      if (gateId !== undefined && !gates.has(gateId)) {
        seq += 1;
        gates.set(gateId, {
          gateId,
          status: 'pending',
          version: 1,
          reason: input.question.question,
          options: input.question.options ?? [],
          ...(slot?.branchId !== undefined ? { branchId: slot.branchId } : {}),
          dispatchId: turn.dispatchId,
          sourceMessageId: questionMessageId,
          assistanceRequestId: gateId,
        });
      }
      // `submitQuestion` closes the turn (the harness call is over) and parks the attempt.
      turnStates.set(turn.turnId, 'completed');
      dispatchStates.set(turn.dispatchId, target === 'human' ? 'waiting_gate' : 'waiting_reply');
      return {
        dispatchId: turn.dispatchId,
        assignmentId: slot?.assignmentId ?? '',
        branchId: slot?.branchId ?? '',
        questionMessageId,
        threadId: `thr-${questionMessageId}`,
        target,
        deliveryId: `dlv-q-${seq}`,
        ...(gateId !== undefined ? { gateId } : {}),
        turnId: turn.turnId,
        state: target === 'human' ? 'waiting_gate' : 'waiting_reply',
        committed: true,
        replayed: false,
      };
    },
    async readPendingInteractions(input) {
      record(
        `readPendingInteractions:${(input?.kinds ?? ['question', 'reply', 'steering', 'gate']).join('+')}:${input?.role ?? 'all'}`,
      );
      const kinds = new Set(input?.kinds ?? ['question', 'reply', 'steering', 'gate']);
      const role = input?.role;
      const includeClosed = input?.includeClosed ?? false;
      const open = (state: DeliveryState) =>
        includeClosed ? state !== 'unknown' : state === 'pending' || state === 'claimed';
      const entries: import('@multiops/stage2-spi').Stage2CollabInteractionEntry[] = [];
      if (kinds.has('question') && (role === undefined || role === 'leader')) {
        for (const q of Array.from(questions.values()).sort(bySeq)) {
          if (!open(q.state) || q.target !== 'leader') continue;
          if (input?.dispatchId !== undefined && q.dispatchId !== input.dispatchId) continue;
          if (input?.branchId !== undefined && q.branchId !== input.branchId) continue;
          entries.push(questionEntry(q));
        }
      }
      if (kinds.has('question') && (role === undefined || role === 'human')) {
        for (const q of Array.from(questions.values()).sort(bySeq)) {
          if (!open(q.state) || q.target !== 'human') continue;
          if (input?.dispatchId !== undefined && q.dispatchId !== input.dispatchId) continue;
          entries.push(questionEntry(q));
        }
      }
      if (kinds.has('reply') && (role === undefined || role === 'student')) {
        for (const reply of Array.from(replies.values()).sort(bySeq)) {
          if (!open(reply.state)) continue;
          if (input?.dispatchId !== undefined && reply.dispatchId !== input.dispatchId) continue;
          if (input?.branchId !== undefined && reply.branchId !== input.branchId) continue;
          entries.push({
            kind: 'reply',
            state: reply.state,
            seq: reply.seq,
            createdAt: reply.createdAt,
            fromRole: 'leader',
            recipientKey: `dispatch:${reply.dispatchId}`,
            messageId: reply.replyMessageId,
            deliveryId: reply.deliveryId,
            threadId: `thr-${reply.questionMessageId}`,
            replyToMessageId: reply.questionMessageId,
            branchId: reply.branchId,
            dispatchId: reply.dispatchId,
            body: reply.body,
            answer: reply.answer,
            artifacts: [],
            metadata: {},
          });
        }
      }
      if (kinds.has('steering')) {
        for (const note of Array.from(steering.values()).sort(bySeq)) {
          if (!open(note.state)) continue;
          if (role === 'leader' && note.targetRole !== 'leader') continue;
          if (role === 'student' && note.targetRole !== 'student') continue;
          if (role === 'human') continue;
          if (input?.branchId !== undefined && note.branchId !== input.branchId) continue;
          if (input?.dispatchId !== undefined && note.dispatchId !== input.dispatchId) continue;
          entries.push({
            kind: 'steering',
            state: note.state,
            seq: note.seq,
            createdAt: note.createdAt,
            fromRole: 'human',
            recipientKey:
              note.targetRole === 'leader' ? 'role:stage2_leader' : `dispatch:${note.dispatchId}`,
            messageId: note.messageId,
            deliveryId: note.deliveryId,
            branchId: note.branchId,
            dispatchId: note.dispatchId,
            gateId: note.gateId,
            body: note.instruction,
            steering: {
              instruction: note.instruction,
              ...(note.legacyMessageId !== undefined
                ? { legacyMessageId: note.legacyMessageId }
                : {}),
            },
            artifacts: [],
            metadata: {},
          });
        }
      }
      if (kinds.has('gate') && role === undefined) {
        // Mirrors the real adapter: gate rows are only listed on an unscoped read.
        for (const gate of Array.from(gates.values())) {
          const closed = gate.status !== 'pending';
          if (closed && !includeClosed) continue;
          if (input?.dispatchId !== undefined && gate.dispatchId !== input.dispatchId) continue;
          if (input?.branchId !== undefined && gate.branchId !== input.branchId) continue;
          entries.push({
            kind: 'gate',
            state: gate.status === 'pending' ? 'pending' : 'resolved',
            seq: 0,
            createdAt: '2026-12-18T00:00:00.000Z',
            fromRole: 'strategy',
            recipientKey: 'user:human',
            gateId: gate.gateId,
            dispatchId: gate.dispatchId,
            branchId: gate.branchId,
            body: gate.reason,
            gate: gateEntry(gate),
            artifacts: [],
            metadata: {},
          });
        }
      }
      return entries;
    },
    async claimInteraction(input) {
      record(`claimInteraction:${input.kind}:${input.deliveryId ?? input.messageId}`);
      const row =
        input.kind === 'question'
          ? Array.from(questions.values()).find(
              (entry) =>
                (input.deliveryId !== undefined && entry.deliveryId === input.deliveryId) ||
                (input.messageId !== undefined && entry.questionMessageId === input.messageId),
            )
          : input.kind === 'reply'
            ? Array.from(replies.values()).find(
                (entry) =>
                  (input.deliveryId !== undefined && entry.deliveryId === input.deliveryId) ||
                  (input.messageId !== undefined && entry.replyMessageId === input.messageId),
              )
            : Array.from(steering.values()).find(
                (entry) =>
                  (input.deliveryId !== undefined && entry.deliveryId === input.deliveryId) ||
                  (input.messageId !== undefined && entry.messageId === input.messageId),
              );
      if (row === undefined) {
        return { status: 'not_found', claimed: false, error: 'interaction not found' };
      }
      if (input.dispatchId !== undefined && row.dispatchId !== input.dispatchId) {
        return { status: 'rejected', claimed: false, error: 'dispatch fence mismatch' };
      }
      if (row.state === 'claimed') {
        return { status: 'already_claimed', claimed: false, deliveryId: row.deliveryId };
      }
      if (row.state !== 'pending') {
        return { status: 'already_closed', claimed: false, deliveryId: row.deliveryId };
      }
      row.state = 'claimed';
      return { status: 'claimed', claimed: true, deliveryId: row.deliveryId };
    },
    async releaseInteraction(input) {
      record(`releaseInteraction:${input.deliveryId}:${input.status}`);
      const row =
        Array.from(questions.values()).find((entry) => entry.deliveryId === input.deliveryId) ??
        Array.from(replies.values()).find((entry) => entry.deliveryId === input.deliveryId) ??
        Array.from(steering.values()).find((entry) => entry.deliveryId === input.deliveryId);
      if (row === undefined) return { status: 'not_found', claimed: false };
      row.state = input.status;
      return { status: 'released', claimed: false, deliveryId: input.deliveryId };
    },
    async deliverAnswerToDispatch(input) {
      const existing = Array.from(replies.values()).find(
        (entry) => entry.questionMessageId === input.questionMessageId,
      );
      if (existing !== undefined) {
        record(`deliverAnswerToDispatch:${existing.dispatchId}:replayed`);
        return {
          dispatchId: existing.dispatchId,
          branchId: existing.branchId,
          questionMessageId: existing.questionMessageId,
          replyMessageId: existing.replyMessageId,
          deliveryId: existing.deliveryId,
          questionAcked: false,
          resumed: false,
          state: stateOf(existing.dispatchId),
          replayed: true,
        };
      }
      const question = findQuestionByMessage(input.questionMessageId);
      if (question === undefined) {
        throw new Error(`unknown question message ${input.questionMessageId}`);
      }
      const slot = slots.get(question.dispatchId);
      seq += 1;
      const replyMessageId = `msg-a-${input.questionMessageId.slice(4)}`;
      replies.set(replyMessageId, {
        replyMessageId,
        questionMessageId: input.questionMessageId,
        dispatchId: question.dispatchId,
        branchId: question.branchId,
        body: input.answer,
        answer: {
          questionMessageId: input.questionMessageId,
          answer: input.answer,
          answeredBy: input.answeredBy,
          ...(input.gateId !== undefined ? { gateId: input.gateId } : {}),
          ...(input.decision !== undefined ? { decision: input.decision } : {}),
          ...(input.selectedAction !== undefined ? { selectedAction: input.selectedAction } : {}),
        },
        deliveryId: `dlv-a-${seq}`,
        state: 'pending',
        seq,
        createdAt: '2026-12-18T00:00:00.000Z',
      });
      // The answer closes the question delivery; the parked attempt only runs again when
      // the next turn claims the reply (`beginTurn`), exactly like the real adapter.
      const wasPending = question.state === 'pending' || question.state === 'claimed';
      question.state = 'acked';
      record(`deliverAnswerToDispatch:${question.dispatchId}`);
      return {
        dispatchId: question.dispatchId,
        branchId: question.branchId,
        questionMessageId: input.questionMessageId,
        replyMessageId,
        deliveryId: `dlv-a-${seq}`,
        questionDeliveryId: question.deliveryId,
        questionAcked: wasPending,
        resumed: false,
        state: stateOf(question.dispatchId),
        replayed: false,
      };
    },
    async createHumanGate(input) {
      const existing = gates.get(input.assistanceRequestId);
      if (existing !== undefined) {
        record(`createHumanGate:${existing.gateId}:replayed`);
        return gateEntry(existing);
      }
      const gate: FakeGate = {
        gateId: input.assistanceRequestId,
        status: 'pending',
        version: 1,
        reason: input.reason,
        options: input.suggestedActions ?? [],
        ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
        ...(input.dispatchId !== undefined ? { dispatchId: input.dispatchId } : {}),
        ...(input.sourceMessageId !== undefined ? { sourceMessageId: input.sourceMessageId } : {}),
        assistanceRequestId: input.assistanceRequestId,
      };
      gates.set(gate.gateId, gate);
      record(`createHumanGate:${gate.gateId}`);
      return gateEntry(gate);
    },
    async readHumanGates(input) {
      record(`readHumanGates:${input?.dispatchId ?? 'all'}`);
      return Array.from(gates.values())
        .filter((gate) => {
          if (input?.dispatchId !== undefined && gate.dispatchId !== input.dispatchId) return false;
          if (input?.branchId !== undefined && gate.branchId !== input.branchId) return false;
          if (input?.status !== undefined && gate.status !== input.status) return false;
          return true;
        })
        .map(gateEntry);
    },
    async resolveHumanGate(input) {
      record(`resolveHumanGate:${input.gateId}:${input.decision}`);
      const gate = gates.get(input.gateId);
      if (gate === undefined) throw new Error(`unknown gate ${input.gateId}`);
      if (input.expectedVersion !== undefined && input.expectedVersion !== gate.version) {
        throw new Error(`gate version conflict (${gate.version})`);
      }
      if (gate.status !== 'pending') {
        return {
          gateId: gate.gateId,
          decision: gate.decision ?? input.decision,
          responder: gate.responder ?? input.responder ?? 'human',
          version: gate.version,
          status: 'already_resolved',
          won: false,
          ...(gate.replyMessageId !== undefined ? { replyMessageId: gate.replyMessageId } : {}),
          ...(gate.dispatchId !== undefined ? { dispatchId: gate.dispatchId } : {}),
          resumed: false,
          replayed: true,
        };
      }
      gate.status = 'resolved';
      gate.version += 1;
      gate.decision = input.decision;
      gate.responder = input.responder ?? 'human';
      gate.resolvedAt = '2026-12-18T00:00:01.000Z';
      if (input.instruction !== undefined) gate.instruction = input.instruction;
      if (input.selectedAction !== undefined) gate.selectedAction = input.selectedAction;
      let replyMessageId: string | undefined;
      if (input.decision === 'abort') {
        // An abort must never queue work for a dispatch that will not run again.
        for (const reply of replies.values()) {
          if (reply.dispatchId === gate.dispatchId && reply.state !== 'acked') {
            reply.state = 'cancelled';
          }
        }
      } else {
        const questionId = gate.sourceMessageId;
        if (questionId !== undefined && input.deliver !== false) {
          const question = findQuestionByMessage(questionId);
          const reply = Array.from(replies.values()).find(
            (entry) => entry.questionMessageId === questionId,
          );
          if (reply === undefined) {
            seq += 1;
            replyMessageId = `msg-a-${questionId.slice(4)}`;
            replies.set(replyMessageId, {
              replyMessageId,
              questionMessageId: questionId,
              dispatchId: gate.dispatchId ?? question?.dispatchId ?? '',
              branchId: gate.branchId ?? question?.branchId ?? '',
              body: input.instruction ?? `Human decided: ${input.decision}`,
              answer: {
                questionMessageId: questionId,
                answer: input.instruction ?? `Human decided: ${input.decision}`,
                answeredBy: 'human',
                gateId: gate.gateId,
                decision: input.decision,
                ...(input.selectedAction !== undefined
                  ? { selectedAction: input.selectedAction }
                  : {}),
              },
              deliveryId: `dlv-a-${seq}`,
              state: 'pending',
              seq,
              createdAt: '2026-12-18T00:00:01.000Z',
            });
          } else {
            replyMessageId = reply.replyMessageId;
          }
          if (question !== undefined) question.state = 'acked';
        }
        if (input.decision === 'override_instruction' && input.instruction !== undefined) {
          // The mailbox posts the follow-up instruction as durable Leader steering.
          seq += 1;
          steering.set(`dlv-s-${seq}`, {
            messageId: `msg-s-${seq}`,
            deliveryId: `dlv-s-${seq}`,
            targetRole: 'leader',
            recipientKey: 'role:stage2_leader',
            gateId: gate.gateId,
            instruction: input.instruction,
            requestId: `stage2|steering|gate|${gate.gateId}`,
            state: 'pending',
            seq,
            createdAt: '2026-12-18T00:00:01.000Z',
          });
        }
      }
      gate.replyMessageId = replyMessageId;
      return {
        gateId: gate.gateId,
        decision: input.decision,
        responder: gate.responder,
        version: gate.version,
        status: 'resolved',
        won: true,
        ...(replyMessageId !== undefined ? { replyMessageId } : {}),
        ...(gate.dispatchId !== undefined ? { dispatchId: gate.dispatchId } : {}),
        resumed: input.decision !== 'abort',
        replayed: false,
      };
    },
    async postSteering(input) {
      const existing = Array.from(steering.values()).find(
        (entry) =>
          (input.requestId !== undefined && entry.requestId === input.requestId) ||
          (input.legacyMessageId !== undefined &&
            entry.legacyMessageId === input.legacyMessageId),
      );
      if (existing !== undefined) {
        // A stable request id replays: the write already happened, so nothing new is recorded.
        record(`postSteering:${input.targetRole ?? 'leader'}:${input.branchId ?? '-'}:replayed`);
        return {
          messageId: existing.messageId,
          deliveryId: existing.deliveryId,
          recipientKey: existing.recipientKey,
          targetRole: existing.targetRole,
          ...(existing.branchId !== undefined ? { branchId: existing.branchId } : {}),
          ...(existing.dispatchId !== undefined ? { dispatchId: existing.dispatchId } : {}),
          state: existing.state,
          replayed: true,
        };
      }
      if (input.targetRole === 'student' && input.branchId === undefined) {
        throw new Error('student steering requires an exact branch');
      }
      let recipientKey = 'role:stage2_leader';
      if (input.targetRole === 'student') {
        if (input.dispatchId !== undefined) {
          recipientKey = `dispatch:${input.dispatchId}`;
        } else if (Array.from(slots.values()).some((slot) => slot.branchId === input.branchId)) {
          // A branch inbox only exists once the branch has a dispatch, exactly like the
          // real adapter (which throws NotFound for an unknown branch session).
          recipientKey = `branch:${input.branchId}`;
        } else {
          record('postSteering:rejected');
          throw new Error(`no mailbox session for branch ${input.branchId}`);
        }
      }
      record(`postSteering:${input.targetRole ?? 'leader'}:${input.branchId ?? '-'}`);
      seq += 1;
      const note: FakeSteering = {
        messageId: `msg-s-${seq}`,
        deliveryId: `dlv-s-${seq}`,
        targetRole: input.targetRole ?? 'leader',
        recipientKey,
        ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
        ...(input.dispatchId !== undefined ? { dispatchId: input.dispatchId } : {}),
        ...(input.gateId !== undefined ? { gateId: input.gateId } : {}),
        ...(input.legacyMessageId !== undefined
          ? { legacyMessageId: input.legacyMessageId }
          : {}),
        instruction: input.instruction,
        ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
        state: 'pending',
        seq,
        createdAt: '2026-12-18T00:00:00.000Z',
      };
      steering.set(note.deliveryId, note);
      return {
        messageId: note.messageId,
        deliveryId: note.deliveryId,
        recipientKey: note.recipientKey,
        targetRole: note.targetRole,
        ...(note.branchId !== undefined ? { branchId: note.branchId } : {}),
        ...(note.dispatchId !== undefined ? { dispatchId: note.dispatchId } : {}),
        state: note.state,
        replayed: false,
      };
    },
    async claimSteering(input) {
      record(
        `claimSteering:${input.targetRole}:${input.branchId ?? '-'}/${input.dispatchId ?? '-'}`,
      );
      const claimed: import('@multiops/stage2-spi').Stage2CollabClaimedSteering[] = [];
      const slot = input.dispatchId !== undefined ? slots.get(input.dispatchId) : undefined;
      for (const note of Array.from(steering.values()).sort(bySeq)) {
        if (note.state !== 'pending') continue;
        if (note.targetRole !== input.targetRole) continue;
        if (input.targetRole === 'student') {
          // Never broadcast: only the addressed branch inbox may take the note.
          if (slot === undefined) {
            if (input.branchId === undefined || note.branchId !== input.branchId) continue;
          } else if (!visibleToStudent(note, slot)) {
            continue;
          }
        }
        note.state = 'claimed';
        claimed.push({
          deliveryId: note.deliveryId,
          messageId: note.messageId,
          instruction: note.instruction,
          ...(note.branchId !== undefined ? { branchId: note.branchId } : {}),
          ...(note.dispatchId !== undefined ? { dispatchId: note.dispatchId } : {}),
          ...(note.gateId !== undefined ? { gateId: note.gateId } : {}),
          ...(note.legacyMessageId !== undefined ? { legacyMessageId: note.legacyMessageId } : {}),
          seq: note.seq,
          createdAt: note.createdAt,
        });
      }
      return claimed;
    },
    async releaseSteering(input) {
      record(`releaseSteering:${input.status}:${input.deliveryIds.join('+')}`);
      let released = 0;
      for (const deliveryId of input.deliveryIds) {
        const note = steering.get(deliveryId);
        if (note === undefined) continue;
        note.state = input.status;
        released += 1;
      }
      return released;
    },
    async closeParkedDispatch(input) {
      record(`closeParkedDispatch:${input.dispatchId}:${input.outcome}`);
      const slot = slots.get(input.dispatchId);
      const closedDeliveryIds: string[] = [];
      const closedGateIds: string[] = [];
      for (const question of questions.values()) {
        if (question.dispatchId === input.dispatchId && question.state !== 'acked') {
          question.state = 'cancelled';
          closedDeliveryIds.push(question.deliveryId);
        }
      }
      for (const reply of replies.values()) {
        if (reply.dispatchId === input.dispatchId && reply.state !== 'acked') {
          reply.state = 'cancelled';
          closedDeliveryIds.push(reply.deliveryId);
        }
      }
      for (const note of steering.values()) {
        if (note.state !== 'pending') continue;
        // The close sweeps the whole dispatch inbox, including branch-addressed notes.
        const inInbox =
          note.dispatchId === input.dispatchId ||
          (note.dispatchId === undefined && slot?.branchId !== undefined && note.branchId === slot.branchId);
        if (!inInbox) continue;
        note.state = 'cancelled';
        closedDeliveryIds.push(note.deliveryId);
      }
      for (const gate of gates.values()) {
        if (gate.dispatchId === input.dispatchId && gate.status === 'pending') {
          gate.status = 'cancelled';
          closedGateIds.push(gate.gateId);
        }
      }
      const replayed = terminalStates.has(stateOf(input.dispatchId));
      dispatchStates.set(input.dispatchId, input.outcome);
      return {
        dispatchId: input.dispatchId,
        assignmentId: slot?.assignmentId ?? '',
        branchId: slot?.branchId ?? '',
        state: input.outcome,
        closedDeliveryIds,
        closedGateIds,
        committed: true,
        replayed,
      };
    },
  };

  return {
    port,
    calls,
    planWaves,
    completed,
    failures,
    validations,
    reports,
    slots,
    questions,
    replies,
    gates,
    steering,
    dispatchStates,
    turnStates,
    /** Leader-target questions still open (nothing was silently answered). */
    openLeaderQuestions: () =>
      Array.from(questions.values()).filter((q) => q.target === 'leader' && q.state === 'pending'),
    openHumanQuestions: () =>
      Array.from(questions.values()).filter((q) => q.target === 'human' && q.state === 'pending'),
    pendingSteering: () => Array.from(steering.values()).filter((n) => n.state === 'pending'),
  };
}

describe('Stage 2 collaboration v2 execution switching', () => {
  const structuredReportJson = JSON.stringify({
    status: 'completed',
    changeSummary: 'Persistent kernel with double-buffered reduce',
    leaderReport: 'MAILBOX-REPORT: persistent kernel landed, latency improved.',
    filesChanged: ['op_kernel/rms_norm.cpp'],
    openIssues: [],
    nextStep: 'profile on device',
  });

  const leaderDispatch = (callIdx: number): { decision: LeaderDecision } =>
    callIdx === 1
      ? {
          decision: {
            action: 'dispatch_inner',
            reason: 'Round 1 needs the persistent reduce',
            messageToSubagent: 'MAILBOX-DISPATCH: implement the persistent kernel.',
            designDocument: '# MAILBOX-DESIGN\nPersistent CTA reduce with double buffering.',
            taskBrief: {
              loopKind: 'initial_impl',
              objective: 'Implement RmsNorm baseline',
              ragSnippets: [],
              constraints: ['Preserve frozen semantics'],
            },
          },
        }
      : { decision: { action: 'converge', reason: 'Done' } };

  it('plans the wave through the durable mailbox before starting any Student harness', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const callLog: string[] = [];
    const mailbox = createFakeCollaborationV2({ callLog });
    const host = createScriptedHost({
      totalEvals: 20,
      callLog,
      collaborationV2: mailbox.port,
      subagentHandler: async () => ({ outputText: structuredReportJson }),
      profileHandler: async () => makeProfileResult(45),
      leaderHandler: async (_env, callIdx) => leaderDispatch(callIdx),
    });
    const config = strategy.configSchema.parse({
      maxTotalRounds: 3,
      enableMultiFidelity: false,
      stagnationWindowW: 3,
    });

    const outcome = await strategy.execute(host.context, config);
    expect(outcome.kind).toBe('candidate_ready');

    // One wave per policy step, deterministic ids, and it is committed before the harness.
    expect(mailbox.planWaves).toHaveLength(1);
    const wave = mailbox.planWaves[0]!;
    expect(wave.stepId).toBe('stage2.r1.round1');
    expect(wave.requestId).toBe('stage2|wave|task-rmsnorm-001|stage2.r1.round1');
    expect(wave.slots.map((slot) => slot.slot)).toEqual(['arch-0']);
    const planIndex = callLog.indexOf('port:planWave:stage2.r1.round1');
    const harnessIndex = callLog.findIndex((entry) => entry.startsWith('student_harness:'));
    expect(planIndex).toBeGreaterThanOrEqual(0);
    expect(harnessIndex).toBeGreaterThan(planIndex);

    // The Student prompt is built from the persisted dispatch, including mailbox identity.
    const studentPrompt = host.subagentEnvelopes[0]!.perTurnPrompt;
    expect(studentPrompt).toContain('MAILBOX-DISPATCH');
    expect(studentPrompt).toContain('# MAILBOX-DESIGN');
    expect(studentPrompt).toContain('## Mailbox Identity (durable dispatch)');
    expect(studentPrompt).toContain('dsp-1');
    expect(studentPrompt).toContain('/mailbox/artifacts/leader_dispatch/arch-0.md');

    // v2 owns the dispatch/report ledger, so the legacy JSONL mailbox stays untouched.
    expect(host.collabMessages.filter((m) => m.kind === 'brief')).toHaveLength(0);
    expect(host.collabArtifacts.filter((a) => a.kind === 'leader_dispatch')).toHaveLength(0);

    // Report → worker_done → host validation, in that order.
    expect(mailbox.calls).toContain('beginTurn:dsp-1');
    expect(mailbox.completed).toEqual([
      { dispatchId: 'dsp-1', outcome: 'completed', artifactKinds: ['student_report'] },
    ]);
    expect(mailbox.validations.map((entry) => entry.verdict)).toEqual(['accepted']);
    expect(mailbox.validations[0]!.runSummary?.outcome).toBe('promoted');
    expect(mailbox.calls.indexOf('completeTurn:dsp-1:completed')).toBeLessThan(
      mailbox.calls.indexOf('recordValidation:accepted'),
    );

    // The next Leader turn reads the report back from the mailbox, not from memory.
    const nextLeaderPrompt = host.leaderEnvelopes[1]!.perTurnPrompt;
    expect(nextLeaderPrompt).toContain('## Direct Reports from Student');
    expect(nextLeaderPrompt).toContain('MAILBOX-REPORT');
    expect(nextLeaderPrompt).toContain('- Mailbox: dispatch `dsp-1`');
    expect(nextLeaderPrompt).toContain('/mailbox/artifacts/student_report/');
  });

  it('stops the round without starting a Student when the dispatch cannot be committed', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const mailbox = createFakeCollaborationV2({ failPlanWave: true });
    const callLog: string[] = [];
    const host = createScriptedHost({
      totalEvals: 20,
      callLog,
      collaborationV2: mailbox.port,
      subagentHandler: async () => ({ outputText: structuredReportJson }),
      profileHandler: async () => makeProfileResult(45),
      leaderHandler: async (_env, callIdx) => leaderDispatch(callIdx),
    });
    const config = strategy.configSchema.parse({
      maxTotalRounds: 3,
      enableMultiFidelity: false,
      stagnationWindowW: 3,
    });

    const outcome = await strategy.execute(host.context, config);
    expect(outcome).toEqual({ kind: 'interrupted', checkpointSaved: true });
    // No committed dispatch means no harness may run.
    expect(callLog.some((entry) => entry.startsWith('student_harness:'))).toBe(false);
    expect(host.subagentEnvelopes).toHaveLength(0);
    expect(mailbox.completed).toHaveLength(0);
    expect(host.getBudget().usedEvals).toBe(0);
  });

  it('replays a settled dispatch after a restart instead of re-executing the Student', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const recoveredReport: V2ReportEntry = {
      slot: 'arch-0',
      dispatchId: 'dsp-1',
      attemptNo: 1,
      messageId: 'msg-report-dsp-1',
      createdAt: '2026-12-18T00:00:00.000Z',
      outcome: 'completed',
      summary: {
        parseStatus: 'structured',
        leaderReport: 'RECOVERED-REPORT: kernel already implemented before the crash.',
        changeSummary: 'Recovered from the durable mailbox',
        filesChanged: ['op_kernel/rms_norm.cpp'],
        openIssues: [],
      },
      artifacts: [
        {
          artifactId: 'art-report-dsp-1',
          kind: 'student_report',
          name: 'student-report-r1-arch-0',
          path: '/mailbox/artifacts/student_report/recovered.json',
          sha256: 'd'.repeat(64),
          bytes: 12,
          mimeType: 'application/json',
          createdAt: '2026-12-18T00:00:00.000Z',
          messageId: 'msg-report-dsp-1',
        },
      ],
    };
    const callLog: string[] = [];
    const mailbox = createFakeCollaborationV2({
      callLog,
      settled: { 'stage2.r1.round1|arch-0': 'completed' },
      seedReports: [recoveredReport],
    });
    const host = createScriptedHost({
      totalEvals: 20,
      callLog,
      collaborationV2: mailbox.port,
      subagentHandler: async () => ({ outputText: structuredReportJson }),
      profileHandler: async () => makeProfileResult(45),
      leaderHandler: async (_env, callIdx) => leaderDispatch(callIdx),
    });
    const config = strategy.configSchema.parse({
      maxTotalRounds: 3,
      enableMultiFidelity: false,
      stagnationWindowW: 3,
    });

    await strategy.execute(host.context, config);

    // Round 1 was already settled in the mailbox: no turn claimed, no harness executed.
    expect(mailbox.calls.filter((entry) => entry.startsWith('beginTurn:'))).toHaveLength(1);
    expect(mailbox.calls).not.toContain('beginTurn:dsp-1');
    const roundOneHarness = callLog
      .slice(0, callLog.indexOf('port:planWave:stage2.r1.round2'))
      .filter((entry) => entry.startsWith('student_harness:'));
    expect(roundOneHarness).toHaveLength(0);
    // The recovered durable report still reaches the Leader context.
    const firstLeaderPromptAfterRecovery = host.leaderEnvelopes[1]!.perTurnPrompt;
    expect(firstLeaderPromptAfterRecovery).toContain('RECOVERED-REPORT');
    expect(firstLeaderPromptAfterRecovery).toContain(
      '/mailbox/artifacts/student_report/recovered.json',
    );
    // The wave keeps its plan order and the round counter still advances past the replay.
    expect(mailbox.planWaves.map((wave) => wave.stepId)).toEqual([
      'stage2.r1.round1',
      'stage2.r1.round2',
    ]);
    expect(host.subagentEnvelopes).toHaveLength(1);
  });

  it('surfaces an unprovable report as an explicit mailbox degrade and pauses the round', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const mailbox = createFakeCollaborationV2({ degradeComplete: true });
    const host = createScriptedHost({
      totalEvals: 20,
      collaborationV2: mailbox.port,
      subagentHandler: async () => ({ outputText: structuredReportJson }),
      profileHandler: async () => makeProfileResult(45),
      leaderHandler: async (_env, callIdx) => leaderDispatch(callIdx),
    });
    const config = strategy.configSchema.parse({
      maxTotalRounds: 3,
      enableMultiFidelity: false,
      stagnationWindowW: 3,
    });

    const outcome = await strategy.execute(host.context, config);
    expect(outcome).toEqual({ kind: 'interrupted', checkpointSaved: true });
    expect(mailbox.completed.map((entry) => entry.outcome)).toEqual(['completed']);
    const checkpoint = host.getCheckpoint<LeaderStrategyCheckpoint>();
    expect(checkpoint?.lastFeedback).toContain('Collaboration mailbox degraded');
    expect(checkpoint?.lastFeedback).toContain('injected report commit failure');
  });

  it('does not claim a Student turn when the delivery cannot be claimed', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const mailbox = createFakeCollaborationV2({ failBeginTurn: true });
    const host = createScriptedHost({
      totalEvals: 20,
      collaborationV2: mailbox.port,
      subagentHandler: async () => ({ outputText: structuredReportJson }),
      profileHandler: async () => makeProfileResult(45),
      leaderHandler: async (_env, callIdx) => leaderDispatch(callIdx),
    });
    const config = strategy.configSchema.parse({
      maxTotalRounds: 1,
      enableMultiFidelity: false,
      stagnationWindowW: 3,
    });

    await strategy.execute(host.context, config);
    // The dispatch was committed but never claimed: the harness must not have run.
    expect(host.subagentEnvelopes).toHaveLength(0);
    expect(mailbox.completed).toHaveLength(0);
    expect(host.getBudget().usedEvals).toBe(0);
  });

  it('settles a throwing Student turn as a technical failure so no attempt dangles', async () => {
    const mailbox = createFakeCollaborationV2();
    const host = createScriptedHost({
      collaborationV2: mailbox.port,
      subagentHandler: async () => ({ outputText: structuredReportJson }),
    });
    const branch = await host.context.workspace.createBranch('arch-throw', undefined);
    const wave = await mailbox.port.planWave({
      stepId: 'stage2.r1.round1',
      requestId: 'stage2|wave|task-rmsnorm-001|stage2.r1.round1',
      slots: [
        {
          slot: 'arch-throw',
          brief: {
            briefId: 'brief-throw',
            branchId: 'arch-throw',
            loopKind: 'initial_impl',
            objective: 'Implement RmsNorm',
            ragSnippets: [],
            constraints: [],
            maxLocalEvalBudget: 2,
          },
        },
      ],
    });

    await expect(
      runSubagentBrief(
        host.context,
        {
          briefId: 'brief-throw',
          branchId: 'arch-throw',
          loopKind: 'initial_impl',
          objective: 'Implement RmsNorm',
          ragSnippets: [],
          constraints: [],
          maxLocalEvalBudget: 2,
        },
        LeaderSubagentConfigSchema.parse({ maxRounds: 1 }),
        {
          round: 1,
          branchWorkspace: branch,
          pendingSteering: [],
          dispatch: wave.slots[0],
          stepId: 'stage2.r1.round1',
          onSessionStarted: () => {
            throw new Error('injected harness failure');
          },
        },
      ),
    ).rejects.toThrow('injected harness failure');

    // The claimed turn is closed technically instead of being left open forever.
    expect(mailbox.failures).toEqual([
      {
        dispatchId: 'dsp-1',
        outcome: 'failed',
        reason: expect.stringContaining('injected harness failure'),
      },
    ]);
    expect(mailbox.completed).toHaveLength(0);
  });

  it('keeps the legacy JSONL mailbox path when no v2 port is wired', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const host = createScriptedHost({
      totalEvals: 20,
      subagentHandler: async () => ({ outputText: structuredReportJson }),
      profileHandler: async () => makeProfileResult(45),
      leaderHandler: async (_env, callIdx) => leaderDispatch(callIdx),
    });
    expect(host.context.collaborationV2).toBeUndefined();
    const config = strategy.configSchema.parse({
      maxTotalRounds: 3,
      enableMultiFidelity: false,
      stagnationWindowW: 3,
    });

    const outcome = await strategy.execute(host.context, config);
    expect(outcome.kind).toBe('candidate_ready');
    expect(host.collabMessages.filter((m) => m.kind === 'brief').length).toBeGreaterThan(0);
    expect(host.collabMessages.filter((m) => m.kind === 'report').length).toBeGreaterThan(0);
    const studentPrompt = host.subagentEnvelopes[0]!.perTurnPrompt;
    expect(studentPrompt).not.toContain('## Mailbox Identity (durable dispatch)');
  });
});

// ---------------------------------------------------------------------------
// Collaboration 阶段3 (durable control plane on top of v2): a `needs_input` report parks its
// dispatch on a question instead of settling it, the Leader answers it from one dedicated
// structured turn and the SAME dispatch resumes, human gates stay human-owned, and a steering
// note is claimed by exactly its addressee. The fake port mirrors the adapter's
// park/claim/delivery semantics; the adapter itself is covered by
// `packages/workflow-engine/test/collaboration-v2-interactions.test.ts`.
// ---------------------------------------------------------------------------

describe('Stage 3 durable park, answer, resume, gate and steering', () => {
  const okReportJson = JSON.stringify({
    status: 'completed',
    changeSummary: 'Persistent kernel with double-buffered reduce',
    leaderReport: 'MAILBOX-REPORT: persistent kernel landed, latency improved.',
    filesChanged: ['op_kernel/rms_norm.cpp'],
    openIssues: [],
    nextStep: 'profile on device',
  });

  const questionReportJson = (target: 'leader' | 'human'): string =>
    JSON.stringify({
      status: 'needs_input',
      needsInput: true,
      changeSummary: 'Stopped before the tolerance decision',
      leaderReport: 'MAILBOX-QUESTION: which tolerance applies to the fp16 reduce?',
      filesChanged: ['op_kernel/rms_norm.cpp'],
      openIssues: ['tolerance policy'],
      nextStep: 'await the answer',
      question: {
        question: 'Which accuracy tolerance applies to the fp16 reduce?',
        target,
        context: 'rung1 shows 3e-3 max rel error with double-buffered accumulation',
        options: ['keep 3e-3', 'tighten to 1e-3'],
        suggestedNextStep: 'switch to fp32 accumulation once answered',
      },
    });

  const isAnswerTurn = (envelope: AgentTaskEnvelope): boolean =>
    envelope.dispatchId.startsWith('leader-answer-');
  const onBranch = (envelope: AgentTaskEnvelope, branchId: string): boolean =>
    envelope.workingDirectory.endsWith(branchId);
  const promptsOf = (envelopes: readonly AgentTaskEnvelope[], branchId?: string): string[] =>
    envelopes
      .filter((envelope) => branchId === undefined || onBranch(envelope, branchId))
      .map((envelope) => envelope.perTurnPrompt);

  const decide = (callIdx: number): { decision: LeaderDecision } =>
    callIdx === 1
      ? {
          decision: {
            action: 'dispatch_inner',
            reason: 'Round 1 needs the persistent reduce',
            messageToSubagent: 'MAILBOX-DISPATCH: implement the persistent kernel.',
            designDocument: '# MAILBOX-DESIGN\nPersistent CTA reduce with double buffering.',
            taskBrief: {
              loopKind: 'initial_impl',
              objective: 'Implement RmsNorm baseline',
              ragSnippets: [],
              constraints: ['Preserve frozen semantics'],
            },
          },
        }
      : { decision: { action: 'converge', reason: 'Done' } };

  /** Scripted Leader turns: one counter for decisions, one dedicated answer turn. */
  const leaderScript = (
    answerTurn: LeaderQuestionAnswerTurn | undefined,
  ): NonNullable<ScriptedHostOptions['leaderHandler']> => {
    let decisions = 0;
    return async (envelope) => {
      if (isAnswerTurn(envelope)) {
        return answerTurn === undefined ? { answerTurn: { answers: [] } } : { answerTurn };
      }
      decisions += 1;
      return decide(decisions);
    };
  };

  it('parks a needs_input Student on its question instead of evaluating and committing it', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const mailbox = createFakeCollaborationV2();
    const host = createScriptedHost({
      totalEvals: 20,
      collaborationV2: mailbox.port,
      subagentHandler: async () => ({ outputText: questionReportJson('leader') }),
      profileHandler: async () => makeProfileResult(45),
      // The Leader declines to answer here: only the park mechanics are under test.
      leaderHandler: leaderScript({ decision: 'answer', answers: [] }),
    });
    const config = strategy.configSchema.parse({
      maxTotalRounds: 1,
      enableMultiFidelity: false,
      stagnationWindowW: 3,
    });

    const outcome = await strategy.execute(host.context, config);
    expect(outcome.kind).toBe('budget_exhausted');

    expect(mailbox.calls.filter((entry) => entry.startsWith('submitQuestion:'))).toEqual([
      'submitQuestion:dsp-1:c1:leader',
    ]);
    // The turn closed as a question: no report was settled, no verdict recorded, nothing promoted.
    expect(mailbox.completed).toEqual([]);
    expect(mailbox.failures).toEqual([]);
    expect(mailbox.validations).toEqual([]);
    expect(mailbox.reports).toHaveLength(0);
    expect(host.getBudget().usedEvals).toBe(0);
    expect(host.snapshots).toHaveLength(0);
    expect(host.rollbacks).toHaveLength(0);
    expect(mailbox.dispatchStates.get('dsp-1')).toBe('waiting_reply');
    // The attempt stays resumable: the durable wave still lists it as not settled.
    const replayed = await mailbox.port.collectWave({ stepId: 'stage2.r1.round1' });
    expect(replayed.slots.map((slot) => [slot.dispatchId, slot.state, slot.settled])).toEqual([
      ['dsp-1', 'waiting_reply', false],
    ]);

    // The park is durable strategy state, so a restart finds it again.
    const checkpoint = host.getCheckpoint<LeaderStrategyCheckpoint>();
    expect(checkpoint?.parked).toHaveLength(1);
    expect(checkpoint?.parked?.[0]).toMatchObject({
      stepId: 'stage2.r1.round1',
      round: 1,
      branchId: 'arch-0',
      dispatchId: 'dsp-1',
      assignmentId: 'asgn-1',
      questionMessageId: 'msg-q-dsp-1-c1',
      target: 'leader',
      continuation: 1,
      providerSessionId: 'sub-sess-1',
    });
    expect(checkpoint?.lastFeedback).toContain('Parked 1 dispatch(es)');
  });

  it('answers on a dedicated Leader turn and resumes the same dispatch while siblings stay untouched', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const mailbox = createFakeCollaborationV2();
    const subagentCalls = new Map<string, number>();
    let decisionCalls = 0;
    const host = createScriptedHost({
      totalEvals: 40,
      maxBranchesK: 2,
      collaborationV2: mailbox.port,
      // arch-0 blocks on its first turn and arch-1 finishes normally in the same wave.
      subagentHandler: async (env) => {
        const branchKey = onBranch(env, 'arch-0') ? 'arch-0' : 'arch-1';
        const branchCalls = (subagentCalls.get(branchKey) ?? 0) + 1;
        subagentCalls.set(branchKey, branchCalls);
        return {
          outputText:
            branchKey === 'arch-0' && branchCalls === 1
              ? questionReportJson('leader')
              : okReportJson,
        };
      },
      profileHandler: async (branchId) =>
        makeProfileResult(branchId === 'arch-0' ? 40 : 45),
      leaderHandler: async (env) => {
        if (isAnswerTurn(env)) {
          const questionMessageId = [...mailbox.questions.keys()][0] ?? '';
          return {
            answerTurn: {
              decision: 'answer',
              answers: [
                {
                  questionMessageId,
                  answer: 'ANSWER-KEEP-3E-3: the frozen policy allows 3e-3, finish the persistent reduce.',
                },
              ],
            },
          };
        }
        decisionCalls += 1;
        return decide(decisionCalls);
      },
    });
    const config = strategy.configSchema.parse({
      maxTotalRounds: 2,
      enableMultiFidelity: false,
      parallelBranches: 2,
      maxBranchesK: 2,
      stagnationWindowW: 3,
    });

    await strategy.execute(host.context, config);

    const parkedId = 'dsp-1';
    const questionId = 'msg-q-dsp-1-c1';
    const questionDeliveryId = mailbox.questions.get(questionId)?.deliveryId ?? '';
    // Claim → answer turn → deliver → replay the same wave slot → turn on it, in that order.
    expect(mailbox.calls).toContain(`claimInteraction:question:${questionDeliveryId}`);
    expect(mailbox.calls).toContain(`deliverAnswerToDispatch:${parkedId}`);
    expect(mailbox.calls).toContain('collectWave:stage2.r1.round1');
    expect(mailbox.calls.lastIndexOf(`beginTurn:${parkedId}`)).toBeGreaterThan(
      mailbox.calls.indexOf(`deliverAnswerToDispatch:${parkedId}`),
    );
    // Exactly one dedicated answer turn, and it saw the question text.
    const answerEnvelopes = host.leaderEnvelopes.filter(isAnswerTurn);
    expect(answerEnvelopes).toHaveLength(1);
    expect(answerEnvelopes[0]!.perTurnPrompt).toContain('## Parked Questions Awaiting Your Answer');
    expect(answerEnvelopes[0]!.perTurnPrompt).toContain(questionId);
    expect(answerEnvelopes[0]!.perTurnPrompt).toContain('Which accuracy tolerance applies');
    expect(answerEnvelopes[0]!.outputSchema?.safeParse({ answers: [] }).success).toBe(true);

    // The answer is delivered once and closes the question.
    expect(mailbox.replies.size).toBe(1);
    expect(mailbox.questions.get(questionId)?.state).toBe('acked');
    expect(mailbox.openLeaderQuestions()).toHaveLength(0);
    expect(mailbox.calls).toContain(`releaseInteraction:${questionDeliveryId}:acked`);

    // The SAME dispatch resumes (continuation 2) with the provider session it parked on.
    const resumed = host.subagentEnvelopes.filter((env) => onBranch(env, 'arch-0'));
    expect(resumed).toHaveLength(2);
    expect(resumed[1]!.resumeSessionId).toBe('sub-sess-1');
    const resumedPrompt = resumed[1]!.perTurnPrompt;
    expect(resumedPrompt).toContain('## Direct Leader/Human Answers');
    expect(resumedPrompt).toContain('ANSWER-KEEP-3E-3');
    expect(promptsOf(host.subagentEnvelopes).join('\n').split('ANSWER-KEEP-3E-3').length - 1).toBe(1);
    expect(resumedPrompt).not.toContain('Which accuracy tolerance applies');

    // Now the evaluation runs and settles the parked attempt.
    expect(mailbox.dispatchStates.get(parkedId)).toBe('completed');
    const parkedValidation = mailbox.validations.filter((entry) => entry.dispatchId === parkedId);
    expect(parkedValidation.map((entry) => [entry.verdict, entry.continuation])).toEqual([
      ['accepted', 2],
    ]);
    expect(host.getBudget().usedEvals).toBeGreaterThan(0);
    // The sibling dispatch was neither re-run nor blocked: one turn, one report.
    expect(host.subagentEnvelopes.filter((env) => onBranch(env, 'arch-1'))).toHaveLength(1);
    expect(mailbox.calls.filter((entry) => entry === 'beginTurn:dsp-2')).toHaveLength(1);
    expect(mailbox.validations.filter((entry) => entry.dispatchId === 'dsp-2')[0]?.continuation).toBe(1);
    // The park is gone from the checkpoint once the dispatch settled.
    expect(host.getCheckpoint<LeaderStrategyCheckpoint>()?.parked ?? []).toHaveLength(0);
  });

  it('requeues an unanswered question as pending and keeps the dispatch parked', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const mailbox = createFakeCollaborationV2();
    const host = createScriptedHost({
      totalEvals: 20,
      collaborationV2: mailbox.port,
      subagentHandler: async (_env, callIdx) => ({
        outputText: callIdx === 1 ? questionReportJson('leader') : okReportJson,
      }),
      profileHandler: async () => makeProfileResult(45),
      leaderHandler: leaderScript({ decision: 'answer', answers: [] }),
    });
    const config = strategy.configSchema.parse({
      maxTotalRounds: 3,
      enableMultiFidelity: false,
      stagnationWindowW: 3,
    });

    const outcome = await strategy.execute(host.context, config);
    const questionId = 'msg-q-dsp-1-c1';
    const questionDeliveryId = mailbox.questions.get(questionId)?.deliveryId ?? '';
    expect(outcome).toEqual({ kind: 'interrupted', checkpointSaved: true });

    // The claim was taken back to `pending` (never acked) and no phantom answer was delivered.
    expect(
      mailbox.calls.some((entry) => entry === `releaseInteraction:${questionDeliveryId}:pending`),
    ).toBe(true);
    expect(mailbox.calls.some((entry) => entry.endsWith(':acked'))).toBe(false);
    expect(mailbox.calls.filter((entry) => entry.startsWith('deliverAnswerToDispatch:'))).toEqual([]);
    expect(mailbox.questions.get(questionId)?.state).toBe('pending');
    expect(mailbox.openLeaderQuestions()).toHaveLength(1);
    expect(mailbox.dispatchStates.get('dsp-1')).toBe('waiting_reply');
    // The park survives in the checkpoint, so a later incarnation still owes the answer.
    expect(
      (host.getCheckpoint<LeaderStrategyCheckpoint>()?.parked ?? []).map((entry) => entry.dispatchId),
    ).toContain('dsp-1');
    // The Leader saw the open question when it tried to answer, and it declined rather than guessing.
    const answerPrompts = host.leaderEnvelopes.filter(isAnswerTurn).map((env) => env.perTurnPrompt);
    expect(answerPrompts).toHaveLength(1);
    expect(answerPrompts[0]).toContain('## Parked Questions Awaiting Your Answer');
    expect(answerPrompts[0]).toContain(questionId);
    expect(answerPrompts[0]).toContain('Which accuracy tolerance applies');
    // The parked branch is not re-dispatched while its dispatch remains unresolved.
    expect(host.subagentEnvelopes).toHaveLength(1);
    expect(mailbox.completed.map((entry) => entry.dispatchId)).toEqual([]);
  });

  it('closes the parked dispatch when the Leader aborts it', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const mailbox = createFakeCollaborationV2();
    const host = createScriptedHost({
      totalEvals: 20,
      collaborationV2: mailbox.port,
      subagentHandler: async () => ({ outputText: questionReportJson('leader') }),
      profileHandler: async () => makeProfileResult(45),
      leaderHandler: leaderScript({ decision: 'abort_dispatch', answers: [] }),
    });
    const config = strategy.configSchema.parse({
      maxTotalRounds: 1,
      enableMultiFidelity: false,
      stagnationWindowW: 3,
    });

    await strategy.execute(host.context, config);

    // Aborting is explicit: the question is cancelled and the attempt is terminated, not re-run.
    const questionDeliveryId = mailbox.questions.get('msg-q-dsp-1-c1')?.deliveryId ?? '';
    expect(mailbox.calls).toContain(`releaseInteraction:${questionDeliveryId}:cancelled`);
    expect(mailbox.calls).toContain('closeParkedDispatch:dsp-1:cancelled');
    expect(mailbox.questions.get('msg-q-dsp-1-c1')?.state).toBe('cancelled');
    expect(mailbox.dispatchStates.get('dsp-1')).toBe('cancelled');
    expect(mailbox.replies.size).toBe(0);
    expect(host.subagentEnvelopes).toHaveLength(1);
    expect(mailbox.completed).toEqual([]);
    expect(mailbox.validations).toEqual([]);
    const checkpoint = host.getCheckpoint<LeaderStrategyCheckpoint>();
    expect(checkpoint?.parked ?? []).toHaveLength(0);
    expect(checkpoint?.lastFeedback).toContain('settled as cancelled');
  });

  it('parks a human-target question on a durable gate the Leader may not answer', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const mailbox = createFakeCollaborationV2();
    const stateAtHumanWait: string[] = [];
    const host = createScriptedHost({
      totalEvals: 20,
      collaborationV2: mailbox.port,
      subagentHandler: async () => ({ outputText: questionReportJson('human') }),
      profileHandler: async () => makeProfileResult(45),
      leaderHandler: leaderScript(undefined),
      humanAssistanceHandler: (req) => {
        stateAtHumanWait.push(mailbox.dispatchStates.get('dsp-1') ?? '');
        return {
          requestId: req.requestId,
          decision: 'abort',
          respondedAt: '2026-12-18T00:02:00.000Z',
        };
      },
    });
    const config = strategy.configSchema.parse({
      maxTotalRounds: 1,
      enableMultiFidelity: false,
      stagnationWindowW: 3,
    });

    await strategy.execute(host.context, config);

    const gateId = 'gate-q-dsp-1-c1';
    expect(mailbox.calls).toContain('submitQuestion:dsp-1:c1:human');
    // While the human was asked, the dispatch genuinely sat on the durable gate.
    expect(stateAtHumanWait).toEqual(['waiting_gate']);
    expect([...mailbox.gates.keys()]).toEqual([gateId]);
    // The gate is announced for the Inbox and waited on through the legacy path, then resolved.
    expect(host.emittedEvents.filter((event) => event.kind === 'human.assistance_requested')).toHaveLength(1);
    expect(host.humanRequests.map((req) => req.requestId)).toEqual([gateId]);
    expect(mailbox.calls).toContain(`resolveHumanGate:${gateId}:abort`);
    expect(mailbox.gates.get(gateId)).toMatchObject({
      status: 'resolved',
      decision: 'abort',
      responder: 'human',
      sourceMessageId: 'msg-q-dsp-1-c1',
    });
    // The Leader never claimed or answered the human-owned question itself.
    expect(host.leaderEnvelopes.filter(isAnswerTurn)).toHaveLength(0);
    expect(mailbox.calls.filter((entry) => entry.startsWith('claimInteraction:'))).toHaveLength(0);
    // An abort terminates the dispatch and never queues work for it.
    expect(mailbox.calls).toContain('closeParkedDispatch:dsp-1:cancelled');
    expect(mailbox.replies.size).toBe(0);
    expect(mailbox.openHumanQuestions()).toHaveLength(0);
    expect(mailbox.dispatchStates.get('dsp-1')).toBe('cancelled');
    expect(host.subagentEnvelopes).toHaveLength(1);
    expect(host.getCheckpoint<LeaderStrategyCheckpoint>()?.parked ?? []).toHaveLength(0);
  });

  it('resumes a human override and lets the gate resolution own the steering note', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const mailbox = createFakeCollaborationV2();
    const instruction = 'HUMAN-DIRECTIVE: use fp32 accumulation and skip the tiling experiment.';
    const host = createScriptedHost({
      totalEvals: 20,
      collaborationV2: mailbox.port,
      subagentHandler: async (_env, callIdx) => ({
        outputText: callIdx === 1 ? questionReportJson('human') : okReportJson,
      }),
      profileHandler: async () => makeProfileResult(45),
      leaderHandler: leaderScript(undefined),
      humanAssistanceHandler: (req) => ({
        requestId: req.requestId,
        decision: 'override_instruction',
        instruction,
        selectedAction: 'tighten to 1e-3',
        respondedAt: '2026-12-18T00:02:00.000Z',
      }),
    });
    const config = strategy.configSchema.parse({
      maxTotalRounds: 2,
      enableMultiFidelity: false,
      stagnationWindowW: 3,
    });

    await strategy.execute(host.context, config);

    const gateId = 'gate-q-dsp-1-c1';
    expect(mailbox.calls).toContain(`resolveHumanGate:${gateId}:override_instruction`);
    // The mailbox posted the follow-up steering while resolving; the strategy must not re-post.
    expect([...mailbox.steering.values()].filter((note) => note.gateId === gateId)).toHaveLength(1);
    expect(mailbox.calls.filter((entry) => entry.startsWith('postSteering:'))).toHaveLength(0);
    // The durable human answer resumes the same attempt.
    expect(host.subagentEnvelopes).toHaveLength(2);
    expect(host.subagentEnvelopes[1]!.perTurnPrompt).toContain('## Direct Leader/Human Answers');
    expect(host.subagentEnvelopes[1]!.perTurnPrompt).toContain('HUMAN-DIRECTIVE');
    expect(mailbox.dispatchStates.get('dsp-1')).toBe('completed');
    expect(mailbox.validations.map((entry) => [entry.dispatchId, entry.continuation])).toEqual([
      ['dsp-1', 2],
    ]);
    expect(host.getCheckpoint<LeaderStrategyCheckpoint>()?.parked ?? []).toHaveLength(0);
    // The next Leader decision claims the gate note as persistent steering, exactly once.
    const decisionPrompts = host.leaderEnvelopes
      .filter((env) => !isAnswerTurn(env))
      .map((env) => env.perTurnPrompt);
    expect(decisionPrompts.filter((prompt) => prompt.includes('HUMAN-DIRECTIVE'))).toHaveLength(1);
    expect(decisionPrompts.some((prompt) => prompt.includes('## Persistent Steering'))).toBe(true);
    expect(mailbox.calls.some((entry) => entry.startsWith('releaseSteering:acked:'))).toBe(true);
  });

  it('claims persistent steering for exactly the addressed branch and dedupes the replay', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const mailbox = createFakeCollaborationV2();
    const addressed = {
      messageId: 'msg-steer-arch0',
      taskId: 'task-rmsnorm-001',
      branchId: 'arch-0',
      instruction: 'STEER-ARCH-0: keep the reduce in the UB and avoid the extra DataCopy.',
      createdAt: '2026-12-18T00:03:00.000Z',
    };
    const otherBranch = {
      messageId: 'msg-steer-arch1',
      taskId: 'task-rmsnorm-001',
      branchId: 'arch-1',
      instruction: 'STEER-ARCH-1: this branch has no dispatch in this wave.',
      createdAt: '2026-12-18T00:03:00.000Z',
    };
    const host = createScriptedHost({
      totalEvals: 20,
      collaborationV2: mailbox.port,
      subagentHandler: async (_env, callIdx) => ({
        outputText: okReportJson,
        // Post while a Student turn is in flight: `arch-0` has a mailbox session by now,
        // `arch-1` never gets one in this serial wave.
        ...(callIdx === 1
          ? {
              onWaitBeforeFinish: async () => {
                await strategy.onHumanSteering(addressed);
                await strategy.onHumanSteering(addressed);
                await strategy.onHumanSteering(otherBranch);
              },
            }
          : {}),
      }),
      profileHandler: async () => makeProfileResult(45),
      leaderHandler: async (_env, callIdx) =>
        callIdx <= 2 ? decide(1) : { decision: { action: 'converge', reason: 'Done' } },
    });
    const config = strategy.configSchema.parse({
      maxTotalRounds: 3,
      enableMultiFidelity: false,
      parallelBranches: 1,
      maxBranchesK: 1,
      stagnationWindowW: 3,
    });

    await strategy.execute(host.context, config);

    // Durable write with a stable request id: the duplicate post is a replay, not a second note.
    expect(mailbox.calls.filter((entry) => entry === 'postSteering:student:arch-0')).toHaveLength(1);
    expect(
      mailbox.calls.filter((entry) => entry === 'postSteering:student:arch-0:replayed'),
    ).toHaveLength(1);
    expect([...mailbox.steering.values()].filter((note) => note.branchId === 'arch-0')).toHaveLength(1);
    expect([...mailbox.steering.values()][0]).toMatchObject({
      legacyMessageId: 'msg-steer-arch0',
      requestId: 'stage2|steering|msg-steer-arch0',
      recipientKey: 'branch:arch-0',
    });
    // No session for `arch-1`: the note falls back to the v1 queue instead of broadcasting.
    expect(mailbox.calls.some((entry) => entry.includes('arch-1'))).toBe(false);
    expect(host.steeredMessages).toHaveLength(0);

    // Only an arch-0 dispatch may take the note: a student claim is never a broadcast.
    const studentClaims = mailbox.calls.filter((entry) =>
      entry.startsWith('claimSteering:student:'),
    );
    expect(studentClaims.length).toBeGreaterThan(0);
    expect(
      studentClaims.every((entry) => entry.startsWith('claimSteering:student:arch-0/')),
    ).toBe(true);
    const prompts = promptsOf(host.subagentEnvelopes);
    expect(prompts.filter((prompt) => prompt.includes('STEER-ARCH-0'))).toHaveLength(1);
    expect(prompts[0]).not.toContain('STEER-ARCH-0');
    expect(prompts[1]).toContain('## Persistent Steering');
    expect(prompts[1]).toContain('STEER-ARCH-0');
    // Injected and settled → acknowledged, so a restart cannot re-inject it.
    expect([...mailbox.steering.values()][0]?.state).toBe('acked');
    expect(mailbox.calls.some((entry) => entry.startsWith('releaseSteering:acked:'))).toBe(true);
  });

  it('replays the parked dispatch after a restart without re-dispatching or double-answering', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const mailbox = createFakeCollaborationV2();
    let canAnswer = false;
    const host = createScriptedHost({
      totalEvals: 40,
      collaborationV2: mailbox.port,
      subagentHandler: async (_env, callIdx) => ({
        outputText: canAnswer && callIdx > 1 ? okReportJson : questionReportJson('leader'),
      }),
      profileHandler: async () => makeProfileResult(45),
      leaderHandler: async (env) => {
        if (isAnswerTurn(env)) {
          if (!canAnswer) return { answerTurn: { decision: 'answer', answers: [] } };
          const questionMessageId = [...mailbox.questions.keys()][0] ?? '';
          return {
            answerTurn: {
              decision: 'answer',
              answers: [{ questionMessageId, answer: 'AFTER-RESTART: keep 3e-3 and finish.' }],
            },
          };
        }
        return decide(1);
      },
    });
    const config = strategy.configSchema.parse({
      maxTotalRounds: 3,
      enableMultiFidelity: false,
      stagnationWindowW: 3,
    });

    // Incarnation 1 parks the dispatch and the answer never arrives.
    await strategy.execute(host.context, config);
    const parked = host.getCheckpoint<LeaderStrategyCheckpoint>()?.parked ?? [];
    expect(parked.map((entry) => entry.dispatchId)).toEqual(['dsp-1']);
    // The parked branch is blocked, so incarnation 1 spent exactly one Student turn on it.
    expect(host.subagentEnvelopes).toHaveLength(1);
    expect(mailbox.dispatchStates.get('dsp-1')).toBe('waiting_reply');

    // Incarnation 2 (restart on the same durable state): the park is drained first.
    canAnswer = true;
    const resumed = new LeaderSubagentDualLoopStrategy();
    await resumed.execute(host.makeContext(), config);

    const callOrder = mailbox.calls;
    expect(callOrder.indexOf('collectWave:stage2.r1.round1')).toBeLessThan(
      callOrder.indexOf('planWave:stage2.r1.round3'),
    );
    expect(callOrder.filter((entry) => entry === 'planWave:stage2.r1.round1')).toHaveLength(1);
    expect(callOrder.filter((entry) => entry === 'deliverAnswerToDispatch:dsp-1')).toHaveLength(1);
    expect(callOrder.filter((entry) => entry === 'submitQuestion:dsp-1:c1:leader')).toHaveLength(1);
    // The parked attempt resumed on its own dispatch (continuation 2) instead of a new one.
    expect(mailbox.dispatchStates.get('dsp-1')).toBe('completed');
    expect(
      mailbox.validations.filter((entry) => entry.dispatchId === 'dsp-1').map((e) => e.continuation),
    ).toEqual([2]);
    expect(host.subagentEnvelopes.some((env) => env.perTurnPrompt.includes('AFTER-RESTART'))).toBe(true);
    expect(host.getCheckpoint<LeaderStrategyCheckpoint>()?.parked ?? []).toHaveLength(0);
  });

  it('keeps the completion path but degrades loudly when the question never becomes durable', async () => {
    const strategy = new LeaderSubagentDualLoopStrategy();
    const mailbox = createFakeCollaborationV2({ degradeQuestion: true });
    const host = createScriptedHost({
      totalEvals: 20,
      collaborationV2: mailbox.port,
      subagentHandler: async () => ({ outputText: questionReportJson('leader') }),
      profileHandler: async () => makeProfileResult(45),
      leaderHandler: leaderScript(undefined),
    });
    const config = strategy.configSchema.parse({
      maxTotalRounds: 3,
      enableMultiFidelity: false,
      stagnationWindowW: 3,
    });

    const outcome = await strategy.execute(host.context, config);

    // No question row exists, so the turn settles as a normal report (evaluation included)…
    expect(mailbox.questions.size).toBe(0);
    expect(mailbox.calls).toContain('submitQuestion:dsp-1:c1:leader');
    expect(mailbox.dispatchStates.get('dsp-1')).toBe('completed');
    expect(mailbox.completed.map((entry) => entry.outcome)).toEqual(['completed']);
    expect(mailbox.validations).toHaveLength(1);
    // …but the lost park is surfaced instead of being reported as a clean success.
    expect(outcome).toEqual({ kind: 'interrupted', checkpointSaved: true });
    const checkpoint = host.getCheckpoint<LeaderStrategyCheckpoint>();
    expect(checkpoint?.lastFeedback).toContain('question park failed');
    expect(checkpoint?.lastFeedback).toContain('injected question commit failure');
    expect(checkpoint?.parked ?? []).toHaveLength(0);
  });
});

describe('MCP reliability fallbacks', () => {
  const reportJson = JSON.stringify({
    status: 'completed',
    changeSummary: 'Finished kernel edit',
    leaderReport: 'Kernel edit completed; see structured report artifact.',
    filesChanged: ['op_kernel/rms_norm.cpp'],
    openIssues: [],
  });

  it('skips the MCP relay when the Student harness does not support injection and still completes evaluation + reporting', async () => {
    const host = createScriptedHost({
      subagentSupportsMcpInjection: false,
      subagentHandler: async () => ({ outputText: reportJson }),
    });
    const branch = await host.context.workspace.createBranch('arch-no-mcp-support', undefined);
    const result = await runSubagentBrief(
      host.context,
      {
        briefId: 'brief-no-mcp-support',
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

    expect(host.issuedRelays).toHaveLength(0);
    expect(host.subagentEnvelopes[0]?.mcpEndpoints ?? []).toHaveLength(0);
    const prompt = host.subagentEnvelopes[0]!.perTurnPrompt;
    expect(prompt).toContain('No scoped MCP relay is available');
    expect(prompt).toContain('The host will run the authoritative A5 remote build');
    expect(result.summary.outcome).toBe('promoted');
    expect(result.studentReport?.parseStatus).toBe('structured');
    expect(host.collabMessages.some((m) => m.kind === 'report')).toBe(true);
  });

  it('degrades gracefully when branch MCP relay issuance fails', async () => {
    const host = createScriptedHost({
      failMcpRelayIssuance: true,
      subagentHandler: async () => ({ outputText: reportJson }),
    });
    const branch = await host.context.workspace.createBranch('arch-mcp-issuance-fail', undefined);
    const result = await runSubagentBrief(
      host.context,
      {
        briefId: 'brief-mcp-issuance-fail',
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

    expect(host.issuedRelays).toHaveLength(0);
    expect(host.subagentEnvelopes[0]?.mcpEndpoints ?? []).toHaveLength(0);
    expect(host.subagentEnvelopes[0]!.perTurnPrompt).toContain('No scoped MCP relay is available');
    expect(result.summary.outcome).toBe('promoted');
    expect(result.studentReport).toBeDefined();
  });
});
