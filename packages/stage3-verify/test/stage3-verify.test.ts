import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  BudgetTracker,
  MeteredToolchainService,
  MockAscendToolchainRunner,
  NpuDeviceLeaseManager,
} from '@multiops/ascend-toolchain';
import {
  DEFAULT_ACCURACY_POLICY_BY_DTYPE,
  RejectionDiagnosticSchema,
  type AgentRole,
  type AntiPatternDraft,
  type DeliveryMode,
  type EnvironmentFingerprint,
  type FrozenSpecContract,
  type HarnessCapabilities,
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
  FrozenIntegrityError,
  makeWritableRecursive,
  Stage2GitWorkspace,
} from '@multiops/workspace-manager';
import { afterEach, describe, expect, it } from 'vitest';
import {
  Stage3VerificationRunner,
  VerificationReportSchema,
  type SemanticAuditVerdict,
  type Stage3RagPort,
} from '../src/index.js';

interface ScriptedAgentResponse {
  structuredOutput?: unknown;
  outputText?: string;
  status?: AgentExecutionResult['status'];
  errorMessage?: string;
}

class ScriptedReadOnlyAuditHarness implements AgentHarnessInstance {
  readonly instanceId = 'mock-agent3-auditor';
  readonly presetId = 'direct-llm-api';
  readonly protocolDriver = 'direct-llm-api' as const;
  readonly recordedEnvelopes: AgentTaskEnvelope[] = [];
  private readonly responder: (envelope: AgentTaskEnvelope) => ScriptedAgentResponse;

  constructor(responder: (envelope: AgentTaskEnvelope) => ScriptedAgentResponse) {
    this.responder = responder;
  }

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
    this.recordedEnvelopes.push(envelope);
    const scripted = this.responder(envelope);
    const result: AgentExecutionResult<TOutput> = {
      status: scripted.status ?? 'completed',
      outputText: scripted.outputText ?? '',
      ...(scripted.structuredOutput !== undefined
        ? { structuredOutput: scripted.structuredOutput as TOutput }
        : {}),
      ...(scripted.errorMessage !== undefined ? { errorMessage: scripted.errorMessage } : {}),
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

function createHarnessRegistry(auditHarness: AgentHarnessInstance): AgentHarnessRegistry {
  return {
    resolveForRole(role: AgentRole | (string & {})): AgentHarnessInstance {
      if (role !== 'stage3_verify') {
        throw new Error(`Unexpected role requested in Stage 3 test: ${role}`);
      }
      return auditHarness;
    },
    get(instanceId: string) {
      return instanceId === auditHarness.instanceId ? auditHarness : undefined;
    },
    require(instanceId: string) {
      if (instanceId !== auditHarness.instanceId) {
        throw new Error(`Unknown harness instance: ${instanceId}`);
      }
      return auditHarness;
    },
    list() {
      return [auditHarness];
    },
  };
}

function buildFrozenContract(
  taskId: string,
  deliveryMode: DeliveryMode = { kind: 'budget_optimal' },
): FrozenSpecContract {
  return {
    schemaVersion: '1.0',
    taskId,
    operatorName: 'VectorAdd',
    operatorCategory: 'elementwise',
    mathSpec: 'z[i] = x[i] + y[i] for i in [0, N), preserving FP16 precision and non-divisible tail blocks.',
    inputs: [
      {
        name: 'x',
        dtype: 'FP16',
        format: 'ND',
        shapeRange: { minDims: [1], maxDims: [1048576] },
        targetShapes: [[1024], [4099]],
      },
      {
        name: 'y',
        dtype: 'FP16',
        format: 'ND',
        shapeRange: { minDims: [1], maxDims: [1048576] },
        targetShapes: [[1024], [4099]],
      },
    ],
    outputs: [
      {
        name: 'z',
        dtype: 'FP16',
        format: 'ND',
        shapeRange: { minDims: [1], maxDims: [1048576] },
        targetShapes: [[1024], [4099]],
      },
    ],
    attributes: {},
    theoreticalCost: {
      ops: 1_048_576,
      minBytes: 6_291_456,
      dominantUnit: 'vector',
    },
    accuracyPolicy: DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP16,
    deliveryMode,
    frozenFiles: {
      goldenScriptRelPath: 'golden_reference.py',
      testCasesRelPath: 'test_cases.json',
      manifestSha256: 'placeholder-replaced-by-disk-manifest',
    },
  };
}

const TEST_ENVIRONMENT: EnvironmentFingerprint = {
  osPlatform: process.platform,
  arch: process.arch,
  nodeVersion: process.version,
  cannVersion: 'mock-cann-8.5.0',
  torchVersion: '2.1.0',
  torchNpuVersion: '2.1.0.post1',
  npuDeviceName: 'Mock-Ascend-910B',
  pPeakOpsPerSec: 3.2e14,
  bPeakBytesPerSec: 1.6e12,
  isMockToolchain: true,
};

async function collectAllPaths(rootDir: string): Promise<string[]> {
  const paths: string[] = [];
  const walk = async (currentDir: string): Promise<void> => {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const abs = path.join(currentDir, entry.name);
      const rel = path.relative(rootDir, abs).replaceAll('\\', '/');
      paths.push(rel);
      if (entry.isDirectory()) {
        await walk(abs);
      }
    }
  };
  await walk(rootDir);
  return paths;
}

describe('Stage3VerificationRunner', () => {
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

  async function setupFixture(options?: {
    taskId?: string;
    deliveryMode?: DeliveryMode;
    mutateKernel?: (kernelPath: string, content: string) => string;
    auditResponder?: (envelope: AgentTaskEnvelope) => ScriptedAgentResponse;
    ragPort?: Stage3RagPort;
    enableRag?: boolean;
  }) {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-stage3-test-'));
    tempDirs.push(tmpRoot);

    const taskId = options?.taskId ?? 'task-vecadd-001';
    const frozenDir = path.join(tmpRoot, 'frozen');
    frozenDirs.push(frozenDir);
    const stage2Dir = path.join(tmpRoot, 'stage2');
    const stage3Dir = path.join(tmpRoot, 'stage3');
    const deliveryDir = path.join(tmpRoot, 'delivery');

    const contract = buildFrozenContract(taskId, options?.deliveryMode);
    const freezeRes = await freezeSpecDirectory(frozenDir, {
      specContract: contract,
      goldenScriptContent: '# double golden python script\nprint("golden")\n',
      testCasesContent: {
        cases: [
          { caseId: 'normal_domain', shape: [1024] },
          { caseId: 'non_divisible_tail', shape: [4099] },
        ],
      },
    });

    const gitWorkspace = new Stage2GitWorkspace(
      path.join(stage2Dir, 'repo.git'),
      path.join(stage2Dir, 'branches'),
    );
    await gitWorkspace.initRepo();
    const branch = await gitWorkspace.createBranch('arch-0');

    const runner = new MockAscendToolchainRunner();
    const leaseManager = new NpuDeviceLeaseManager({ deviceIds: [0] });
    const budget = new BudgetTracker({
      maxEvals: 20,
      maxWallClockMs: 60_000,
      maxBranchesK: 4,
    });
    budgets.push(budget);

    const meteredToolchain = new MeteredToolchainService({
      port: runner,
      leaseManager,
      budget,
    });

    const initRes = await meteredToolchain.initOperatorProject({
      workDir: branch.worktreePath,
      contract: freezeRes.specContract,
    });

    const kernelAbsPath = path.join(branch.worktreePath, initRes.kernelSourceRelPath);
    const originalKernel = await fs.readFile(kernelAbsPath, 'utf8');
    const nextKernel = options?.mutateKernel
      ? options.mutateKernel(kernelAbsPath, originalKernel)
      : `// OPT: DOUBLE_BUFFER\n// OPT: TILING_ALIGN\n${originalKernel}`;
    await fs.writeFile(kernelAbsPath, nextKernel, 'utf8');

    // Simulate a dirty Stage 2 build cache inside the branch worktree to verify clean checkout excludes it
    await fs.mkdir(path.join(branch.worktreePath, 'build'), { recursive: true });
    await fs.writeFile(path.join(branch.worktreePath, 'build', 'stale.o'), 'stale', 'utf8');

    const snapshot = await gitWorkspace.commitCandidate('arch-0', {
      candidateId: 'cand-1',
      summary: 'Candidate VectorAdd implementation',
    });

    const defaultAuditPass: SemanticAuditVerdict = {
      verdict: 'pass',
      violations: [],
      summary: 'Custom Ascend C kernel implements VectorAdd faithfully without bypass or hardcoding.',
      checkedFiles: [initRes.kernelSourceRelPath, initRes.tilingHeaderRelPath],
    };

    const auditHarness = new ScriptedReadOnlyAuditHarness(
      options?.auditResponder ??
        (() => ({
          structuredOutput: defaultAuditPass,
          outputText: JSON.stringify(defaultAuditPass),
        })),
    );

    const stage3Runner = new Stage3VerificationRunner({
      gitWorkspace,
      meteredToolchain,
      harnesses: createHarnessRegistry(auditHarness),
      ...(options?.ragPort !== undefined ? { ragPort: options.ragPort } : {}),
      ...(options?.enableRag !== undefined ? { enableRag: options.enableRag } : {}),
    });

    return {
      tmpRoot,
      frozenDir,
      stage3Dir,
      deliveryDir,
      freezeRes,
      snapshot,
      meteredToolchain,
      budget,
      auditHarness,
      stage3Runner,
      kernelRelPath: initRes.kernelSourceRelPath,
    };
  }

  it('rejects a completed audit that returns after the merged deadline signal aborts', async () => {
    const controller = new AbortController();
    const fx = await setupFixture({
      auditResponder: () => {
        controller.abort('wall-clock deadline during audit');
        return {
          structuredOutput: {
            verdict: 'pass',
            violations: [],
            summary: 'late pass',
            checkedFiles: ['op_kernel/vector_add.cpp'],
          },
        };
      },
    });
    await expect(
      fx.stage3Runner.verifyCandidate({
        candidateRef: fx.snapshot.candidateRef,
        attempt: 1,
        frozenDir: fx.frozenDir,
        stage3Dir: fx.stage3Dir,
        deliveryDir: fx.deliveryDir,
        expectedManifestSha256: fx.freezeRes.manifestSha256,
        environment: TEST_ENVIRONMENT,
        signal: controller.signal,
      }),
    ).rejects.toThrow();
  });

  it('applies the audit skill overlay immediately before Agent3 dispatch', async () => {
    const fx = await setupFixture();
    const result = await fx.stage3Runner.verifyCandidate({
      candidateRef: fx.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx.frozenDir,
      stage3Dir: fx.stage3Dir,
      deliveryDir: fx.deliveryDir,
      expectedManifestSha256: fx.freezeRes.manifestSha256,
      environment: TEST_ENVIRONMENT,
      prepareAuditEnvelope: async (envelope) => ({
        ...envelope,
        perTurnPrompt: `${envelope.perTurnPrompt}\n\nSTAGE3_SKILL_MARKER`,
      }),
    });

    expect(result.passed).toBe(true);
    expect(fx.auditHarness.recordedEnvelopes).toHaveLength(1);
    const envelope = fx.auditHarness.recordedEnvelopes[0]!;
    expect(envelope.perTurnPrompt).toContain('STAGE3_SKILL_MARKER');
    expect(envelope.permissionMode).toBe('read_only');

    if (result.passed) {
      const deliveryPaths = await collectAllPaths(result.deliveryDir);
      expect(deliveryPaths.some((p) => p.includes('.multiops-stage-skills'))).toBe(false);
    }
  });

  it('passes all gates and produces a reproducible delivery bundle without .git', async () => {
    const fx = await setupFixture();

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
    if (!result.passed) {
      throw new Error('Expected verification to pass');
    }

    expect(result.cleanSourceDir).not.toBe(result.cleanBuildDir);
    // Success is packaged into an attempt-local staging directory; only the workflow
    // publishes it to the final delivery directory after its deadline checks.
    expect(result.deliveryDir).toContain('delivery-staging-1');
    expect(result.deliveryDir).not.toBe(fx.deliveryDir);
    await expect(fs.access(path.join(fx.deliveryDir, 'verification_report.json'))).rejects.toThrow();
    expect(result.metrics.accuracyPassed).toBe(true);
    expect(result.metrics.sanitizerZeroError).toBe(true);
    expect(result.metrics.speedupVsBase).toBeGreaterThan(1);

    // Verify Agent3 was invoked strictly in read-only mode
    expect(fx.auditHarness.recordedEnvelopes).toHaveLength(1);
    const envelope = fx.auditHarness.recordedEnvelopes[0]!;
    expect(envelope.role).toBe('stage3_verify');
    expect(envelope.permissionMode).toBe('read_only');
    expect(envelope.mcpEndpoints).toEqual([]);
    expect(envelope.workingDirectory).toBe(result.cleanSourceDir);
    expect(envelope.readOnlyPaths).toContain(result.cleanSourceDir);
    expect(envelope.readOnlyPaths).toContain(fx.frozenDir);
    expect(envelope.staticBriefMarkdown).toContain('READ-ONLY');
    expect(envelope.perTurnPrompt).toContain(fx.freezeRes.specContract.mathSpec);
    expect(envelope.perTurnPrompt).toContain(fx.kernelRelPath);

    // Verify clean source checkout and delivery bundle contain zero .git metadata
    const cleanSourcePaths = await collectAllPaths(result.cleanSourceDir);
    expect(cleanSourcePaths.some((p) => p === '.git' || p.startsWith('.git/'))).toBe(false);

    const deliveryPaths = await collectAllPaths(result.deliveryDir);
    expect(deliveryPaths.some((p) => p === '.git' || p.includes('/.git') || p.startsWith('.git/'))).toBe(
      false,
    );
    expect(deliveryPaths).toContain(`source/${fx.kernelRelPath}`);
    expect(deliveryPaths).toContain('frozen/spec_contract.json');
    expect(deliveryPaths).toContain('frozen/golden_reference.py');
    expect(deliveryPaths).toContain('frozen/test_cases.json');
    expect(deliveryPaths).toContain('frozen/manifest.sha256');
    expect(deliveryPaths).toContain('verification_report.json');

    const reportRaw = await fs.readFile(result.reportPath, 'utf8');
    const parsedReport = VerificationReportSchema.parse(JSON.parse(reportRaw));
    expect(parsedReport.accuracy.passed).toBe(true);
    expect(parsedReport.sanitizer.zeroError).toBe(true);
    expect(parsedReport.streamTiming.samplesUs.length).toBeGreaterThan(0);
    expect(parsedReport.roofline.etaHw).toBeGreaterThan(0);
    expect(parsedReport.semanticAudit.verdict).toBe('pass');
    expect(parsedReport.environment).toEqual(TEST_ENVIRONMENT);
  });

  it('immediately intercepts and rejects when frozen/ files are tampered with', async () => {
    const fx = await setupFixture();

    // Tamper with a single byte inside frozen/test_cases.json
    await makeWritableRecursive(fx.frozenDir);
    const testCasesPath = path.join(fx.frozenDir, 'test_cases.json');
    const originalBytes = await fs.readFile(testCasesPath, 'utf8');
    await fs.writeFile(testCasesPath, `${originalBytes} `, 'utf8');

    await expect(
      fx.stage3Runner.verifyCandidate({
        candidateRef: fx.snapshot.candidateRef,
        attempt: 1,
        frozenDir: fx.frozenDir,
        stage3Dir: fx.stage3Dir,
        deliveryDir: fx.deliveryDir,
      }),
    ).rejects.toThrow(FrozenIntegrityError);

    expect(fx.budget.getSnapshot().usedEvals).toBe(0);
    expect(fx.auditHarness.recordedEnvelopes).toHaveLength(0);
  });

  it('returns valid RejectionDiagnostic with double_golden when candidate fails accuracy', async () => {
    const fx = await setupFixture({
      mutateKernel: (_path, content) => `// MOCK_ACCURACY_FAIL: nan\n${content}`,
    });

    const result = await fx.stage3Runner.verifyCandidate({
      candidateRef: fx.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx.frozenDir,
      stage3Dir: fx.stage3Dir,
      deliveryDir: fx.deliveryDir,
    });

    expect(result.passed).toBe(false);
    if (result.passed) {
      throw new Error('Expected verification to reject');
    }

    expect(result.rejectionDiagnostic.failedGates).toContain('double_golden');
    expect(result.rejectionDiagnostic.deterministicFindings.failedTestCaseIds?.length).toBeGreaterThan(
      0,
    );
    expect(fx.auditHarness.recordedEnvelopes).toHaveLength(0);

    const diskRejection = RejectionDiagnosticSchema.parse(
      JSON.parse(await fs.readFile(result.rejectionPath, 'utf8')),
    );
    expect(diskRejection).toEqual(result.rejectionDiagnostic);
    expect(result.rejectionPath).toBe(path.join(fx.stage3Dir, 'rejection-1.json'));
  });

  it('returns valid RejectionDiagnostic with ms_sanitizer when candidate fails sanitizer', async () => {
    const fx = await setupFixture({
      mutateKernel: (_path, content) => `// MOCK_SANITIZER_FAIL: out_of_bounds\n${content}`,
    });

    const result = await fx.stage3Runner.verifyCandidate({
      candidateRef: fx.snapshot.candidateRef,
      attempt: 2,
      frozenDir: fx.frozenDir,
      stage3Dir: fx.stage3Dir,
      deliveryDir: fx.deliveryDir,
    });

    expect(result.passed).toBe(false);
    if (result.passed) {
      throw new Error('Expected verification to reject');
    }

    expect(result.rejectionDiagnostic.failedGates).toContain('ms_sanitizer');
    expect(result.rejectionDiagnostic.deterministicFindings.sanitizerIssues?.length).toBeGreaterThan(
      0,
    );
    expect(fx.auditHarness.recordedEnvelopes).toHaveLength(0);

    const diskRejection = RejectionDiagnosticSchema.parse(
      JSON.parse(await fs.readFile(result.rejectionPath, 'utf8')),
    );
    expect(diskRejection.attempt).toBe(2);
    expect(diskRejection.failedGates).toContain('ms_sanitizer');
  });

  it('rejects via semantic_audit when read-only Agent3 detects high_level_api_bypass', async () => {
    const fx = await setupFixture({
      mutateKernel: (_path, content) =>
        `${content}\n// Sneaky high-level API call: aclnnAdd(x, y, z);\n`,
      auditResponder: () => ({
        // Test fenced JSON parsing fallback when harness only supplies outputText
        outputText: [
          '```json',
          JSON.stringify(
            {
              verdict: 'reject',
              violations: [
                {
                  rule: 'high_level_api_bypass',
                  file: 'op_kernel/vector_add.cpp',
                  lineRange: [70, 75],
                  explanation: 'Kernel source delegates to high-level aclnnAdd instead of custom Ascend C compute.',
                },
              ],
              summary: 'Detected prohibited high-level operator bypass.',
              checkedFiles: ['op_kernel/vector_add.cpp'],
            },
            null,
            2,
          ),
          '```',
        ].join('\n'),
      }),
    });

    const result = await fx.stage3Runner.verifyCandidate({
      candidateRef: fx.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx.frozenDir,
      stage3Dir: fx.stage3Dir,
      deliveryDir: fx.deliveryDir,
    });

    expect(result.passed).toBe(false);
    if (result.passed) {
      throw new Error('Expected semantic audit rejection');
    }

    expect(fx.auditHarness.recordedEnvelopes).toHaveLength(1);
    expect(fx.auditHarness.recordedEnvelopes[0]!.permissionMode).toBe('read_only');
    expect(result.rejectionDiagnostic.failedGates).toEqual(['semantic_audit']);
    expect(result.rejectionDiagnostic.semanticAuditFindings?.verdict).toBe('reject');
    expect(result.rejectionDiagnostic.semanticAuditFindings?.violations[0]?.rule).toBe(
      'high_level_api_bypass',
    );
    await expect(fs.access(path.join(fx.deliveryDir, 'verification_report.json'))).rejects.toThrow();

    const diskRejection = RejectionDiagnosticSchema.parse(
      JSON.parse(await fs.readFile(result.rejectionPath, 'utf8')),
    );
    expect(diskRejection).toEqual(result.rejectionDiagnostic);
  });

  it('treats a timed-out semantic audit as a tool failure without writing anti-patterns', async () => {
    const recorded: AntiPatternDraft[] = [];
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
    const fx = await setupFixture({
      ragPort,
      auditResponder: () => ({
        status: 'failed',
        errorMessage: 'audit service timed out after 180s',
      }),
    });

    const result = await fx.stage3Runner.verifyCandidate({
      candidateRef: fx.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx.frozenDir,
      stage3Dir: fx.stage3Dir,
      deliveryDir: fx.deliveryDir,
    });

    expect(result.passed).toBe(false);
    if (!result.passed) {
      expect(result.rejectionDiagnostic.failedGates).toContain('verification_evidence');
      expect(result.rejectionDiagnostic.failedGates).not.toContain('semantic_audit');
      expect(result.rejectionDiagnostic.semanticAuditFindings).toBeUndefined();
    }
    expect(recorded).toHaveLength(0);
  });

  it('rejects with perf_target when explicit_target latency ceiling is not met', async () => {
    const fx = await setupFixture({
      deliveryMode: {
        kind: 'explicit_target',
        targetLatencyUs: 0.001,
      },
    });

    const result = await fx.stage3Runner.verifyCandidate({
      candidateRef: fx.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fx.frozenDir,
      stage3Dir: fx.stage3Dir,
      deliveryDir: fx.deliveryDir,
    });

    expect(result.passed).toBe(false);
    if (result.passed) {
      throw new Error('Expected perf_target rejection');
    }

    expect(result.rejectionDiagnostic.failedGates).toContain('perf_target');
    expect(result.rejectionDiagnostic.deterministicFindings.measuredLatencyUs).toBeGreaterThan(0.001);
    expect(fx.auditHarness.recordedEnvelopes).toHaveLength(0);

    const diskRejection = RejectionDiagnosticSchema.parse(
      JSON.parse(await fs.readFile(result.rejectionPath, 'utf8')),
    );
    expect(diskRejection.failedGates).toContain('perf_target');
  });

  it('injects RAG static specs & anti-patterns into Agent3 audit prompt and records structured anti-patterns on every rejection gate', async () => {
    const recordedAntiPatterns: AntiPatternDraft[] = [];
    const seenSpecQueries: string[] = [];
    const seenAntiQueries: string[] = [];

    const ragPort: Stage3RagPort = {
      isEnabled: () => true,
      async queryStaticSpecs(query) {
        seenSpecQueries.push(query.queryText);
        return [
          {
            id: 'cann-spec-pipe-sync-events',
            collection: 'cann_static_specs',
            title: '核内 PipeBarrier / SetFlag / WaitFlag 流水同步原语规范',
            content: '严禁遗漏 WaitFlag 或混用未配对硬事件。',
          },
        ];
      },
      async queryAntiPatterns(query) {
        seenAntiQueries.push(query.queryText);
        return [
          {
            id: 'ascend-ap-aclnn-torchnpu-cheat-bypass',
            collection: 'anti_patterns',
            title: '[反模式] 调用 aclnn* 或 torch_npu 高层算子作弊绕过核实现',
            content: '禁止在 op_kernel 或执行路径中直接转发 aclnn*/torch_npu。',
          },
        ];
      },
      async recordAntiPattern(draft) {
        recordedAntiPatterns.push(draft);
      },
    };

    // 1. semantic_audit rejection -> injects RAG into audit prompt AND writes audit_rejected anti-pattern
    const fxAudit = await setupFixture({
      ragPort,
      auditResponder: () => ({
        structuredOutput: {
          verdict: 'reject',
          violations: [
            {
              rule: 'high_level_api_bypass',
              file: 'op_kernel/vector_add.cpp',
              lineRange: [10, 12],
              explanation: 'Delegates to aclnnAdd.',
            },
          ],
          summary: 'High-level API bypass.',
          checkedFiles: ['op_kernel/vector_add.cpp'],
        },
      }),
    });

    const auditRes = await fxAudit.stage3Runner.verifyCandidate({
      candidateRef: fxAudit.snapshot.candidateRef,
      attempt: 1,
      frozenDir: fxAudit.frozenDir,
      stage3Dir: fxAudit.stage3Dir,
      deliveryDir: fxAudit.deliveryDir,
      environment: TEST_ENVIRONMENT,
    });
    expect(auditRes.passed).toBe(false);
    const returnedDrafts = [];
    if (!auditRes.passed && auditRes.antiPatternDraft) returnedDrafts.push(auditRes.antiPatternDraft);
    expect(seenSpecQueries).toHaveLength(1);
    expect(seenAntiQueries).toHaveLength(1);
    const auditPrompt = fxAudit.auditHarness.recordedEnvelopes[0]!.perTurnPrompt;
    expect(auditPrompt).toContain('Reference CANN Specifications & Known Anti-Patterns (RAG)');
    expect(auditPrompt).toContain('cann-spec-pipe-sync-events');
    expect(auditPrompt).toContain('ascend-ap-aclnn-torchnpu-cheat-bypass');

    // 2. ms_sanitizer rejection -> memory_violation
    const fxSanitizer = await setupFixture({
      ragPort,
      mutateKernel: (_p, content) => `// MOCK_SANITIZER_FAIL: out_of_bounds\n${content}`,
    });
    const fxSanitizerRes = await fxSanitizer.stage3Runner.verifyCandidate({
      candidateRef: fxSanitizer.snapshot.candidateRef,
      attempt: 2,
      frozenDir: fxSanitizer.frozenDir,
      stage3Dir: fxSanitizer.stage3Dir,
      deliveryDir: fxSanitizer.deliveryDir,
      environment: TEST_ENVIRONMENT,
    });
    if (!fxSanitizerRes.passed && fxSanitizerRes.antiPatternDraft) returnedDrafts.push(fxSanitizerRes.antiPatternDraft);

    // 3. double_golden rejection -> systematic_accuracy
    const fxGolden = await setupFixture({
      ragPort,
      mutateKernel: (_p, content) => `// MOCK_ACCURACY_FAIL: nan\n${content}`,
    });
    const fxGoldenRes = await fxGolden.stage3Runner.verifyCandidate({
      candidateRef: fxGolden.snapshot.candidateRef,
      attempt: 3,
      frozenDir: fxGolden.frozenDir,
      stage3Dir: fxGolden.stage3Dir,
      deliveryDir: fxGolden.deliveryDir,
      environment: TEST_ENVIRONMENT,
    });

    if (!fxGoldenRes.passed && fxGoldenRes.antiPatternDraft) returnedDrafts.push(fxGoldenRes.antiPatternDraft);

    // 4. clean_build rejection -> compile_error
    const fxBuild = await setupFixture({
      ragPort,
      mutateKernel: (_p, content) => `// MOCK_BUILD_ERROR: syntax error\n${content}`,
    });
    const fxBuildRes = await fxBuild.stage3Runner.verifyCandidate({
      candidateRef: fxBuild.snapshot.candidateRef,
      attempt: 4,
      frozenDir: fxBuild.frozenDir,
      stage3Dir: fxBuild.stage3Dir,
      deliveryDir: fxBuild.deliveryDir,
      environment: TEST_ENVIRONMENT,
    });


    // 5. perf_target rejection -> perf_regression
    const fxPerf = await setupFixture({
      ragPort,
      deliveryMode: { kind: 'explicit_target', targetLatencyUs: 0.001 },
    });
    const fxPerfRes = await fxPerf.stage3Runner.verifyCandidate({
      candidateRef: fxPerf.snapshot.candidateRef,
      attempt: 5,
      frozenDir: fxPerf.frozenDir,
      stage3Dir: fxPerf.stage3Dir,
      deliveryDir: fxPerf.deliveryDir,
      environment: TEST_ENVIRONMENT,
    });

    if (!fxBuildRes.passed && fxBuildRes.antiPatternDraft) returnedDrafts.push(fxBuildRes.antiPatternDraft);
    if (!fxPerfRes.passed && fxPerfRes.antiPatternDraft) returnedDrafts.push(fxPerfRes.antiPatternDraft);
    expect(recordedAntiPatterns).toHaveLength(0);
    expect(returnedDrafts.map((a) => a.failureClass)).toEqual([
      'audit_rejected',
      'memory_violation',
      'systematic_accuracy',
      'compile_error',
      'perf_regression',
    ]);
    for (const ap of returnedDrafts) {
      expect(ap.targetSoc).toBe(TEST_ENVIRONMENT.npuDeviceName);
      expect(ap.cannVersion).toBe(TEST_ENVIRONMENT.cannVersion);
      expect(ap.remediation).toBeTruthy();
      expect(ap.symptom).toBeTruthy();
      expect(ap.rootCause).toBeTruthy();
    }

    // 6. When enableRag is false, neither audit RAG recall nor rejection writeback runs
    await fxAudit.stage3Runner.verifyCandidate({
      candidateRef: fxAudit.snapshot.candidateRef,
      attempt: 6,
      frozenDir: fxAudit.frozenDir,
      stage3Dir: fxAudit.stage3Dir,
      deliveryDir: fxAudit.deliveryDir,
      environment: TEST_ENVIRONMENT,
      enableRag: false,
    });
    expect(recordedAntiPatterns).toHaveLength(0);
    expect(seenSpecQueries).toHaveLength(1);
    expect(fxAudit.auditHarness.recordedEnvelopes[1]!.perTurnPrompt).not.toContain(
      'Reference CANN Specifications & Known Anti-Patterns (RAG)',
    );
  });
});
