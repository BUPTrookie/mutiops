import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  BudgetTracker,
  computePythonSourceSha256,
  computeSourceSetSha256,
  MeteredToolchainService,
  NpuDeviceLeaseManager,
  type AscendToolchainPort,
  type BuildRequest,
  type BuildResult,
  type CleanBuildVerifyRequest,
  type CleanBuildVerifyResult,
  type InitProjectRequest,
  type InitProjectResult,
  type ProfileRequest,
  type ProfileResult,
  type VerifyRequest,
  type VerifyResult,
} from '@multiops/ascend-toolchain';
import {
  DEFAULT_ACCURACY_POLICY_BY_DTYPE,
  type AccuracyResult,
  type AgentRole,
  type DeliveryMode,
  type EnvironmentFingerprint,
  type ExecutionPlan,
  type FrozenSpecContract,
  type HarnessCapabilities,
  type SanitizerResult,
  type VerificationEvidence,
} from '@multiops/contracts';
import type {
  AgentExecutionResult,
  AgentHarnessInstance,
  AgentHarnessRegistry,
  AgentSessionHandle,
  AgentTaskEnvelope,
} from '@multiops/stage2-spi';
import {
  freezeSpecDirectory,
  makeWritableRecursive,
  Stage2GitWorkspace,
} from '@multiops/workspace-manager';
import { afterEach, describe, expect, it } from 'vitest';
import { Stage3VerificationRunner, type SemanticAuditVerdict, type Stage3RagPort } from '../src/index.js';

const tempDirs: string[] = [];
const frozenDirs: string[] = [];
const budgets: BudgetTracker[] = [];

afterEach(async () => {
  for (const budget of budgets.splice(0)) {
    budget.dispose();
  }
  for (const frozenDir of frozenDirs.splice(0)) {
    await makeWritableRecursive(frozenDir).catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

const TEST_ENVIRONMENT: EnvironmentFingerprint = {
  osPlatform: process.platform,
  arch: process.arch,
  nodeVersion: process.version,
  cannVersion: 'mock-cann-8.5.0',
  npuDeviceName: 'Mock-Ascend-910B',
  pPeakOpsPerSec: 3.2e14,
  bPeakBytesPerSec: 1.6e12,
  isMockToolchain: true,
};

class ScriptedAuditHarness implements AgentHarnessInstance {
  readonly instanceId = 'audit';
  readonly presetId = 'direct-llm-api';
  readonly protocolDriver = 'direct-llm-api' as const;

  getCapabilities(): HarnessCapabilities {
    return {
      supportsStreaming: false,
      supportsStructuredOutput: true,
      supportsSessionResume: false,
      supportsLiveSteering: false,
      supportsMcpInjection: false,
      supportsReadOnlyMode: true,
      maxContextTokens: 128_000,
    };
  }

  async execute<TOutput = unknown>(
    envelope: AgentTaskEnvelope,
  ): Promise<AgentSessionHandle<TOutput>> {
    const verdict: SemanticAuditVerdict = {
      verdict: 'pass',
      violations: [],
      summary: 'Custom kernel implements the operator faithfully.',
      checkedFiles: ['op_kernel/vector_add.cpp'],
    };
    const result: AgentExecutionResult<TOutput> = {
      status: 'completed',
      outputText: JSON.stringify(verdict),
      structuredOutput: verdict as unknown as TOutput,
    };
    return {
      dispatchId: envelope.dispatchId,
      events: (async function* () {})(),
      result: Promise.resolve(result),
      abort: async () => {},
    };
  }

  async healthCheck() {
    return { ok: true, version: 'mock-1.0' };
  }
}

function harnessRegistry(): AgentHarnessRegistry {
  const harness = new ScriptedAuditHarness();
  return {
    resolveForRole: (_role: AgentRole | (string & {})) => harness,
    get: () => harness,
    require: () => harness,
    list: () => [harness],
  };
}

function buildContract(
  taskId: string,
  deliveryMode: DeliveryMode = { kind: 'budget_optimal' },
  executionPlan?: FrozenSpecContract['executionPlan'],
): FrozenSpecContract {
  return {
    schemaVersion: executionPlan !== undefined ? '1.1' : '1.0',
    taskId,
    operatorName: 'VectorAdd',
    operatorCategory: 'elementwise',
    mathSpec: 'z = x + y',
    inputs: [
      { name: 'x', dtype: 'FP16', format: 'ND', targetShapes: [[1024]] },
      { name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [[1024]] },
    ],
    outputs: [{ name: 'z', dtype: 'FP16', format: 'ND', targetShapes: [[1024]] }],
    attributes: {},
    theoreticalCost: { ops: 2048, minBytes: 6144, dominantUnit: 'vector' },
    accuracyPolicy: DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP16,
    deliveryMode,
    frozenFiles: {
      goldenScriptRelPath: 'golden_reference.py',
      testCasesRelPath: 'test_cases.json',
      manifestSha256: 'placeholder',
    },
    ...(executionPlan !== undefined ? { executionPlan } : {}),
  };
}

function accuracyPass(caseIds: readonly string[]): AccuracyResult {
  return {
    passed: true,
    cases: caseIds.map((caseId) => ({
      caseId,
      passed: true,
      totalElements: 1024,
      hasNanOrInf: false,
      elementwiseFailCount: 0,
      maxRelError: 1e-4,
      maxAbsError: 1e-4,
      rmse: 1e-4,
      rmseBaseline: 2e-4,
      errorBalance: 1e-5,
    })),
    worstMaxRelError: 1e-4,
    worstMaxAbsError: 1e-4,
    worstRmse: 1e-4,
    worstAbsErrorBalance: 1e-5,
    failedCaseIds: [],
    executedCaseIds: [...caseIds],
  };
}

function sanitizerPass(caseIds: readonly string[]): SanitizerResult {
  return {
    passed: true,
    zeroError: true,
    issueCount: 0,
    issues: [],
    rawSummary: 'msSanitizer: 0 error(s) detected',
    completed: true,
    completedSummary: 'Sanitizer finished. No error detected.',
    executedCaseIds: [...caseIds],
  };
}

interface EvidenceFixtureOptions {
  evidence?: VerificationEvidence;
  omitEvidence?: boolean;
  profileOk?: boolean;
  sanitizerCompletedSummary?: string | undefined;
  omitSanitizerExecution?: boolean;
  accuracyRowIds?: string[];
  sanitizerEvidenceStatus?: 'passed' | 'failed' | 'unavailable';
  profilingEvidenceStatus?: 'passed' | 'unavailable';
  abiVersion?: number;
  deliveryMode?: DeliveryMode;
  accuracyFails?: boolean;
  sanitizerFails?: boolean;
  ragPort?: Stage3RagPort;
  kind?: 'mock' | 'real-cann';
  omitArtifact?: boolean;
  omitSanitizerArtifact?: boolean;
  contradiction?: boolean;
  profilingMeasuredCaseIds?: string[];
  buildFailureSource?: 'candidate' | 'tool';
  profilingExitCode?: number;
  zeroByteSanitizerArtifact?: boolean;
  upstreamFailedGates?: CleanBuildVerifyResult['failedGates'];
  /** Freeze a tilelang python-callable plan and emit python-shaped evidence. */
  pythonPlan?: boolean;
  /** Declare the python plan as requiring a sanitizer run (waiver must not apply). */
  pythonSanitizerRequired?: boolean;
}

class FakeCleanBuildPort implements AscendToolchainPort {
  readonly kind: 'mock' | 'real-cann';

  readonly caseIds = ['c0', 'c1'];
  artifactPath: string | undefined;
  baseEvidence: VerificationEvidence | undefined;

  constructor(private readonly options: EvidenceFixtureOptions) {
    this.kind = options.kind ?? 'mock';
  }

  async initOperatorProject(req: InitProjectRequest): Promise<InitProjectResult> {
    await fs.mkdir(path.join(req.workDir, 'op_kernel'), { recursive: true });
    await fs.writeFile(
      path.join(req.workDir, 'op_kernel', 'vector_add.cpp'),
      '// vector add kernel\n',
      'utf8',
    );
    return {
      ok: true,
      projectDir: req.workDir,
      operatorName: req.contract.operatorName,
      generatedFiles: ['op_kernel/vector_add.cpp'],
      kernelSourceRelPath: 'op_kernel/vector_add.cpp',
      tilingHeaderRelPath: 'op_host/vector_add_tiling.h',
      cmakeRelPath: 'CMakeLists.txt',
      durationMs: 1,
    };
  }

  async build(req: BuildRequest): Promise<BuildResult> {
    return { ok: true, exitCode: 0, durationMs: 1, diagnostics: [], rawLog: `build ${req.workDir}` };
  }

  async verifyAccuracyAndMemory(req: VerifyRequest): Promise<VerifyResult> {
    return {
      ok: true,
      accuracy: accuracyPass(this.caseIds),
      sanitizer: sanitizerPass(this.caseIds),
      achievedRung: 'rung2_full_verify',
      durationMs: 1,
      rawLog: req.workDir,
    };
  }

  async benchmarkAndProfile(req: ProfileRequest): Promise<ProfileResult> {
    return {
      ok: true,
      profiling: {
        medianLatencyUs: 5,
        cubeUtil: 0.1,
        vectorUtil: 0.6,
        scalarRatio: 0.05,
        mteRatio: 0.2,
        bubbleRatio: 0.05,
        memoryAmplification: 1.1,
        primaryBottleneck: 'compute_vector',
      },
      roofline: {
        speedup: 1.2,
        gainOpt: 1.0,
        etaHw: 0.5,
        computeUtil: 0.5,
        bandwidthUtil: 0.2,
        achievedOpsPerSec: 1,
        achievedBytesPerSec: 1,
        operationalIntensity: 1,
        ridgePoint: 1,
        regime: 'compute_bound',
      },
      samplesUs: [5],
      warmupRuns: 1,
      repeatRuns: 1,
      durationMs: 1,
      rawLog: req.workDir,
    };
  }

  async runCleanBuildVerification(req: CleanBuildVerifyRequest): Promise<CleanBuildVerifyResult> {
    if (this.kind === 'real-cann' && this.options.omitArtifact !== true) {
      const artifacts = ['.multiops-runner/driver/build/libmultiops_op.so'];
      if (this.options.omitSanitizerArtifact !== true) {
        artifacts.push('.multiops-runner/driver/build_san/libmultiops_op.so');
      }
      for (const rel of artifacts) {
        const target = path.join(req.cleanDir, rel);
        await fs.mkdir(path.dirname(target), { recursive: true });
        const zeroByte =
          this.options.zeroByteSanitizerArtifact === true && rel.includes('build_san');
        await fs.writeFile(target, zeroByte ? Buffer.alloc(0) : 'FAKE_ELF');
      }
    }
    const buildOk = this.options.buildFailureSource === undefined;
    const build: BuildResult = {
      ok: buildOk,
      exitCode: buildOk ? 0 : 1,
      durationMs: 1,
      diagnostics: [],
      rawLog: buildOk ? 'build ok' : 'build failed',
      ...(this.options.buildFailureSource !== undefined
        ? { failureSource: this.options.buildFailureSource }
        : {}),
      ...(this.artifactPath !== undefined ? { artifactPath: this.artifactPath } : {}),
    };
    const verify: VerifyResult = {
      ok: true,
      accuracy: this.options.contradiction === true
        ? {
            ...accuracyPass(this.caseIds),
            passed: true,
            failedCaseIds: [],
            cases: accuracyPass(this.caseIds).cases.map((c, i) => ({ ...c, passed: i !== 0 })),
          }
        : this.options.accuracyFails === true
          ? { ...accuracyPass(this.options.accuracyRowIds ?? this.caseIds), passed: false, failedCaseIds: this.caseIds }
          : accuracyPass(this.options.accuracyRowIds ?? this.caseIds),
      sanitizer: this.options.sanitizerFails === true
        ? {
            passed: false,
            zeroError: false,
            issueCount: 1,
            issues: [{ kind: 'out_of_bounds', message: 'illegal write' }],
            rawSummary: '1 error',
            completed: true,
            completedSummary: 'Sanitizer finished. 1 error detected.',
            executedCaseIds: [...this.caseIds],
          }
        : {
            ...sanitizerPass(this.caseIds),
            ...(this.options.omitSanitizerExecution === true ? { executedCaseIds: [] } : {}),
          },
      achievedRung: 'rung2_full_verify',
      durationMs: 1,
      rawLog: 'verify ok',
      ...(this.options.accuracyFails === true || this.options.sanitizerFails === true
        ? { failureSource: 'candidate' as const }
        : {}),
    };
    const profile: ProfileResult = {
      ok: this.options.profileOk ?? true,
      profiling: {
        medianLatencyUs: 5,
        cubeUtil: 0.1,
        vectorUtil: 0.6,
        scalarRatio: 0.05,
        mteRatio: 0.2,
        bubbleRatio: 0.05,
        memoryAmplification: 1.1,
        primaryBottleneck: 'compute_vector',
      },
      roofline: {
        speedup: 1.2,
        gainOpt: 1.0,
        etaHw: 0.5,
        computeUtil: 0.5,
        bandwidthUtil: 0.2,
        achievedOpsPerSec: 1,
        achievedBytesPerSec: 1,
        operationalIntensity: 1,
        ridgePoint: 1,
        regime: 'compute_bound',
      },
      samplesUs: [5],
      warmupRuns: 1,
      repeatRuns: 1,
      durationMs: 1,
      rawLog: req.cleanDir,
      ...(this.options.profileOk === false
        ? { toolFailure: { reason: 'msprof produced no valid op_summary measurements' } }
        : {}),
    };
    const sourceEvidence: VerificationEvidence | undefined = this.options.omitEvidence
      ? undefined
      : (this.options.evidence ?? this.baseEvidence);
    const evidence: VerificationEvidence | undefined =
      sourceEvidence !== undefined
        ? {
            ...sourceEvidence,
            ...(sourceEvidence.accuracy !== undefined
              ? {
                  accuracy: {
                    ...sourceEvidence.accuracy,
                    ...(this.options.abiVersion !== undefined
                      ? { abiVersion: this.options.abiVersion }
                      : {}),
                    ...(this.options.accuracyFails === true ? { status: 'failed' as const } : {}),
                  },
                }
              : {}),
            ...(sourceEvidence.sanitizer !== undefined
              ? {
                  sanitizer: {
                    ...sourceEvidence.sanitizer,
                    ...(this.options.abiVersion !== undefined
                      ? { abiVersion: this.options.abiVersion }
                      : {}),
                    ...(this.options.sanitizerCompletedSummary === undefined
                      ? {}
                      : { completedSummary: this.options.sanitizerCompletedSummary }),
                    ...(this.options.omitSanitizerExecution === true
                      ? { executedCaseIds: [] }
                      : {}),
                    ...(this.options.sanitizerEvidenceStatus === 'unavailable'
                      ? {
                          status: 'unavailable' as const,
                          toolFailure: true,
                          failureReason: 'msSanitizer produced no recognized completion summary',
                        }
                      : this.options.sanitizerEvidenceStatus === 'failed'
                        ? { status: 'failed' as const }
                        : {}),
                  },
                }
              : {}),
            ...(sourceEvidence.profiling !== undefined
              ? {
                  profiling: {
                    ...sourceEvidence.profiling,
                    ...(this.options.abiVersion !== undefined
                      ? { abiVersion: this.options.abiVersion }
                      : {}),
                    ...(this.options.profilingExitCode !== undefined
                      ? { exitCode: this.options.profilingExitCode }
                      : {}),
                    ...(this.options.profilingMeasuredCaseIds !== undefined
                      ? { measuredCaseIds: this.options.profilingMeasuredCaseIds }
                      : {}),
                    ...(this.options.profilingEvidenceStatus === 'unavailable'
                      ? {
                          status: 'unavailable' as const,
                          validMeasurements: false,
                          toolFailure: true,
                          failureReason: 'msprof produced no valid op_summary measurements',
                        }
                      : {}),
                  },
                }
              : {}),
          }
        : undefined;

    // Upstream stays silent about profiling: Stage 3 must reject on its own when
    // profile.ok is false even with `failedGates: []`.
    const failedGates: CleanBuildVerifyResult['failedGates'] = [...(this.options.upstreamFailedGates ?? [])];
    if (!buildOk) failedGates.push('clean_build');
    if (this.options.accuracyFails === true) failedGates.push('double_golden');
    if (this.options.sanitizerFails === true) failedGates.push('ms_sanitizer');

    return {
      passed: failedGates.length === 0,
      failedGates,
      ...(this.options.buildFailureSource !== undefined
        ? { failureSource: this.options.buildFailureSource }
        : {}),
      cleanDir: req.cleanDir,
      manifestVerified: true,
      build,
      verify,
      profile,
      perfTargetMet: true,
      durationMs: 1,
      rawReport: 'fake clean build',
      ...(evidence !== undefined ? { verificationEvidence: evidence } : {}),
    };
  }
}

async function setupFixture(options: EvidenceFixtureOptions = {}) {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-g1-stage3-'));
  tempDirs.push(tmpRoot);
  const taskId = `task-g1-${Math.random().toString(16).slice(2, 8)}`;
  const frozenDir = path.join(tmpRoot, 'frozen');
  frozenDirs.push(frozenDir);
  const stage3Dir = path.join(tmpRoot, 'stage3');
  const deliveryDir = path.join(tmpRoot, 'delivery');
  const stage2Dir = path.join(tmpRoot, 'stage2');

  const tilelangPlan: ExecutionPlan = {
    planVersion: 1,
    language: { id: 'tilelang', revision: '0.1.4' },
    invocation: { adapter: 'python-callable', protocolVersion: 1, entryPoint: 'vector_add' },
    sanitizer: {
      mode: options.pythonSanitizerRequired === true ? 'required' : 'unavailable',
      capabilityRevision: 'none',
      reason: 'tilelang python-callable has no msSanitizer adapter',
    },
    sealing: { mode: 'source-bundle' },
  };
  const contract = buildContract(
    taskId,
    options.deliveryMode,
    options.pythonPlan === true ? tilelangPlan : undefined,
  );
  const freezeRes = await freezeSpecDirectory(frozenDir, {
    specContract: contract,
    goldenScriptContent: 'def compute_golden(x, y):\n    return x + y\n',
    testCasesContent: {
      randomSeed: 2026,
      cases: [
        { caseId: 'c0', category: 'normal', inputShapes: { x: [1024], y: [1024] } },
        { caseId: 'c1', category: 'tail', inputShapes: { x: [33], y: [33] } },
      ],
    },
  });

  const artifactPath = path.join(tmpRoot, 'libfake.so');
  await fs.writeFile(artifactPath, 'FAKE_ELF');
  const artifactSha = createHash('sha256').update('FAKE_ELF').digest('hex');

  const port = new FakeCleanBuildPort(options);
  port.artifactPath = options.omitArtifact === true ? undefined : artifactPath;

  const gitWorkspace = new Stage2GitWorkspace(
    path.join(stage2Dir, 'repo.git'),
    path.join(stage2Dir, 'branches'),
  );
  await gitWorkspace.initRepo();
  const branch = await gitWorkspace.createBranch('arch-0');
  await fs.mkdir(path.join(branch.worktreePath, 'op_kernel'), { recursive: true });
  await fs.writeFile(
    path.join(branch.worktreePath, 'op_kernel', 'vector_add.cpp'),
    '// vector add candidate\n',
    'utf8',
  );
  const pythonCandidate = options.pythonPlan === true;
  if (pythonCandidate) {
    await fs.writeFile(
      path.join(branch.worktreePath, 'op_kernel', 'vector_add.py'),
      'def vector_add(inputs, outputs, attrs, *, stream=None):\n    ...\n',
      'utf8',
    );
  }
  const sourceSha =
    (pythonCandidate
      ? await computePythonSourceSha256(branch.worktreePath)
      : await computeSourceSetSha256(branch.worktreePath)) ?? 'source-sha';
  const snapshot = await gitWorkspace.commitCandidate('arch-0', {
    candidateId: 'cand-1',
    summary: 'VectorAdd candidate',
  });

  const leaseManager = new NpuDeviceLeaseManager({ deviceIds: [0] });
  const budget = new BudgetTracker({ maxEvals: 20, maxWallClockMs: 60_000, maxBranchesK: 4 });
  budgets.push(budget);
  const meteredToolchain = new MeteredToolchainService({ port, leaseManager, budget });

  const pythonIdentity = {
    device: 'npu:0',
    sourceSha256: sourceSha,
    manifestSha256: freezeRes.manifestSha256,
    backendId: 'tilelang',
    invocationAdapter: 'python-callable',
    artifactKind: 'python-source',
    runtimeFingerprint: 'tilelang:deadbeefcafebabe',
  };
  const pythonEvidence: VerificationEvidence = {
    schemaVersion: '1.0',
    accuracy: {
      status: 'passed',
      expectedCaseIds: ['c0', 'c1'],
      executedCaseIds: ['c0', 'c1'],
      exitCode: 0,
      passed: true,
      failedCaseIds: [],
      measurementMethod: 'isolated_python_worker',
      ...pythonIdentity,
    },
    sanitizer: {
      status: 'not_applicable',
      expectedCaseIds: ['c0', 'c1'],
      executedCaseIds: [],
      exitCode: 0,
      applicability: 'unavailable',
      completedSummary: 'not applicable: tilelang python-callable has no msSanitizer adapter',
      measurementMethod: 'isolated_python_worker',
      ...pythonIdentity,
    },
    profiling: {
      status: 'passed',
      expectedCaseIds: ['c0', 'c1'],
      executedCaseIds: ['c0', 'c1'],
      exitCode: 0,
      validMeasurements: true,
      measuredCaseIds: ['c0', 'c1'],
      measurementMethod: 'npu_event',
      ...pythonIdentity,
    },
  };

  const legacyEvidence: VerificationEvidence = {
    schemaVersion: '1.0',
    accuracy: {
      status: 'passed',
      expectedCaseIds: ['c0', 'c1'],
      executedCaseIds: ['c0', 'c1'],
      exitCode: 0,
      device: 'npu:0',
      abiVersion: 2,
      artifactSha256: artifactSha,
      sourceSha256: sourceSha,
      manifestSha256: freezeRes.manifestSha256,
      passed: true,
      failedCaseIds: [],
    },
    sanitizer: {
      status: 'passed',
      expectedCaseIds: ['c0', 'c1'],
      executedCaseIds: ['c0', 'c1'],
      exitCode: 0,
      device: 'npu:0',
      abiVersion: 2,
      artifactSha256: artifactSha,
      manifestSha256: freezeRes.manifestSha256,
      completedSummary: 'Sanitizer finished. No error detected.',
    },
    profiling: {
      status: 'passed',
      expectedCaseIds: ['c0', 'c1'],
      executedCaseIds: ['c0', 'c1'],
      exitCode: 0,
      device: 'npu:0',
      abiVersion: 2,
      artifactSha256: artifactSha,
      manifestSha256: freezeRes.manifestSha256,
      validMeasurements: true,
      measuredCaseIds: ['c0', 'c1'],
    },
  };

  const baseEvidence: VerificationEvidence = pythonCandidate ? pythonEvidence : legacyEvidence;

  const stage3Runner = new Stage3VerificationRunner({
    gitWorkspace,
    meteredToolchain,
    harnesses: harnessRegistry(),
    ...(options.ragPort !== undefined ? { ragPort: options.ragPort } : {}),
    enableRag: options.ragPort !== undefined,
  });
  port.baseEvidence = baseEvidence;

  return {
    stage3Runner,
    frozenDir,
    stage3Dir,
    deliveryDir,
    snapshot,
    freezeRes,
    baseEvidence,
    artifactSha,
  };
}

describe('Stage 3 independent evidence gate (G1)', () => {
  it('delivers only when accuracy, sanitizer and profiling evidence are complete', async () => {
    const fx = await setupFixture({});
    const result = await fx.stage3Runner.verifyCandidate({
      candidateRef: fx.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx.frozenDir,
      stage3Dir: fx.stage3Dir,
      deliveryDir: fx.deliveryDir,
      expectedManifestSha256: fx.freezeRes.manifestSha256,
      environment: TEST_ENVIRONMENT,
    });
    expect(result.passed).toBe(true);
    if (result.passed) {
      const report = JSON.parse(await fs.readFile(result.reportPath, 'utf8')) as {
        verificationEvidence?: VerificationEvidence;
      };
      expect(report.verificationEvidence?.accuracy?.executedCaseIds).toEqual(['c0', 'c1']);
    }
  }, 30_000);

  it('rejects when the toolchain produced no verification evidence at all', async () => {
    const fx = await setupFixture({ omitEvidence: true });
    const result = await fx.stage3Runner.verifyCandidate({
      candidateRef: fx.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx.frozenDir,
      stage3Dir: fx.stage3Dir,
      deliveryDir: fx.deliveryDir,
      environment: TEST_ENVIRONMENT,
    });
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('verification_evidence');
    }
  }, 30_000);

  it('rejects when the executed case set differs from the frozen manifest', async () => {
    const fx = await setupFixture({});
    const drifted: VerificationEvidence = {
      ...fx.baseEvidence,
      accuracy: {
        ...fx.baseEvidence.accuracy!,
        executedCaseIds: ['c0'],
      },
    };
    const fx2 = await setupFixture({ evidence: drifted });
    const result = await fx2.stage3Runner.verifyCandidate({
      candidateRef: fx2.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx2.frozenDir,
      stage3Dir: fx2.stage3Dir,
      deliveryDir: fx2.deliveryDir,
      environment: TEST_ENVIRONMENT,
    });
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('verification_evidence');
    }
  }, 30_000);

  it('rejects when the artifact fingerprint in the evidence does not match the built .so', async () => {
    const fx = await setupFixture({});
    const tampered: VerificationEvidence = {
      ...fx.baseEvidence,
      accuracy: { ...fx.baseEvidence.accuracy!, artifactSha256: 'deadbeef' },
    };
    const fx2 = await setupFixture({ evidence: tampered });
    const result = await fx2.stage3Runner.verifyCandidate({
      candidateRef: fx2.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx2.frozenDir,
      stage3Dir: fx2.stage3Dir,
      deliveryDir: fx2.deliveryDir,
      environment: TEST_ENVIRONMENT,
    });
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('verification_evidence');
    }
  }, 30_000);

  it('rejects when the sanitizer evidence lacks a completion summary or executed case list', async () => {
    const fx = await setupFixture({});
    const noSummary: VerificationEvidence = {
      ...fx.baseEvidence,
      sanitizer: {
        ...fx.baseEvidence.sanitizer!,
        completedSummary: undefined,
      } as VerificationEvidence['sanitizer'],
    };
    const fx2 = await setupFixture({ evidence: noSummary });
    const result = await fx2.stage3Runner.verifyCandidate({
      candidateRef: fx2.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx2.frozenDir,
      stage3Dir: fx2.stage3Dir,
      deliveryDir: fx2.deliveryDir,
      environment: TEST_ENVIRONMENT,
    });
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('verification_evidence');
    }

    const noCasesEvidence: VerificationEvidence = {
      ...fx.baseEvidence,
      sanitizer: { ...fx.baseEvidence.sanitizer!, executedCaseIds: [] },
    };
    const fx3 = await setupFixture({ evidence: noCasesEvidence });
    const result2 = await fx3.stage3Runner.verifyCandidate({
      candidateRef: fx3.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx3.frozenDir,
      stage3Dir: fx3.stage3Dir,
      deliveryDir: fx3.deliveryDir,
      environment: TEST_ENVIRONMENT,
    });
    expect(result2.passed).toBe(false);
    if (!result2.passed) {
      expect(result2.rejectionDiagnostic.failedGates).toContain('verification_evidence');
    }
  }, 60_000);

  it('rejects budget_optimal delivery when profile.ok is false', async () => {
    const fx = await setupFixture({ profileOk: false });
    const result = await fx.stage3Runner.verifyCandidate({
      candidateRef: fx.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx.frozenDir,
      stage3Dir: fx.stage3Dir,
      deliveryDir: fx.deliveryDir,
      environment: TEST_ENVIRONMENT,
    });
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('profiling');
    }
  }, 30_000);
});

describe('Stage 3 evidence & attribution regressions (recheck #2/#6/#8)', () => {
  it('rejects an executed list that has no accuracy result rows', async () => {
    const fx = await setupFixture({ accuracyRowIds: [] });
    const result = await fx.stage3Runner.verifyCandidate({
      candidateRef: fx.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx.frozenDir,
      stage3Dir: fx.stage3Dir,
      deliveryDir: fx.deliveryDir,
      environment: TEST_ENVIRONMENT,
    });
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('verification_evidence');
    }
  }, 30_000);

  it('rejects sanitizer evidence that only executed one frozen case', async () => {
    const fx = await setupFixture({});
    const partial: VerificationEvidence = {
      ...fx.baseEvidence,
      sanitizer: { ...fx.baseEvidence.sanitizer!, executedCaseIds: ['c0'] },
    };
    const fx2 = await setupFixture({ evidence: partial });
    const result = await fx2.stage3Runner.verifyCandidate({
      candidateRef: fx2.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx2.frozenDir,
      stage3Dir: fx2.stage3Dir,
      deliveryDir: fx2.deliveryDir,
      environment: TEST_ENVIRONMENT,
    });
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('verification_evidence');
    }
  }, 30_000);

  it('accepts a consistent explicit ABI v1 project and rejects an unknown ABI version', async () => {
    const v1 = await setupFixture({ abiVersion: 1 });
    const okResult = await v1.stage3Runner.verifyCandidate({
      candidateRef: v1.snapshot.candidateRef,
      attempt: 1,
      frozenDir: v1.frozenDir,
      stage3Dir: v1.stage3Dir,
      deliveryDir: v1.deliveryDir,
      environment: TEST_ENVIRONMENT,
    });
    expect(okResult.passed).toBe(true);

    const unknown = await setupFixture({ abiVersion: 3 });
    const badResult = await unknown.stage3Runner.verifyCandidate({
      candidateRef: unknown.snapshot.candidateRef,
      attempt: 1,
      frozenDir: unknown.frozenDir,
      stage3Dir: unknown.stage3Dir,
      deliveryDir: unknown.deliveryDir,
      environment: TEST_ENVIRONMENT,
    });
    expect(badResult.passed).toBe(false);
    if (!badResult.passed) {
      expect(badResult.rejectionDiagnostic.failedGates).toContain('verification_evidence');
    }
  }, 60_000);

  it('does not write anti-patterns for pure tool failures (profiling / sanitizer summary)', async () => {
    const recorded: unknown[] = [];
    const ragPort: Stage3RagPort = {
      isEnabled: () => true,
      async queryStaticSpecs() {
        return [];
      },
      async queryAntiPatterns() {
        return [];
      },
      async recordAntiPattern(draft) {
        recorded.push(draft);
      },
    };

    const profilingTool = await setupFixture({
      profileOk: false,
      profilingEvidenceStatus: 'unavailable',
      ragPort,
    });
    const profilingResult = await profilingTool.stage3Runner.verifyCandidate({
      candidateRef: profilingTool.snapshot.candidateRef,
      attempt: 1,
      frozenDir: profilingTool.frozenDir,
      stage3Dir: profilingTool.stage3Dir,
      deliveryDir: profilingTool.deliveryDir,
      environment: TEST_ENVIRONMENT,
    });
    expect(profilingResult.passed).toBe(false);

    const sanitizerTool = await setupFixture({
      sanitizerEvidenceStatus: 'unavailable',
      sanitizerCompletedSummary: undefined,
      ragPort,
    });
    const sanitizerResult = await sanitizerTool.stage3Runner.verifyCandidate({
      candidateRef: sanitizerTool.snapshot.candidateRef,
      attempt: 1,
      frozenDir: sanitizerTool.frozenDir,
      stage3Dir: sanitizerTool.stage3Dir,
      deliveryDir: sanitizerTool.deliveryDir,
      environment: TEST_ENVIRONMENT,
    });
    expect(sanitizerResult.passed).toBe(false);
    expect(recorded).toHaveLength(0);
  }, 60_000);

  it('still writes anti-patterns for real numeric and memory failures', async () => {
    const recorded: unknown[] = [];
    const ragPort: Stage3RagPort = {
      isEnabled: () => true,
      async queryStaticSpecs() {
        return [];
      },
      async queryAntiPatterns() {
        return [];
      },
      async recordAntiPattern(draft) {
        recorded.push(draft);
      },
    };

    const numeric = await setupFixture({ accuracyFails: true, ragPort });
    const numericResult = await numeric.stage3Runner.verifyCandidate({
      candidateRef: numeric.snapshot.candidateRef,
      attempt: 1,
      frozenDir: numeric.frozenDir,
      stage3Dir: numeric.stage3Dir,
      deliveryDir: numeric.deliveryDir,
      environment: TEST_ENVIRONMENT,
    });
    expect(numericResult.passed).toBe(false);

    const memory = await setupFixture({ sanitizerFails: true, ragPort });
    const memoryResult = await memory.stage3Runner.verifyCandidate({
      candidateRef: memory.snapshot.candidateRef,
      attempt: 1,
      frozenDir: memory.frozenDir,
      stage3Dir: memory.stage3Dir,
      deliveryDir: memory.deliveryDir,
      environment: TEST_ENVIRONMENT,
    });
    expect(memoryResult.passed).toBe(false);
    // The runner returns pending drafts; persistence now belongs to the workflow layer.
    expect(recorded).toHaveLength(0);
    expect(numericResult.passed === false && numericResult.antiPatternDraft !== undefined).toBe(true);
    expect(memoryResult.passed === false && memoryResult.antiPatternDraft !== undefined).toBe(true);
    expect(numericResult.passed === false ? numericResult.antiPatternDraft?.rootCause : '').toBeTruthy();
    expect(memoryResult.passed === false ? memoryResult.antiPatternDraft?.rootCause : '').toBeTruthy();
  }, 60_000);
});

describe('no perf_target verdict without a valid measurement (recheck #8)', () => {
  it('reports the profiling gate only, not perf_target, for an explicit-target task', async () => {
    const fx = await setupFixture({
      deliveryMode: { kind: 'explicit_target', targetSpeedup: 3 },
      profileOk: false,
      profilingEvidenceStatus: 'unavailable',
    });
    const result = await fx.stage3Runner.verifyCandidate({
      candidateRef: fx.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx.frozenDir,
      stage3Dir: fx.stage3Dir,
      deliveryDir: fx.deliveryDir,
      environment: TEST_ENVIRONMENT,
    });
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('profiling');
      expect(result.rejectionDiagnostic.failedGates).not.toContain('perf_target');
    }
  }, 30_000);
});

describe('real-cann strong evidence gates (recheck #4)', () => {
  it('rejects when the real evidence omits SHA-256/source identity', async () => {
    const fx = await setupFixture({ kind: 'real-cann' });
    const weak: VerificationEvidence = {
      ...fx.baseEvidence,
      accuracy: {
        ...fx.baseEvidence.accuracy!,
        artifactSha256: undefined,
        sourceSha256: undefined,
        manifestSha256: undefined,
      },
    };
    const fx2 = await setupFixture({ kind: 'real-cann', evidence: weak });
    const result = await fx2.stage3Runner.verifyCandidate({
      candidateRef: fx2.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx2.frozenDir,
      stage3Dir: fx2.stage3Dir,
      deliveryDir: fx2.deliveryDir,
      expectedManifestSha256: fx2.freezeRes.manifestSha256,
      environment: TEST_ENVIRONMENT,
    });
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('verification_evidence');
    }
  }, 30_000);

  it('rejects real evidence with no re-checkable binary', async () => {
    const fx = await setupFixture({ kind: 'real-cann', omitArtifact: true });
    const result = await fx.stage3Runner.verifyCandidate({
      candidateRef: fx.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx.frozenDir,
      stage3Dir: fx.stage3Dir,
      deliveryDir: fx.deliveryDir,
      expectedManifestSha256: fx.freezeRes.manifestSha256,
      environment: TEST_ENVIRONMENT,
    });
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('verification_evidence');
    }
  }, 30_000);

  it('rejects per-case rows that contradict the overall verdict', async () => {
    const fx = await setupFixture({ kind: 'real-cann', contradiction: true });
    const result = await fx.stage3Runner.verifyCandidate({
      candidateRef: fx.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx.frozenDir,
      stage3Dir: fx.stage3Dir,
      deliveryDir: fx.deliveryDir,
      expectedManifestSha256: fx.freezeRes.manifestSha256,
      environment: TEST_ENVIRONMENT,
    });
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('verification_evidence');
    }
  }, 30_000);

  it('rejects when msprof measured only a subset of cases', async () => {
    const fx = await setupFixture({
      kind: 'real-cann',
      profilingMeasuredCaseIds: ['c0'],
    });
    const result = await fx.stage3Runner.verifyCandidate({
      candidateRef: fx.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx.frozenDir,
      stage3Dir: fx.stage3Dir,
      deliveryDir: fx.deliveryDir,
      expectedManifestSha256: fx.freezeRes.manifestSha256,
      environment: TEST_ENVIRONMENT,
    });
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('profiling');
    }
  }, 30_000);

  it('rejects a zero-byte sanitizer binary even with a matching empty-file SHA', async () => {
    const fx = await setupFixture({ kind: 'real-cann', zeroByteSanitizerArtifact: true });
    const result = await fx.stage3Runner.verifyCandidate({
      candidateRef: fx.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx.frozenDir,
      stage3Dir: fx.stage3Dir,
      deliveryDir: fx.deliveryDir,
      expectedManifestSha256: fx.freezeRes.manifestSha256,
      environment: TEST_ENVIRONMENT,
    });
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('verification_evidence');
    }
  }, 30_000);

  it('rejects missing or CPU device identity in any verification stage', async () => {
    const fx = await setupFixture({ kind: 'real-cann' });
    fx.baseEvidence.sanitizer = { ...fx.baseEvidence.sanitizer!, device: undefined };
    fx.baseEvidence.profiling = { ...fx.baseEvidence.profiling!, device: 'cpu' };
    const result = await fx.stage3Runner.verifyCandidate({
      candidateRef: fx.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx.frozenDir,
      stage3Dir: fx.stage3Dir,
      deliveryDir: fx.deliveryDir,
      expectedManifestSha256: fx.freezeRes.manifestSha256,
      environment: TEST_ENVIRONMENT,
    });
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('verification_evidence');
    }
  }, 30_000);

  it('rejects inconsistent source fingerprints across verification stages', async () => {
    const fx = await setupFixture({ kind: 'real-cann' });
    fx.baseEvidence.profiling = { ...fx.baseEvidence.profiling!, sourceSha256: '0'.repeat(64) };
    const result = await fx.stage3Runner.verifyCandidate({
      candidateRef: fx.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx.frozenDir,
      stage3Dir: fx.stage3Dir,
      deliveryDir: fx.deliveryDir,
      expectedManifestSha256: fx.freezeRes.manifestSha256,
      environment: TEST_ENVIRONMENT,
    });
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('verification_evidence');
    }
  }, 30_000);

  it('strips an upstream perf_target verdict when the profile evidence is invalid', async () => {
    const fx = await setupFixture({
      kind: 'real-cann',
      profileOk: false,
      upstreamFailedGates: ['perf_target'],
    });
    const result = await fx.stage3Runner.verifyCandidate({
      candidateRef: fx.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx.frozenDir,
      stage3Dir: fx.stage3Dir,
      deliveryDir: fx.deliveryDir,
      expectedManifestSha256: fx.freezeRes.manifestSha256,
      environment: TEST_ENVIRONMENT,
    });
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('profiling');
      expect(result.rejectionDiagnostic.failedGates).not.toContain('perf_target');
    }
  }, 30_000);
});

describe('tool-failure attribution across build/verify/profile (recheck #9)', () => {
  function recordingRag(): { port: Stage3RagPort; recorded: unknown[] } {
    const recorded: unknown[] = [];
    return {
      recorded,
      port: {
        isEnabled: () => true,
        async queryStaticSpecs() {
          return [];
        },
        async queryAntiPatterns() {
          return [];
        },
        async recordAntiPattern(draft) {
          recorded.push(draft);
        },
      },
    };
  }

  async function run(fx: Awaited<ReturnType<typeof setupFixture>>, deliveryMode?: DeliveryMode) {
    return fx.stage3Runner.verifyCandidate({
      candidateRef: fx.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx.frozenDir,
      stage3Dir: fx.stage3Dir,
      deliveryDir: fx.deliveryDir,
      expectedManifestSha256: fx.freezeRes.manifestSha256,
      environment: TEST_ENVIRONMENT,
      ...(deliveryMode !== undefined ? {} : {}),
    });
  }

  it('does not write anti-patterns for cmake/tool build failures or missing verify evidence', async () => {
    const ragTool = recordingRag();
    const toolBuild = await setupFixture({ buildFailureSource: 'tool', ragPort: ragTool.port });
    const toolResult = await run(toolBuild);
    expect(toolResult.passed).toBe(false);

    const ragMissing = recordingRag();
    const missing = await setupFixture({ omitEvidence: true, kind: 'real-cann', ragPort: ragMissing.port });
    const missingResult = await run(missing);
    expect(missingResult.passed).toBe(false);

    expect(ragTool.recorded).toHaveLength(0);
    expect(ragMissing.recorded).toHaveLength(0);
  }, 60_000);

  it('writes anti-patterns for a real candidate compile failure', async () => {
    const rag = recordingRag();
    const fx = await setupFixture({ buildFailureSource: 'candidate', ragPort: rag.port });
    const result = await run(fx);
    expect(result.passed).toBe(false);
    expect(rag.recorded).toHaveLength(0);
    expect(result.passed === false && result.antiPatternDraft !== undefined).toBe(true);
  }, 30_000);

  it('rejects invalid profile evidence without writing anti-patterns or a perf_target verdict', async () => {
    const rag = recordingRag();
    const fx = await setupFixture({
      kind: 'real-cann',
      profilingExitCode: 7,
      deliveryMode: { kind: 'explicit_target', targetSpeedup: 3 },
      ragPort: rag.port,
    });
    const result = await run(fx);
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('profiling');
      expect(result.rejectionDiagnostic.failedGates).not.toContain('perf_target');
    }
    expect(rag.recorded).toHaveLength(0);
  }, 30_000);
});

describe('real Stage 3 binary/device/evidence completeness (recheck #3)', () => {
  async function verifyWith(fx: Awaited<ReturnType<typeof setupFixture>>) {
    return fx.stage3Runner.verifyCandidate({
      candidateRef: fx.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx.frozenDir,
      stage3Dir: fx.stage3Dir,
      deliveryDir: fx.deliveryDir,
      expectedManifestSha256: fx.freezeRes.manifestSha256,
      environment: TEST_ENVIRONMENT,
    });
  }

  it('rejects when the sanitizer binary itself is missing', async () => {
    const fx = await setupFixture({ kind: 'real-cann', omitSanitizerArtifact: true });
    const result = await verifyWith(fx);
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('verification_evidence');
    }
  }, 30_000);

  it('rejects CPU device evidence in real mode', async () => {
    const fx = await setupFixture({ kind: 'real-cann' });
    const cpu = {
      ...fx.baseEvidence,
      accuracy: { ...fx.baseEvidence.accuracy!, device: 'CPU' },
    };
    const fx2 = await setupFixture({ kind: 'real-cann', evidence: cpu });
    const result = await verifyWith(fx2);
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('verification_evidence');
    }
  }, 30_000);

  it('rejects evidence missing a per-stage manifest or artifact fingerprint', async () => {
    const fx = await setupFixture({ kind: 'real-cann' });
    const partial = {
      ...fx.baseEvidence,
      sanitizer: { ...fx.baseEvidence.sanitizer!, manifestSha256: undefined },
      profiling: { ...fx.baseEvidence.profiling!, artifactSha256: undefined },
    } as VerificationEvidence;
    const fx2 = await setupFixture({ kind: 'real-cann', evidence: partial });
    const result = await verifyWith(fx2);
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('verification_evidence');
    }
  }, 30_000);

  it('delivers a fully evidenced real candidate', async () => {
    const fx = await setupFixture({ kind: 'real-cann' });
    const result = await verifyWith(fx);
    expect(result.passed).toBe(true);
  }, 30_000);
});

describe('python-callable plan-aware evidence gates', () => {
  async function setupPython(options: EvidenceFixtureOptions = {}) {
    const fx = await setupFixture({
      pythonPlan: true,
      kind: 'real-cann',
      omitArtifact: true,
      ...options,
    });
    return fx;
  }

  async function verifyPython(fx: Awaited<ReturnType<typeof setupPython>>) {
    return fx.stage3Runner.verifyCandidate({
      candidateRef: fx.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx.frozenDir,
      stage3Dir: fx.stage3Dir,
      deliveryDir: fx.deliveryDir,
      expectedManifestSha256: fx.freezeRes.manifestSha256,
      environment: TEST_ENVIRONMENT,
    });
  }

  it('delivers on source-set identity with a plan-waived sanitizer and no .so artifact', async () => {
    const fx = await setupPython();
    const result = await verifyPython(fx);
    expect(result.passed).toBe(true);
  }, 30_000);

  it('rejects evidence bound to a different backend than the frozen plan', async () => {
    const fx = await setupPython();
    fx.baseEvidence.accuracy = { ...fx.baseEvidence.accuracy!, backendId: 'ascendc' };
    const result = await verifyPython(fx);
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('verification_evidence');
    }
  }, 30_000);

  it('rejects python stages that omit the runtime fingerprint or artifact kind', async () => {
    const fx = await setupPython();
    fx.baseEvidence.profiling = {
      ...fx.baseEvidence.profiling!,
      runtimeFingerprint: undefined,
      artifactKind: undefined,
    };
    const result = await verifyPython(fx);
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('verification_evidence');
    }
  }, 30_000);

  it('rejects python evidence that mixes runtime fingerprints across stages', async () => {
    const fx = await setupPython();
    fx.baseEvidence.sanitizer = {
      ...fx.baseEvidence.sanitizer!,
      runtimeFingerprint: 'tilelang:other',
    };
    const result = await verifyPython(fx);
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('verification_evidence');
    }
  }, 30_000);

  it('rejects .so/ABI-bound evidence under a python-callable plan', async () => {
    const fx = await setupPython();
    fx.baseEvidence.accuracy = {
      ...fx.baseEvidence.accuracy!,
      abiVersion: 2,
      artifactSha256: fx.artifactSha,
    };
    const result = await verifyPython(fx);
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('verification_evidence');
    }
  }, 30_000);

  it('rejects not_applicable sanitizer evidence when the plan requires a sanitizer run', async () => {
    const fx = await setupPython({ pythonSanitizerRequired: true });
    const result = await verifyPython(fx);
    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('verification_evidence');
    }
  }, 30_000);
});
