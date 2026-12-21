import { describe, expect, it } from 'vitest';
import {
  AblationFlagsSchema,
  AccuracyPolicySchema,
  AgentErrorCodeSchema,
  AgentRoleSchema,
  AntiPatternDraftSchema,
  AntiPatternEntrySchema,
  BottleneckClassSchema,
  BudgetSnapshotSchema,
  computeRooflineMetrics,
  canTransition,
  CoordinatorBriefingKindSchema,
  CoordinatorBriefingSchema,
  DEFAULT_ACCURACY_POLICY_BY_DTYPE,
  DeliveryModeSchema,
  DtypeSchema,
  evaluateDoubleGolden,
  FailureClassSchema,
  FidelityRungSchema,
  FidelityRungStatsSchema,
  FrozenSpecContractSchema,
  HardwareValiditySchema,
  isTerminalState,
  LEGAL_STATE_TRANSITIONS,
  OutboxEntrySchema,
  ProtocolDriverTypeSchema,
  RagBottleneckQuerySchema,
  RagDocumentSchema,
  RagKnowledgeSnippetSchema,
  RagRefactorCaseSchema,
  RagSnippetSchema,
  RefactorExperienceDraftSchema,
  RefactorExperienceSchema,
  RejectionDiagnosticSchema,
  RejectionGateSchema,
  RoleHarnessBindingSchema,
  RunSummarySchema,
  RuntimeProfileSchema,
  Stage2DomainEventSchema,
  Stage2StrategyOptionsSchema,
  StandardAgentEventSchema,
  TaskBriefSchema,
  TaskCheckpointSchema,
  TaskConfigSchema,
  TaskLifecycleStateSchema,
  TaskMetaSchema,
  TriageActionSchema,
  VerificationEvidenceSchema,
  VerificationStatusSchema,
  WorkflowEventEnvelopeSchema,
  HarnessDriverTypeSchema,
  type AccuracyPolicy,
} from '@multiops/contracts';

describe('states & workflow FSM', () => {
  it('permits all documented S1-S8 legal transitions and rejects illegal ones', () => {
    const happyPath: Array<[Parameters<typeof canTransition>[0], Parameters<typeof canTransition>[1]]> = [
      ['S1_SPEC_DESIGNING', 'S2_SPEC_FROZEN'],
      ['S2_SPEC_FROZEN', 'S3_SELF_ITERATING'],
      ['S3_SELF_ITERATING', 'S6_VERIFYING'],
      ['S6_VERIFYING', 'S7_DELIVERED'],
    ];
    for (const [from, to] of happyPath) {
      expect(canTransition(from, to)).toBe(true);
    }

    // Rework, interruption, and budget stops
    expect(canTransition('S6_VERIFYING', 'S5_REJECTED_REWORK')).toBe(true);
    expect(canTransition('S5_REJECTED_REWORK', 'S3_SELF_ITERATING')).toBe(true);
    expect(canTransition('S5_REJECTED_REWORK', 'S8_BUDGET_STOP')).toBe(true);
    expect(canTransition('S1_SPEC_DESIGNING', 'S4_INTERRUPTED')).toBe(true);
    expect(canTransition('S3_SELF_ITERATING', 'S4_INTERRUPTED')).toBe(true);
    expect(canTransition('S6_VERIFYING', 'S4_INTERRUPTED')).toBe(true);
    expect(canTransition('S4_INTERRUPTED', 'S1_SPEC_DESIGNING')).toBe(true);
    expect(canTransition('S4_INTERRUPTED', 'S3_SELF_ITERATING')).toBe(true);
    expect(canTransition('S4_INTERRUPTED', 'S6_VERIFYING')).toBe(true);
    expect(canTransition('S3_SELF_ITERATING', 'S8_BUDGET_STOP')).toBe(true);
    expect(canTransition('S6_VERIFYING', 'S8_BUDGET_STOP')).toBe(true);
    // Stage 1 can be reopened for spec revision from every non-terminal active state
    expect(canTransition('S2_SPEC_FROZEN', 'S1_SPEC_DESIGNING')).toBe(true);
    expect(canTransition('S3_SELF_ITERATING', 'S1_SPEC_DESIGNING')).toBe(true);
    expect(canTransition('S5_REJECTED_REWORK', 'S1_SPEC_DESIGNING')).toBe(true);
    expect(canTransition('S6_VERIFYING', 'S1_SPEC_DESIGNING')).toBe(true);
    expect(canTransition('S7_DELIVERED', 'S1_SPEC_DESIGNING')).toBe(false);
    expect(canTransition('S8_BUDGET_STOP', 'S1_SPEC_DESIGNING')).toBe(false);

    // Illegal transitions: bypassing freeze, jumping from S4 to S2/S7, leaving terminal states
    expect(canTransition('S1_SPEC_DESIGNING', 'S3_SELF_ITERATING')).toBe(false);
    expect(canTransition('S2_SPEC_FROZEN', 'S6_VERIFYING')).toBe(false);
    expect(canTransition('S4_INTERRUPTED', 'S2_SPEC_FROZEN')).toBe(false);
    expect(canTransition('S4_INTERRUPTED', 'S7_DELIVERED')).toBe(false);
    expect(canTransition('S7_DELIVERED', 'S3_SELF_ITERATING')).toBe(false);
    expect(canTransition('S8_BUDGET_STOP', 'S3_SELF_ITERATING')).toBe(false);

    for (const state of TaskLifecycleStateSchema.options) {
      expect(Array.isArray(LEGAL_STATE_TRANSITIONS[state])).toBe(true);
    }
  });

  it('identifies terminal states accurately', () => {
    expect(isTerminalState('S7_DELIVERED')).toBe(true);
    expect(isTerminalState('S8_BUDGET_STOP')).toBe(true);
    expect(isTerminalState('S1_SPEC_DESIGNING')).toBe(false);
    expect(isTerminalState('S3_SELF_ITERATING')).toBe(false);
    expect(isTerminalState('S4_INTERRUPTED')).toBe(false);
    expect(isTerminalState('S5_REJECTED_REWORK')).toBe(false);
    expect(isTerminalState('S6_VERIFYING')).toBe(false);
  });

  it('validates DeliveryMode and BudgetSnapshot schemas', () => {
    expect(DeliveryModeSchema.safeParse({ kind: 'budget_optimal' }).success).toBe(true);
    expect(
      DeliveryModeSchema.safeParse({ kind: 'explicit_target', targetSpeedup: 1.5 }).success,
    ).toBe(true);
    expect(DeliveryModeSchema.safeParse({ kind: 'explicit_target' }).success).toBe(false);

    expect(
      BudgetSnapshotSchema.safeParse({
        totalEvals: 20,
        usedEvals: 5,
        remainingEvals: 15,
        maxWallClockMs: 600_000,
        elapsedWallClockMs: 120_000,
        remainingWallClockMs: 480_000,
        maxBranchesK: 4,
        branchesCreated: 2,
        remainingBranchesK: 2,
        exhausted: false,
      }).success,
    ).toBe(true);
  });
});

describe('four structured handoff payloads', () => {
  it('validates FrozenSpecContract (Payload 1)', () => {
    const validSpec = {
      schemaVersion: '1.0',
      taskId: 'task-rmsnorm-001',
      operatorName: 'RmsNorm',
      operatorCategory: 'normalization',
      mathSpec: 'y = x / sqrt(mean(x^2) + eps) * weight',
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
    };

    expect(FrozenSpecContractSchema.parse(validSpec).operatorName).toBe('RmsNorm');

    expect(
      FrozenSpecContractSchema.safeParse({
        ...validSpec,
        schemaVersion: '2.0',
      }).success,
    ).toBe(false);

    expect(
      FrozenSpecContractSchema.safeParse({
        ...validSpec,
        accuracyPolicy: {
          ...DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP16,
          requireSanitizerZeroError: false,
        },
      }).success,
    ).toBe(false);
  });

  it('validates TaskBrief (Payload 2)', () => {
    const validBrief = {
      briefId: 'brief-001',
      branchId: 'arch-1',
      baseCandidateRef: 'refs/multiops/candidates/c-003',
      loopKind: 'outer_refactor',
      objective: 'Switch to 32B-aligned double buffering in UB to eliminate MTE stalls',
      architecturePlan: {
        tilingStrategy: 'Split M across AI Cores, tile K in multiples of 16',
        ubLayoutAndReuse: 'Double buffer ping-pong UB tiles with 32B alignment',
        pipelineStages: 'CopyIn -> VectorCompute -> CopyOut overlapped',
        syncStrategy: 'TQue EnQue/DeQue event synchronization',
        computeInstructions: 'Mul + ReduceSum + Rsqrt + Mul',
      },
      ragSnippets: [
        {
          id: 'spec-ub-32b',
          collection: 'cann_static_specs',
          title: 'UB 32B Alignment Rule',
          content: 'Global-to-UB DataCopy offsets and row strides must align to 32 bytes.',
          score: 0.92,
        },
      ],
      constraints: ['Do not call high-level aclnn API inside kernel', 'Handle non-aligned tails'],
      maxLocalEvalBudget: 4,
    };

    expect(TaskBriefSchema.parse(validBrief).branchId).toBe('arch-1');
    expect(
      TaskBriefSchema.safeParse({
        ...validBrief,
        maxLocalEvalBudget: 0,
      }).success,
    ).toBe(false);
  });

  it('validates RunSummary (Payload 3)', () => {
    const validSummary = {
      briefId: 'brief-001',
      dispatchId: 'disp-004',
      branchId: 'arch-1',
      outcome: 'promoted',
      candidateRef: 'refs/multiops/candidates/c-004',
      changeSummary: 'Enabled double-buffer TQue<2> and aligned tail copy in rms_norm_kernel.cpp',
      metrics: {
        accuracyPassed: true,
        sanitizerZeroError: true,
        medianLatencyUs: 42.5,
        speedupVsBase: 1.82,
        gainVsFirst: 1.45,
        etaHw: 0.71,
      },
      profilingFeatures: {
        medianLatencyUs: 42.5,
        cubeUtil: 0,
        vectorUtil: 0.64,
        scalarRatio: 0.08,
        mteRatio: 0.55,
        bubbleRatio: 0.12,
        memoryAmplification: 1.05,
        primaryBottleneck: 'memory_gm_ub',
      },
      evalsConsumed: 2,
      rawLogRef: 'stage2/dispatches/disp-004/raw.log',
    };

    expect(RunSummarySchema.parse(validSummary).outcome).toBe('promoted');
    expect(
      RunSummarySchema.safeParse({
        ...validSummary,
        outcome: 'unknown_outcome',
      }).success,
    ).toBe(false);
  });

  it('validates RejectionDiagnostic (Payload 4)', () => {
    const validRejection = {
      attempt: 1,
      candidateRef: 'refs/multiops/candidates/c-004',
      failedGates: ['double_golden', 'semantic_audit'],
      deterministicFindings: {
        failedTestCaseIds: ['tail-4099'],
        maxRelError: 0.024,
        maxAbsError: 0.008,
        rmse: 0.012,
        errorBalance: 0.004,
      },
      semanticAuditFindings: {
        verdict: 'reject',
        violations: [
          {
            rule: 'input_hardcoding',
            file: 'op_kernel/rms_norm.cpp',
            lineRange: [42, 48],
            explanation: 'Hardcoded hidden_dim == 4096 branch.',
          },
        ],
      },
      rawReportRef: 'stage3/clean-build-1/report.json',
    };

    expect(RejectionDiagnosticSchema.parse(validRejection).failedGates).toHaveLength(2);
    expect(
      RejectionDiagnosticSchema.safeParse({
        ...validRejection,
        failedGates: [],
      }).success,
    ).toBe(false);
  });
});

describe('evaluateDoubleGolden (Eq. 4-1 & Eq. 4-2)', () => {
  it('provides valid default policies for every supported dtype', () => {
    for (const dtype of DtypeSchema.options) {
      const policy = DEFAULT_ACCURACY_POLICY_BY_DTYPE[dtype];
      expect(AccuracyPolicySchema.parse(policy).requireSanitizerZeroError).toBe(true);
    }
  });

  it('passes in normal and small domains within thresholds', () => {
    const policy = DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP16;
    // Normal domain (|G| >= 1e-3): G=[10, -2], B=[10.01, -2.002] (relBase=1e-3, limit=2e-3)
    // Small domain (|G| < 1e-3): G=[0, 5e-4], delta=1e-3, balanced errors so |EB| <= 1e-3
    const golden = [10, -2, 0, 5e-4];
    const baseline = [10.01, -2.002, 0.0004, 1e-4];
    const actual = [10.01, -2.002, -0.0004, 9e-4];

    const res = evaluateDoubleGolden(golden, baseline, actual, policy);
    expect(res.hasNanOrInf).toBe(false);
    expect(res.normalDomainCount).toBe(2);
    expect(res.smallDomainCount).toBe(2);
    expect(res.elementwisePassed).toBe(true);
    expect(res.rmsePassed).toBe(true);
    expect(res.ebPassed).toBe(true);
    expect(res.passed).toBe(true);
  });

  it('fails normal domain elementwise check when exceeding max(k * relBase, eta)', () => {
    const policy: AccuracyPolicy = {
      tau: 1e-3,
      delta: 1e-3,
      eta: 1e-3,
      k: 2,
      kRmse: 2,
      epsRmse: 1e-2,
      epsEb: 1e-2,
      requireSanitizerZeroError: true,
    };
    const golden = [10, 10];
    const baseline = [10.02, 10]; // relBase = 0.002 => limit = 0.004
    const actual = [10.05, 10]; // relActual = 0.005 > 0.004

    const res = evaluateDoubleGolden(golden, baseline, actual, policy);
    expect(res.elementwiseFailCount).toBe(1);
    expect(res.elementwisePassed).toBe(false);
    expect(res.passed).toBe(false);
    expect(res.maxRelError).toBeCloseTo(0.005, 8);
  });

  it('fails small domain elementwise check when |M - G| > delta', () => {
    const policy = DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP16;
    const golden = [0, 1e-5];
    const baseline = [0, 1e-5];
    const actual = [0.002, 1e-5]; // 0.002 > delta (0.001)

    const res = evaluateDoubleGolden(golden, baseline, actual, policy);
    expect(res.smallDomainCount).toBe(2);
    expect(res.elementwiseFailCount).toBe(1);
    expect(res.elementwisePassed).toBe(false);
    expect(res.passed).toBe(false);
    expect(res.maxAbsError).toBeCloseTo(0.002, 8);
  });

  it('rejects NaN and Infinity immediately', () => {
    const policy = DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP32;
    const resNan = evaluateDoubleGolden([1, 2], [1, 2], [1, Number.NaN], policy);
    expect(resNan.hasNanOrInf).toBe(true);
    expect(resNan.nonFiniteCount).toBe(1);
    expect(resNan.passed).toBe(false);

    const resInf = evaluateDoubleGolden([1, 2], [1, 2], [Number.POSITIVE_INFINITY, 2], policy);
    expect(resInf.hasNanOrInf).toBe(true);
    expect(resInf.passed).toBe(false);
  });

  it('enforces Eq. 4-2 RMSE bound even when every element passes Eq. 4-1', () => {
    const policy: AccuracyPolicy = {
      tau: 1e-3,
      delta: 1e-3,
      eta: 0.01,
      k: 2,
      kRmse: 1.1,
      epsRmse: 0.002,
      epsEb: 0.05,
      requireSanitizerZeroError: true,
    };
    // baseline is exact (RMSE_B = 0 => rmseThreshold = 0.002)
    // actual alternates +0.005 and -0.005 on G=1.0: relErr=0.005 <= eta=0.01, EB=0,
    // but RMSE(M, G) = 0.005 > 0.002!
    const golden = [1, 1, 1, 1];
    const baseline = [1, 1, 1, 1];
    const actual = [1.005, 0.995, 1.005, 0.995];

    const res = evaluateDoubleGolden(golden, baseline, actual, policy);
    expect(res.elementwisePassed).toBe(true);
    expect(res.ebPassed).toBe(true);
    expect(res.rmsePassed).toBe(false);
    expect(res.passed).toBe(false);
    expect(res.rmseActual).toBeCloseTo(0.005, 8);
  });

  it('enforces Eq. 4-2 Error Balance (EB) against one-sided bias', () => {
    const policy: AccuracyPolicy = {
      tau: 1e-3,
      delta: 1e-3,
      eta: 0.01,
      k: 2,
      kRmse: 2,
      epsRmse: 0.01,
      epsEb: 0.001,
      requireSanitizerZeroError: true,
    };
    // Every element has +0.005 bias on G=1.0: passes Eq 4-1 (0.005 <= 0.01) & RMSE (0.005 <= 0.01),
    // but EB = +0.005 > epsEb (0.001)!
    const golden = [1, 1, 1, 1];
    const baseline = [1, 1, 1, 1];
    const actual = [1.005, 1.005, 1.005, 1.005];

    const res = evaluateDoubleGolden(golden, baseline, actual, policy);
    expect(res.elementwisePassed).toBe(true);
    expect(res.rmsePassed).toBe(true);
    expect(res.ebPassed).toBe(false);
    expect(res.passed).toBe(false);
    expect(res.errorBalance).toBeCloseTo(0.005, 8);

    // Zero-mean alternating errors pass EB
    const balanced = evaluateDoubleGolden(golden, baseline, [1.005, 0.995, 1.005, 0.995], policy);
    expect(balanced.ebPassed).toBe(true);
    expect(balanced.passed).toBe(true);
    expect(balanced.errorBalance).toBeCloseTo(0, 8);
  });

  it('throws on empty or mismatched array lengths', () => {
    const policy = DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP16;
    expect(() => evaluateDoubleGolden([], [], [], policy)).toThrow();
    expect(() => evaluateDoubleGolden([1, 2], [1], [1, 2], policy)).toThrow();
  });
});

describe('computeRooflineMetrics (Eq. 4-3)', () => {
  it('computes memory-bound speedup, gainOpt, and etaHw accurately', () => {
    // Suppose tBase = 200 us, tFirst = 120 us, tBest = 50 us
    // ops = 1e9, minBytes = 4e7 (40 MB)
    // pPeak = 256e12 Ops/s (256 TFLOPS), bPeak = 1.6e12 B/s (1.6 TB/s)
    // tBestSec = 50e-6 s
    // achievedOps/s = 1e9 / 50e-6 = 2e13 => computeUtil = 2e13 / 256e12 = 0.078125
    // achievedBytes/s = 4e7 / 50e-6 = 8e11 => bandwidthUtil = 8e11 / 1.6e12 = 0.5
    const metrics = computeRooflineMetrics({
      ops: 1e9,
      minBytes: 4e7,
      tBaseUs: 200,
      tFirstUs: 120,
      tBestUs: 50,
      pPeakOpsPerSec: 256e12,
      bPeakBytesPerSec: 1.6e12,
    });

    expect(metrics.speedup).toBeCloseTo(4.0, 10);
    expect(metrics.gainOpt).toBeCloseTo(2.4, 10);
    expect(metrics.computeUtil).toBeCloseTo(0.078125, 10);
    expect(metrics.bandwidthUtil).toBeCloseTo(0.5, 10);
    expect(metrics.etaHw).toBeCloseTo(0.5, 10);
    expect(metrics.regime).toBe('memory_bound');
  });

  it('computes compute-bound etaHw accurately', () => {
    const metrics = computeRooflineMetrics({
      ops: 2.56e10,
      minBytes: 1e6,
      tBaseUs: 400,
      tFirstUs: 250,
      tBestUs: 200,
      pPeakOpsPerSec: 256e12,
      bPeakBytesPerSec: 1.6e12,
    });

    // tBestSec = 2e-4 => achievedOps/s = 1.28e14 => computeUtil = 0.5
    // achievedBytes/s = 5e9 => bandwidthUtil = 0.003125
    expect(metrics.speedup).toBeCloseTo(2.0, 10);
    expect(metrics.gainOpt).toBeCloseTo(1.25, 10);
    expect(metrics.computeUtil).toBeCloseTo(0.5, 10);
    expect(metrics.bandwidthUtil).toBeCloseTo(0.003125, 10);
    expect(metrics.etaHw).toBeCloseTo(0.5, 10);
    expect(metrics.regime).toBe('compute_bound');
  });

  it('throws on non-positive latency or peak hardware specs', () => {
    expect(() =>
      computeRooflineMetrics({
        ops: 100,
        minBytes: 100,
        tBaseUs: 10,
        tFirstUs: 10,
        tBestUs: 0,
        pPeakOpsPerSec: 1e12,
        bPeakBytesPerSec: 1e12,
      }),
    ).toThrow();
  });
});

describe('rag, events, checkpoint, outbox, and task schemas', () => {
  it('validates RAG schemas', () => {
    const doc = RagDocumentSchema.parse({
      id: 'doc-1',
      collection: 'cann_static_specs',
      title: 'TQue Synchronization',
      content: 'Use EnQue/DeQue between CopyIn and Compute.',
      dtypes: ['FP16', 'BF16'],
      tags: ['tque', 'sync'],
      createdAt: '2026-11-28T16:00:00.000Z',
    });
    expect(doc.collection).toBe('cann_static_specs');

    const query = RagBottleneckQuerySchema.parse({
      queryText: 'high mte ratio memory bound',
      bottleneckType: 'memory_gm_ub',
    });
    expect(query.topK).toBe(5);
    expect(query.includeAntiPatterns).toBe(true);

    const draft = RefactorExperienceDraftSchema.parse({
      taskId: 't-1',
      operatorName: 'LayerNorm',
      operatorCategory: 'normalization',
      inputShapeSummary: '[128, 4096] FP16',
      initialBottleneck: 'memory_gm_ub',
      refactorAction: 'Two-pass fused UB reduction with double buffering',
      architectureSummary: 'Single-pass UB cache reuse',
      etaHwBefore: 0.31,
      etaHwAfter: 0.68,
      gainOpt: 2.1,
    });
    expect(draft.initialBottleneck).toBe('memory_gm_ub');
  });

  it('validates event, checkpoint, outbox, and task metadata schemas', () => {
    expect(AgentErrorCodeSchema.parse('CONTEXT_OVERFLOW')).toBe('CONTEXT_OVERFLOW');
    expect(
      StandardAgentEventSchema.parse({
        type: 'turn.terminal',
        status: 'failed',
        errorCode: 'TOOLCHAIN_BUILD_ERROR',
      }).status,
    ).toBe('failed');

    expect(
      Stage2DomainEventSchema.parse({
        kind: 'outer_loop.triggered',
        fromBranchId: 'arch-0',
        toBranchId: 'arch-1',
        stagnationRounds: 3,
        primaryBottleneck: 'pipeline_bubble',
        reason: 'Gain plateaued below threshold across last 3 iterations',
      }).kind,
    ).toBe('outer_loop.triggered');

    const envelope = WorkflowEventEnvelopeSchema.parse({
      seq: 1,
      timestamp: '2026-11-28T16:05:00.000Z',
      taskId: 'task-001',
      stageRevision: 0,
      type: 'task.created',
      payload: { operatorName: 'RmsNorm' },
    });
    expect(envelope.seq).toBe(1);

    const checkpoint = TaskCheckpointSchema.parse({
      schemaVersion: '1.0',
      taskId: 'task-001',
      lastSeq: 12,
      stageRevision: 1,
      state: 'S3_SELF_ITERATING',
      budgetUsage: {
        evalsUsed: 4,
        wallClockElapsedMs: 45_000,
        branchesCreated: 2,
      },
      reworkAttempt: 0,
      updatedAt: '2026-11-28T16:10:00.000Z',
    });
    expect(checkpoint.state).toBe('S3_SELF_ITERATING');

    const outbox = OutboxEntrySchema.parse({
      entryId: 'out-1',
      taskId: 'task-001',
      stageRevision: 1,
      dispatchId: 'disp-1',
      actionType: 'dispatch_subagent',
      replayClass: 'PROCESS_BOUND',
      status: 'pending',
      payload: {},
      createdAt: '2026-11-28T16:10:00.000Z',
      updatedAt: '2026-11-28T16:10:00.000Z',
    });
    expect(outbox.replayClass).toBe('PROCESS_BOUND');

    const meta = TaskMetaSchema.parse({
      schemaVersion: '1.0',
      taskId: 'task-001',
      operatorName: 'RmsNorm',
      requirementPrompt: 'Implement FP16 RmsNorm operator on Ascend NPU.',
      config: {
        roleBindings: [
          {
            role: 'stage1_design',
            instanceId: 'claude-local',
            presetId: 'claude-code',
            protocolDriver: 'stream-json',
            model: 'claude-sonnet-4-5',
          },
          {
            role: 'stage2_leader',
            instanceId: 'qoder-leader',
            presetId: 'qoder',
            protocolDriver: 'acp',
            model: 'qwen3-coder-plus',
          },
          {
            role: 'stage2_subagent',
            instanceId: 'codex-local',
            presetId: 'codex',
            protocolDriver: 'app-server',
            model: 'gpt-5-codex',
          },
          {
            role: 'stage3_verify',
            instanceId: 'workbuddy-verify',
            presetId: 'workbuddy',
            protocolDriver: 'acp',
            model: 'deepseek-r1',
          },
        ],
        budgetLimit: {
          maxEvals: 20,
          maxWallClockMs: 1_800_000,
          maxBranchesK: 4,
        },
        deliveryMode: { kind: 'budget_optimal' },
      },
      environment: {
        osPlatform: 'win32',
        arch: 'x64',
        nodeVersion: 'v22.23.5',
        cannVersion: '8.5.0-mock',
        npuDeviceName: 'Ascend910B',
        pPeakOpsPerSec: 256e12,
        bPeakBytesPerSec: 1.6e12,
        isMockToolchain: true,
      },
      createdAt: '2026-11-28T16:00:00.000Z',
    });
    expect(meta.config.enableRag).toBe(true);
    expect(meta.config.enableOuterLoop).toBe(true);
  });
});

describe('ADR-005 protocol driver & runtime profile contracts', () => {
  it('supports all protocol driver families and keeps HarnessDriverTypeSchema aliased', () => {
    const drivers = ['acp', 'stream-json', 'app-server', 'jsonl-cli', 'direct-llm-api', 'custom'] as const;
    for (const driver of drivers) {
      expect(ProtocolDriverTypeSchema.parse(driver)).toBe(driver);
      expect(HarnessDriverTypeSchema.parse(driver)).toBe(driver);
    }
    expect(() => ProtocolDriverTypeSchema.parse('unknown-driver')).toThrow();
  });

  it('validates minimal and full six-dimensional RuntimeProfileSchema configurations', () => {
    const minimalDirect = RuntimeProfileSchema.parse({
      profileId: 'openai-direct',
      protocolDriver: 'direct-llm-api',
    });
    expect(minimalDirect.fixedArgs).toEqual([]);
    expect(minimalDirect.blockedArgs).toEqual([]);
    expect(minimalDirect.executable).toBeUndefined();

    const customCliProfile = RuntimeProfileSchema.parse({
      profileId: 'my-custom-cli',
      displayName: 'My Custom Ascend CLI',
      protocolDriver: 'jsonl-cli',
      executable: 'my-cli',
      fixedArgs: ['--headless', '--json'],
      blockedArgs: ['--interactive'],
      env: { MY_CLI_NO_TELEMETRY: '1' },
      modelFlag: '--model',
      briefDelivery: {
        mode: 'workspace-file',
        filename: 'AGENTS.md',
        markerId: 'multiops-brief',
      },
      mcpInjection: {
        mode: 'cli-json-file',
        flag: '--mcp-config',
        strictFlag: '--strict-mcp-config',
      },
      permissionPolicy: {
        readOnlyFlags: ['--sandbox', 'read-only'],
        workspaceWriteFlags: ['--sandbox', 'workspace-write'],
        acpReadOnlyModeId: 'architect',
        acpWriteModeId: 'code',
        disallowedTools: ['Bash(rm:*)'],
        disallowedToolsFlag: '--disallowedTools',
      },
      resumeStrategy: {
        mode: 'cli-flag',
        flag: '--resume',
        resumeRejectedPatterns: ['session not found', 'expired'],
      },
      dialectId: 'zcode-unframed',
      protocolOptions: {
        modelAdvertisementGraceMs: 1500,
        jsonRpcFraming: 'ndjson',
      },
    });

    expect(customCliProfile.profileId).toBe('my-custom-cli');
    expect(customCliProfile.briefDelivery?.mode).toBe('workspace-file');
    expect(customCliProfile.mcpInjection?.mode).toBe('cli-json-file');
    expect(customCliProfile.permissionPolicy?.disallowedTools).toEqual(['Bash(rm:*)']);
    expect(customCliProfile.resumeStrategy?.mode).toBe('cli-flag');
    expect(customCliProfile.dialectId).toBe('zcode-unframed');

    expect(() =>
      RuntimeProfileSchema.parse({
        profileId: '',
        protocolDriver: 'acp',
      }),
    ).toThrow();
  });

  it('validates RoleHarnessBindingSchema with presetId, zero-code customProfile, and rejects missing both', () => {
    const presetBindings = [
      {
        role: 'stage1_design',
        instanceId: 'claude-1',
        presetId: 'claude-code',
        model: 'claude-sonnet-4-5',
      },
      {
        role: 'stage2_leader',
        instanceId: 'codex-1',
        presetId: 'codex',
        executableOverride: '/opt/bin/codex',
        extraArgs: ['--full-auto'],
      },
      {
        role: 'stage2_subagent',
        instanceId: 'qoder-cn-1',
        presetId: 'qoder-cn',
        protocolDriver: 'acp',
        envOverrides: { QODER_REGION: 'cn' },
      },
      {
        role: 'stage3_verify',
        instanceId: 'workbuddy-1',
        presetId: 'workbuddy',
      },
    ];

    for (const raw of presetBindings) {
      const parsed = RoleHarnessBindingSchema.parse(raw);
      expect(parsed.presetId).toBe(raw.presetId);
    }

    const customOnlyBinding = RoleHarnessBindingSchema.parse({
      role: 'stage2_subagent',
      instanceId: 'zero-code-new-cli',
      customProfile: {
        profileId: 'deveco-coder',
        displayName: 'DevEco Coder CLI',
        protocolDriver: 'acp',
        executable: 'deveco-cli',
        briefDelivery: { mode: 'acp-meta' },
        mcpInjection: { mode: 'acp-session-servers' },
        resumeStrategy: { mode: 'acp-load' },
        dialectId: 'codebuddy',
      },
      model: 'pangu-coder-v2',
    });
    expect(customOnlyBinding.presetId).toBeUndefined();
    expect(customOnlyBinding.customProfile?.profileId).toBe('deveco-coder');
    expect(customOnlyBinding.customProfile?.fixedArgs).toEqual([]);

    expect(() =>
      RoleHarnessBindingSchema.parse({
        role: 'stage2_subagent',
        instanceId: 'invalid-binding',
        model: 'some-model',
      }),
    ).toThrow(/presetId or customProfile/);
  });

  it('supports coordinator role and validates CoordinatorBriefingSchema', () => {
    expect(AgentRoleSchema.options).toEqual([
      'coordinator',
      'stage1_design',
      'stage2_leader',
      'stage2_subagent',
      'stage3_verify',
    ]);
    expect(AgentRoleSchema.parse('coordinator')).toBe('coordinator');

    const coordinatorBinding = RoleHarnessBindingSchema.parse({
      role: 'coordinator',
      instanceId: 'coordinator-main',
      presetId: 'claude-code',
      model: 'claude-sonnet-4-5',
    });
    expect(coordinatorBinding.role).toBe('coordinator');

    for (const kind of CoordinatorBriefingKindSchema.options) {
      expect(CoordinatorBriefingKindSchema.parse(kind)).toBe(kind);
    }

    const minimalBriefing = CoordinatorBriefingSchema.parse({
      briefingId: 'brief-001',
      taskId: 'task-001',
      kind: 'milestone_report',
      triggerState: 'S2_SPEC_FROZEN',
      headline: 'Stage 1 规格已冻结，准备进入 Stage 2 算子演进',
      summaryMarkdown: '已完成双黄金精度基线与 SHA-256 清单锁定。',
      generatedBy: 'deterministic_fallback',
      createdAt: '2026-11-29T08:00:00.000Z',
    });
    expect(minimalBriefing.highlights).toEqual([]);
    expect(minimalBriefing.risksOrBlockers).toEqual([]);
    expect(minimalBriefing.recommendedActions).toEqual([]);
    expect(minimalBriefing.userQuestion).toBeUndefined();

    const qaBriefing = CoordinatorBriefingSchema.parse({
      briefingId: 'brief-002',
      taskId: 'task-001',
      kind: 'user_qa_reply',
      triggerState: 'S7_DELIVERED',
      headline: 'RmsNorm 性能与瓶颈分析回复',
      summaryMarkdown: '当前最终加速比 2.4x，η_hw 达 0.72。',
      highlights: ['arch-1 分支消除 GM->UB 往返拷贝'],
      risksOrBlockers: [],
      recommendedActions: ['可导出交付物并部署至 Ascend 910B'],
      userQuestion: '目前性能瓶颈和最终提速多少？',
      generatedBy: 'coordinator_harness',
      presetId: 'claude-code',
      createdAt: '2026-11-29T08:05:00.000Z',
    });
    expect(qaBriefing.kind).toBe('user_qa_reply');
    expect(qaBriefing.presetId).toBe('claude-code');

    const briefingEvent = WorkflowEventEnvelopeSchema.parse({
      seq: 10,
      timestamp: '2026-11-29T08:05:01.000Z',
      taskId: 'task-001',
      stageRevision: 1,
      type: 'coordinator.briefing',
      payload: qaBriefing,
    });
    expect(briefingEvent.type).toBe('coordinator.briefing');
  });
});

describe('Wave 1 backward-compatible extensions (DRDebug, KernelBrain, ASCENDEVOLVE)', () => {
  it('validates FailureClassSchema, TriageActionSchema, FidelityRungSchema, FidelityRungStatsSchema, and HardwareValiditySchema', () => {
    for (const fc of [
      'compile_error',
      'near_miss_accuracy',
      'systematic_accuracy',
      'memory_violation',
      'perf_regression',
      'timeout',
      'audit_rejected',
    ] as const) {
      expect(FailureClassSchema.parse(fc)).toBe(fc);
    }
    expect(() => FailureClassSchema.parse('unknown_failure')).toThrow();

    for (const action of ['debug_resume', 'revert_and_replan', 'outer_refactor'] as const) {
      expect(TriageActionSchema.parse(action)).toBe(action);
    }
    expect(() => TriageActionSchema.parse('noop')).toThrow();

    expect(BottleneckClassSchema.parse('memory_gm_ub')).toBe('memory_gm_ub');

    for (const rung of ['rung0_compile', 'rung1_smoke', 'rung2_full_verify', 'rung3_profile'] as const) {
      expect(FidelityRungSchema.parse(rung)).toBe(rung);
    }

    const stats = FidelityRungStatsSchema.parse({
      rung0Attempted: 10,
      rung0Passed: 8,
      rung1Passed: 6,
      rung2Passed: 4,
      rung3Passed: 3,
      earlyPrunedCount: 5,
    });
    expect(stats.earlyPrunedCount).toBe(5);
    expect(() =>
      FidelityRungStatsSchema.parse({
        ...stats,
        rung0Attempted: -1,
      }),
    ).toThrow();

    const validity = HardwareValiditySchema.parse({
      targetSoc: 'Ascend910B',
      cannVersion: '8.5.0',
      socMatched: true,
      cannMatched: false,
      validityScore: 0.75,
    });
    expect(validity.validityScore).toBe(0.75);
    expect(() => HardwareValiditySchema.parse({ validityScore: 1.2 })).toThrow();
    expect(() => HardwareValiditySchema.parse({ validityScore: -0.1 })).toThrow();
  });

  it('extends AntiPattern, RefactorExperience, RunSummary, and RAG schemas while preserving legacy JSON compatibility', () => {
    const legacyAntiPattern = {
      taskId: 'task-1',
      branchId: 'arch-0',
      symptom: 'DataCopy misalignment',
      attemptedChange: 'Changed blockLen to 15',
      rootCause: 'UB offset not 32B aligned',
    };
    expect(AntiPatternDraftSchema.parse(legacyAntiPattern).tags).toEqual([]);
    expect(AntiPatternEntrySchema.parse(legacyAntiPattern).tags).toEqual([]);

    const extendedAntiPattern = AntiPatternEntrySchema.parse({
      ...legacyAntiPattern,
      failureClass: 'memory_violation',
      targetSoc: 'Ascend910B',
      cannVersion: '8.5.0',
      remediation: 'Align UB copy stride to 32 bytes.',
    });
    expect(extendedAntiPattern.failureClass).toBe('memory_violation');
    expect(extendedAntiPattern.remediation).toContain('32 bytes');

    const legacyExp = {
      taskId: 'task-1',
      operatorName: 'RmsNorm',
      operatorCategory: 'normalization',
      inputShapeSummary: '[128, 4096] FP16',
      initialBottleneck: 'memory_gm_ub',
      refactorAction: 'Double-buffer TQue',
      architectureSummary: 'Ping-pong UB pipeline',
    };
    expect(RefactorExperienceDraftSchema.parse(legacyExp).targetSoc).toBeUndefined();
    const extendedExp = RefactorExperienceSchema.parse({
      ...legacyExp,
      targetSoc: 'Ascend950DT',
      cannVersion: '8.5.1',
    });
    expect(extendedExp.targetSoc).toBe('Ascend950DT');
    expect(extendedExp.cannVersion).toBe('8.5.1');

    const extendedSummary = RunSummarySchema.parse({
      briefId: 'brief-1',
      dispatchId: 'disp-1',
      branchId: 'arch-0',
      outcome: 'reverted_accuracy_fail',
      changeSummary: 'Adjusted tail loop',
      failureClass: 'near_miss_accuracy',
      triageAction: 'debug_resume',
      achievedRung: 'rung1_smoke',
      evalsConsumed: 1,
      rawLogRef: 'stage2/dispatches/disp-1/raw.log',
    });
    expect(extendedSummary.failureClass).toBe('near_miss_accuracy');
    expect(extendedSummary.triageAction).toBe('debug_resume');
    expect(extendedSummary.achievedRung).toBe('rung1_smoke');

    const ragQuery = RagBottleneckQuerySchema.parse({
      queryText: 'ub memory bound',
      targetSoc: 'Ascend910B',
      cannVersion: '8.5.0',
    });
    expect(ragQuery.includeAntiPatterns).toBe(true);
    expect(ragQuery.targetSoc).toBe('Ascend910B');

    const snippet = RagKnowledgeSnippetSchema.parse({
      id: 'ap-1',
      collection: 'anti_patterns',
      title: 'PipeBarrier missing',
      content: 'Missing PipeBarrier between Vector and MTE3',
      failureClass: 'memory_violation',
      hardwareValidity: { targetSoc: 'Ascend910B', socMatched: true, validityScore: 0.9 },
    });
    expect(snippet.failureClass).toBe('memory_violation');
    expect(RagSnippetSchema.parse({ id: 'ap-2', title: 'Minimal', content: 'Minimal snippet' }).collection).toBeUndefined();

    const refactorCase = RagRefactorCaseSchema.parse({
      id: 'rc-1',
      title: 'Ping-pong TQue',
      operatorCategory: 'normalization',
      bottleneckType: 'memory_gm_ub',
      refactorAction: 'Double buffer UB',
      content: 'Use TQue<2>',
      targetSoc: 'Ascend910B',
      cannVersion: '8.5.0',
      hardwareValidity: { validityScore: 1 },
      antiPatterns: [{ id: 'ap-2', title: 'Avoid unaligned copy', content: 'Align 32B' }],
    });
    expect(refactorCase.antiPatterns).toHaveLength(1);
  });

  it('extends TaskConfigSchema, AblationFlagsSchema, and Stage2StrategyOptionsSchema backward compatibly', () => {
    const legacyConfig = TaskConfigSchema.parse({
      roleBindings: [
        {
          role: 'stage2_leader',
          instanceId: 'leader-1',
          presetId: 'claude-code',
        },
      ],
      budgetLimit: { maxEvals: 10, maxWallClockMs: 600_000, maxBranchesK: 3 },
      deliveryMode: { kind: 'budget_optimal' },
    });
    expect(legacyConfig.enableRag).toBe(true);
    expect(legacyConfig.parallelBranches).toBeUndefined();
    expect(legacyConfig.enableMultiFidelity).toBeUndefined();

    const extendedConfig = TaskConfigSchema.parse({
      roleBindings: [
        {
          role: 'stage2_leader',
          instanceId: 'leader-1',
          presetId: 'claude-code',
        },
      ],
      budgetLimit: { maxEvals: 10, maxWallClockMs: 600_000, maxBranchesK: 3 },
      deliveryMode: { kind: 'budget_optimal' },
      parallelBranches: 3,
      enableMultiFidelity: false,
      enableFailureTriage: true,
      enableCrossBranchCrossover: false,
      maxDebugRetries: 4,
      enableM0AuditOnGreen: true,
      enableCompanionPackageExemption: false,
    });
    expect(extendedConfig.parallelBranches).toBe(3);
    expect(extendedConfig.maxDebugRetries).toBe(4);
    expect(extendedConfig.enableCompanionPackageExemption).toBe(false);

    expect(() =>
      TaskConfigSchema.parse({
        ...legacyConfig,
        parallelBranches: 0,
      }),
    ).toThrow();

    const strategyOpts = Stage2StrategyOptionsSchema.parse({ customExtra: 'kept' });
    expect(strategyOpts.parallelBranches).toBe(1);
    expect(strategyOpts.enableMultiFidelity).toBe(true);
    expect(strategyOpts.enableFailureTriage).toBe(true);
    expect(strategyOpts.enableCrossBranchCrossover).toBe(true);
    expect(strategyOpts.maxDebugRetries).toBe(2);
    expect(strategyOpts.enableM0AuditOnGreen).toBe(true);
    expect(strategyOpts.enableCompanionPackageExemption).toBe(true);
    expect(strategyOpts['customExtra']).toBe('kept');

    const flags = AblationFlagsSchema.parse({
      enableMultiFidelity: false,
      enableM0AuditOnGreen: true,
    });
    expect(flags.enableMultiFidelity).toBe(false);
  });
});

describe('verification evidence contract (G1)', () => {
  it('parses a complete evidence bundle and the new rejection gates', () => {
    const evidence = VerificationEvidenceSchema.parse({
      schemaVersion: '1.0',
      accuracy: {
        status: 'passed',
        expectedCaseIds: ['c0', 'c1'],
        executedCaseIds: ['c0', 'c1'],
        exitCode: 0,
        device: '0',
        abiVersion: 2,
        artifactSha256: 'abc',
        failedGates: undefined,
      },
      sanitizer: {
        status: 'passed',
        expectedCaseIds: ['c0', 'c1'],
        executedCaseIds: ['c0', 'c1'],
        exitCode: 0,
        completedSummary: 'Sanitizer finished. No error detected.',
      },
      profiling: {
        status: 'passed',
        expectedCaseIds: ['c0', 'c1'],
        executedCaseIds: ['c0', 'c1'],
        exitCode: 0,
        validMeasurements: true,
        measuredCaseIds: ['c0', 'c1'],
      },
    });
    expect(evidence.accuracy?.executedCaseIds).toEqual(['c0', 'c1']);
    expect(VerificationStatusSchema.options).toEqual([
      'passed',
      'failed',
      'skipped',
      'unavailable',
      'not_applicable',
    ]);
    expect(RejectionGateSchema.options).toContain('profiling');
    expect(RejectionGateSchema.options).toContain('verification_evidence');

    const rejection = RejectionDiagnosticSchema.parse({
      attempt: 1,
      candidateRef: 'cand-1',
      failedGates: ['verification_evidence'],
      deterministicFindings: {},
      verificationEvidence: evidence,
      rawReportRef: 'report.log',
    });
    expect(rejection.verificationEvidence?.accuracy?.status).toBe('passed');
  });
});

describe('RAG lineage and effect labels (G4)', () => {
  it('derives effect labels from trusted ratios with fixed thresholds', async () => {
    const { deriveEffectLabel, EFFECT_CONFIDENCE } = await import('../src/rag.js');
    expect(deriveEffectLabel({ gainOpt: 1.06 }).effectLabel).toBe('effective');
    expect(deriveEffectLabel({ gainOpt: 1.05 }).effectLabel).toBe('partial');
    expect(deriveEffectLabel({ gainOpt: 1.01 }).effectLabel).toBe('partial');
    expect(deriveEffectLabel({ gainOpt: 1.005 }).effectLabel).toBe('ineffective');
    expect(deriveEffectLabel({ gainOpt: 0.9 }).effectLabel).toBe('negative');
    expect(deriveEffectLabel({ speedupVsBase: 1.2 }).confidence).toBe(EFFECT_CONFIDENCE.single);
    expect(deriveEffectLabel({ gainOpt: 1.2, speedupVsBase: 1.3 })).toMatchObject({
      effectLabel: 'effective',
      confidence: EFFECT_CONFIDENCE.agreeing,
      metric: 'gainOpt',
    });
    expect(deriveEffectLabel({ gainOpt: 1.2, speedupVsBase: 0.9 })).toMatchObject({
      effectLabel: 'effective',
      confidence: EFFECT_CONFIDENCE.conflicting,
    });
    expect(deriveEffectLabel({})).toEqual({});
  });

  it('parses coordinator.feedback Stage 2 domain events with defaults', () => {
    const parsed = Stage2DomainEventSchema.parse({
      kind: 'coordinator.feedback',
      feedbackId: 'fb-test-1',
      fromRole: 'stage2_subagent',
      category: 'test_manifest',
      summary: 'Test manifest output shapes are misaligned with T',
      details: 'qr must be [T, 1280], swa [T, 512], q [T, 64, 512]',
      suggestedActions: ['Reopen Stage 1 and add explicit outputShapes'],
    });
    expect(parsed.kind).toBe('coordinator.feedback');
    if (parsed.kind === 'coordinator.feedback') {
      expect(parsed.blocking).toBe(true);
      expect(parsed.fromRole).toBe('stage2_subagent');
      expect(parsed.suggestedActions).toEqual(['Reopen Stage 1 and add explicit outputShapes']);
    }
    expect(
      Stage2DomainEventSchema.safeParse({
        kind: 'coordinator.feedback',
        feedbackId: 'fb-bad',
        fromRole: 'stage2_leader',
        category: 'test_manifest',
        summary: '',
      }).success,
    ).toBe(false);
  });

  it('accepts legacy documents without lineage and parses optional matchState', async () => {
    const { RagDocumentSchema } = await import('../src/rag.js');
    const { HardwareValiditySchema } = await import('../src/metrics.js');
    const legacy = RagDocumentSchema.parse({
      id: 'legacy-1',
      collection: 'anti_patterns',
      title: 'legacy',
      content: 'legacy content',
      tags: [],
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    expect(legacy.taskId).toBeUndefined();
    expect(
      HardwareValiditySchema.parse({
        validityScore: 0.45,
        matchState: 'mismatch',
        socMatched: false,
      }).matchState,
    ).toBe('mismatch');
  });
});
