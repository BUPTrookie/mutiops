import { execFileSync } from 'node:child_process';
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
  buildRemoteRunnerScript,
  MockAscendToolchainRunner,
  MULTIOPS_JSON_BEGIN_MARKER,
  MULTIOPS_JSON_END_MARKER,
  REMOTE_RUNNER_VERSION,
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

function makeContract(overrides: Partial<FrozenSpecContract> = {}): FrozenSpecContract {
  return {
    schemaVersion: '1.0',
    taskId: 'task-remote-runner',
    operatorName: 'VectorAdd',
    operatorCategory: 'elementwise',
    mathSpec: 'z = x + y',
    inputs: [
      { name: 'x', dtype: 'FP16', format: 'ND', targetShapes: [[16, 1024]] },
      { name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [[16, 1024]] },
    ],
    outputs: [{ name: 'z', dtype: 'FP16', format: 'ND', targetShapes: [[16, 1024]] }],
    attributes: {},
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

function decodeShellQuoteEscapes(command: string): string {
  let current = command;
  for (let depth = 0; depth < 10; depth += 1) {
    const next = current.replace(/'\\''/g, "'");
    if (next === current) break;
    current = next;
  }
  return current;
}

function parseRemoteRunnerRequest(command: string): Record<string, unknown> | undefined {
  const decoded = decodeShellQuoteEscapes(command);
  const match = /__MULTIOPS_RUNNER_JSON__'\n([\s\S]*?)\n__MULTIOPS_RUNNER_JSON__/.exec(decoded);
  if (!match) return undefined;
  try {
    return JSON.parse(match[1]!) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function parseRemoteRunnerStdin(
  stdin: Buffer | string | undefined,
): Record<string, unknown> | undefined {
  const raw = Buffer.isBuffer(stdin) ? stdin.toString('utf8') : stdin;
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined;
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function remoteRunnerMarker(payload: unknown): string {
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

function makeDeterminism(): Record<string, unknown> {
  const patterns = ['zero', 'dirty_nan', 'dirty_magic', 'dirty_nan', 'zero'];
  const hash = (caseId: string, idx: number): string =>
    createHash('sha256').update(`${caseId}:${idx}`).digest('hex');
  return {
    passed: true,
    runs: 5,
    resetPatterns: patterns,
    casesChecked: 2,
    mismatchedCaseIds: [],
    perCaseHashes: {
      c0: patterns.map((_, idx) => hash('c0', idx)),
      c1: patterns.map((_, idx) => hash('c1', idx)),
    },
  };
}

interface FixtureOptions {
  onRemoteRunner: (request: Record<string, unknown>) => Record<string, unknown>;
  onVerify?: () => string;
  goldenScript?: string;
}

async function createFixture(options: FixtureOptions): Promise<{
  workDir: string;
  frozenDir: string;
  contract: FrozenSpecContract;
  runner: SshRemoteCannToolchainRunner;
  sshCommands: string[];
  runnerRequests: Record<string, unknown>[];
  uploadedRunnerSources: string[];
}> {
  const workDir = await createTempDir('multiops-remote-runner-work-');
  const frozenDir = await createTempDir('multiops-remote-runner-frozen-');
  await fs.mkdir(path.join(workDir, 'op_kernel'), { recursive: true });
  await fs.writeFile(path.join(workDir, 'op_kernel', 'vector_add.cpp'), '// kernel\n', 'utf8');
  await fs.writeFile(path.join(workDir, 'CMakeLists.txt'), 'project(multiops)\n', 'utf8');
  await fs.writeFile(path.join(frozenDir, 'manifest.sha256'), MANIFEST_CONTENT, 'utf8');
  await fs.writeFile(
    path.join(frozenDir, 'test_cases.json'),
    JSON.stringify({
      cases: [
        { caseId: 'c0', category: 'normal', inputShapes: { x: [16, 1024], y: [16, 1024] } },
        { caseId: 'c1', category: 'tail', inputShapes: { x: [33, 4099], y: [33, 4099] } },
      ],
    }),
    'utf8',
  );
  await fs.writeFile(
    path.join(frozenDir, 'golden_reference.py'),
    options.goldenScript ?? 'def compute_golden(x, y): return x + y\n',
    'utf8',
  );
  const contract = makeContract();
  const sshCommands: string[] = [];
  const runnerRequests: Record<string, unknown>[] = [];
  const uploadedRunnerSources: string[] = [];
  const executor: SshCommandExecutor = async (req: SshExecRequest) => {
    if (req.command === 'tar') {
      return {
        exitCode: 0,
        stdout: 'TAR_BYTES',
        stderr: '',
        stdoutBuffer: Buffer.from('TAR_BYTES'),
        durationMs: 1,
      };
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
    if (cmd.includes('__MULTIOPS_ABI__')) {
      return { exitCode: 0, stdout: '__MULTIOPS_ABI__{"v":2}', stderr: '', durationMs: 1 };
    }
    if (cmd.includes('remote_runner.py')) {
      if (cmd.includes('cat >') && !cmd.includes('--stdin')) {
        uploadedRunnerSources.push(
          Buffer.isBuffer(req.stdin) ? req.stdin.toString('utf8') : String(req.stdin ?? ''),
        );
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
      }
      const request = parseRemoteRunnerRequest(cmd) ?? parseRemoteRunnerStdin(req.stdin);
      if (request === undefined) {
        return { exitCode: 1, stdout: '', stderr: 'invalid remote runner request', durationMs: 1 };
      }
      runnerRequests.push(request);
      return {
        exitCode: 0,
        stdout: remoteRunnerMarker(options.onRemoteRunner(request)),
        stderr: '',
        durationMs: 2,
      };
    }
    if (cmd.includes('verify_double_golden.py')) {
      return {
        exitCode: 0,
        stdout:
          options.onVerify?.() ??
          `MULTIOPS_EXECUTED_CASES=c0,c1\n${MULTIOPS_JSON_BEGIN_MARKER}\n${JSON.stringify(makeAccuracy())}\n${MULTIOPS_JSON_END_MARKER}`,
        stderr: `__MULTIOPS_SAN_PRE_SHA__${ELF_SHA}\n`,
        durationMs: 2,
      };
    }
    if (
      cmd.includes('libmultiops_op.so') &&
      cmd.includes('cat ') &&
      !cmd.includes('msprof') &&
      !cmd.includes('mssanitizer')
    ) {
      return {
        exitCode: 0,
        stdout: ELF_BYTES.toString('latin1'),
        stderr: '',
        stdoutBuffer: ELF_BYTES,
        durationMs: 1,
      };
    }
    if (
      cmd.includes('sha256sum') &&
      !cmd.includes('verify_double_golden') &&
      !cmd.includes('mssanitizer') &&
      !cmd.includes('msprof')
    ) {
      return { exitCode: 0, stdout: `${ELF_SHA}\n`, stderr: '', durationMs: 1 };
    }
    return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1 };
  };
  const runner = new SshRemoteCannToolchainRunner({
    sshTarget: 'user@ascend-host.example',
    workerIsolationCommand: ['true'],
    commandExecutor: executor,
  });
  return {
    workDir,
    frozenDir,
    contract,
    runner,
    sshCommands,
    runnerRequests,
    uploadedRunnerSources,
  };
}

const HARDWARE_CSVS = {
  opBasicInfoCsv: [
    'Op Name,Op Type,Task Duration(us),Block Dim,Current Freq(MHz),Rated Freq(MHz)',
    'vector_add_kernel,AI_VECTOR_CORE,6.0,32,1650,1800',
  ].join('\n'),
  pipeUtilizationCsv: [
    'block_id,aiv_time_us,aiv_mte1_active_bw(GB/s),aiv_mte2_active_bw(GB/s),aic_fixpipe_active_bw(GB/s),aic_fixpipe_ratio,aiv_vec_ratio,aiv_scalar_wait_time(us)',
    '0,6.0,25,120,18,0.15,0.6,1.2',
    '1,7.5,35,140,22,0.25,0.7,1.8',
  ].join('\n'),
  resourceConflictCsv: [
    'block_id,aiv_vec_bank_cflt_ratio,aiv_vec_bankgroup_cflt_ratio,aiv_vec_wait_ratio',
    '0,0.08,0.09,0.12',
  ].join('\n'),
  memoryUbCsv: ['block_id,aiv_ub_read_bw_vector(GB/s)', '0,150'].join('\n'),
  l2CacheCsv: [
    'block_id,aiv_read_hit_rate,aiv_write_hit_rate,aiv_total_hit_rate',
    '0,82,61,72',
  ].join('\n'),
  memoryCsv: ['block_id,gm_read_bytes,gm_write_bytes', '0,8388608,4194304'].join('\n'),
  memoryL0Csv: [
    'block_id,aic_l1_read_bw_gb_s,aic_l1_write_bw_gb_s,aic_l0a_read_bw_gb_s,aic_l0b_read_bw_gb_s,aic_l0c_read_bw_gb_s,aic_l0c_write_bw_gb_s',
    '0,180,90,240,220,60,75',
  ].join('\n'),
  arithmeticCsv: ['block_id,aiv_vec_fp16_ratio', '0,0.55'].join('\n'),
};

describe('remote_runner.py script', () => {
  it('is valid Python syntax when an interpreter is available and covers all five ops', async () => {
    const script = buildRemoteRunnerScript();
    expect(REMOTE_RUNNER_VERSION).toBe('11');
    for (const op of [
      'fast_profile',
      'full_profile',
      'vendor_baseline',
      'sanitizer_suite',
      'sim_profile',
    ]) {
      expect(script).toContain(op);
    }
    expect(script).toContain('__MULTIOPS_JSON_BEGIN__');
    expect(script).toContain('__MULTIOPS_JSON_END__');
    expect(script).toContain('compute_vendor_baseline');
    expect(script).toContain('DEFAULT_SIM_TRACE_MAX_BYTES = 8 * 1024 * 1024');
    expect(script).toContain('--timeout=');
    expect(script).toContain('PMSampling,Overhead');
    expect(script).toContain('collectSource');
    expect(script).toContain('coldCache');

    let pythonBin: string | undefined;
    for (const candidate of ['python', 'python3']) {
      try {
        execFileSync(candidate, ['--version'], { stdio: 'ignore' });
        pythonBin = candidate;
        break;
      } catch {
        // Try next interpreter.
      }
    }
    if (pythonBin !== undefined) {
      const tmpDir = await createTempDir('multiops-remote-runner-pycompile-');
      const scriptPath = path.join(tmpDir, 'remote_runner.py');
      await fs.writeFile(scriptPath, script, 'utf8');
      execFileSync(pythonBin, ['-m', 'py_compile', scriptPath], { stdio: 'pipe' });
    }
  });

  it('fast_profile runs one lightweight primary-case msprof and keeps ok when msprof fails', async () => {
    const script = buildRemoteRunnerScript();
    const fastBody = script.slice(
      script.indexOf('def _op_fast_profile(req):'),
      script.indexOf('def _op_full_profile(req):'),
    );
    expect(fastBody).toContain('"msprof"');
    expect(fastBody).toContain('"--output=" + fast_dir');
    expect(fastBody).toContain('"--aic-metrics=PipeUtilization"');
    expect(fastBody).toContain('"--task-time=on"');
    expect(fastBody).toContain('"--export=on"');
    expect(fastBody).toContain('"--summary-format=csv"');
    expect(fastBody).toContain('"fastMsprof"');
    expect(fastBody).not.toContain('"op",');
    expect(fastBody).not.toContain('vendor_baseline');
    expect(fastBody).not.toContain('compareVendorBaseline');
    expect(fastBody).not.toContain('"Source"');

    let pythonBin: string | undefined;
    for (const candidate of ['python', 'python3']) {
      try {
        execFileSync(candidate, ['--version'], { stdio: 'ignore' });
        pythonBin = candidate;
        break;
      } catch {
        // Try next interpreter.
      }
    }
    if (pythonBin === undefined) {
      return;
    }
    const tmpDir = await createTempDir('multiops-remote-runner-fast-');
    const scriptPath = path.join(tmpDir, 'remote_runner.py');
    await fs.writeFile(scriptPath, script, 'utf8');
    const soPath = path.join(tmpDir, 'libmultiops_op.so');
    await fs.writeFile(soPath, 'fake-so-binary', 'utf8');
    const driverPath = path.join(tmpDir, 'run_fast_profile.py');
    const py = (value: string) => JSON.stringify(value.replaceAll('\\', '/'));
    const driver = [
      'import importlib.util',
      'import json',
      `spec = importlib.util.spec_from_file_location("remote_runner_under_test", ${py(scriptPath)})`,
      'mod = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(mod)',
      'calls = []',
      'mode = {"msprof": "ok"}',
      'bench_payload = {"warmupRuns": 1, "repeatRuns": 3, "samplesUs": [10.0], "medianLatencyUs": 10.0}',
      'def fake_run(argv):',
      '    calls.append(list(argv))',
      '    if argv and argv[0] == "msprof":',
      '        if mode["msprof"] == "raise":',
      '            raise RuntimeError("msprof exploded")',
      '        if mode["msprof"] == "nonzero":',
      '            return 1, "", "msprof failed"',
      '        return 0, "multiops_bench ok (1 cases: c0)", ""',
      '    return 0, mod.JSON_BEGIN + chr(10) + json.dumps(bench_payload) + chr(10) + mod.JSON_END, ""',
      'mod._run_command = fake_run',
      'mod._read_first = lambda root, pattern: "Op Name,Task Type,Task Duration(us)" + chr(10) + "softmax_kernel,AI_VECTOR_CORE,24.26" if root == "./prof_fast" else ""',
      `req = {`,
      '    "op": "fast_profile",',
      `    "soPath": ${py(soPath)},`,
      '    "pythonBin": "python3",',
      '    "workDir": ".",',
      '    "frozenDir": "./frozen",',
      '    "benchScriptRel": "benchmark_stream_sync.py",',
      '    "benchRel": ".multiops-runner/driver/build/multiops_bench",',
      '    "primaryCaseId": "c0",',
      '    "warmup": 1,',
      '    "repeat": 3,',
      '    "requireNpu": True,',
      '}',
      'res = mod._op_fast_profile(req)',
      'assert res["ok"] is True, res',
      'assert len(calls) == 2, calls',
      'msprof_argv = calls[1]',
      'assert msprof_argv[0] == "msprof", msprof_argv',
      'assert "op" not in msprof_argv, msprof_argv',
      'assert "--output=./prof_fast" in msprof_argv, msprof_argv',
      'assert "--aic-metrics=PipeUtilization" in msprof_argv, msprof_argv',
      'assert "--case-ids" in msprof_argv, msprof_argv',
      'assert msprof_argv[msprof_argv.index("--case-ids") + 1] == "c0", msprof_argv',
      'assert msprof_argv[msprof_argv.index("--artifact-path") + 1].endswith("libmultiops_op.so"), msprof_argv',
      'fm = res["fastMsprof"]',
      'assert fm["caseId"] == "c0", fm',
      'assert fm["exitCode"] == 0, fm',
      'assert "24.26" in fm["summaryCsv"], fm',
      'calls.clear()',
      'res_no_msprof = mod._op_fast_profile(dict(req, benchRel=""))',
      'assert res_no_msprof["ok"] is True and "fastMsprof" not in res_no_msprof, res_no_msprof',
      'assert len(calls) == 1, calls',
      'calls.clear()',
      'mode["msprof"] = "raise"',
      'res_raised = mod._op_fast_profile(req)',
      'assert res_raised["ok"] is True, res_raised',
      'assert res_raised["fastMsprof"]["exitCode"] == -1, res_raised',
      'assert res_raised["fastMsprof"]["summaryCsv"] == "", res_raised',
      'mode["msprof"] = "nonzero"',
      'res_nonzero = mod._op_fast_profile(req)',
      'assert res_nonzero["ok"] is True, res_nonzero',
      'assert res_nonzero["fastMsprof"]["exitCode"] == 1, res_nonzero',
      'print("FAST_PROFILE_MSROF_OK")',
    ].join('\n');
    await fs.writeFile(driverPath, driver, 'utf8');
    const out = execFileSync(pythonBin, [driverPath], {
      cwd: tmpDir,
      stdio: 'pipe',
    }).toString('utf8');
    expect(out).toContain('FAST_PROFILE_MSROF_OK');
  });
});

describe('SshRemoteCannToolchainRunner remote_runner operations', () => {
  it('fast_profile runs in one remote_runner SSH call, skips msprof/hardware/vendor, and reports rung1_smoke', async () => {
    const fixture = await createFixture({
      onRemoteRunner: (request) => {
        if (request.op === 'fast_profile') {
          const benchJson = {
            warmupRuns: 1,
            repeatRuns: 3,
            samplesUs: [10, 11, 12],
            medianLatencyUs: 11,
            timing: {
              protocolVersion: '2',
              method: 'npu_event',
              primaryCaseId: 'c0',
              samplesUs: [10, 11, 12],
              warmupRuns: 1,
              repeatRuns: 3,
            },
            executedCaseIds: ['c0'],
            abiVersion: 2,
            device: 'npu:0',
            soSha256: ELF_SHA,
            manifestSha256: MANIFEST_SHA,
          };
          return {
            ok: true,
            op: 'fast_profile',
            soSha256: ELF_SHA,
            benchExitCode: 0,
            benchStdout: `${MULTIOPS_JSON_BEGIN_MARKER}\n${JSON.stringify(benchJson)}\n${MULTIOPS_JSON_END_MARKER}`,
            benchStderr: '',
            benchJson,
          };
        }
        return { ok: false, op: request.op, reason: 'unsupported operation' };
      },
    });
    const result = await fixture.runner.benchmarkAndProfile({
      workDir: fixture.workDir,
      contract: fixture.contract,
      frozenDirPath: fixture.frozenDir,
      smokeOnly: true,
      maxRung: 'rung1_smoke',
      collectDetailedHardware: false,
      compareVendorBaseline: false,
    });
    expect(result.ok).toBe(true);
    expect(result.achievedRung).toBe('rung1_smoke');
    expect(result.profiling.medianLatencyUs).toBeCloseTo(11, 4);
    expect(result.warmupRuns).toBe(1);
    expect(result.repeatRuns).toBe(3);
    expect(result.hardwareDetails).toBeUndefined();
    expect(result.vendorBaseline).toBeUndefined();
    expect(result.verificationEvidence?.profiling.measurementMethod).toBe('npu_event_fast');
    const runnerCalls = fixture.sshCommands.filter((cmd) => cmd.includes('remote_runner.py'));
    expect(runnerCalls).toHaveLength(1);
    expect(fixture.runnerRequests).toHaveLength(1);
    expect(fixture.runnerRequests[0]).toMatchObject({
      op: 'fast_profile',
      benchRel: '.multiops-runner/driver/build/multiops_bench',
      primaryCaseId: 'c0',
      warmup: 1,
      repeat: 3,
    });
    expect(
      fixture.sshCommands.some(
        (cmd) => cmd.includes('msprof') || cmd.includes('__MULTIOPS_PROF_BEGIN__'),
      ),
    ).toBe(false);
  });

  it('full_profile runs in one remote_runner SSH call with all-case msprof, hardwareDetails, and vendorBaseline available/invalid handling', async () => {
    let vendorMode: 'available' | 'unavailable' = 'available';
    const fixture = await createFixture({
      onRemoteRunner: (request) => {
        if (request.op !== 'full_profile') {
          return { ok: false, op: request.op, reason: 'unsupported operation' };
        }
        const soPath = String(request.soPath ?? '');
        const benchJson = {
          warmupRuns: 2,
          repeatRuns: 5,
          samplesUs: [7.1, 6.8, 6.9, 7.0, 7.2],
          medianLatencyUs: 7.0,
          timing: {
            protocolVersion: '2',
            method: 'npu_event',
            primaryCaseId: 'c0',
            samplesUs: [7.1, 6.8, 6.9, 7.0, 7.2],
            warmupRuns: 2,
            repeatRuns: 5,
          },
          executedCaseIds: ['c0', 'c1'],
          perCaseLatenciesUs: { c0: 7.0, c1: 6.9 },
          abiVersion: 2,
          device: 'npu:0',
          soSha256: ELF_SHA,
          manifestSha256: MANIFEST_SHA,
        };
        const expectedIds = Array.isArray(request.expectedCaseIds)
          ? request.expectedCaseIds.map(String)
          : ['c0', 'c1'];
        const msprofCases = expectedIds.map((caseId) => ({
          caseId,
          exitCode: 0,
          stdout: `multiops_bench ok (1 cases: ${caseId}) abi=2 artifact=${soPath}`,
          stderr: '',
          summaryCsv: [
            'Op Name,Task Type,Task Duration(us),aicore_time(us),aiv_time(us),aiv_vec_ratio,aiv_scalar_ratio,aiv_mte2_ratio,aiv_mte3_ratio',
            'vector_add_kernel,AI_VECTOR_CORE,6.309,0.0,5.54,0.175,0.228,0.354,0.156',
          ].join('\n'),
        }));
        return {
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
          hardwareDetail: {
            exitCode: 0,
            stdout: [
              `multiops_bench ok (1 cases: c0) abi=2 artifact=${soPath}`,
              'RoofLine Summary Report:',
              '  Memory Bandwidth: 55%',
              '[INFO] done',
              'Performance Summary Report:',
              '1) Reduce GM traffic.',
              '[INFO] end',
            ].join('\n'),
            stderr: '',
            ...HARDWARE_CSVS,
          },
          vendorBaseline:
            vendorMode === 'available'
              ? {
                  available: true,
                  label: 'torch_npu.npu_vector_add',
                  caseId: 'c0',
                  vendorLatencyUs: 12.5,
                  samplesUs: [12.4, 12.6],
                  device: 'npu:0',
                  measurementMethod: 'npu_event',
                }
              : {
                  available: false,
                  reason: 'compute_vendor_baseline not defined in golden_reference.py',
                },
        };
      },
    });
    const available = await fixture.runner.benchmarkAndProfile({
      workDir: fixture.workDir,
      contract: fixture.contract,
      frozenDirPath: fixture.frozenDir,
    });
    expect(available.ok).toBe(true);
    expect(available.achievedRung).toBe('rung3_profile');
    expect(available.profiling.medianLatencyUs).toBeCloseTo(7.0, 4);
    expect(available.hardwareDetails).toMatchObject({
      opName: 'vector_add_kernel',
      opType: 'AI_VECTOR_CORE',
      blockDim: 32,
      deviceTaskDurationUs: 6,
      hostEventMedianUs: 7,
      launchOverheadUs: 1,
      resourceConflict: {
        vecBankConflictRatio: 0.08,
        vecBankgroupConflictRatio: 0.09,
        vecWaitRatio: 0.12,
      },
      memoryDetails: {
        actualGmTotalBytes: 12_582_912,
        memoryAmplification: 192,
      },
      arithmeticDetails: { vecFp16Ratio: 0.55 },
      performanceAdvice: ['Reduce GM traffic.'],
    });
    expect(available.profiling.memoryAmplification).toBeCloseTo(192, 4);
    expect(available.rawLog).toContain('[ssh-msprof-op-detail NPU=0 exit=0]');
    expect(available.vendorBaseline).toMatchObject({
      available: true,
      label: 'torch_npu.npu_vector_add',
      caseId: 'c0',
      vendorLatencyUs: 12.5,
      candidateLatencyUs: 7,
      speedupVsVendor: 1.7857,
      samplesUs: [12.4, 12.6],
    });
    expect(available.vendorBaseline?.measurementMethod).toBe('npu_event');

    const fullRunnerCalls = fixture.sshCommands.filter(
      (cmd) => parseRemoteRunnerRequest(cmd)?.op === 'full_profile',
    );
    expect(fullRunnerCalls).toHaveLength(1);
    expect(fixture.runnerRequests[0]).toMatchObject({
      op: 'full_profile',
      expectedCaseIds: ['c0', 'c1'],
      primaryCaseId: 'c0',
      warmup: 2,
      repeat: 5,
      collectDetailedHardware: true,
      compareVendorBaseline: true,
    });
    expect(String(fixture.runnerRequests[0]?.benchScriptRel ?? '')).toContain(
      'benchmark_stream_sync.py',
    );
    expect(String(fixture.runnerRequests[0]?.benchRel ?? '')).toContain(
      '.multiops-runner/driver/build/multiops_bench',
    );
    expect(
      fixture.sshCommands.some((cmd) => cmd.includes('__MULTIOPS_HW_MEMORY_L0_BEGIN__')),
    ).toBe(false);

    vendorMode = 'unavailable';
    const unavailable = await fixture.runner.benchmarkAndProfile({
      workDir: fixture.workDir,
      contract: fixture.contract,
      frozenDirPath: fixture.frozenDir,
    });
    expect(unavailable.ok).toBe(true);
    expect(unavailable.vendorBaseline).toEqual({
      available: false,
      reason: 'compute_vendor_baseline not defined in golden_reference.py',
    });
  });

  it('full_profile forwards coldCache/collectSource and attaches sanitized Source hotspots', async () => {
    const fixture = await createFixture({
      onRemoteRunner: (request) => {
        if (request.op !== 'full_profile') {
          return { ok: false, op: request.op, reason: 'unsupported operation' };
        }
        const soPath = String(request.soPath ?? '');
        const benchJson = {
          warmupRuns: 1,
          repeatRuns: 1,
          samplesUs: [6.5],
          medianLatencyUs: 6.5,
          timing: {
            protocolVersion: '2',
            method: 'npu_event',
            primaryCaseId: 'c0',
            samplesUs: [6.5],
            warmupRuns: 1,
            repeatRuns: 1,
          },
          executedCaseIds: ['c0', 'c1'],
          perCaseLatenciesUs: { c0: 6.5, c1: 6.4 },
          abiVersion: 2,
          device: 'npu:0',
          soSha256: ELF_SHA,
          manifestSha256: MANIFEST_SHA,
        };
        const msprofCases = ['c0', 'c1'].map((caseId) => ({
          caseId,
          exitCode: 0,
          stdout: `multiops_bench ok (1 cases: ${caseId}) abi=2 artifact=${soPath}`,
          stderr: '',
          summaryCsv: [
            'Op Name,Task Type,Task Duration(us),aicore_time(us),aiv_time(us),aiv_vec_ratio,aiv_scalar_ratio',
            'vector_add_kernel,AI_VECTOR_CORE,6.309,0.0,5.54,0.175,0.228',
          ].join('\n'),
        }));
        return {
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
          hardwareDetail: {
            exitCode: 0,
            stdout: [
              `multiops_bench ok (1 cases: c0) abi=2 artifact=${soPath}`,
              'Occupancy Summary Report:',
              '1) vector0 of core[1] takes more time than other vector cores.',
              '[INFO] done',
            ].join('\n'),
            stderr: '',
            ...HARDWARE_CSVS,
          },
          sourceDetail: {
            sourceFdata: '1 vector_add_kernel 304 4096\n',
            sourceSymbolizer: [
              '@@OFFSET 0x304',
              'KernelVectorAdd<half>::Process() (.vector)',
              '/workspace/op_kernel/vector_add_kernel.cpp:60:19',
            ].join('\n'),
            sourceOpName: 'vector_add_kernel',
            sourceExitCode: 0,
            sourceError: '',
            sourceTruncated: false,
          },
        };
      },
    });
    const result = await fixture.runner.benchmarkAndProfile({
      workDir: fixture.workDir,
      contract: fixture.contract,
      frozenDirPath: fixture.frozenDir,
      coldCache: true,
      collectSource: true,
    });
    expect(result.ok).toBe(true);
    expect(result.hardwareDetails?.replayMode).toBe('application_cold');
    expect(result.hardwareDetails?.performanceAdvice).toContain(
      '[Occupancy] vector0 of core[1] takes more time than other vector cores.',
    );
    expect(result.hardwareDetails?.deviceSourceHotspots).toEqual([
      {
        location: 'vector_add_kernel.cpp:60',
        cycles: 4096,
        sharePct: 100,
        instruction: 'KernelVectorAdd<half>::Process() (.vector)',
      },
    ]);
    expect(result.rawLog).toContain('[ssh-msprof-source NPU=0 exit=0 ok]');
    expect(fixture.runnerRequests).toHaveLength(1);
    expect(fixture.runnerRequests[0]).toMatchObject({
      op: 'full_profile',
      coldCache: true,
      collectSource: true,
      sourceDebugReady: true,
    });
    expect(String(fixture.runnerRequests[0]?.sourceSoRel ?? '')).toContain(
      'build_source_g/libmultiops_op.so',
    );
    expect(fixture.sshCommands.some((cmd) => cmd.includes('CMAKE_BUILD_TYPE=RelWithDebInfo'))).toBe(
      true,
    );
    expect(fixture.sshCommands.some((cmd) => cmd.includes('build_source_g'))).toBe(true);
  });

  it('sanitizer_suite parses four tools from one JSON response and validates postSoSha256', async () => {
    let postSanSha = ELF_SHA;
    const fixture = await createFixture({
      onRemoteRunner: (request) => {
        if (request.op !== 'sanitizer_suite') {
          return { ok: false, op: request.op, reason: 'unsupported operation' };
        }
        const remoteSanSo = String(request.remoteSanSo ?? '');
        const tools = ['memcheck', 'initcheck', 'racecheck', 'synccheck'];
        const toolResults: Record<string, { exitCode: number; output: string }> = {};
        for (const tool of tools) {
          toolResults[tool] = {
            exitCode: 0,
            output: `[mssanitizer] Sanitizer finished on kernel vector_add_kernel. No error detected.\nmultiops_bench ok (2 cases: c0,c1) abi=2 artifact=${remoteSanSo}`,
          };
        }
        return {
          ok: true,
          op: 'sanitizer_suite',
          postSoSha256: postSanSha,
          tools: toolResults,
        };
      },
      onVerify: () =>
        `MULTIOPS_EXECUTED_CASES=c0,c1\n${MULTIOPS_JSON_BEGIN_MARKER}\n${JSON.stringify({
          ...makeAccuracy(),
          gmDirtyInit: {
            passed: true,
            patternsTested: ['zero', 'dirty_nan', 'dirty_magic', 'dirty_nan', 'zero'],
            casesChecked: 2,
            casesPassed: 2,
            failedCaseIds: [],
            poisonResidueDetected: false,
          },
          determinism: makeDeterminism(),
        })}\n${MULTIOPS_JSON_END_MARKER}`,
    });
    const clean = await fixture.runner.runFinalAcceptanceTriad({
      workDir: fixture.workDir,
      contract: fixture.contract,
      frozenDirPath: fixture.frozenDir,
      determinismRuns: 5,
    });
    expect(clean.ok).toBe(true);
    expect(clean.sanitizerSuite.passed).toBe(true);
    expect(clean.sanitizerSuite.toolsRun).toEqual([
      'memcheck',
      'initcheck',
      'racecheck',
      'synccheck',
    ]);
    expect(clean.sanitizerSuite.totalIssueCount).toBe(0);
    const sanCalls = fixture.runnerRequests.filter((request) => request.op === 'sanitizer_suite');
    expect(sanCalls).toHaveLength(1);
    expect(sanCalls[0]).toMatchObject({
      op: 'sanitizer_suite',
      expectedCaseIds: ['c0', 'c1'],
      tools: ['memcheck', 'initcheck', 'racecheck', 'synccheck'],
    });
    expect(String(sanCalls[0]?.sanBenchRel ?? '')).toContain('build_san');
    expect(String(sanCalls[0]?.remoteSanSo ?? '')).toContain('libmultiops_op.so');
    expect(
      fixture.sshCommands.some((cmd) => cmd.includes('__MULTIOPS_SAN_TOOL_BEGIN__')),
    ).toBe(false);

    postSanSha = '0'.repeat(64);
    const tampered = await fixture.runner.runFinalAcceptanceTriad({
      workDir: fixture.workDir,
      contract: fixture.contract,
      frozenDirPath: fixture.frozenDir,
      determinismRuns: 5,
    });
    expect(tampered.ok).toBe(false);
    expect(tampered.failureSource).toBe('tool');
    expect(tampered.error).toContain('sanitizer loaded artifact SHA-256');
  });

  it('sim_profile parses JSON response and surfaces 8MB trace truncation warning', async () => {
    let traceTruncated = false;
    const fixture = await createFixture({
      onRemoteRunner: (request) => {
        if (request.op !== 'sim_profile') {
          return { ok: false, op: request.op, reason: 'unsupported operation' };
        }
        const trace = JSON.stringify({
          traceEvents: [
            { ph: 'M', name: 'process_name', pid: 1, args: { name: 'SCALAR' } },
            { ph: 'M', name: 'process_name', pid: 2, args: { name: 'VECTOR' } },
            { ph: 'X', pid: 1, ts: 0, dur: 8 },
            { ph: 'X', pid: 2, ts: 4, dur: 8.5 },
          ],
        });
        const instrCsv = [
          'instr,pipe,call_count,cycles,running_time_us,detail',
          'WAIT_FLAG,SCALAR,2,100,0.5,wait flag',
          'VMUL,VECTOR,56,100,0.2,vector compute',
        ].join('\n');
        return {
          ok: true,
          op: 'sim_profile',
          exitCode: 0,
          stdout: 'core0.0 duration_time(us) 12.5 running_time(us) 9.25\nTotal tick: 20000',
          stderr: '',
          instrExeCsv: instrCsv,
          codeExeCsv: '',
          traceJson: traceTruncated ? '' : trace,
          traceTruncated,
        };
      },
    });
    const parsed = await fixture.runner.simulateProfile({
      workDir: fixture.workDir,
      contract: fixture.contract,
      frozenDirPath: fixture.frozenDir,
      maxOuterRows: 6,
      withDebugSymbols: false,
    });
    expect(parsed.ok).toBe(true);
    expect(parsed.durationUs).toBeCloseTo(12.5, 4);
    expect(parsed.runningUs).toBeCloseTo(9.25, 4);
    expect(parsed.topInstructions).toHaveLength(2);
    expect(parsed.asciiTimeline).toContain('Steady-State Pipe Timeline (');
    expect(parsed.warning).toBeUndefined();
    expect(fixture.runnerRequests[0]).toMatchObject({
      op: 'sim_profile',
      socVersion: 'Ascend950DT_9582',
      coreId: 0,
      caseId: 'c0',
      maxTraceBytes: 8 * 1024 * 1024,
    });
    expect(
      fixture.sshCommands.every(
        (cmd) => !cmd.includes('ASCEND_RT_VISIBLE_DEVICES') && !cmd.includes('flock'),
      ),
    ).toBe(true);

    traceTruncated = true;
    const truncated = await fixture.runner.simulateProfile({
      workDir: fixture.workDir,
      contract: fixture.contract,
      frozenDirPath: fixture.frozenDir,
      maxOuterRows: 6,
      withDebugSymbols: false,
    });
    expect(truncated.ok).toBe(true);
    expect(truncated.topInstructions).toHaveLength(2);
    expect(truncated.warning).toBe(
      'trace.json 超过 8 MB，已跳过时间线解析，仅保留指令/源码宽表统计。',
    );
  });

  it('sim_profile forwards cross-chip socVersion, derived timeout, and collectOverhead', async () => {
    const fixture = await createFixture({
      onRemoteRunner: (request) => {
        if (request.op !== 'sim_profile') {
          return { ok: false, op: request.op, reason: 'unsupported operation' };
        }
        const trace = JSON.stringify({
          traceEvents: [
            { ph: 'M', name: 'process_name', pid: 1, args: { name: 'VECTOR' } },
            { ph: 'X', pid: 1, ts: 0, dur: 8, name: 'VMUL' },
            { ph: 'X', pid: 9, ts: 1, dur: 2, name: 'cache_time' },
            { ph: 'X', pid: 9, ts: 4, dur: 1, name: 'ccu_time' },
          ],
        });
        return {
          ok: true,
          op: 'sim_profile',
          exitCode: 0,
          socVersion: request.socVersion,
          stdout: 'core0.0 duration_time(us) 10 running_time(us) 8\nTotal tick: 18000',
          stderr: '',
          instrExeCsv: [
            'instr,pipe,call_count,cycles,running_time(us),detail',
            'VMUL,VECTOR,1,14400,8,vector compute',
          ].join('\n'),
          codeExeCsv: '',
          traceJson: trace,
          traceTruncated: false,
        };
      },
    });
    const result = await fixture.runner.simulateProfile({
      workDir: fixture.workDir,
      contract: fixture.contract,
      frozenDirPath: fixture.frozenDir,
      withDebugSymbols: false,
      maxOuterRows: 6,
      socVersion: 'Ascend910B4',
      timeoutMs: 55_000,
      collectOverhead: true,
    });
    expect(result.ok).toBe(true);
    expect(result.socVersion).toBe('Ascend910B4');
    expect(result.overheadSummary).toEqual({
      cacheTimeTotalUs: 2,
      ccuTimeTotalUs: 1,
      cacheTimeEvents: 1,
      ccuTimeEvents: 1,
      cacheTimeSharePct: 18.18,
      ccuTimeSharePct: 9.09,
    });
    expect(result.pipes).toEqual([
      expect.objectContaining({ pipe: 'VECTOR', instrCount: 1 }),
    ]);
    expect(fixture.runnerRequests[0]).toMatchObject({
      op: 'sim_profile',
      socVersion: 'Ascend910B4',
      simTimeoutSec: 45,
      collectOverhead: true,
    });
  });

  it('sim_profile uploads remote_runner.py and request JSON via stdin without inflating SSH command lines', async () => {
    const runnerScript = buildRemoteRunnerScript();
    let seenRequest: Record<string, unknown> | undefined;
    const fixture = await createFixture({
      onRemoteRunner: (request) => {
        seenRequest = request;
        const trace = JSON.stringify({
          traceEvents: [
            { ph: 'M', name: 'process_name', pid: 1, args: { name: 'SCALAR' } },
            { ph: 'M', name: 'process_name', pid: 2, args: { name: 'VECTOR' } },
            { ph: 'X', pid: 1, ts: 0, dur: 8 },
            { ph: 'X', pid: 2, ts: 4, dur: 8.5 },
          ],
        });
        const instrCsv = [
          'instr,pipe,call_count,cycles,running_time_us,detail',
          'WAIT_FLAG,SCALAR,2,100,0.5,wait flag',
          'VMUL,VECTOR,56,100,0.2,vector compute',
        ].join('\n');
        return {
          ok: true,
          op: 'sim_profile',
          exitCode: 0,
          stdout: 'core0.0 duration_time(us) 12.5 running_time(us) 9.25\nTotal tick: 20000',
          stderr: '',
          instrExeCsv: instrCsv,
          codeExeCsv: '',
          traceJson: trace,
          traceTruncated: false,
        };
      },
    });
    const result = await fixture.runner.simulateProfile({
      workDir: fixture.workDir,
      contract: fixture.contract,
      frozenDirPath: fixture.frozenDir,
      maxOuterRows: 6,
      withDebugSymbols: false,
    });
    expect(result.ok).toBe(true);
    expect(result.topInstructions).toHaveLength(2);
    expect(result.syncBreakdown?.[0]).toMatchObject({
      instr: 'WAIT_FLAG',
      pipe: 'SCALAR',
      callCount: 2,
      cycles: 100,
      cycleSharePct: 50,
    });
    expect(result.asciiTimeline).toContain('Steady-State Pipe Timeline (');
    expect(seenRequest?.op).toBe('sim_profile');
    expect(typeof seenRequest?.simCasesJson).toBe('string');

    expect(fixture.uploadedRunnerSources).toEqual([runnerScript]);
    const decoded = fixture.sshCommands.map(decodeShellQuoteEscapes);
    expect(decoded.length).toBeGreaterThanOrEqual(2);
    for (const cmd of decoded) {
      expect(cmd.length).toBeLessThan(4096);
      expect(cmd).not.toContain('__MULTIOPS_REMOTE_RUNNER_SRC__');
      expect(cmd).not.toContain('def _op_sim_profile(req):');
      expect(cmd).not.toContain('DEFAULT_SIM_TRACE_MAX_BYTES');
    }
    const uploadCmd = decoded.find(
      (cmd) => cmd.includes('cat >') && cmd.includes('remote_runner.py'),
    );
    expect(uploadCmd).toBeDefined();
    expect(uploadCmd).not.toContain('--stdin');
    expect(uploadCmd!.length).toBeLessThan(512);
    const runCmd = decoded.find(
      (cmd) => cmd.includes('--stdin') && cmd.includes('remote_runner.py'),
    );
    expect(runCmd).toBeDefined();
    expect(runCmd).not.toContain('simCasesJson');
  });
});

describe('MockAscendToolchainRunner vendor baseline and smoke fast screening', () => {
  async function prepareMock(goldenScript: string): Promise<{
    workDir: string;
    frozenDir: string;
    contract: FrozenSpecContract;
    runner: MockAscendToolchainRunner;
  }> {
    const workDir = await createTempDir('multiops-mock-vendor-work-');
    const frozenDir = await createTempDir('multiops-mock-vendor-frozen-');
    const contract = makeContract();
    const runner = new MockAscendToolchainRunner();
    await runner.initOperatorProject({ workDir, contract });
    await fs.writeFile(path.join(frozenDir, 'manifest.sha256'), MANIFEST_CONTENT, 'utf8');
    await fs.writeFile(
      path.join(frozenDir, 'test_cases.json'),
      JSON.stringify({
        cases: [
          { caseId: 'c0', category: 'normal', inputShapes: { x: [16, 1024], y: [16, 1024] } },
          { caseId: 'c1', category: 'tail', inputShapes: { x: [33, 4099], y: [33, 4099] } },
        ],
      }),
      'utf8',
    );
    await fs.writeFile(path.join(frozenDir, 'golden_reference.py'), goldenScript, 'utf8');
    return { workDir, frozenDir, contract, runner };
  }

  it('emits available vendorBaseline when compute_vendor_baseline exists in golden_reference.py', async () => {
    const { workDir, frozenDir, contract, runner } = await prepareMock(
      [
        'VENDOR_BASELINE_LABEL = "torch_npu.npu_vector_add"',
        'def compute_vendor_baseline(x, y):',
        '    return x + y',
      ].join('\n'),
    );
    const result = await runner.benchmarkAndProfile({
      workDir,
      contract,
      frozenDirPath: frozenDir,
    });
    expect(result.ok).toBe(true);
    expect(result.achievedRung).toBe('rung3_profile');
    expect(result.hardwareDetails).toBeDefined();
    expect(result.vendorBaseline).toMatchObject({
      available: true,
      label: 'torch_npu.npu_vector_add',
      caseId: 'c0',
      measurementMethod: 'mock_npu_event',
    });
    const vendor = result.vendorBaseline!;
    expect(vendor.candidateLatencyUs).toBeCloseTo(result.profiling.medianLatencyUs, 4);
    expect(vendor.vendorLatencyUs).toBeCloseTo(result.profiling.medianLatencyUs * 1.25, 2);
    expect(vendor.speedupVsVendor).toBeCloseTo(1.25, 2);
    expect(vendor.samplesUs).toHaveLength(5);
  });

  it('reports available:false without failing when compute_vendor_baseline is missing', async () => {
    const { workDir, frozenDir, contract, runner } = await prepareMock(
      'def compute_golden(x, y): return x + y\n',
    );
    const result = await runner.benchmarkAndProfile({
      workDir,
      contract,
      frozenDirPath: frozenDir,
    });
    expect(result.ok).toBe(true);
    expect(result.vendorBaseline).toEqual({
      available: false,
      reason: 'compute_vendor_baseline not defined in golden_reference.py',
    });
  });

  it('smokeOnly fast screening returns rung1_smoke with warmup=1/repeat=3, lightweight hardwareDetails, and skips vendor baselines', async () => {
    const { workDir, frozenDir, contract, runner } = await prepareMock(
      'def compute_vendor_baseline(x, y):\n    return x + y\n',
    );
    const result = await runner.benchmarkAndProfile({
      workDir,
      contract,
      frozenDirPath: frozenDir,
      smokeOnly: true,
      maxRung: 'rung1_smoke',
      collectDetailedHardware: false,
      compareVendorBaseline: false,
    });
    expect(result.ok).toBe(true);
    expect(result.achievedRung).toBe('rung1_smoke');
    expect(result.warmupRuns).toBe(1);
    expect(result.repeatRuns).toBe(3);
    expect(result.samplesUs).toHaveLength(3);
    expect(result.hardwareDetails?.deviceTaskDurationUs).toBeGreaterThan(0);
    expect(result.hardwareDetails?.deviceTaskDurationUs).toBeLessThan(
      result.hardwareDetails?.hostEventMedianUs ?? 0,
    );
    expect(result.hardwareDetails?.launchOverheadUs).toBeGreaterThanOrEqual(0);
    expect(result.hardwareDetails?.pipeDetails).toBeDefined();
    expect(result.hardwareDetails).not.toHaveProperty('coreImbalance');
    expect(result.vendorBaseline).toBeUndefined();
  });
});
