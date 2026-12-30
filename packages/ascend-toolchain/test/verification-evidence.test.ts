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
  MULTIOPS_JSON_BEGIN_MARKER,
  MULTIOPS_JSON_END_MARKER,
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
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

function makeContract(): FrozenSpecContract {
  return {
    schemaVersion: '1.0',
    taskId: 'task-evidence-001',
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
    deliveryMode: { kind: 'budget_optimal' },
    frozenFiles: {
      goldenScriptRelPath: 'golden_reference.py',
      testCasesRelPath: 'test_cases.json',
      manifestSha256: 'manifest-fixture',
    },
  };
}

const ELF_BYTES = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
const ELF_SHA = createHash('sha256').update(ELF_BYTES).digest('hex');
const MANIFEST_CONTENT = ['manifest-fixture', ''].join('\n');
const MANIFEST_SHA = createHash('sha256').update(MANIFEST_CONTENT).digest('hex');

function effectiveAbi(options: FixtureOptions): number {
  if (options.abiVersion === undefined) return 2;
  return options.abiVersion === 0 ? 1 : options.abiVersion;
}

function extractArtifactPath(command: string): string {
  const end = command.lastIndexOf('libmultiops_op.so');
  if (end < 0) return '';
  const marker = command.lastIndexOf('--artifact-path', end);
  if (marker < 0) return '';
  const raw = command.slice(marker + '--artifact-path'.length);
  const match = /([A-Za-z]:[\\/][^'"\s]*?libmultiops_op\.so|\/[^'"\s]*?libmultiops_op\.so)/.exec(raw);
  return match?.[1] ?? '';
}
function decodeQuoteEscapes(command: string): string {
  let current = command;
  for (let depth = 0; depth < 10; depth += 1) {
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
    return JSON.parse(match[1]!) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}
function remoteRunnerOutput(payload: unknown): string {
  return `${MULTIOPS_JSON_BEGIN_MARKER}\n${JSON.stringify(payload)}\n${MULTIOPS_JSON_END_MARKER}`;
}
function makeAccuracy(executed: readonly string[], passed = true): AccuracyResult {
  return {
    passed,
    cases: executed.map((caseId) => ({
      caseId,
      passed,
      totalElements: 1024,
      hasNanOrInf: false,
      elementwiseFailCount: passed ? 0 : 3,
      maxRelError: passed ? 1e-4 : 0.2,
      maxAbsError: passed ? 1e-4 : 0.1,
      rmse: passed ? 1e-4 : 0.05,
      rmseBaseline: 2e-4,
      errorBalance: passed ? 1e-5 : 0.04,
    })),
    worstMaxRelError: passed ? 1e-4 : 0.2,
    worstMaxAbsError: passed ? 1e-4 : 0.1,
    worstRmse: passed ? 1e-4 : 0.05,
    worstAbsErrorBalance: passed ? 1e-5 : 0.04,
    failedCaseIds: passed ? [] : [...executed],
    executedCaseIds: [...executed],
    abiVersion: 2,
    device: 'npu:0',
    soSha256: ELF_SHA,
    manifestSha256: MANIFEST_SHA,
  };
}

interface FixtureOptions {
  executed?: readonly string[];
  accuracyExit?: number;
  accuracyStdout?: (executed: readonly string[]) => string;
  sanitizerExit?: number;
  sanitizerStdout?: string;
  sanitizerExecuted?: readonly string[];
  profCsv?: string;
  abiVersion?: 1 | 2 | 3;
  driverBuildExit?: number;
  skipIdentityMerge?: boolean;
  driverBuildFailure?: { exitCode: number; stderr: string; stdout?: string; timedOut?: boolean };
  isolation?: boolean;
  legacyAbiV1?: boolean;
  accuracyDevice?: string;
  msprofExecuted?: string[];
  msprofLatencyByCase?: Record<string, number>;
  msprofFailCase?: string;
  msprofExit?: number;
  remoteSanShaOverride?: string;
  sanPreflightShaOverride?: string;
  abortVerifierWith?: () => void;
  recoveryExit?: number | (() => number);
  verifyTransportFailure?:
    | 'timeout'
    | 'disconnect'
    | ((attempt: number) => 'timeout' | 'disconnect' | undefined);
  benchTimingMethod?: string;
  benchTimingPrimaryCaseId?: string;
  contract?: FrozenSpecContract;
  cases?: unknown;
}

interface Fixture {
  workDir: string;
  frozenDir: string;
  runner: SshRemoteCannToolchainRunner;
  sshCommands: string[];
}

async function setupFixture(options: FixtureOptions = {}): Promise<Fixture> {
  const workDir = await createTempDir('multiops-evidence-work-');
  const contract = options.contract ?? makeContract();
  const frozenDir = await createTempDir('multiops-evidence-frozen-');
  await fs.writeFile(
    path.join(frozenDir, 'test_cases.json'),
    JSON.stringify(options.cases ?? {
      cases: [
        { caseId: 'c0', category: 'normal', inputShapes: { x: [1024], y: [1024] } },
        { caseId: 'c1', category: 'tail', inputShapes: { x: [33], y: [33] } },
      ],
    }),
    'utf8',
  );
  await fs.writeFile(path.join(frozenDir, 'golden_reference.py'), 'def compute_golden(x, y): return x + y\n', 'utf8');
  await fs.writeFile(path.join(frozenDir, 'manifest.sha256'), 'manifest-fixture\n', 'utf8');

  const executed = options.executed ?? ['c0', 'c1'];
  const sshCommands: string[] = [];
  let sanShaCalls = 0;
  let verifyAttempts = 0;

  const executor: SshCommandExecutor = async (req: SshExecRequest) => {
    if (req.command === 'tar') {
      return { exitCode: 0, stdout: '', stderr: '', stdoutBuffer: Buffer.from('tar'), durationMs: 1 };
    }
    const cmd = req.args.at(-1) ?? '';
    sshCommands.push(cmd);

    if (cmd.includes('__MULTIOPS_CACHE_SHA__')) {
      return {
        exitCode: 0,
        stdout: `__MULTIOPS_CACHE_SHA__so=${ELF_SHA} san=${ELF_SHA}\n__MULTIOPS_CACHE_FILES__ready\n`,
        stderr: '',
        durationMs: 1,
      };
    }
    if (cmd.includes('__MULTIOPS_ARTIFACT_SHA__')) {
      return {
        exitCode: 0,
        stdout: '',
        stdoutBuffer: ELF_BYTES,
        stderr: `__MULTIOPS_ARTIFACT_SHA__${ELF_SHA}\n`,
        durationMs: 1,
      };
    }

    // ABI probe emitted by the runner's python one-liner.
    if (cmd.includes('__MULTIOPS_ABI__')) {
      // The remote shell must cd into the remote workspace, never a Windows local path.
      if (!cmd.includes('/tmp/') || /[A-Za-z]:[\/]/.test(cmd)) {
        return { exitCode: 1, stdout: '', stderr: 'remote cwd is not a remote Linux path', durationMs: 1 };
      }
      return {
        exitCode: 0,
        stdout: `__MULTIOPS_ABI__${JSON.stringify({ v: options.abiVersion ?? 2 })}`,
        stderr: '',
        durationMs: 1,
      };
    }
    if (cmd.includes('remote_runner.py')) {
      const request = parseRemoteRunnerRequest(cmd);
      if (request === undefined) {
        return { exitCode: 1, stdout: '', stderr: 'invalid remote runner request', durationMs: 1 };
      }
      const soPath = String(request.soPath ?? '');
      const benchJson = {
        warmupRuns: request.warmup ?? 2,
        repeatRuns: request.repeat ?? 5,
        samplesUs: [10, 11],
        medianLatencyUs: 10.5,
        perCaseLatenciesUs: { c0: 10.5, c1: 10.5 },
        timing: {
          protocolVersion: '2',
          method: options.benchTimingMethod ?? 'npu_event',
          primaryCaseId: options.benchTimingPrimaryCaseId ?? 'c0',
          samplesUs: [10, 11],
          warmupRuns: request.warmup ?? 2,
          repeatRuns: request.repeat ?? 5,
        },
        executedCaseIds: ['c0', 'c1'],
        abiVersion: effectiveAbi(options),
        device: 'npu:0',
        soSha256: ELF_SHA,
        manifestSha256: MANIFEST_SHA,
      };
      if (request.op === 'fast_profile') {
        const primary = String(request.primaryCaseId ?? 'c0');
        const fastJson = {
          ...benchJson,
          timing: { ...benchJson.timing, primaryCaseId: primary },
          executedCaseIds: [primary],
        };
        return {
          exitCode: 0,
          stdout: remoteRunnerOutput({
            ok: true,
            op: 'fast_profile',
            soSha256: ELF_SHA,
            benchExitCode: 0,
            benchStdout: `${MULTIOPS_JSON_BEGIN_MARKER}\n${JSON.stringify(fastJson)}\n${MULTIOPS_JSON_END_MARKER}`,
            benchStderr: '',
            benchJson: fastJson,
          }),
          stderr: '',
          durationMs: 2,
        };
      }
      if (request.op === 'full_profile') {
        const expectedIds = Array.isArray(request.expectedCaseIds)
          ? request.expectedCaseIds.map((entry) => String(entry))
          : ['c0', 'c1'];
        const msprofCases = expectedIds.map((caseId) => {
          if (options.msprofFailCase === caseId) {
            return {
              caseId,
              exitCode: 0,
              stdout: `multiops_bench ok (1 cases: ${caseId}) abi=${effectiveAbi(options)} artifact=${soPath}`,
              stderr: '',
              summaryCsv: '',
            };
          }
          const csv =
            options.profCsv ??
            [
              'Op Name,Task Type,Task Duration(us),aicore_time(us),aiv_time(us),aiv_vec_ratio,aiv_mte2_ratio,pipe_bubble_ratio',
              `vector_add_kernel,AI_VECTOR_CORE,${options.msprofLatencyByCase?.[caseId] ?? 10.5},0,9.0,0.4,0.3,0.05`,
            ].join('\n');
          const completed = options.msprofExecuted ?? [caseId];
          return {
            caseId,
            exitCode: options.msprofExit ?? 0,
            stdout: `multiops_bench ok (${completed.length} cases: ${completed.join(',')}) abi=${effectiveAbi(options)} artifact=${soPath}`,
            stderr: '',
            summaryCsv: csv,
          };
        });
        return {
          exitCode: 0,
          stdout: remoteRunnerOutput({
            ok: true,
            op: 'full_profile',
            preSoSha256: ELF_SHA,
            postSoSha256: ELF_SHA,
            bench: {
              exitCode: 0,
              stdout: `${MULTIOPS_JSON_BEGIN_MARKER}\n${JSON.stringify(benchJson)}\n${MULTIOPS_JSON_END_MARKER}`,
              stderr: '',
              json: benchJson,
            },
            msprofCases,
          }),
          stderr: '',
          durationMs: 2,
        };
      }
      return {
        exitCode: 0,
        stdout: remoteRunnerOutput({ ok: false, op: request.op, reason: 'unsupported test op' }),
        stderr: '',
        durationMs: 1,
      };
    }
    // Runner-owned driver build (normal + build_san).
    if (
      cmd.includes('.multiops-runner/driver') &&
      (cmd.includes('cmake -S') || cmd.includes('cmake --build'))
    ) {
      if (options.driverBuildFailure !== undefined && cmd.includes('cmake --build')) {
        return {
          exitCode: options.driverBuildFailure.exitCode,
          stdout: options.driverBuildFailure.stdout ?? '',
          stderr: options.driverBuildFailure.stderr,
          durationMs: 1,
          ...(options.driverBuildFailure.timedOut !== undefined
            ? { timedOut: options.driverBuildFailure.timedOut }
            : {}),
        };
      }
      if (options.driverBuildExit !== undefined && options.driverBuildExit !== 0) {
        return { exitCode: options.driverBuildExit, stdout: '', stderr: 'driver build failed', durationMs: 1 };
      }
      return { exitCode: 0, stdout: 'driver build ok', stderr: '', durationMs: 1 };
    }
    if (
      cmd.includes('libmultiops_op.so') &&
      cmd.includes('cat ') &&
      !cmd.includes('msprof') &&
      !cmd.includes('mssanitizer')
    ) {
      const elf = ELF_BYTES;
      return { exitCode: 0, stdout: elf.toString('latin1'), stderr: '', stdoutBuffer: elf, durationMs: 1 };
    }
    if (
      cmd.includes('sha256sum') &&
      !cmd.includes('mssanitizer') &&
      !cmd.includes('msprof') &&
      !cmd.includes('verify_double_golden')
    ) {
      let sha = ELF_SHA;
      if (cmd.includes('build_san')) {
        sanShaCalls += 1;
        // The first hash belongs to the trusted download; later hashes are the
        // pre-run sanitizer identity check.
        if (sanShaCalls > 1 && options.sanPreflightShaOverride !== undefined) {
          sha = options.sanPreflightShaOverride;
        } else if (options.remoteSanShaOverride !== undefined) {
          sha = options.remoteSanShaOverride;
        }
      }
      return { exitCode: 0, stdout: `${sha}\n`, stderr: '', durationMs: 1 };
    }
    if (cmd.includes('flock -n') && options.recoveryExit !== undefined) {
      const exitCode =
        typeof options.recoveryExit === 'function'
          ? options.recoveryExit()
          : options.recoveryExit;
      return { exitCode, stdout: '', stderr: 'not confirmed', durationMs: 1 };
    }
    if (cmd.includes('verify_double_golden.py') && options.verifyTransportFailure !== undefined) {
      const attempt = ++verifyAttempts;
      const mode =
        typeof options.verifyTransportFailure === 'function'
          ? options.verifyTransportFailure(attempt)
          : options.verifyTransportFailure;
      if (mode === 'disconnect') {
        return {
          exitCode: 255,
          stdout: '',
          stderr: 'Connection reset by peer',
          durationMs: 1,
        };
      }
      if (mode === 'timeout') {
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: true };
      }
    }
    if (cmd.includes('verify_double_golden.py') && options.abortVerifierWith !== undefined) {
      options.abortVerifierWith();
      const err = new Error('Operation aborted');
      err.name = 'AbortError';
      throw err;
    }
    if (cmd.includes('verify_double_golden.py')) {
      const defaultStdout = [
        `MULTIOPS_EXECUTED_CASES=${executed.join(',')}`,
        MULTIOPS_JSON_BEGIN_MARKER,
        JSON.stringify({ ...makeAccuracy(executed), abiVersion: effectiveAbi(options), device: options.accuracyDevice ?? 'npu:0' }),
        MULTIOPS_JSON_END_MARKER,
      ].join('\n');
      const custom = options.accuracyStdout?.(executed);
      let stdout = defaultStdout;
      if (custom !== undefined && options.skipIdentityMerge !== true) {
        // Merge the required child identity fields into synthetic payloads.
        const match = /__MULTIOPS_JSON_BEGIN__\n([\s\S]*?)\n__MULTIOPS_JSON_END__/.exec(custom);
        if (match) {
          const payload = JSON.parse(match[1]!) as Record<string, unknown>;
          payload.abiVersion = payload.abiVersion ?? 2;
          payload.device = payload.device ?? options.accuracyDevice ?? 'npu:0';
          payload.soSha256 = payload.soSha256 ?? ELF_SHA;
          payload.manifestSha256 = payload.manifestSha256 ?? MANIFEST_SHA;
          stdout = custom.replace(
            match[0],
            `__MULTIOPS_JSON_BEGIN__\n${JSON.stringify(payload)}\n__MULTIOPS_JSON_END__`,
          );
        } else {
          stdout = custom;
        }
      } else if (custom !== undefined) {
        stdout = custom;
      }
      return {
        exitCode: options.accuracyExit ?? 0,
        stdout,
        stderr: `__MULTIOPS_SAN_PRE_SHA__${options.sanPreflightShaOverride ?? ELF_SHA}
`,
        durationMs: 2,
      };
    }
    if (cmd.includes('mssanitizer')) {
      const sanitizerExecuted = options.sanitizerExecuted ?? executed;
      const sanPath = extractArtifactPath(cmd);
      return {
        exitCode: options.sanitizerExit ?? 0,
        stdout:
          options.sanitizerStdout ??
          `[mssanitizer] Sanitizer finished. No error detected.\nmultiops_bench ok (${sanitizerExecuted.length} cases: ${sanitizerExecuted.join(',')}) abi=${effectiveAbi(options)} artifact=${sanPath}`,
        stderr: `__MULTIOPS_SAN_PRE_SHA__${options.sanPreflightShaOverride ?? ELF_SHA}\n__MULTIOPS_SAN_POST_SHA__${ELF_SHA}\n__MULTIOPS_SAN_RC__${options.sanitizerExit ?? 0}\n`,
        durationMs: 2,
      };
    }
    if (cmd.includes('benchmark_stream_sync.py')) {
      return {
        exitCode: 0,
        stdout: [
          'MULTIOPS_EXECUTED_CASES=c0,c1',
          MULTIOPS_JSON_BEGIN_MARKER,
          JSON.stringify({
            warmupRuns: 1,
            repeatRuns: 2,
            samplesUs: [10, 11],
            medianLatencyUs: 10.5,
            perCaseLatenciesUs: { c0: 10.5, c1: 10.5 },
            timing: {
              protocolVersion: '2',
              method: options.benchTimingMethod ?? 'npu_event',
              primaryCaseId: options.benchTimingPrimaryCaseId ?? 'c0',
              samplesUs: [10, 11],
              warmupRuns: 1,
              repeatRuns: 2,
            },
            executedCaseIds: ['c0', 'c1'],
            abiVersion: effectiveAbi(options),
            device: 'npu:0',
            soSha256: ELF_SHA,
            manifestSha256: MANIFEST_SHA,
          }),
          MULTIOPS_JSON_END_MARKER,
        ].join('\n'),
        stderr: '',
        durationMs: 2,
      };
    }
    if (cmd.includes('msprof')) {
      const requested =
        /--case-ids[\s\S]{0,200}?\b(c[0-9]+)\b/.exec(cmd)?.[1] ?? 'c0';
      if (
        options.msprofFailCase !== undefined &&
        requested === options.msprofFailCase
      ) {
        const artifact = extractArtifactPath(cmd);
        return {
          exitCode: 0,
          stdout: `multiops_bench ok (1 cases: ${requested}) abi=${effectiveAbi(options)} artifact=${artifact}\n__MULTIOPS_PROF_BEGIN__\n__MULTIOPS_PROF_END__`,
          stderr: '',
          durationMs: 2,
        };
      }
      const csv =
        options.profCsv ??
        [
          'Op Name,Task Type,Task Duration(us),aicore_time(us),aiv_time(us),aiv_vec_ratio,aiv_mte2_ratio,pipe_bubble_ratio',
          `vector_add_kernel,AI_VECTOR_CORE,${options.msprofLatencyByCase?.[requested] ?? 10.5},0,9.0,0.4,0.3,0.05`,
        ].join('\n');
      const completed = options.msprofExecuted ?? [requested];
      return {
        exitCode: options.msprofExit ?? 0,
        stdout: `multiops_bench ok (${completed.length} cases: ${completed.join(',')}) abi=${effectiveAbi(options)} artifact=${extractArtifactPath(cmd)}\n__MULTIOPS_PROF_BEGIN__\n${csv}\n__MULTIOPS_PROF_END__`,
        stderr: '',
        durationMs: 2,
      };
    }
    return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1 };
  };

  const runner = new SshRemoteCannToolchainRunner({
    sshTarget: 'user@a5-host',
    commandExecutor: executor,
    ...(options.legacyAbiV1 === true ? { legacyAbiV1: true } : {}),
    workerIsolationCommand: options.isolation === true
      ? ['runuser', '-u', 'multiops-worker', '--']
      : ['true'],
  });
  await runner.initOperatorProject({ workDir, contract });
  await fs.mkdir(path.join(workDir, 'build'), { recursive: true });
  await fs.writeFile(
    path.join(workDir, 'build', 'libmultiops_op.so'),
    ELF_BYTES,
  );

  return { workDir, frozenDir, runner, sshCommands, contract };
}

describe('independent verification evidence gates (G1)', () => {
  it('passes a complete full verify and binds executed case IDs, exit code, device and .so fingerprint', async () => {
    const fx = await setupFixture();
    const result = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });

    expect(result.ok).toBe(true);
    const evidence = result.verificationEvidence!;
    expect(evidence.accuracy).toMatchObject({
      status: 'passed',
      expectedCaseIds: ['c0', 'c1'],
      executedCaseIds: ['c0', 'c1'],
      exitCode: 0,
      device: '0',
      abiVersion: 2,
    });
    expect(evidence.accuracy?.artifactSha256).toBeDefined();
    expect(evidence.accuracy?.sourceSha256).toBeDefined();
    expect(evidence.sanitizer).toMatchObject({
      status: 'passed',
      executedCaseIds: ['c0', 'c1'],
    });
    expect(evidence.sanitizer?.completedSummary).toContain('Sanitizer finished');

    // The runner executes its own verifier and sanitizer harness, not the candidate's copy.
    expect(
      fx.sshCommands.some((c) => c.includes('.multiops-runner/driver/verify_double_golden.py')),
    ).toBe(true);
    expect(
      fx.sshCommands.some((c) => c.includes('.multiops-runner/driver/build_san/multiops_bench')),
    ).toBe(true);
    expect(
      fx.sshCommands.some((c) => c.includes('--worker-script .multiops-runner/driver/verify_worker.py')),
    ).toBe(true);
    const ownVerifier = await fs.readFile(
      path.join(fx.workDir, '.multiops-runner', 'driver', 'verify_double_golden.py'),
      'utf8',
    );
    expect(ownVerifier).toContain('_check_tensor_contract');
    // Remote shell commands must never leak Windows local paths.
    for (const command of fx.sshCommands) {
      expect(command).not.toMatch(/[A-Za-z]:[\\/]/);
    }
    const probeCommand = fx.sshCommands.find((c) => c.includes('__MULTIOPS_ABI__'))!;
    expect(probeCommand).toContain('/tmp/');
  });

  it('fails closed when the verifier exits non-zero even though it printed valid JSON', async () => {
    const fx = await setupFixture({ accuracyExit: 2 });
    const result = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(false);
    expect(result.accuracy.passed).toBe(false);
    expect(result.verificationEvidence?.accuracy?.status).toBe('unavailable');
    expect(result.verificationEvidence?.accuracy?.toolFailure).toBe(true);
    expect(result.toolFailure?.reason).toContain('exited with code 2');
  });

  it.each([
    ['empty executed set', [] as string[], ['c0', 'c1']],
    ['missing case', ['c0'], ['c0', 'c1']],
    ['duplicate case', ['c0', 'c0', 'c1'], ['c0', 'c1']],
    ['extra case', ['c0', 'c1', 'c2'], ['c0', 'c1']],
  ])('rejects a frozen case-set mismatch: %s', async (_label, executed, expected) => {
    const fx = await setupFixture({ executed });
    const result = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(false);
    expect(result.verificationEvidence?.accuracy?.expectedCaseIds).toEqual(expected);
    expect(result.verificationEvidence?.accuracy?.executedCaseIds).toEqual(executed);
    expect(result.verificationEvidence?.accuracy?.toolFailure).toBe(true);
  });

  it('rejects sanitizer output without a recognized completion summary', async () => {
    const fx = await setupFixture({ sanitizerStdout: '' });
    const result = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(false);
    expect(result.sanitizer.zeroError).toBe(false);
    expect(result.verificationEvidence?.sanitizer?.status).toBe('unavailable');
    expect(result.verificationEvidence?.sanitizer?.failureReason).toContain('completion summary');
  });

  it('rejects a non-zero sanitizer exit even when the text mentions zero errors', async () => {
    const fx = await setupFixture({
      sanitizerExit: 1,
      sanitizerStdout: 'ERROR SUMMARY: 0 errors from 0 contexts',
    });
    const result = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(false);
    expect(result.sanitizer.passed).toBe(false);
    expect(result.verificationEvidence?.sanitizer?.status).toBe('unavailable');
  });

  it('rejects sanitizer output that reports a completion summary but no executed case list', async () => {
    const fx = await setupFixture({
      sanitizerStdout: '[mssanitizer] Sanitizer finished. No error detected.',
    });
    const result = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(false);
    expect(result.verificationEvidence?.sanitizer?.failureReason).toContain('did not execute the full frozen case set');
  });

  it('turns a missing real msprof CSV into a structured profiling failure', async () => {
    const fx = await setupFixture({ profCsv: '' });
    const result = await fx.runner.benchmarkAndProfile({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(false);
    expect(result.toolFailure?.reason).toContain('no valid op_summary measurement');
    expect(result.verificationEvidence?.profiling).toMatchObject({
      status: 'unavailable',
      validMeasurements: false,
    });
  });

  it('passes a valid profiled measurement and records measured case IDs', async () => {
    const fx = await setupFixture();
    const result = await fx.runner.benchmarkAndProfile({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(true);
    expect(result.verificationEvidence?.profiling).toMatchObject({
      status: 'passed',
      validMeasurements: true,
      measuredCaseIds: ['c0', 'c1'],
    });
    // Warmup/repeat travel inside the single remote_runner full_profile request.
    const fullRequest = fx.sshCommands
      .filter((c) => c.includes('remote_runner.py'))
      .map((c) => parseRemoteRunnerRequest(c))
      .find((req) => req?.op === 'full_profile');
    expect(fullRequest?.warmup).toBe(2);
    expect(fullRequest?.repeat).toBe(5);
    expect(String(fullRequest?.benchScriptRel)).toContain('benchmark_stream_sync.py');
  });

  it('converts a verifier process start failure into a structured tooling failure', async () => {
    const workDir = await createTempDir('multiops-evidence-spawn-');
    const frozenDir = await createTempDir('multiops-evidence-spawn-frozen-');
    await fs.writeFile(
      path.join(frozenDir, 'test_cases.json'),
      JSON.stringify({ cases: [{ caseId: 'c0', inputShapes: { x: [1024], y: [1024] } }] }),
      'utf8',
    );
    await fs.writeFile(path.join(frozenDir, 'golden_reference.py'), 'def compute_golden(x, y): return x + y\n', 'utf8');
    const fakeElf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x01, 0x01, 0x01, 0x00]);
    const runner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@a5-host',
      workerIsolationCommand: ['true'],
      commandExecutor: async (req) => {
        if (req.command === 'tar') {
          return { exitCode: 0, stdout: '', stderr: '', stdoutBuffer: Buffer.from('tar'), durationMs: 1 };
        }
        const cmd = req.args.at(-1) ?? '';
        if (cmd.includes('__MULTIOPS_ARTIFACT_SHA__')) {
          return {
            exitCode: 0,
            stdout: '',
            stdoutBuffer: fakeElf,
            stderr: `__MULTIOPS_ARTIFACT_SHA__${createHash('sha256').update(fakeElf).digest('hex')}\n`,
            durationMs: 1,
          };
        }
        if (cmd.includes('__MULTIOPS_ABI__')) {
          return { exitCode: 0, stdout: '__MULTIOPS_ABI__{"v":2}', stderr: '', durationMs: 1 };
        }
        if (cmd.includes('verify_double_golden.py')) {
          throw new Error('spawn ssh ENOENT');
        }
        if (cmd.includes('sha256sum')) {
          return {
            exitCode: 0,
            stdout: `${createHash('sha256').update(fakeElf).digest('hex')}\n`,
            stderr: '',
            durationMs: 1,
          };
        }
        return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1 };
      },
    });
    await runner.initOperatorProject({ workDir, contract: makeContract() });
    const result = await runner.verifyAccuracyAndMemory({
      workDir,
      contract: makeContract(),
      frozenDirPath: frozenDir,
    });
    expect(result.ok).toBe(false);
    expect(result.toolFailure?.reason).toContain('exited with code 127');
    expect(result.rawLog).toContain('ssh-executor error');
  });

  it('preserves external AbortError cancellation semantics', async () => {
    const workDir = await createTempDir('multiops-evidence-abort-');
    const frozenDir = await createTempDir('multiops-evidence-abort-frozen-');
    await fs.writeFile(
      path.join(frozenDir, 'test_cases.json'),
      JSON.stringify({ cases: [{ caseId: 'c0', inputShapes: { x: [1024], y: [1024] } }] }),
      'utf8',
    );
    const runner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@a5-host',
      workerIsolationCommand: ['true'],
      commandExecutor: async (req) => {
        if (req.command === 'tar') {
          return { exitCode: 0, stdout: '', stderr: '', stdoutBuffer: Buffer.from('tar'), durationMs: 1 };
        }
        const err = new Error('cancelled');
        err.name = 'AbortError';
        throw err;
      },
    });
    await runner.initOperatorProject({ workDir, contract: makeContract() });
    await expect(
      runner.verifyAccuracyAndMemory({
        workDir,
        contract: makeContract(),
        frozenDirPath: frozenDir,
      }),
    ).rejects.toThrow(/cancelled/);
  });

  it('ignores a candidate-supplied verifier script', async () => {
    const fx = await setupFixture();
    await fs.writeFile(
      path.join(fx.workDir, 'python', 'verify_double_golden.py'),
      '#!/usr/bin/env python3\nprint("MALICIOUS_ACCEPT_EVERYTHING")\n',
      'utf8',
    );
    const result = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(true);
    expect(fx.sshCommands.every((c) => !c.includes('python/verify_double_golden.py'))).toBe(true);
    const ownVerifier = await fs.readFile(
      path.join(fx.workDir, '.multiops-runner', 'driver', 'verify_double_golden.py'),
      'utf8',
    );
    expect(ownVerifier).not.toContain('MALICIOUS_ACCEPT_EVERYTHING');
    expect(ownVerifier).toContain('MULTIOPS_EXECUTED_CASES=');
  });

  it('fails closed on Stage 3 clean build when profiling produced no valid measurement', async () => {
    const fx = await setupFixture({ profCsv: '' });
    const cleanDir = await createTempDir('multiops-evidence-clean-');
    const result = await fx.runner.runCleanBuildVerification({
      cleanDir,
      sourceDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
      expectedManifestSha256: 'manifest-fixture',
    });
    expect(result.passed).toBe(false);
    expect(result.failedGates).toContain('profiling');
    expect(result.verificationEvidence?.profiling?.validMeasurements).toBe(false);
  });
});

function makeRmsContract(): FrozenSpecContract {
  const base = makeContract();
  return {
    ...base,
    operatorName: 'RmsNorm',
    operatorCategory: 'normalization',
    inputs: [
      { name: 'x', dtype: 'FP16', format: 'ND', targetShapes: [[16, 1024]] },
      { name: 'weight', dtype: 'FP16', format: 'ND', targetShapes: [[1024]] },
    ],
    outputs: [{ name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [[16, 1024]] }],
  };
}

const RMS_CASES = {
  cases: [
    { caseId: 'c0', category: 'normal', inputShapes: { x: [16, 1024], weight: [1024] } },
    { caseId: 'c1', category: 'tail', inputShapes: { x: [33, 4099], weight: [4099] } },
  ],
};

describe('runner-owned execution & provenance (recheck #1/#2/#5/#6)', () => {
  it('never invokes candidate CMake or candidate bench, and profiles the runner-built binary', async () => {
    const fx = await setupFixture();
    await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    await fx.runner.benchmarkAndProfile({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(fx.sshCommands.some((c) => c.includes('cmake -S . -B build'))).toBe(false);
    expect(fx.sshCommands.some((c) => c.includes('./build/multiops_bench'))).toBe(false);
    const fullProfileCmd = fx.sshCommands.find((c) => c.includes('remote_runner.py'));
    expect(fullProfileCmd).toBeDefined();
    const fullRequest = parseRemoteRunnerRequest(fullProfileCmd!);
    expect(fullRequest?.op).toBe('full_profile');
    expect(fullRequest?.benchRel).toBe('.multiops-runner/driver/build/multiops_bench');
  });

  it('rejects profiling when msprof exits non-zero even with a valid CSV', async () => {
    const fx = await setupFixture({ msprofExit: 7 });
    const result = await fx.runner.benchmarkAndProfile({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(false);
    expect(result.toolFailure?.reason).toContain('exited with code 7');
    expect(result.verificationEvidence?.profiling?.status).toBe('unavailable');
  });

  it('rejects sanitizer output that covers only one frozen case', async () => {
    const fx = await setupFixture({ sanitizerExecuted: ['c0'] });
    const result = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(false);
    expect(result.verificationEvidence?.sanitizer?.failureReason).toContain('full frozen case set');
  });

  it('rejects a non-empty executed list with zero accuracy result rows', async () => {
    const fx = await setupFixture({
      accuracyStdout: (executed) =>
        [
          `MULTIOPS_EXECUTED_CASES=${executed.join(',')}`,
          MULTIOPS_JSON_BEGIN_MARKER,
          JSON.stringify({
            passed: true,
            cases: [],
            worstMaxRelError: 0,
            worstMaxAbsError: 0,
            worstRmse: 0,
            worstAbsErrorBalance: 0,
            failedCaseIds: [],
            executedCaseIds: [...executed],
          }),
          MULTIOPS_JSON_END_MARKER,
        ].join('\n'),
    });
    const result = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(false);
    expect(result.verificationEvidence?.accuracy?.toolFailure).toBe(true);
    expect(result.verificationEvidence?.accuracy?.failureReason).toContain('rows');
  });

  it('accepts an explicit legacy ABI v1 RmsNorm project end to end', async () => {
    const fx = await setupFixture({
      contract: makeRmsContract(),
      cases: RMS_CASES,
      abiVersion: 1,
    });
    const result = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeRmsContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(true);
    expect(result.verificationEvidence?.accuracy?.abiVersion).toBe(1);
    expect(result.verificationEvidence?.sanitizer?.abiVersion).toBe(1);
    expect(fx.sshCommands.some((c) => c.includes('--abi-version 1'))).toBe(true);
    // Phase 1 builds only the shared library; the ABI probe happens before the v1 harness
    // is generated and the full build runs, so a v1-only library never fails linking.
    // The first SSH phase performs configure + library-only build + ABI probe together.
    const phase1Index = fx.sshCommands.findIndex(
      (c) => c.includes('cmake --build') && c.includes('--target multiops_op'),
    );
    expect(phase1Index).toBeGreaterThanOrEqual(0);
    expect(fx.sshCommands[phase1Index]).toContain('.multiops-runner/driver');
    expect(fx.sshCommands[phase1Index]).toContain('__MULTIOPS_ABI__');
    const laterBuildIndex = fx.sshCommands.findIndex(
      (c, i) =>
        i > phase1Index &&
        c.includes('cmake --build') &&
        c.includes('.multiops-runner/driver') &&
        !c.includes('--target multiops_op'),
    );
    expect(laterBuildIndex).toBeGreaterThan(phase1Index);
  });

  it('rejects an unknown ABI version before any verification command', async () => {
    const fx = await setupFixture({ abiVersion: 3 });
    const result = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(false);
    expect(result.toolFailure?.reason).toContain('unknown ABI version 3');
    expect(fx.sshCommands.some((c) => c.includes('verify_double_golden.py'))).toBe(false);
  });

  it('returns a structured failure for a frozen manifest that fails ABI admission', async () => {
    const fx = await setupFixture({
      cases: {
        cases: [
          {
            caseId: 'rank9',
            inputShapes: { x: [1, 1, 1, 1, 1, 1, 1, 1, 1], y: [1, 1, 1, 1, 1, 1, 1, 1, 1] },
          },
        ],
      },
    });
    const before = fx.sshCommands.length;
    const result = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(false);
    expect(result.toolFailure?.reason).toContain('ABI admission');
    expect(fx.sshCommands.length).toBe(before);
  });
});

describe('single immutable build & candidate isolation (recheck #3)', () => {
  it('builds the runner driver once per source set and keeps normal/sanitizer artifacts separate', async () => {
    const fx = await setupFixture();
    const cleanDir = await createTempDir('multiops-immutable-clean-');
    const result = await fx.runner.runCleanBuildVerification({
      cleanDir,
      sourceDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
      expectedManifestSha256: 'manifest-fixture',
    });
    expect(result.passed).toBe(true);
    // One phase builds library+probe; one phase builds normal and sanitizer harnesses.
    // verify/profile reuse the cache.
    const buildCommands = fx.sshCommands.filter((c) => c.includes('cmake --build'));
    expect(buildCommands).toHaveLength(2);
    const driverRoot = path.join(cleanDir, '.multiops-runner', 'driver');
    await expect(fs.access(path.join(driverRoot, 'build', 'libmultiops_op.so'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(driverRoot, 'build_san', 'libmultiops_op.so'))).resolves.toBeUndefined();
    const meta = JSON.parse(
      await fs.readFile(path.join(driverRoot, '.build-meta.json'), 'utf8'),
    ) as { abiVersion: number; soSha256: string; sanitizerSoSha256: string };
    expect(meta.abiVersion).toBe(2);
    expect(meta.soSha256).toBeTruthy();
    expect(meta.sanitizerSoSha256).toBeTruthy();
  }, 30_000);

  it('runs candidate-native commands under the configured restricted worker identity', async () => {
    const fx = await setupFixture({ isolation: true });
    await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    await fx.runner.benchmarkAndProfile({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    const candidateCommands = fx.sshCommands.filter(
      (c) =>
        c.includes('__MULTIOPS_ABI__') ||
        c.includes('cmake --build') ||
        c.includes('benchmark_stream_sync.py') ||
        c.includes('mssanitizer') ||
        c.includes('msprof'),
    );
    expect(candidateCommands.length).toBeGreaterThan(0);
    for (const command of candidateCommands) {
      expect(command).toContain("'runuser' '-u' 'multiops-worker' '--'");
    }
    // The trusted verifier parent stays outside the wrapper and only passes the isolation
    // command down to its candidate worker.
    const verifierCommand = fx.sshCommands.find((c) => c.includes('verify_double_golden.py'))!;
    expect(verifierCommand).toContain('__MULTIOPS_REMOTE_STARTED__');
    expect(verifierCommand).toContain('flock -w');
    expect(verifierCommand).toContain('source');
    expect(verifierCommand).not.toContain("'runuser' '-u' 'multiops-worker' '--' 'bash");
    expect(verifierCommand).toContain('--isolation-command');
  }, 30_000);
});

describe('legacy v1 requires trusted project declaration (recheck #8)', () => {
  it('rejects a missing ABI symbol when the project is not declared legacy v1', async () => {
    const fx = await setupFixture({
      contract: makeRmsContract(),
      cases: RMS_CASES,
      abiVersion: 0,
    });
    const result = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeRmsContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(false);
    expect(result.toolFailure?.reason).toContain('not declared as a legacy');
    expect(fx.sshCommands.some((c) => c.includes('verify_double_golden.py'))).toBe(false);
  });

  it('allows a missing ABI symbol only with an explicit legacy v1 declaration', async () => {
    const fx = await setupFixture({
      contract: makeRmsContract(),
      cases: RMS_CASES,
      abiVersion: 0,
      legacyAbiV1: true,
    });
    const result = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeRmsContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(true);
    expect(result.verificationEvidence?.accuracy?.abiVersion).toBe(1);
  });
});

describe('explicit frozen path never falls back (recheck #5)', () => {
  it('rejects a corrupted explicit frozen directory even if the branch has a readable frozen/', async () => {
    const fx = await setupFixture();
    // A readable frozen directory inside the branch worktree.
    await fs.mkdir(path.join(fx.workDir, 'frozen'), { recursive: true });
    await fs.writeFile(
      path.join(fx.workDir, 'frozen', 'test_cases.json'),
      JSON.stringify({ cases: [{ caseId: 'c0', inputShapes: { x: [1024], y: [1024] } }] }),
      'utf8',
    );
    const corrupted = await createTempDir('multiops-corrupt-frozen-');
    await fs.writeFile(
      path.join(corrupted, 'test_cases.json'),
      JSON.stringify({
        cases: [{ caseId: 'bad', inputShapes: { x: [1, 1, 1, 1, 1, 1, 1, 1, 1], y: [1] } }],
      }),
      'utf8',
    );
    const result = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: corrupted,
    });
    expect(result.ok).toBe(false);
    expect(result.toolFailure?.reason).toContain('ABI admission');
  });
});

describe('sanitizer artifact identity is checked before execution (recheck G5 #3)', () => {
  it('refuses to launch mssanitizer when the remote sanitizer library SHA differs', async () => {
    const fx = await setupFixture({
      sanPreflightShaOverride: 'f'.repeat(64),
    });
    const result = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(false);
    expect(result.failureSource).toBe('tool');
    expect(result.toolFailure?.reason).toContain('before execution');
    expect(fx.sshCommands.some((cmd) => cmd.includes('mssanitizer'))).toBe(false);
  });

  it('rejects a registered R1 sanitizer identity before the verifier or sanitizer starts', async () => {
    const fx = await setupFixture();
    const result = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
      expectedArtifactIdentity: { sanitizerArtifactSha256: '0'.repeat(64) },
    });
    expect(result.ok).toBe(false);
    expect(result.failureSource).toBe('tool');
    expect(result.toolFailure?.reason).toContain('R2 artifact identity');
    expect(fx.sshCommands.some((cmd) => cmd.includes('verify_double_golden.py'))).toBe(false);
    expect(fx.sshCommands.some((cmd) => cmd.includes('mssanitizer'))).toBe(false);
  });
});

describe('remote device job deadline and cancellation quarantine (recheck G5 #5)', () => {
  it('does not hand a device to the next evaluation until the cancelled job is confirmed gone', async () => {
    const controller = new AbortController();
    const fx = await setupFixture({
      abortVerifierWith: () => controller.abort('user cancelled'),
      recoveryExit: 42,
    });
    await expect(
      fx.runner.verifyAccuracyAndMemory({
        workDir: fx.workDir,
        contract: makeContract(),
        frozenDirPath: fx.frozenDir,
        signal: controller.signal,
      }),
    ).rejects.toBeTruthy();

    const executedBefore = fx.sshCommands.filter((cmd) =>
      cmd.includes('verify_double_golden.py'),
    ).length;
    expect(executedBefore).toBe(1);

    const second = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(second.ok).toBe(false);
    expect(second.toolFailure?.reason).toContain('quarantined');
    expect(
      fx.sshCommands.filter((cmd) => cmd.includes('verify_double_golden.py')),
    ).toHaveLength(executedBefore);
  });

  it.each(['timeout', 'disconnect'] as const)(
    'quarantines a device after a transport %s without a definitive remote exit',
    async (failure) => {
      const fx = await setupFixture({
        verifyTransportFailure: failure,
        recoveryExit: 42,
      });
      const first = await fx.runner.verifyAccuracyAndMemory({
        workDir: fx.workDir,
        contract: makeContract(),
        frozenDirPath: fx.frozenDir,
      });
      expect(first.ok).toBe(false);
      expect(first.failureSource).toBe('tool');

      const verifierCommandsBefore = fx.sshCommands.filter((cmd) =>
        cmd.includes('verify_double_golden.py'),
      ).length;
      expect(verifierCommandsBefore).toBe(1);

      const second = await fx.runner.verifyAccuracyAndMemory({
        workDir: fx.workDir,
        contract: makeContract(),
        frozenDirPath: fx.frozenDir,
      });
      expect(second.ok).toBe(false);
      expect(
        fx.sshCommands.filter((cmd) => cmd.includes('verify_double_golden.py')),
      ).toHaveLength(verifierCommandsBefore);
    },
  );

  it('self-heals a stale dead-PID marker and clears device/directory quarantine once recovery reports idle', async () => {
    let recoveryCalls = 0;
    const fx = await setupFixture({
      verifyTransportFailure: (attempt) => (attempt === 1 ? 'timeout' : undefined),
      recoveryExit: () => {
        recoveryCalls += 1;
        return recoveryCalls === 1 ? 42 : 0;
      },
    });
    const first = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(first.ok).toBe(false);
    expect(first.failureSource).toBe('tool');

    const recoveryCommands = fx.sshCommands.filter((cmd) => cmd.includes('flock -n'));
    expect(recoveryCommands.length).toBeGreaterThanOrEqual(1);
    const recoveryScript = decodeQuoteEscapes(recoveryCommands[0]!);
    const killIdx = recoveryScript.indexOf('kill -KILL');
    const killZeroIdx = recoveryScript.indexOf('kill -0 "-$pid"');
    const flockIdx = recoveryScript.indexOf('flock -n', killZeroIdx);
    const rmIdx = recoveryScript.indexOf('rm -f', flockIdx);
    expect(killIdx).toBeGreaterThan(-1);
    expect(killZeroIdx).toBeGreaterThan(killIdx);
    expect(recoveryScript).toContain('kill -0 "$pid"');
    expect(flockIdx).toBeGreaterThan(killZeroIdx);
    expect(rmIdx).toBeGreaterThan(flockIdx);
    expect(recoveryScript).toContain('exit 42');
    expect(recoveryScript).toContain('exit 43');
    expect(recoveryScript).toContain(
      'if [ -z "$pid" ] || ( ! kill -0 "-$pid" 2>/dev/null && ! kill -0 "$pid" 2>/dev/null ); then',
    );
    expect(recoveryScript.slice(flockIdx, rmIdx)).toContain('then');

    const second = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(second.ok).toBe(true);
    expect(
      fx.sshCommands.filter((cmd) => cmd.includes('verify_double_golden.py')),
    ).toHaveLength(2);
    expect(recoveryCalls).toBeGreaterThanOrEqual(3);
  });

  it('keeps the device quarantined when the dead-PID recovery still reports a busy lock', async () => {
    const fx = await setupFixture({
      verifyTransportFailure: 'timeout',
      recoveryExit: 43,
    });
    const first = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(first.ok).toBe(false);
    const second = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(second.ok).toBe(false);
    expect(second.toolFailure?.reason).toContain('quarantined');
    expect(
      fx.sshCommands.filter((cmd) => cmd.includes('verify_double_golden.py')),
    ).toHaveLength(1);
  });
});

describe('profiling coverage / CPU fallback / legacy contract failure (recheck #4/#8)', () => {
  it('rejects when msprof measured fewer cases than the Python benchmark', async () => {
    const fx = await setupFixture({ msprofFailCase: 'c1' });
    const result = await fx.runner.benchmarkAndProfile({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(false);
    expect(result.toolFailure?.reason).toContain('no valid op_summary measurement for case c1');
    expect(result.verificationEvidence?.profiling?.measuredCaseIds).toEqual(['c0']);
  });

  it('rejects a profile run that completed a different case than requested', async () => {
    const fx = await setupFixture({ msprofExecuted: ['cX'] });
    const result = await fx.runner.benchmarkAndProfile({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(false);
    expect(result.toolFailure?.reason).toContain('actually completed [cX]');
    expect(result.verificationEvidence?.profiling?.measuredCaseIds).toEqual([]);
  });

  it('rejects a single profiler run that completes multiple cases', async () => {
    const fx = await setupFixture({ msprofExecuted: ['c0', 'c1'] });
    const result = await fx.runner.benchmarkAndProfile({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(false);
    expect(result.toolFailure?.reason).toContain('actually completed [c0,c1]');
  });

  it('uses the manifest primary case and device-event medians as the timing authority', async () => {
    const fx = await setupFixture({ msprofLatencyByCase: { c0: 90, c1: 999 } });
    const result = await fx.runner.benchmarkAndProfile({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(true);
    // The CSV diagnostics report 90/999 us, but the validated device-event samples
    // ([10, 11] us for the primary case) must remain the sole timing authority.
    expect(result.perCaseLatenciesUs).toMatchObject({ c0: 10.5, c1: 10.5 });
    expect(result.primaryShapeLatencyUs).toBeCloseTo(10.5, 4);
    expect(result.profiling.medianLatencyUs).toBeCloseTo(10.5, 4);
    expect(result.roofline.speedup).toBeCloseTo(1, 4);
    expect(result.timing?.method).toBe('npu_event');
  });

  it('rejects a benchmark that does not report NPU-event timing for the manifest primary', async () => {
    const hostTiming = await setupFixture({ benchTimingMethod: 'host_sync' });
    const hostResult = await hostTiming.runner.benchmarkAndProfile({
      workDir: hostTiming.workDir,
      contract: makeContract(),
      frozenDirPath: hostTiming.frozenDir,
    });
    expect(hostResult.ok).toBe(false);
    expect(hostResult.toolFailure?.reason).toContain('NPU device event');

    const wrongPrimary = await setupFixture({ benchTimingPrimaryCaseId: 'c1' });
    const primaryResult = await wrongPrimary.runner.benchmarkAndProfile({
      workDir: wrongPrimary.workDir,
      contract: makeContract(),
      frozenDirPath: wrongPrimary.frozenDir,
    });
    expect(primaryResult.ok).toBe(false);
    expect(primaryResult.toolFailure?.reason).toContain('primary case');
  });

  it('rejects a CPU fallback in real-device verification', async () => {
    const fx = await setupFixture({ accuracyDevice: 'cpu' });
    const result = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(false);
    expect(result.toolFailure?.reason).toContain('fell back to CPU');
  });

  it('turns an unsupported legacy v1 contract into a structured failure', async () => {
    const fx = await setupFixture({
      // VectorAdd is not a RmsNorm v1 contract even though the legacy symbol is absent.
      abiVersion: 0,
      legacyAbiV1: true,
    });
    const result = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(false);
    expect(result.toolFailure?.reason).toContain('legacy ABI v1 contract is not supported');
    expect(fx.sshCommands.some((c) => c.includes('verify_double_golden.py'))).toBe(false);
  });
});

describe('Stage 2 MCP profile forwards the task frozen directory (recheck #5)', () => {
  it('passes frozenDirPath through the MCP relay instead of using the branch ./frozen', async () => {
    const { ScopedMcpToolDispatcher } = await import('../src/index.js');
    const workDir = await createTempDir('multiops-mcp-frozen-');
    const frozenDir = await createTempDir('multiops-mcp-frozen-src-');
    const seen: Array<string | undefined> = [];
    const fakePort = {
      kind: 'mock' as const,
      async initOperatorProject() {
        throw new Error('unused');
      },
      async build() {
        throw new Error('unused');
      },
      async verifyAccuracyAndMemory() {
        throw new Error('unused');
      },
      async benchmarkAndProfile(req: { frozenDirPath?: string }) {
        seen.push(req.frozenDirPath);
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
            primaryBottleneck: 'compute_vector' as const,
          },
          roofline: {
            speedup: 1.2,
            gainOpt: 1,
            etaHw: 0.5,
            computeUtil: 0.5,
            bandwidthUtil: 0.2,
            achievedOpsPerSec: 1,
            achievedBytesPerSec: 1,
            operationalIntensity: 1,
            ridgePoint: 1,
            regime: 'compute_bound' as const,
          },
          samplesUs: [5],
          warmupRuns: 1,
          repeatRuns: 1,
          durationMs: 1,
          rawLog: 'ok',
        };
      },
      async runCleanBuildVerification() {
        throw new Error('unused');
      },
    };
    const { NpuDeviceLeaseManager } = await import('../src/index.js');
    const dispatcher = new ScopedMcpToolDispatcher({
      taskId: 'task-mcp-frozen',
      branchId: 'arch-0',
      worktreePath: workDir,
      contract: makeContract(),
      maxEvalQuota: 2,
      allowRag: false,
      port: fakePort as never,
      leaseManager: new NpuDeviceLeaseManager({ deviceIds: [0] }),
      frozenDirPath: frozenDir,
    });
    const res = (await dispatcher.invoke('ascend_profile', {})) as { ok: boolean };
    expect(res.ok).toBe(true);
    expect(seen).toEqual([frozenDir]);
  }, 30_000);
});

describe('SSH handshake budgets', () => {
  it('keeps cold and warm verify/profile call counts within the planned budget', async () => {
    const fx = await setupFixture();
    let result = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(true);
    expect(fx.sshCommands).toHaveLength(9); // cold full verify + sanitizer
    fx.sshCommands.length = 0;

    result = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(true);
    expect(fx.sshCommands).toHaveLength(4); // warm full verify + sanitizer
    fx.sshCommands.length = 0;

    result = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
      smokeOnly: true,
      maxRung: 'rung1_smoke',
    });
    expect(result.ok).toBe(true);
    expect(fx.sshCommands).toHaveLength(3); // warm smoke
    fx.sshCommands.length = 0;

    const profile = await fx.runner.benchmarkAndProfile({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(profile.ok).toBe(true);
    expect(fx.sshCommands).toHaveLength(3); // cache probe + frozen sync + single remote_runner full_profile SSH
    fx.sshCommands.length = 0;

    const cold = await setupFixture();
    const smoke = await cold.runner.verifyAccuracyAndMemory({
      workDir: cold.workDir,
      contract: makeContract(),
      frozenDirPath: cold.frozenDir,
      smokeOnly: true,
      maxRung: 'rung1_smoke',
    });
    expect(smoke.ok).toBe(true);
    expect(cold.sshCommands).toHaveLength(8); // cold smoke
    cold.sshCommands.length = 0;
    const coldProfileFx = await setupFixture();
    const coldProfile = await coldProfileFx.runner.benchmarkAndProfile({
      workDir: coldProfileFx.workDir,
      contract: makeContract(),
      frozenDirPath: coldProfileFx.frozenDir,
    });
    expect(coldProfile.ok).toBe(true);
    expect(coldProfileFx.sshCommands).toHaveLength(8); // cold driver build + single remote_runner full_profile SSH
  });
});

describe('SSH pre-connection retry', () => {
  it('retries only clear pre-connection failures and preserves started-device semantics', async () => {
    const workDir = await createTempDir('multiops-ssh-retry-');
    await fs.mkdir(path.join(workDir, 'op_kernel'), { recursive: true });
    await fs.writeFile(path.join(workDir, 'op_kernel', 'k.cpp'), '// k\n', 'utf8');
    const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x01]);
    const sha = createHash('sha256').update(ELF).digest('hex');
    let attempts = 0;
    const runner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@fake-a5',
      commandExecutor: async (req) => {
        if (req.command === 'tar') {
          return {
            exitCode: 0,
            stdout: '',
            stderr: '',
            stdoutBuffer: Buffer.from('tar'),
            durationMs: 1,
          };
        }
        attempts += 1;
        if (attempts <= 2) {
          return {
            exitCode: 255,
            stdout: '',
            stderr: 'ssh: connect to host fake-a5 port 22: Connection timed out',
            durationMs: 1,
          };
        }
        const cmd = req.args.at(-1) ?? '';
        if (cmd.includes('__MULTIOPS_ARTIFACT_SHA__')) {
          return {
            exitCode: 0,
            stdout: '',
            stdoutBuffer: ELF,
            stderr: `__MULTIOPS_ARTIFACT_SHA__${sha}\n`,
            durationMs: 1,
          };
        }
        return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1 };
      },
    });
    const build = await runner.build({ workDir, timeoutMs: 10_000 });
    expect(build.ok).toBe(true);
    expect(attempts).toBeGreaterThanOrEqual(4); // two retries + successful upload/build/pull
  }, 30_000);
});

describe('trusted driver cache survives candidate source snapshots (recheck G5 #4)', () => {
  it('keeps verify working after an intervening ordinary build replaces the source tree', async () => {
    const fx = await setupFixture();
    const contract = makeContract();
    const first = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract,
      frozenDirPath: fx.frozenDir,
    });
    expect(first.ok).toBe(true);
    const trustedBuildsBefore = fx.sshCommands.filter(
      (cmd) => cmd.includes('.multiops-runner/driver') && cmd.includes('cmake --build'),
    ).length;

    const rebuilt = await fx.runner.build({
      workDir: fx.workDir,
      operatorName: contract.operatorName,
      clean: true,
    });
    expect(rebuilt.ok).toBe(true);

    const second = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract,
      frozenDirPath: fx.frozenDir,
    });
    expect(second.ok).toBe(true);
    expect(second.accuracy.passed).toBe(true);
    const trustedBuildsAfter = fx.sshCommands.filter(
      (cmd) => cmd.includes('.multiops-runner/driver') && cmd.includes('cmake --build'),
    ).length;
    expect(trustedBuildsAfter).toBe(trustedBuildsBefore);
    // Ordinary candidate builds target the source snapshot, never the trusted cache.
    const candidateBuild = fx.sshCommands.find(
      (cmd) => cmd.includes('cmake -S') && !cmd.includes('.multiops-runner/driver'),
    );
    expect(candidateBuild).toBeDefined();
    expect(candidateBuild).not.toContain('.trusted-drivers');
  });

  it('isolates two worktrees with the same build key during concurrent verify', async () => {
    const fx = await setupFixture();
    const secondWorkDir = await createTempDir('multiops-evidence-work-b-');
    const contract = makeContract();
    // Populate A's trusted cache and local registration first.
    const warm = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract,
      frozenDirPath: fx.frozenDir,
      deviceEnv: { ASCEND_RT_VISIBLE_DEVICES: '0' },
    });
    expect(warm.ok).toBe(true);
    fx.sshCommands.length = 0;

    const [aAgain, bCold] = await Promise.all([
      fx.runner.verifyAccuracyAndMemory({
        workDir: fx.workDir,
        contract,
        frozenDirPath: fx.frozenDir,
        deviceEnv: { ASCEND_RT_VISIBLE_DEVICES: '0' },
      }),
      fx.runner.verifyAccuracyAndMemory({
        workDir: secondWorkDir,
        contract,
        frozenDirPath: fx.frozenDir,
        deviceEnv: { ASCEND_RT_VISIBLE_DEVICES: '1' },
      }),
    ]);
    expect(aAgain.ok).toBe(true);
    expect(bCold.ok).toBe(true);
    const trustedRoots = new Set(
      fx.sshCommands
        .map((cmd) => /\.trusted-drivers\/([0-9a-f]{12})\//.exec(cmd)?.[1])
        .filter((value): value is string => value !== undefined),
    );
    expect(trustedRoots.size).toBe(2);
  });
});

describe('immutable cache re-validation (recheck #2)', () => {
  it('rebuilds when a registered artifact byte changes instead of trusting the cache', async () => {
    const fx = await setupFixture();
    const cleanDir = await createTempDir('multiops-cache-tamper-');
    await fx.runner.runCleanBuildVerification({
      cleanDir,
      sourceDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
      expectedManifestSha256: 'manifest-fixture',
    });
    const buildsBefore = fx.sshCommands.filter((c) => c.includes('cmake --build')).length;
    const driverSo = path.join(cleanDir, '.multiops-runner', 'driver', 'build', 'libmultiops_op.so');
    await fs.writeFile(driverSo, 'TAMPERED_BYTES');
    await fx.runner.verifyAccuracyAndMemory({
      workDir: cleanDir,
      contract: makeContract(),
      frozenDirPath: path.join(cleanDir, 'frozen'),
    });
    const buildsAfter = fx.sshCommands.filter((c) => c.includes('cmake --build')).length;
    expect(buildsAfter).toBeGreaterThan(buildsBefore);
    const meta = JSON.parse(
      await fs.readFile(path.join(cleanDir, '.multiops-runner', 'driver', '.build-meta.json'), 'utf8'),
    ) as { soSha256: string };
    // Fake build pulls the pristine ELF bytes again, so the registry is refreshed.
    expect(meta.soSha256).toBe(ELF_SHA);
  }, 30_000);
});

describe('build failure source classification (recheck #6)', () => {
  async function cleanWith(fx: Awaited<ReturnType<typeof setupFixture>>) {
    const cleanDir = await createTempDir('multiops-build-source-');
    return fx.runner.runCleanBuildVerification({
      cleanDir,
      sourceDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
      expectedManifestSha256: 'manifest-fixture',
    });
  }

  it('classifies build timeouts and SSH disconnects as tool failures', async () => {
    const timeoutFx = await setupFixture({
      driverBuildFailure: { exitCode: 124, stderr: '', timedOut: true },
    });
    const timeoutRes = await cleanWith(timeoutFx);
    expect(timeoutRes.passed).toBe(false);
    expect(timeoutRes.failureSource).toBe('tool');

    const disconnectFx = await setupFixture({
      driverBuildFailure: { exitCode: 255, stderr: 'Connection closed by remote host' },
    });
    const disconnectRes = await cleanWith(disconnectFx);
    expect(disconnectRes.passed).toBe(false);
    expect(disconnectRes.failureSource).toBe('tool');
  });

  it('classifies a real compiler diagnostic as a candidate failure', async () => {
    const fx = await setupFixture({
      driverBuildFailure: {
        exitCode: 1,
        stderr: 'op_kernel/vector_add.cpp:12:5: error: use of undeclared identifier "tileLen"',
      },
    });
    const res = await cleanWith(fx);
    expect(res.passed).toBe(false);
    expect(res.failureSource).toBe('candidate');
  });

  it('classifies missing CANN SDK headers and linker dependencies as tool failures', async () => {
    const sdkFx = await setupFixture({
      driverBuildFailure: {
        exitCode: 1,
        stderr: "op_kernel/vector_add.cpp:1:10: fatal error: 'kernel_operator.h' file not found\n#include \"kernel_operator.h\"",
      },
    });
    expect((await cleanWith(sdkFx)).failureSource).toBe('tool');

    const linkerFx = await setupFixture({
      driverBuildFailure: {
        exitCode: 1,
        stderr: 'ld.lld: error: undefined reference to `aclrtSynchronizeStream`',
      },
    });
    expect((await cleanWith(linkerFx)).failureSource).toBe('tool');
  });
});

describe('worker isolation is optional (lab/default mode)', () => {
  it('runs a normal candidate build when no isolation command is configured', async () => {
    const workDir = await createTempDir('multiops-no-isolation-');
    const calls: string[] = [];
    const runner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@a5-host',
      commandExecutor: async (req) => {
        if (req.command === 'tar') {
          return { exitCode: 0, stdout: '', stderr: '', stdoutBuffer: Buffer.from('tar'), durationMs: 1 };
        }
        calls.push(`${req.command} ${req.args.join(' ')}`);
        return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1 };
      },
    });
    const result = await runner.build({ workDir, contract: makeContract() });
    expect(calls.some((call) => call.includes('cmake -S'))).toBe(true);
    expect(result.diagnostics.some((d) => d.code === 'ISOLATION_REQUIRED')).toBe(false);
  });
});

describe('child identity fields are mandatory (recheck #2)', () => {
  it('rejects a verifier report that omits its ABI version', async () => {
    const fx = await setupFixture({
      skipIdentityMerge: true,
      accuracyStdout: (executed) => {
        const payload = {
          passed: true,
          cases: executed.map((caseId) => ({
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
          worstMaxRelError: 0,
          worstMaxAbsError: 0,
          worstRmse: 0,
          worstAbsErrorBalance: 0,
          failedCaseIds: [],
          executedCaseIds: [...executed],
          device: 'npu:0',
          soSha256: ELF_SHA,
          manifestSha256: MANIFEST_SHA,
        };
        return `MULTIOPS_EXECUTED_CASES=${executed.join(',')}\n__MULTIOPS_JSON_BEGIN__\n${JSON.stringify(payload)}\n__MULTIOPS_JSON_END__`;
      },
    });
    const result = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(false);
    expect(result.verificationEvidence?.accuracy?.toolFailure).toBe(true);
  });
});

describe('cache registration binds the frozen manifest (recheck #2)', () => {
  it('rebuilds when the frozen manifest changes even if sources are unchanged', async () => {
    const fx = await setupFixture();
    const cleanDir = await createTempDir('multiops-cache-manifest-');
    await fx.runner.runCleanBuildVerification({
      cleanDir,
      sourceDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
      expectedManifestSha256: 'manifest-fixture',
    });
    const before = fx.sshCommands.filter((c) => c.includes('cmake --build')).length;
    const manifestPath = path.join(cleanDir, 'frozen', 'manifest.sha256');
    await fs.writeFile(manifestPath, `${MANIFEST_CONTENT}extra\n`, 'utf8');
    await fx.runner.verifyAccuracyAndMemory({
      workDir: cleanDir,
      contract: makeContract(),
      frozenDirPath: path.join(cleanDir, 'frozen'),
    });
    const after = fx.sshCommands.filter((c) => c.includes('cmake --build')).length;
    expect(after).toBeGreaterThan(before);
  }, 30_000);
});

describe('transport precedence and candidate compile preservation', () => {
  it('keeps partial compile diagnostics as tool failures when the transport times out', async () => {
    const fx = await setupFixture({
      driverBuildFailure: {
        exitCode: 124,
        timedOut: true,
        stderr:
          'op_kernel/softmax_kernel.cpp:42:7: error: use of undeclared identifier "tile" ssh: connect to host a5 port 22: Connection timed out',
      },
    });
    const cleanDir = await createTempDir('multiops-partial-diag-');
    const res = await fx.runner.runCleanBuildVerification({
      cleanDir,
      sourceDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
      expectedManifestSha256: 'manifest-fixture',
    });
    expect(res.passed).toBe(false);
    expect(res.failureSource).toBe('tool');
    expect(res.failedGates).toEqual(['clean_build']);
  });

  it('preserves a definite candidate compile failure when verify reuses the driver result', async () => {
    const fx = await setupFixture({
      driverBuildFailure: {
        exitCode: 1,
        stderr:
          'op_kernel/softmax_kernel.cpp:42:7: error: use of undeclared identifier "tile"',
      },
    });
    const result = await fx.runner.verifyAccuracyAndMemory({
      workDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
    });
    expect(result.ok).toBe(false);
    expect(result.failureSource).toBe('candidate');
    expect(result.failurePhase).toBe('compile');
    expect(result.failureExitCode).toBe(1);
    expect(result.compileDiagnostics?.some((d) => d.line === 42)).toBe(true);
    expect(result.toolFailure).toBeUndefined();
    expect(result.rawLog).toContain('softmax_kernel.cpp');
  });

  it('keeps real Ascend C API/namespace errors as candidate failures', async () => {
    const fx = await setupFixture({
      driverBuildFailure: {
        exitCode: 1,
        stderr:
          "op_kernel/softmax_kernel.cpp:42:7: error: no member named 'NotARealAPI' in namespace 'AscendC'",
      },
    });
    const res = await fx.runner.runCleanBuildVerification({
      cleanDir: await createTempDir('multiops-ascendc-api-'),
      sourceDir: fx.workDir,
      contract: makeContract(),
      frozenDirPath: fx.frozenDir,
      expectedManifestSha256: 'manifest-fixture',
    });
    expect(res.failureSource).toBe('candidate');
  });
});
