import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_ACCURACY_POLICY_BY_DTYPE,
  type AccuracyResult,
  type FrozenSpecContract,
} from '@multiops/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildA5DoubleGoldenScript,
  buildCaseManifest,
  buildPythonCallableVerifyScript,
  buildVerifyWorkerScript,
  MockAscendToolchainRunner,
  MULTIOPS_JSON_BEGIN_MARKER,
  MULTIOPS_JSON_END_MARKER,
  parseMsSanitizerReport,
  SshRemoteCannToolchainRunner,
  type SshCommandExecutor,
  type SshExecRequest,
} from '../src/index.js';

const tempDirs: string[] = [];
async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

const ELF_BYTES = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
const ELF_SHA = createHash('sha256').update(ELF_BYTES).digest('hex');
const MANIFEST_CONTENT = 'abc123\n';
const MANIFEST_SHA = createHash('sha256').update(MANIFEST_CONTENT).digest('hex');
const DEFAULT_PATTERNS = ['zero', 'dirty_nan', 'dirty_magic', 'dirty_nan', 'zero'];

function makeContract(overrides: Partial<FrozenSpecContract> = {}): FrozenSpecContract {
  return {
    schemaVersion: '1.0',
    taskId: 'task-final-acceptance',
    operatorName: 'RmsNorm',
    operatorCategory: 'normalization',
    mathSpec: 'y = x * rsqrt(mean(x^2) + eps) * weight',
    inputs: [
      { name: 'x', dtype: 'FP16', format: 'ND', targetShapes: [[16, 1024]] },
      { name: 'weight', dtype: 'FP16', format: 'ND', targetShapes: [[1024]] },
    ],
    outputs: [{ name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [[16, 1024]] }],
    attributes: { eps: 1e-6 },
    theoreticalCost: { ops: 100_000, minBytes: 65_536, dominantUnit: 'vector' },
    accuracyPolicy: DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP16,
    deliveryMode: { kind: 'budget_optimal' },
    frozenFiles: {
      goldenScriptRelPath: 'golden_reference.py',
      testCasesRelPath: 'test_cases.json',
      manifestSha256: 'abc123',
    },
    ...overrides,
  };
}

function testCases(): Record<string, unknown> {
  return {
    randomSeed: 7,
    cases: [
      { caseId: 'c0', category: 'normal', inputShapes: { x: [16, 1024], weight: [1024] } },
      { caseId: 'c1', category: 'tail', inputShapes: { x: [33, 4099], weight: [4099] } },
    ],
  };
}

function extractArtifactPath(command: string): string {
  const marker = command.lastIndexOf('--artifact-path');
  if (marker < 0) return '';
  const raw = command.slice(marker + '--artifact-path'.length);
  const match = /([A-Za-z]:[\\/][^'"\s]*?libmultiops_op\.so|\/[^'"\s]*?libmultiops_op\.so)/.exec(raw);
  return match?.[1] ?? '';
}

function decodeQuoteEscapes(command: string): string {
  let current = command;
  for (let i = 0; i < 10; i += 1) {
    const next = current.replace(/'\\''/g, "'");
    if (next === current) break;
    current = next;
  }
  return current;
}

function parseRemoteRunnerRequest(command: string): Record<string, unknown> | undefined {
  const decoded = decodeQuoteEscapes(command);
  const match = /__MULTIOPS_RUNNER_JSON__'\n([\s\S]*?)\n__MULTIOPS_RUNNER_JSON__/.exec(decoded);
  if (!match) return undefined;
  try {
    return JSON.parse(match[1]) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function remoteRunnerMarker(payload: Record<string, unknown>): string {
  return `${MULTIOPS_JSON_BEGIN_MARKER}\n${JSON.stringify(payload)}\n${MULTIOPS_JSON_END_MARKER}`;
}

function makeAccuracy(overrides: Partial<AccuracyResult> = {}): AccuracyResult {
  return {
    passed: true,
    cases: ['c0', 'c1'].map((caseId) => ({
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
    executedCaseIds: ['c0', 'c1'],
    abiVersion: 2,
    device: 'npu:0',
    soSha256: ELF_SHA,
    manifestSha256: MANIFEST_SHA,
    ...overrides,
  };
}

function makeDeterminism(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const baseHash = (caseId: string, idx: number): string =>
    createHash('sha256').update(`${caseId}:${idx}`).digest('hex');
  return {
    passed: true,
    runs: 5,
    resetPatterns: DEFAULT_PATTERNS,
    casesChecked: 2,
    mismatchedCaseIds: [],
    perCaseHashes: {
      c0: DEFAULT_PATTERNS.map((_, idx) => baseHash('c0', idx)),
      c1: DEFAULT_PATTERNS.map((_, idx) => baseHash('c1', idx)),
    },
    ...overrides,
  };
}

describe('final acceptance triad generated scripts & sanitizer parsers', () => {
  it('embeds _init_output_tensor, --gm-init-patterns and --determinism-runs in generated scripts', () => {
    const contract = makeContract();
    const manifest = buildCaseManifest(testCases(), contract);
    const worker = buildVerifyWorkerScript(contract);
    expect(worker).toContain('_init_output_tensor');
    expect(worker).toContain('--gm-init-patterns');
    expect(worker).toContain('--gm-init-mode');

    const doubleGolden = buildA5DoubleGoldenScript(contract, manifest);
    expect(doubleGolden).toContain('_init_output_tensor');
    expect(doubleGolden).toContain('--gm-init-patterns');
    expect(doubleGolden).toContain('--determinism-runs');
    expect(doubleGolden).toContain('--determinism-patterns');
    expect(doubleGolden).toContain('dirty_matches_primary');
    expect(doubleGolden).toContain('if dirty_matches_primary:');

    const pythonVerify = buildPythonCallableVerifyScript(contract, manifest);
    expect(pythonVerify).toContain('_init_output_tensor');
    expect(pythonVerify).toContain('--gm-init-patterns');
    expect(pythonVerify).toContain('--determinism-runs');
    expect(pythonVerify).toContain('--determinism-patterns');
    expect(pythonVerify).toContain('gmDirtyInit');
    expect(pythonVerify).toContain('determinism');
    expect(pythonVerify).toContain('dirty_matches_primary');
    expect(pythonVerify).toContain('if dirty_matches_primary:');
    expect(worker).toContain('dirtyMatchesPrimary');
    expect(worker).toContain('if dirty_payload == primary_payload:');
  });

  it('parses memcheck, initcheck, racecheck and synccheck reports with distinct issue kinds', () => {
    const memcheck = parseMsSanitizerReport(
      [
        '====== ERROR: Illegal write of size 16 bytes at 0x124008000 in kernel vec_add',
        '  at op_kernel/vector_add.cpp:88:5',
        '====== ERROR SUMMARY: 1 errors from 1 contexts',
      ].join('\n'),
    );
    expect(memcheck.passed).toBe(false);
    expect(memcheck.issues[0]?.kind).toBe('illegal_write');

    const initcheck = parseMsSanitizerReport(
      [
        'Uninitialized read of 4 bytes at 0x124009000 in kernel vec_add',
        '====== ERROR SUMMARY: 1 errors from 1 contexts',
      ].join('\n'),
    );
    expect(initcheck.passed).toBe(false);
    expect(initcheck.issues[0]?.kind).toBe('uninitialized_read');

    const racecheck = parseMsSanitizerReport(
      [
        '====== ERROR: Data race detected on GM address 0x12400a000',
        '====== ERROR SUMMARY: 1 errors from 1 contexts',
      ].join('\n'),
    );
    expect(racecheck.passed).toBe(false);
    expect(racecheck.issues[0]?.kind).toBe('race_or_core_overwrite');

    const synccheck = parseMsSanitizerReport(
      [
        '====== ERROR: sync error: unmatched set_flag on pipe MTE2',
        '====== ERROR SUMMARY: 1 errors from 1 contexts',
      ].join('\n'),
    );
    expect(synccheck.passed).toBe(false);
    expect(synccheck.issues[0]?.kind).toBe('sync_error');

    const clean = parseMsSanitizerReport('No error detected');
    expect(clean).toMatchObject({ passed: true, zeroError: true, issueCount: 0, completed: true });
  });
});

describe('MockAscendToolchainRunner.runFinalAcceptanceTriad', () => {
  async function prepareWorkDir(prefix: string, kernel = '// kernel\n'): Promise<{
    workDir: string;
    frozenDir: string;
    contract: FrozenSpecContract;
  }> {
    const workDir = await createTempDir(prefix);
    const frozenDir = await createTempDir(`${prefix}frozen-`);
    await fs.mkdir(path.join(workDir, 'op_kernel'), { recursive: true });
    await fs.writeFile(path.join(workDir, 'op_kernel', 'rms_norm_kernel.cpp'), kernel, 'utf8');
    await fs.writeFile(path.join(frozenDir, 'manifest.sha256'), MANIFEST_CONTENT, 'utf8');
    await fs.writeFile(
      path.join(frozenDir, 'test_cases.json'),
      JSON.stringify(testCases()),
      'utf8',
    );
    await fs.writeFile(
      path.join(frozenDir, 'golden_reference.py'),
      'def golden(x): return x\n',
      'utf8',
    );
    return { workDir, frozenDir, contract: makeContract() };
  }

  it('passes all dimensions by default with 5 deterministic runs and four sanitizer tools', async () => {
    const { workDir, frozenDir, contract } = await prepareWorkDir('multiops-triad-mock-');
    const runner = new MockAscendToolchainRunner();
    const result = await runner.runFinalAcceptanceTriad({
      workDir,
      contract,
      frozenDirPath: frozenDir,
      determinismRuns: 5,
    });
    expect(result.ok).toBe(true);
    expect(result.passed).toBe(true);
    expect(result.failureSource).toBeUndefined();
    expect(result.gmDirtyInit).toMatchObject({
      passed: true,
      casesChecked: 2,
      casesPassed: 2,
      failedCaseIds: [],
      poisonResidueDetected: false,
    });
    expect(result.gmDirtyInit.patternsTested).toEqual(DEFAULT_PATTERNS);
    expect(result.sanitizerSuite.passed).toBe(true);
    expect(result.sanitizerSuite.waived).toBeUndefined();
    expect(result.sanitizerSuite.toolsRun).toEqual([
      'memcheck',
      'initcheck',
      'racecheck',
      'synccheck',
    ]);
    expect(Object.keys(result.sanitizerSuite.results).sort()).toEqual([
      'initcheck',
      'memcheck',
      'racecheck',
      'synccheck',
    ]);
    expect(result.sanitizerSuite.totalIssueCount).toBe(0);
    expect(result.determinism).toMatchObject({
      passed: true,
      runs: 5,
      casesChecked: 2,
      mismatchedCaseIds: [],
    });
    expect(result.determinism.resetPatterns).toEqual(DEFAULT_PATTERNS);
    const hashes = result.determinism.perCaseHashes?.c0 ?? [];
    expect(hashes).toHaveLength(5);
    expect(new Set(hashes).size).toBe(1);
  });

  it('injects each of the six failure markers into the correct dimension', async () => {
    const cases: Array<{
      marker: string;
      check: (result: Awaited<ReturnType<MockAscendToolchainRunner['runFinalAcceptanceTriad']>>) => void;
    }> = [
      {
        marker: 'MOCK_DIRTY_GM_FAIL',
        check: (result) => {
          expect(result.gmDirtyInit.passed).toBe(false);
          expect(result.gmDirtyInit.poisonResidueDetected).toBe(true);
          expect(result.gmDirtyInit.failedCaseIds).toEqual(['c0']);
          expect(result.sanitizerSuite.passed).toBe(true);
          expect(result.determinism.passed).toBe(true);
        },
      },
      {
        marker: 'MOCK_SANITIZER_FAIL',
        check: (result) => {
          expect(result.sanitizerSuite.passed).toBe(false);
          expect(result.sanitizerSuite.failedTools).toEqual(['memcheck']);
          expect(result.sanitizerSuite.results.memcheck?.passed).toBe(false);
          expect(result.sanitizerSuite.results.initcheck?.passed).toBe(true);
          expect(result.sanitizerSuite.results.racecheck?.passed).toBe(true);
          expect(result.sanitizerSuite.results.synccheck?.passed).toBe(true);
        },
      },
      {
        marker: 'MOCK_SANITIZER_INITCHECK_FAIL',
        check: (result) => {
          expect(result.sanitizerSuite.failedTools).toEqual(['initcheck']);
          expect(result.sanitizerSuite.results.initcheck?.issues[0]?.kind).toBe(
            'uninitialized_read',
          );
        },
      },
      {
        marker: 'MOCK_SANITIZER_RACECHECK_FAIL',
        check: (result) => {
          expect(result.sanitizerSuite.failedTools).toEqual(['racecheck']);
          expect(result.sanitizerSuite.results.racecheck?.issues[0]?.kind).toBe(
            'race_or_core_overwrite',
          );
        },
      },
      {
        marker: 'MOCK_SANITIZER_SYNCCHECK_FAIL',
        check: (result) => {
          expect(result.sanitizerSuite.failedTools).toEqual(['synccheck']);
          expect(result.sanitizerSuite.results.synccheck?.issues[0]?.kind).toBe('sync_error');
        },
      },
      {
        marker: 'MOCK_DETERMINISM_FAIL',
        check: (result) => {
          expect(result.determinism.passed).toBe(false);
          expect(result.determinism.mismatchedCaseIds).toEqual(['c0']);
          expect(new Set(result.determinism.perCaseHashes?.c0 ?? []).size).toBeGreaterThan(1);
          expect(result.gmDirtyInit.passed).toBe(true);
          expect(result.sanitizerSuite.passed).toBe(true);
        },
      },
    ];
    for (const entry of cases) {
      const { workDir, frozenDir, contract } = await prepareWorkDir(
        `multiops-triad-mock-${entry.marker.toLowerCase()}-`,
        `// ${entry.marker}\n// kernel\n`,
      );
      const result = await new MockAscendToolchainRunner().runFinalAcceptanceTriad({
        workDir,
        contract,
        frozenDirPath: frozenDir,
        determinismRuns: 5,
      });
      expect(result.ok).toBe(false);
      expect(result.passed).toBe(false);
      expect(result.failureSource).toBe('candidate');
      entry.check(result);
    }
  });

  it('waives sanitizer for python-callable when sanitizer.mode=unavailable but still checks GM/ determinism', async () => {
    const workDir = await createTempDir('multiops-triad-py-');
    const frozenDir = await createTempDir('multiops-triad-py-frozen-');
    await fs.mkdir(path.join(workDir, 'op_kernel'), { recursive: true });
    await fs.writeFile(
      path.join(workDir, 'op_kernel', 'where_select.py'),
      'def run(cond, x):\n    return x\n',
      'utf8',
    );
    await fs.writeFile(path.join(frozenDir, 'manifest.sha256'), MANIFEST_CONTENT, 'utf8');
    await fs.writeFile(path.join(frozenDir, 'test_cases.json'), JSON.stringify(testCases()), 'utf8');
    const contract = makeContract({
      operatorName: 'WhereSelect',
      executionPlan: {
        planVersion: 1,
        language: { id: 'tilelang', revision: 'test' },
        invocation: {
          adapter: 'python-callable',
          protocolVersion: 1,
          entryPoint: 'op_kernel/where_select.py::run',
        },
        sanitizer: { mode: 'unavailable', capabilityRevision: 'test' },
        sealing: { mode: 'unavailable' },
      },
    });
    const result = await new MockAscendToolchainRunner().runFinalAcceptanceTriad({
      workDir,
      contract,
      frozenDirPath: frozenDir,
      determinismRuns: 5,
    });
    expect(result.ok).toBe(true);
    expect(result.passed).toBe(true);
    expect(result.gmDirtyInit.passed).toBe(true);
    expect(result.determinism.passed).toBe(true);
    expect(result.sanitizerSuite).toMatchObject({
      passed: true,
      waived: true,
      toolsRun: [],
      totalIssueCount: 0,
      failedTools: [],
    });
  });
});

describe('SshRemoteCannToolchainRunner.runFinalAcceptanceTriad', () => {
  interface SshScenario {
    accuracy?: Partial<AccuracyResult>;
    gmDirtyInitPassed?: boolean;
    determinismPassed?: boolean;
    failingSanTool?: 'memcheck' | 'initcheck' | 'racecheck' | 'synccheck';
    preSanSha?: string;
    postSanSha?: string;
    goldenDriverFailure?: {
      exitCode?: number;
      stdout?: string;
      stderr?: string;
      timedOut?: boolean;
    };
  }

  async function createSshFixture(scenario: SshScenario = {}): Promise<{
    runner: SshRemoteCannToolchainRunner;
    workDir: string;
    frozenDir: string;
    contract: FrozenSpecContract;
    recorded: SshExecRequest[];
  }> {
    const workDir = await createTempDir('multiops-triad-ssh-work-');
    const frozenDir = await createTempDir('multiops-triad-ssh-frozen-');
    await fs.mkdir(path.join(workDir, 'op_kernel'), { recursive: true });
    await fs.writeFile(
      path.join(workDir, 'op_kernel', 'rms_norm_kernel.cpp'),
      '// kernel\n',
      'utf8',
    );
    await fs.writeFile(path.join(frozenDir, 'manifest.sha256'), MANIFEST_CONTENT, 'utf8');
    await fs.writeFile(path.join(frozenDir, 'test_cases.json'), JSON.stringify(testCases()), 'utf8');
    await fs.writeFile(
      path.join(frozenDir, 'golden_reference.py'),
      'def golden(x): return x\n',
      'utf8',
    );
    const contract = makeContract();
    const recorded: SshExecRequest[] = [];
    const fakeExec: SshCommandExecutor = async (req) => {
      recorded.push(req);
      if (req.command === 'tar') {
        return {
          exitCode: 0,
          stdout: 'TAR_BYTES',
          stderr: '',
          stdoutBuffer: Buffer.from('TAR_BYTES'),
          durationMs: 1,
        };
      }
      const remoteCmd = req.args[req.args.length - 1] ?? '';
      if (remoteCmd.includes('__MULTIOPS_CACHE_SHA__')) {
        return {
          exitCode: 0,
          stdout: `__MULTIOPS_CACHE_SHA__so=${ELF_SHA} san=${ELF_SHA}\n__MULTIOPS_CACHE_FILES__ready\n`,
          stderr: '',
          durationMs: 1,
        };
      }
      if (remoteCmd.includes('__MULTIOPS_ARTIFACT_SHA__')) {
        return {
          exitCode: 0,
          stdout: '',
          stdoutBuffer: ELF_BYTES,
          stderr: `__MULTIOPS_ARTIFACT_SHA__${ELF_SHA}\n`,
          durationMs: 1,
        };
      }
      if (remoteCmd.includes('__MULTIOPS_ABI__')) {
        return { exitCode: 0, stdout: '__MULTIOPS_ABI__{"v":2}', stderr: '', durationMs: 1 };
      }
      const runnerRequest = parseRemoteRunnerRequest(remoteCmd);
      if (runnerRequest?.op === 'sanitizer_suite') {
        const remoteSanSo = String(runnerRequest.remoteSanSo ?? '');
        const tools = (Array.isArray(runnerRequest.tools)
          ? runnerRequest.tools.map(String)
          : ['memcheck', 'initcheck', 'racecheck', 'synccheck']) as Array<
          'memcheck' | 'initcheck' | 'racecheck' | 'synccheck'
        >;
        const toolResults: Record<string, { exitCode: number; output: string }> = {};
        for (const tool of tools) {
          const failed = scenario.failingSanTool === tool;
          const body = failed
            ? [
                `====== ERROR: Illegal write of size 16 bytes at 0x124008000 in kernel rms_norm_kernel`,
                '====== ERROR SUMMARY: 1 errors from 1 contexts',
                `multiops_bench ok (2 cases: c0,c1) abi=2 artifact=${remoteSanSo}`,
              ].join('\n')
            : [
                `[mssanitizer] Start ${tool} sanitizer on kernel rms_norm_kernel`,
                `[mssanitizer] Sanitizer finished on kernel rms_norm_kernel. No error detected.`,
                `multiops_bench ok (2 cases: c0,c1) abi=2 artifact=${remoteSanSo}`,
              ].join('\n');
          toolResults[tool] = { exitCode: failed ? 1 : 0, output: body };
        }
        return {
          exitCode: 0,
          stdout: remoteRunnerMarker({
            ok: true,
            op: 'sanitizer_suite',
            postSoSha256: scenario.postSanSha ?? ELF_SHA,
            tools: toolResults,
          }),
          stderr: '',
          durationMs: 2,
        };
      }
      if (remoteCmd.includes('verify_double_golden.py') && !remoteCmd.includes('mssanitizer')) {
        if (scenario.goldenDriverFailure !== undefined) {
          return {
            exitCode: scenario.goldenDriverFailure.exitCode ?? 0,
            stdout: scenario.goldenDriverFailure.stdout ?? '',
            stderr: scenario.goldenDriverFailure.stderr ?? '',
            durationMs: 2,
            ...(scenario.goldenDriverFailure.timedOut !== undefined
              ? { timedOut: scenario.goldenDriverFailure.timedOut }
              : {}),
          };
        }
        const gmDirtyInit =
          scenario.gmDirtyInitPassed === false
            ? {
                passed: false,
                patternsTested: DEFAULT_PATTERNS,
                casesChecked: 2,
                casesPassed: 1,
                failedCaseIds: ['c0'],
                poisonResidueDetected: true,
              }
            : {
                passed: true,
                patternsTested: DEFAULT_PATTERNS,
                casesChecked: 2,
                casesPassed: 2,
                failedCaseIds: [],
                poisonResidueDetected: false,
              };
        const determinism =
          scenario.determinismPassed === false
            ? makeDeterminism({
                passed: false,
                mismatchedCaseIds: ['c0'],
                perCaseHashes: {
                  c0: ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64), 'd'.repeat(64), 'e'.repeat(64)],
                  c1: ['f'.repeat(64), 'f'.repeat(64), 'f'.repeat(64), 'f'.repeat(64), 'f'.repeat(64)],
                },
              })
            : makeDeterminism();
        const payload = {
          ...makeAccuracy(scenario.accuracy),
          gmDirtyInit,
          determinism,
        };
        return {
          exitCode: 0,
          stdout: `MULTIOPS_EXECUTED_CASES=c0,c1\n${MULTIOPS_JSON_BEGIN_MARKER}\n${JSON.stringify(payload)}\n${MULTIOPS_JSON_END_MARKER}`,
          stderr: `__MULTIOPS_SAN_PRE_SHA__${scenario.preSanSha ?? ELF_SHA}\n`,
          durationMs: 2,
        };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1 };
    };
    const runner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@ascend-host.example',
      workerIsolationCommand: ['true'],
      commandExecutor: fakeExec,
    });
    return { runner, workDir, frozenDir, contract, recorded };
  }

  it('concatenates four mssanitizer tools with determinism flags and passes all-green', async () => {
    const { runner, workDir, frozenDir, contract, recorded } = await createSshFixture();
    const result = await runner.runFinalAcceptanceTriad({
      workDir,
      contract,
      frozenDirPath: frozenDir,
      determinismRuns: 5,
    });
    expect(result.ok).toBe(true);
    expect(result.passed).toBe(true);
    expect(result.failureSource).toBeUndefined();
    expect(result.gmDirtyInit.passed).toBe(true);
    expect(result.sanitizerSuite.passed).toBe(true);
    expect(result.sanitizerSuite.toolsRun).toEqual([
      'memcheck',
      'initcheck',
      'racecheck',
      'synccheck',
    ]);
    expect(result.sanitizerSuite.totalIssueCount).toBe(0);
    expect(result.determinism.passed).toBe(true);
    expect(result.determinism.runs).toBe(5);
    expect(result.determinism.resetPatterns).toEqual(DEFAULT_PATTERNS);

    const commands = recorded
      .filter((entry) => entry.command === 'ssh')
      .map((entry) => entry.args[entry.args.length - 1] ?? '');
    const goldenCmd = commands.find(
      (cmd) => cmd.includes('verify_double_golden.py') && !cmd.includes('mssanitizer'),
    );
    expect(goldenCmd).toBeDefined();
    expect(goldenCmd).toContain('--determinism-runs 5');
    expect(goldenCmd).toContain('--determinism-patterns');
    expect(goldenCmd).toContain(DEFAULT_PATTERNS.join(','));
    const sanCmd = commands.find((cmd) => parseRemoteRunnerRequest(cmd)?.op === 'sanitizer_suite');
    expect(sanCmd).toBeDefined();
    const sanReq = parseRemoteRunnerRequest(sanCmd ?? '');
    expect(sanReq?.sanBenchRel).toContain('build_san');
    expect(String(sanReq?.remoteSanSo ?? '')).toContain('libmultiops_op.so');
    expect(sanReq?.expectedCaseIds).toEqual(['c0', 'c1']);
    expect(sanReq?.tools).toEqual(['memcheck', 'initcheck', 'racecheck', 'synccheck']);
    expect(sanCmd).not.toContain('__MULTIOPS_SAN_TOOL_BEGIN__');
    expect(sanCmd).not.toContain('__MULTIOPS_SAN_POST_SHA__');
  });

  it('reports all four tools when a single tool fails', async () => {
    const { runner, workDir, frozenDir, contract } = await createSshFixture({
      failingSanTool: 'initcheck',
    });
    const result = await runner.runFinalAcceptanceTriad({
      workDir,
      contract,
      frozenDirPath: frozenDir,
      determinismRuns: 5,
    });
    expect(result.ok).toBe(false);
    expect(result.passed).toBe(false);
    expect(result.failureSource).toBe('candidate');
    expect(result.sanitizerSuite.passed).toBe(false);
    expect(result.sanitizerSuite.toolsRun).toEqual([
      'memcheck',
      'initcheck',
      'racecheck',
      'synccheck',
    ]);
    expect(result.sanitizerSuite.failedTools).toEqual(['initcheck']);
    expect(result.sanitizerSuite.results.memcheck?.passed).toBe(true);
    expect(result.sanitizerSuite.results.racecheck?.passed).toBe(true);
    expect(result.sanitizerSuite.results.synccheck?.passed).toBe(true);
    expect(result.sanitizerSuite.results.initcheck?.passed).toBe(false);
    expect(result.sanitizerSuite.results.initcheck?.issues[0]?.kind).toBe('illegal_write');
    expect(result.gmDirtyInit.passed).toBe(true);
    expect(result.determinism.passed).toBe(true);
  });

  it('fails on GM dirty residue and deterministic hash mismatch', async () => {
    const dirtyFixture = await createSshFixture({ gmDirtyInitPassed: false });
    const dirty = await dirtyFixture.runner.runFinalAcceptanceTriad({
      workDir: dirtyFixture.workDir,
      contract: dirtyFixture.contract,
      frozenDirPath: dirtyFixture.frozenDir,
      determinismRuns: 5,
    });
    expect(dirty.ok).toBe(false);
    expect(dirty.passed).toBe(false);
    expect(dirty.failureSource).toBe('candidate');
    expect(dirty.gmDirtyInit).toMatchObject({
      passed: false,
      failedCaseIds: ['c0'],
      poisonResidueDetected: true,
    });
    expect(dirty.sanitizerSuite.passed).toBe(true);
    expect(dirty.determinism.passed).toBe(true);

    const detFixture = await createSshFixture({ determinismPassed: false });
    const det = await detFixture.runner.runFinalAcceptanceTriad({
      workDir: detFixture.workDir,
      contract: detFixture.contract,
      frozenDirPath: detFixture.frozenDir,
      determinismRuns: 5,
    });
    expect(det.ok).toBe(false);
    expect(det.passed).toBe(false);
    expect(det.failureSource).toBe('candidate');
    expect(det.determinism.passed).toBe(false);
    expect(det.determinism.mismatchedCaseIds).toEqual(['c0']);
    expect(det.sanitizerSuite.passed).toBe(true);
  });

  it('surfaces timeout/exit code/stderr tail when the double-golden driver emits no valid JSON', async () => {
    const longStderr = `${'w'.repeat(600)}__STDERR_TAIL__`;
    const timedOutFixture = await createSshFixture({
      goldenDriverFailure: { exitCode: 124, timedOut: true, stderr: longStderr },
    });
    const timedOut = await timedOutFixture.runner.runFinalAcceptanceTriad({
      workDir: timedOutFixture.workDir,
      contract: timedOutFixture.contract,
      frozenDirPath: timedOutFixture.frozenDir,
      determinismRuns: 5,
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.passed).toBe(false);
    expect(timedOut.failureSource).toBe('tool');
    expect(timedOut.error).toContain('Double-golden driver emitted no valid JSON');
    expect(timedOut.error).toContain('timedOut=true');
    expect(timedOut.error).toContain('exitCode=124');
    expect(timedOut.error).toContain('__STDERR_TAIL__');
    const tailMarker = 'stderrTail=';
    const tailStart = timedOut.error?.indexOf(tailMarker) ?? -1;
    expect(tailStart).toBeGreaterThan(-1);
    const tail = (timedOut.error ?? '').slice(tailStart + tailMarker.length).replace(/\)$/, '');
    expect(tail.length).toBeLessThanOrEqual(400);

    const exitFixture = await createSshFixture({
      goldenDriverFailure: { exitCode: 3, stdout: 'MULTIOPS_EXECUTED_CASES=c0\n', stderr: 'boom' },
    });
    const failed = await exitFixture.runner.runFinalAcceptanceTriad({
      workDir: exitFixture.workDir,
      contract: exitFixture.contract,
      frozenDirPath: exitFixture.frozenDir,
      determinismRuns: 5,
    });
    expect(failed.ok).toBe(false);
    expect(failed.failureSource).toBe('tool');
    expect(failed.error).toContain('timedOut=false');
    expect(failed.error).toContain('exitCode=3');
    expect(failed.error).toContain('stderrTail=boom');
  });

  it('rejects SHA-256 tampering of the verifier-reported artifact and incompatible pre-sanitizer hash', async () => {
    const tampered = await createSshFixture({ accuracy: { soSha256: 'f'.repeat(64) } });
    const res = await tampered.runner.runFinalAcceptanceTriad({
      workDir: tampered.workDir,
      contract: tampered.contract,
      frozenDirPath: tampered.frozenDir,
      determinismRuns: 5,
    });
    expect(res.ok).toBe(false);
    expect(res.passed).toBe(false);
    expect(res.failureSource).toBe('tool');
    expect(res.error).toContain('SHA-256');

    const preSan = await createSshFixture({ preSanSha: '0'.repeat(64) });
    const preRes = await preSan.runner.runFinalAcceptanceTriad({
      workDir: preSan.workDir,
      contract: preSan.contract,
      frozenDirPath: preSan.frozenDir,
      determinismRuns: 5,
    });
    expect(preRes.ok).toBe(false);
    expect(preRes.passed).toBe(false);
    expect(preRes.failureSource).toBe('tool');
    expect(preRes.sanitizerSuite.passed).toBe(false);
    expect(preRes.sanitizerSuite.toolsRun).toEqual([]);

    const postMismatch = await createSshFixture({ postSanSha: '1'.repeat(64) });
    const postRes = await postMismatch.runner.runFinalAcceptanceTriad({
      workDir: postMismatch.workDir,
      contract: postMismatch.contract,
      frozenDirPath: postMismatch.frozenDir,
      determinismRuns: 5,
    });
    expect(postRes.ok).toBe(false);
    expect(postRes.passed).toBe(false);
    expect(postRes.failureSource).toBe('tool');
    expect(postRes.error).toContain('sanitizer loaded artifact SHA-256');

    const postMissing = await createSshFixture({ postSanSha: '' });
    const missingRes = await postMissing.runner.runFinalAcceptanceTriad({
      workDir: postMissing.workDir,
      contract: postMissing.contract,
      frozenDirPath: postMissing.frozenDir,
      determinismRuns: 5,
    });
    expect(missingRes.ok).toBe(false);
    expect(missingRes.failureSource).toBe('tool');
    expect(missingRes.error).toContain('did not report a post-run artifact SHA-256');
  });
});
