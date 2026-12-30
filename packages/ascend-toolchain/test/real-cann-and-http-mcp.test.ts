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
  buildA5BenchMain,
  buildDoubleGoldenDriverScript,
  buildRemoteRunnerScript,
  buildStreamSyncBenchmarkScript,
  HttpMcpRelayServer,
  MockAscendToolchainRunner,
  MULTIOPS_JSON_BEGIN_MARKER,
  MULTIOPS_JSON_END_MARKER,
  NpuDeviceLeaseManager,
  parseBishengDiagnostics,
  parseDoubleGoldenJsonOutput,
  parseMsprofSummary,
  parseMsSanitizerReport,
  RealCANNToolchainRunner,
  resolveSshCannDefaultPeaks,
  ScopedMcpToolDispatcher,
  SshRemoteCannToolchainRunner,
  type CannCommandExecutor,
  type CannExecRequest,
  type SshCommandExecutor,
  type SshExecRequest,
} from '../src/index.js';

const tempDirs: string[] = [];
const activeServers: HttpMcpRelayServer[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSampleContract(overrides: Partial<FrozenSpecContract> = {}): FrozenSpecContract {
  return {
    schemaVersion: '1.0',
    taskId: 'task-real-cann-001',
    operatorName: 'VectorAdd',
    operatorCategory: 'elementwise',
    mathSpec: 'z[i] = x[i] + y[i]',
    inputs: [
      { name: 'x', dtype: 'FP16', format: 'ND', targetShapes: [[1024, 1024]] },
      { name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [[1024, 1024]] },
    ],
    outputs: [
      { name: 'z', dtype: 'FP16', format: 'ND', targetShapes: [[1024, 1024]] },
    ],
    attributes: { alpha: 1.0 },
    theoreticalCost: {
      ops: 1_048_576,
      minBytes: 6_291_456,
      dominantUnit: 'vector',
    },
    accuracyPolicy: DEFAULT_ACCURACY_POLICY_BY_DTYPE.FP16,
    deliveryMode: { kind: 'budget_optimal' },
    frozenFiles: {
      goldenScriptRelPath: 'golden_reference.py',
      testCasesRelPath: 'test_cases.json',
      manifestSha256: 'deadbeef1234',
    },
    ...overrides,
  };
}

const ELF_BYTES = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
const ELF_SHA = createHash('sha256').update(ELF_BYTES).digest('hex');
function extractArtifactPath(command: string): string {
  const end = command.lastIndexOf('libmultiops_op.so');
  if (end < 0) return '';
  const marker = command.lastIndexOf('--artifact-path', end);
  if (marker < 0) return '';
  const raw = command.slice(marker + '--artifact-path'.length);
  const match = /([A-Za-z]:[\\/][^'"\s]*?libmultiops_op\.so|\/[^'"\s]*?libmultiops_op\.so)/.exec(raw);
  return match?.[1] ?? '';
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
    return JSON.parse(match[1]) as Record<string, unknown>;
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

function remoteRunnerMarker(payload: Record<string, unknown>): string {
  return `${MULTIOPS_JSON_BEGIN_MARKER}\n${JSON.stringify(payload)}\n${MULTIOPS_JSON_END_MARKER}`;
}
function makeAccuracyResult(passed: boolean, caseIds: readonly string[] = ['normal_domain']): AccuracyResult {
  return {
    passed,
    cases: caseIds.map((caseId) => ({
      caseId,
      passed,
      totalElements: 1024,
      hasNanOrInf: false,
      elementwiseFailCount: passed ? 0 : 12,
      maxRelError: passed ? 2.5e-4 : 0.25,
      maxAbsError: passed ? 1e-4 : 0.1,
      rmse: passed ? 1.2e-4 : 0.08,
      rmseBaseline: 2e-4,
      errorBalance: passed ? 1e-5 : 0.05,
    })),
    worstMaxRelError: passed ? 2.5e-4 : 0.25,
    worstMaxAbsError: passed ? 1e-4 : 0.1,
    worstRmse: passed ? 1.2e-4 : 0.08,
    worstAbsErrorBalance: passed ? 1e-5 : 0.05,
    failedCaseIds: passed ? [] : [...caseIds],
    executedCaseIds: [...caseIds],
    abiVersion: 2,
    device: 'npu:0',
    soSha256: ELF_SHA,
    manifestSha256: 'manifest-sha',
  };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) {
      await srv.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('cann-parsers', () => {
  it('parses bisheng/Clang, CMake, and ld.lld diagnostics across Unix and Windows paths', () => {
    const stderr = [
      'op_kernel/vector_add.cpp:42:13: error: use of undeclared identifier "tileLen" [-Wundeclared]',
      'C:\\work\\op_host\\vector_add_tiling.h:15:3: warning: unused variable "tmp" [-Wunused-variable]',
      'op_kernel/vector_add.cpp:42:13: note: declared here',
      'CMake Error at CMakeLists.txt:18 (target_link_libraries):',
      '  Cannot specify link libraries for target "missing_target"',
      'ld.lld: error: undefined symbol: ascendc_helper_init',
    ].join('\n');

    const diags = parseBishengDiagnostics(stderr);
    expect(diags).toHaveLength(5);
    expect(diags[0]).toEqual({
      severity: 'error',
      file: 'op_kernel/vector_add.cpp',
      line: 42,
      column: 13,
      code: '-Wundeclared',
      message: 'use of undeclared identifier "tileLen"',
    });
    expect(diags[1]).toMatchObject({
      severity: 'warning',
      file: 'C:\\work\\op_host\\vector_add_tiling.h',
      line: 15,
      column: 3,
      code: '-Wunused-variable',
    });
    expect(diags[2]).toMatchObject({ severity: 'note', line: 42 });
    expect(diags[3]).toMatchObject({
      severity: 'error',
      file: 'CMakeLists.txt',
      line: 18,
      code: 'CMAKE',
    });
    expect(diags[4]).toMatchObject({
      severity: 'error',
      file: 'ld.lld',
      message: 'undefined symbol: ascendc_helper_init',
    });
  });

  it('parses msSanitizer zero-error and multi-violation reports accurately', () => {
    const cleanOutput = [
      '========= Ascend msSanitizer =========',
      '========= ERROR SUMMARY: 0 errors from 0 contexts =========',
    ].join('\n');
    const cleanRes = parseMsSanitizerReport(cleanOutput);
    expect(cleanRes).toMatchObject({
      passed: true,
      zeroError: true,
      issueCount: 0,
      issues: [],
    });

    const dirtyOutput = [
      '====== ERROR: Illegal write of size 16 bytes at 0x124008000 in kernel vector_add_custom',
      '  at op_kernel/vector_add.cpp:88:5',
      '====== ERROR: Out of bounds GM access at 0x124009000',
      '  Kernel: vector_add_custom',
      '  Location: op_kernel/vector_add.cpp:92',
      '====== ERROR: Unaligned access on UB address 0x004012',
      '====== ERROR: Race condition / multi-core overwrite detected in GM',
      'Direct leak of 2048 byte(s) in 1 allocation(s)',
      '====== ERROR SUMMARY: 5 errors from 5 contexts',
    ].join('\n');

    const dirtyRes = parseMsSanitizerReport(dirtyOutput);
    expect(dirtyRes.passed).toBe(false);
    expect(dirtyRes.zeroError).toBe(false);
    expect(dirtyRes.issueCount).toBe(5);
    expect(dirtyRes.issues.map((i) => i.kind)).toEqual([
      'illegal_write',
      'out_of_bounds',
      'misaligned_access',
      'race_or_core_overwrite',
      'memory_leak',
    ]);
    expect(dirtyRes.issues[0]).toMatchObject({
      address: '0x124008000',
      kernelName: 'vector_add_custom',
      sourceLocation: 'op_kernel/vector_add.cpp:88:5',
    });
    expect(dirtyRes.issues[1]).toMatchObject({
      address: '0x124009000',
      kernelName: 'vector_add_custom',
      sourceLocation: 'op_kernel/vector_add.cpp:92',
    });
  });

  it('parses msprof CSV and JSON summaries and classifies primaryBottleneck', () => {
    const csvMemoryBound = [
      'Op Name,Task Duration(us),aic_mac_ratio,aic_vec_ratio,aic_scalar_ratio,aic_mte2_ratio,aic_mte3_ratio,pipe_bubble_ratio,gm_bw_amplification',
      'VectorAdd,42.5,0.05,0.22,0.10,0.68,0.40,0.12,2.35',
      'VectorAdd,40.5,0.05,0.24,0.10,0.64,0.38,0.10,2.25',
      'VectorAdd,44.0,0.05,0.20,0.10,0.72,0.42,0.14,2.45',
    ].join('\n');

    const memProf = parseMsprofSummary(csvMemoryBound, 99.0);
    expect(memProf.medianLatencyUs).toBeCloseTo(42.5, 4);
    expect(memProf.mteRatio).toBeCloseTo(0.68, 4);
    expect(memProf.memoryAmplification).toBeCloseTo(2.35, 4);
    expect(memProf.primaryBottleneck).toBe('memory_gm_ub');

    const jsonCubeBound = JSON.stringify({
      op_summary: [
        {
          task_duration_us: 18.2,
          cube_utilization: 0.84,
          vec_utilization: 0.12,
          aic_scalar_ratio: 0.05,
          aic_mte2_ratio: 0.25,
          pipe_bubble_ratio: 0.04,
          gm_bw_amplification: 1.1,
        },
      ],
    });
    const cubeProf = parseMsprofSummary(jsonCubeBound, 50);
    expect(cubeProf.medianLatencyUs).toBeCloseTo(18.2, 4);
    expect(cubeProf.cubeUtil).toBeCloseTo(0.84, 4);
    expect(cubeProf.primaryBottleneck).toBe('compute_cube');

    const bubbleProf = parseMsprofSummary(
      JSON.stringify({
        aic_mac_ratio: 0.15,
        aic_vec_ratio: 0.25,
        aic_mte2_ratio: 0.30,
        pipe_bubble_ratio: 0.34,
      }),
      33.3,
    );
    expect(bubbleProf.medianLatencyUs).toBeCloseTo(33.3, 4);
    expect(bubbleProf.primaryBottleneck).toBe('pipeline_bubble');
  });

  it('parses marked double-golden JSON output and validates with AccuracyResultSchema', () => {
    const sample = makeAccuracyResult(true);
    const stdout = [
      'Running NPU verification...',
      MULTIOPS_JSON_BEGIN_MARKER,
      JSON.stringify(sample),
      MULTIOPS_JSON_END_MARKER,
      'Done.',
    ].join('\n');

    const parsed = parseDoubleGoldenJsonOutput(stdout);
    expect(parsed).toEqual(sample);

    expect(() => parseDoubleGoldenJsonOutput('no markers here')).toThrow(/Missing/);
  });
});

describe('python-scripts', () => {
  it('generates deterministic double-golden and stream-sync benchmark scripts', () => {
    const contract = makeSampleContract();
    const goldenScript = buildDoubleGoldenDriverScript(contract);
    expect(goldenScript).toContain('import torch_npu');
    expect(goldenScript).toContain('golden_reference.py');
    expect(goldenScript).toContain('MANIFEST = json.loads');
    expect(goldenScript).toContain(MULTIOPS_JSON_BEGIN_MARKER);
    expect(goldenScript).toContain(String(contract.accuracyPolicy.tau));

    const benchScript = buildStreamSyncBenchmarkScript(contract, {
      warmupRuns: 3,
      repeatRuns: 7,
    });
    expect(benchScript).toContain('torch.npu.synchronize()');
    expect(benchScript).toContain('WARMUP_RUNS = 3');
    expect(benchScript).toContain('REPEAT_RUNS = 7');
  });
});

describe('RealCANNToolchainRunner', () => {
  it('executes init, ccache vs clean builds, deviceEnv verify/profile, and Stage 3 Clean Build', async () => {
    const workDir = await createTempDir('multiops-real-work-');
    const cleanDir = await createTempDir('multiops-real-clean-');
    const frozenDir = await createTempDir('multiops-real-frozen-');

    const manifestContent = 'sha256-manifest-content-v1\n';
    await fs.writeFile(path.join(frozenDir, 'manifest.sha256'), manifestContent, 'utf8');
    await fs.writeFile(path.join(frozenDir, 'golden_reference.py'), 'def golden_reference(x, y): return x + y\n', 'utf8');
    await fs.writeFile(
      path.join(frozenDir, 'test_cases.json'),
      JSON.stringify({
        cases: [
          { caseId: 'c0', category: 'normal', inputShapes: { x: [1024], y: [1024] } },
          { caseId: 'c1', category: 'tail', inputShapes: { x: [33], y: [33] } },
        ],
      }),
      'utf8',
    );
    await fs.mkdir(path.join(workDir, '.git'), { recursive: true });
    await fs.writeFile(path.join(workDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');

    const contract = makeSampleContract({
      deliveryMode: { kind: 'explicit_target', targetSpeedup: 2.0 },
      frozenFiles: {
        goldenScriptRelPath: 'golden_reference.py',
        testCasesRelPath: 'test_cases.json',
        manifestSha256: manifestContent.trim(),
      },
    });

    const recordedCalls: CannExecRequest[] = [];
    let sanitizerShouldFail = false;

    const fakeExecutor: CannCommandExecutor = async (req) => {
      recordedCalls.push(req);

      if (req.command === 'msopgen') {
        await fs.mkdir(path.join(req.cwd, 'op_kernel'), { recursive: true });
        await fs.mkdir(path.join(req.cwd, 'op_host'), { recursive: true });
        await fs.writeFile(path.join(req.cwd, 'op_kernel', 'vector_add.cpp'), '// kernel\n', 'utf8');
        await fs.writeFile(path.join(req.cwd, 'op_host', 'vector_add_tiling.h'), '// tiling\n', 'utf8');
        await fs.writeFile(path.join(req.cwd, 'CMakeLists.txt'), '# cmake\n', 'utf8');
        return { exitCode: 0, stdout: 'msopgen ok', stderr: '', durationMs: 5 };
      }

      if (req.command === 'cmake' && req.args[0] === '-S') {
        return { exitCode: 0, stdout: '-- Configuring done', stderr: '', durationMs: 5 };
      }

      if (req.command === 'cmake' && req.args[0] === '--build') {
        const buildDir = req.args[1]!;
        await fs.mkdir(buildDir, { recursive: true });
        await fs.writeFile(path.join(buildDir, 'libmultiops_op.so'), ELF_BYTES);
        await fs.writeFile(path.join(buildDir, 'multiops_bench'), 'BIN');
        const usesCcache = req.env?.CCACHE_DISABLE !== '1';
        return {
          exitCode: 0,
          stdout: usesCcache ? 'Hits: 85.0%' : 'Clean build complete',
          stderr: '',
          durationMs: 10,
        };
      }

      if (req.command === 'python3' && req.args[0] === '-c') {
        return { exitCode: 0, stdout: '__MULTIOPS_ABI__{"v":2}', stderr: '', durationMs: 1 };
      }

      if (req.command === 'python3' && req.args[0]?.endsWith('verify_double_golden.py')) {
        const executed = ['c0', 'c1'];
        return {
          exitCode: 0,
          stdout: [
            `MULTIOPS_EXECUTED_CASES=${executed.join(',')}`,
            MULTIOPS_JSON_BEGIN_MARKER,
            JSON.stringify({
              ...makeAccuracyResult(true, executed),
              manifestSha256: createHash('sha256').update(manifestContent).digest('hex'),
            }),
            MULTIOPS_JSON_END_MARKER,
          ].join('\n'),
          stderr: '',
          durationMs: 10,
        };
      }

      if (req.command === 'mssanitizer') {
        if (sanitizerShouldFail) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: '====== ERROR: Out of bounds write at 0x12400100 in kernel vector_add\n====== ERROR SUMMARY: 1 errors',
            durationMs: 10,
          };
        }
        return {
          exitCode: 0,
          stdout:
            `====== ERROR SUMMARY: 0 errors from 0 contexts\nmultiops_bench ok (2 cases: c0,c1) abi=2 artifact=${path.join(req.cwd, '.multiops-runner', 'driver', 'build_san', 'libmultiops_op.so')}`,
          stderr: '',
          durationMs: 10,
        };
      }

      if (req.command === 'python3' && req.args[0]?.endsWith('benchmark_stream_sync.py')) {
        return {
          exitCode: 0,
          stdout: [
            'MULTIOPS_EXECUTED_CASES=c0,c1',
            MULTIOPS_JSON_BEGIN_MARKER,
            JSON.stringify({
              warmupRuns: 2,
              repeatRuns: 5,
              samplesUs: [20.5, 20.0, 20.1, 20.2, 20.4],
              medianLatencyUs: 20.2,
              timing: {
                protocolVersion: '2',
                method: 'npu_event',
                primaryCaseId: 'c0',
                samplesUs: [20.5, 20.0, 20.1, 20.2, 20.4],
                warmupRuns: 2,
                repeatRuns: 5,
              },
              abiVersion: 2,
              device: 'npu:0',
              soSha256: ELF_SHA,
              manifestSha256: createHash('sha256').update(manifestContent).digest('hex'),
              executedCaseIds: ['c0', 'c1'],
            }),
            MULTIOPS_JSON_END_MARKER,
          ].join('\n'),
          stderr: '',
          durationMs: 10,
        };
      }

      if (req.command === 'msprof') {
        const outArg = req.args.find((a) => a.startsWith('--output='));
        const outDir = outArg!.slice('--output='.length);
        const profSubDir = path.join(outDir, 'PROF_0001', 'mindstudio_profiler_output');
        await fs.mkdir(profSubDir, { recursive: true });
        await fs.writeFile(
          path.join(profSubDir, 'op_summary_0.csv'),
          [
            'Op Name,Task Duration(us),aic_mac_ratio,aic_vec_ratio,aic_scalar_ratio,aic_mte2_ratio,pipe_bubble_ratio,gm_bw_amplification',
            'VectorAdd,90.0,0.08,0.72,0.05,0.22,0.06,1.15',
          ].join('\n'),
          'utf8',
        );
        const appArg = req.args.find((a) => a.startsWith('--application=')) ?? '';
        const profiledCase = /--case-ids\s+([A-Za-z0-9_.-]+)/.exec(appArg)?.[1] ?? 'c0';
        return {
          exitCode: 0,
          stdout: `multiops_bench ok (1 cases: ${profiledCase}) abi=2 artifact=${path.join(req.cwd, '.multiops-runner', 'driver', 'build', 'libmultiops_op.so')}\nmsprof finished`,
          stderr: '',
          durationMs: 15,
        };
      }

      throw new Error(`Unexpected command: ${req.command} ${req.args.join(' ')}`);
    };

    const runner = new RealCANNToolchainRunner({
      socVersion: 'Ascend910B1',
      commandExecutor: async (rawReq) =>
        fakeExecutor(
          rawReq.command === 'true'
            ? { ...rawReq, command: rawReq.args[0]!, args: rawReq.args.slice(1) }
            : rawReq,
        ),
      workerIsolationCommand: ['true'],
    });
    expect(runner.kind).toBe('real-cann');

    // 1. Init project
    const initRes = await runner.initOperatorProject({ workDir, contract });
    expect(initRes.ok).toBe(true);
    expect(initRes.kernelSourceRelPath).toBe('op_kernel/vector_add.cpp');
    const opProto = await fs.readFile(path.join(workDir, 'op_proto.json'), 'utf8');
    expect(opProto).toContain('VectorAdd');

    // 2. Build with ccache enabled (clean=false)
    const warmBuild = await runner.build({ workDir, operatorName: contract.operatorName });
    expect(warmBuild.ok).toBe(true);
    expect(warmBuild.ccacheHitRate).toBeCloseTo(0.85, 4);
    expect(warmBuild.artifactPath).toMatch(/libmultiops_op\.so$/);
    const warmConfigure = recordedCalls.find(
      (c) => c.command === 'cmake' && c.args[0] === '-S',
    )!;
    expect(warmConfigure.args).toContain('-DCMAKE_CXX_COMPILER_LAUNCHER=ccache');
    expect(warmConfigure.env?.CCACHE_DIR).toBeDefined();
    expect(warmConfigure.env?.CCACHE_DISABLE).toBeUndefined();

    // 3. Verify accuracy + msSanitizer with ASCEND_RT_VISIBLE_DEVICES
    sanitizerShouldFail = true;
    const failedVerify = await runner.verifyAccuracyAndMemory({
      workDir,
      contract,
      frozenDirPath: frozenDir,
      deviceEnv: { ASCEND_RT_VISIBLE_DEVICES: '2' },
    });
    expect(failedVerify.ok).toBe(false);
    expect(failedVerify.accuracy.passed).toBe(true);
    expect(failedVerify.sanitizer.zeroError).toBe(false);
    expect(failedVerify.sanitizer.issues[0]?.kind).toBe('out_of_bounds');

    const pyVerifyCall = recordedCalls.find(
      (c) => c.command === 'python3' && c.args[0]?.endsWith('verify_double_golden.py'),
    )!;
    expect(pyVerifyCall.env?.ASCEND_RT_VISIBLE_DEVICES).toBe('2');
    expect(pyVerifyCall.args).toContain(frozenDir);

    const sanCall = recordedCalls.find((c) => c.command === 'mssanitizer')!;
    expect(sanCall.env?.ASCEND_RT_VISIBLE_DEVICES).toBe('2');
    expect(sanCall.args).toContain('--tool=memcheck');

    // 4. Benchmark + msprof + Roofline
    sanitizerShouldFail = false;
    const profRes = await runner.benchmarkAndProfile({
      workDir,
      contract,
      frozenDirPath: frozenDir,
      baselineLatencyUs: 50.0,
      firstCandidateLatencyUs: 40.0,
      deviceEnv: { ASCEND_RT_VISIBLE_DEVICES: '1' },
    });
    expect(profRes.ok).toBe(true);
    // The device-event median (20.2 us) is authoritative; CSV diagnostics never replace it.
    expect(profRes.profiling.medianLatencyUs).toBeCloseTo(20.2, 4);
    expect(profRes.profiling.primaryBottleneck).toBe('compute_vector');
    expect(profRes.roofline.speedup).toBeCloseTo(50 / 20.2, 4);
    expect(profRes.roofline.gainOpt).toBeCloseTo(40 / 20.2, 4);
    expect(profRes.samplesUs).toEqual([20.5, 20.0, 20.1, 20.2, 20.4]);

    // 5. Stage 3 Clean Build verification: strips .git, disables ccache, mounts frozenDir
    recordedCalls.length = 0;
    const cleanRes = await runner.runCleanBuildVerification({
      cleanDir,
      sourceDir: workDir,
      contract,
      frozenDirPath: frozenDir,
      expectedManifestSha256: manifestContent.trim(),
      baselineLatencyUs: 50.0,
      firstCandidateLatencyUs: 40.0,
      deviceEnv: { ASCEND_RT_VISIBLE_DEVICES: '0' },
    });
    expect(cleanRes.passed).toBe(true);
    expect(cleanRes.failedGates).toEqual([]);
    expect(cleanRes.manifestVerified).toBe(true);
    expect(cleanRes.build.ccacheHitRate).toBe(0);
    expect(cleanRes.perfTargetMet).toBe(true);

    // Ensure .git was not copied to cleanDir
    await expect(fs.access(path.join(cleanDir, '.git'))).rejects.toThrow();

    // Ensure Stage 3 cmake did NOT pass ccache launcher and set CCACHE_DISABLE=1
    const cleanCmake = recordedCalls.find(
      (c) => c.command === 'cmake' && c.args[0] === '-S',
    )!;
    expect(cleanCmake.args).not.toContain('-DCMAKE_CXX_COMPILER_LAUNCHER=ccache');
    expect(cleanCmake.args).toContain('-S');
    expect(
      cleanCmake.args.some((a) =>
        String(a).replaceAll('\\', '/').includes('.multiops-runner/driver'),
      ),
    ).toBe(true);
  });
});

describe('HttpMcpRelayServer', () => {
  it('serves MCP JSON-RPC 2.0 over HTTP with Bearer auth, tool filtering, quota, and revoke()', async () => {
    const workDir = await createTempDir('multiops-http-mcp-');
    const contract = makeSampleContract();
    const port = new MockAscendToolchainRunner();
    await port.initOperatorProject({ workDir, contract });

    const leaseManager = new NpuDeviceLeaseManager({ deviceIds: [0] });

    const server = new HttpMcpRelayServer();
    activeServers.push(server);
    const addr = await server.start({ host: '127.0.0.1', port: 0 });
    expect(addr.port).toBeGreaterThan(0);

    // Mount dispatcher with allowRag: false and maxEvalQuota: 2
    const dispatcher = new ScopedMcpToolDispatcher({
      taskId: contract.taskId,
      branchId: 'arch-http-0',
      worktreePath: workDir,
      contract,
      maxEvalQuota: 2,
      allowRag: false,
      port,
      leaseManager,
    });
    const endpoint = server.mountDispatcher(dispatcher);
    expect(endpoint.url).toBe(`${addr.baseUrl}/mcp/${endpoint.endpointId}`);
    expect(endpoint.bearerToken).toBe(dispatcher.token);

    // Health endpoint reports active endpoint
    const healthRes = await fetch(`${addr.baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true, activeEndpoints: 1 });

    // Missing or wrong Bearer token -> 401
    const unauthRes = await fetch(endpoint.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    expect(unauthRes.status).toBe(401);

    const wrongTokenRes = await fetch(endpoint.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer wrong-token',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    expect(wrongTokenRes.status).toBe(401);

    const callRpc = async (id: number, method: string, params?: unknown) => {
      const res = await fetch(endpoint.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${endpoint.bearerToken}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      return { status: res.status, json: (await res.json()) as Record<string, any> };
    };

    // 1. initialize
    const initRpc = await callRpc(1, 'initialize', {});
    expect(initRpc.status).toBe(200);
    expect(initRpc.json.result.capabilities.tools).toBeDefined();
    expect(initRpc.json.result.serverInfo.name).toBe('multiops-ascend-mcp-relay');

    // 2. tools/list hides ascend_rag_query when allowRag=false
    const listRpc = await callRpc(2, 'tools/list');
    expect(listRpc.status).toBe(200);
    const toolNames = (listRpc.json.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(toolNames).toEqual(['ascend_build', 'ascend_verify', 'ascend_profile']);
    expect(toolNames).not.toContain('ascend_rag_query');

    // 3. tools/call ascend_build (does not consume eval quota)
    const buildRpc = await callRpc(3, 'tools/call', { name: 'ascend_build', arguments: {} });
    expect(buildRpc.status).toBe(200);
    expect(buildRpc.json.result.isError).toBe(false);
    expect(buildRpc.json.result.structuredContent.ok).toBe(true);
    expect(dispatcher.getQuotaStatus().localEvalsUsed).toBe(0);

    // 4. tools/call ascend_verify & ascend_profile consume 2 evals
    const verifyRpc = await callRpc(4, 'tools/call', { name: 'ascend_verify', arguments: {} });
    expect(verifyRpc.json.result.isError).toBe(false);
    expect(verifyRpc.json.result.structuredContent.ok).toBe(true);

    const profileRpc = await callRpc(5, 'tools/call', { name: 'ascend_profile', arguments: {} });
    expect(profileRpc.json.result.isError).toBe(false);
    expect(profileRpc.json.result.structuredContent.ok).toBe(true);
    expect(dispatcher.getQuotaStatus().localEvalsUsed).toBe(2);

    // 5. 3rd eval is recorded past the advisory local maxEvalQuota without rejecting the call
    const overQuotaRpc = await callRpc(6, 'tools/call', { name: 'ascend_verify', arguments: {} });
    expect(overQuotaRpc.status).toBe(200);
    expect(overQuotaRpc.json.result.isError).toBe(false);
    expect(overQuotaRpc.json.result.structuredContent.ok).toBe(true);
    expect(dispatcher.getQuotaStatus().localEvalsUsed).toBe(3);
    expect(dispatcher.getQuotaStatus().remainingLocalQuota).toBe(0);

    // 6. revoke() unmounts route and subsequent requests fail immediately (404)
    await endpoint.revoke('branch finished');
    expect(dispatcher.isRevoked()).toBe(true);
    expect(server.getActiveEndpointCount()).toBe(0);

    const afterRevokeRes = await fetch(endpoint.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${endpoint.bearerToken}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' }),
    });
    expect(afterRevokeRes.status).toBe(404);

    // Also verify external dispatcher.revoke() triggers 401 and auto-unmount
    const dispatcher2 = new ScopedMcpToolDispatcher({
      taskId: contract.taskId,
      branchId: 'arch-http-1',
      worktreePath: workDir,
      contract,
      maxEvalQuota: 1,
      allowRag: true,
      port,
      leaseManager,
    });
    const endpoint2 = server.mountDispatcher(dispatcher2);
    dispatcher2.revoke('external host abort');
    const revokedDirectlyRes = await fetch(endpoint2.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${endpoint2.bearerToken}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/list' }),
    });
    expect(revokedDirectlyRes.status).toBe(401);
    expect(server.getActiveEndpointCount()).toBe(0);
  });
});

describe('SSH CANN generation-aware Roofline peaks', () => {
  it('uses Ascend910B peaks for dav-c220/Ascend910 targets and Ascend950 peaks otherwise', () => {
    expect(resolveSshCannDefaultPeaks({ npuArch: 'dav-c220', socVersion: 'Ascend910B3' })).toEqual({
      pPeakOpsPerSec: 3.2e14,
      bPeakBytesPerSec: 1.6e12,
    });
    expect(resolveSshCannDefaultPeaks({ npuArch: 'dav-2201' })).toEqual({
      pPeakOpsPerSec: 3.2e14,
      bPeakBytesPerSec: 1.6e12,
    });
    expect(resolveSshCannDefaultPeaks({ socVersion: 'Ascend910_93' })).toEqual({
      pPeakOpsPerSec: 3.2e14,
      bPeakBytesPerSec: 1.6e12,
    });
    expect(resolveSshCannDefaultPeaks({ npuArch: 'dav-3510', socVersion: 'Ascend950DT_9582' })).toEqual({
      pPeakOpsPerSec: 8.0e14,
      bPeakBytesPerSec: 3.2e12,
    });
    expect(resolveSshCannDefaultPeaks({})).toEqual({
      pPeakOpsPerSec: 8.0e14,
      bPeakBytesPerSec: 3.2e12,
    });
  });

  it('honours explicit peak overrides on an Ascend910B runner', () => {
    const runner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@ascend-host.example',
      npuArch: 'dav-c220',
      socVersion: 'Ascend910B3',
      defaultPPeakOpsPerSec: 1.5e14,
      defaultBPeakBytesPerSec: 9e11,
    });
    expect(
      (runner as unknown as { defaultPPeakOpsPerSec: number }).defaultPPeakOpsPerSec,
    ).toBe(1.5e14);
    expect(
      (runner as unknown as { defaultBPeakBytesPerSec: number }).defaultBPeakBytesPerSec,
    ).toBe(9e11);
    const defaulted = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@ascend-host.example',
      npuArch: 'dav-c220',
      socVersion: 'Ascend910B3',
    });
    expect(
      (defaulted as unknown as { defaultPPeakOpsPerSec: number }).defaultPPeakOpsPerSec,
    ).toBe(3.2e14);
    expect(
      (defaulted as unknown as { defaultBPeakBytesPerSec: number }).defaultBPeakBytesPerSec,
    ).toBe(1.6e12);
  });
});

describe('CANN 9.3.0 parsers & SshRemoteCannToolchainRunner', () => {
  it('parses real CANN 9.3.0 AIV op_summary CSV and mssanitizer zero-error output', () => {
    const cannySan = [
      '[mssanitizer] Start memcheck sanitizer on kernel rms_norm_kernel',
      '[mssanitizer] Sanitizer finished on kernel rms_norm_kernel. No error detected.',
    ].join('\n');
    expect(parseMsSanitizerReport(cannySan)).toMatchObject({
      passed: true,
      zeroError: true,
      issueCount: 0,
    });

    const realCsv = [
      'Device_id,Model ID,Task ID,Stream ID,Op Name,OP Type,OP State,Task Type,Task Start Time(us),Task Duration(us),Task Wait Time(us),Block Num,Mix Block Num,HF32 Eligible,Input Shapes,Input Data Types,Input Formats,Output Shapes,Output Data Types,Output Formats,Context ID,aicore_time(us),aic_total_cycles,aic_mac_time(us),aic_mac_ratio,aic_scalar_time(us),aic_scalar_ratio,aic_mte1_time(us),aic_mte1_ratio,aic_mte2_time(us),aic_mte2_ratio,aic_mte3_time(us),aic_mte3_ratio,aic_fixpipe_time(us),aic_fixpipe_ratio,aic_icache_miss_rate,aiv_time(us),aiv_total_cycles,aiv_vec_time(us),aiv_vec_ratio,aiv_scalar_time(us),aiv_scalar_ratio,aiv_mte2_time(us),aiv_mte2_ratio,aiv_mte3_time(us),aiv_mte3_ratio,aiv_icache_miss_rate,cube_utilization(%)',
      '0,4294967295,6,61,rms_norm_kernel,rms_norm_kernel,dynamic,AI_VECTOR_CORE,1795956734001321.394,6.309,0,8,0,NO,N/A,N/A,N/A,N/A,N/A,N/A,N/A,0.0,0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,5.54,66156,0.972,0.175,1.262,0.228,1.96,0.354,0.864,0.156,0.06,0.000',
    ].join('\n');

    const parsed = parseMsprofSummary(realCsv, 12.0);
    expect(parsed.medianLatencyUs).toBeCloseTo(6.309, 3);
    expect(parsed.cubeUtil).toBe(0);
    expect(parsed.vectorUtil).toBeCloseTo(0.175, 4);
    expect(parsed.scalarRatio).toBeCloseTo(0.228, 4);
    expect(parsed.mteRatio).toBeCloseTo(0.354, 4);
    expect(parsed.bubbleRatio).toBeCloseTo((6.309 - 5.54) / 6.309, 3);
  });

  it('orchestrates A5 (dav-3510) init, tar-over-ssh sync, build, verify, profile, and clean verification', async () => {
    const workDir = await createTempDir('multiops-ssh-work-');
    const cleanDir = await createTempDir('multiops-ssh-clean-');
    const frozenDir = await createTempDir('multiops-ssh-frozen-');
    await fs.writeFile(path.join(frozenDir, 'manifest.sha256'), 'abc123\n', 'utf8');
    await fs.writeFile(path.join(frozenDir, 'golden_reference.py'), 'def golden_reference(x, w): return x\n', 'utf8');
    await fs.writeFile(
      path.join(frozenDir, 'test_cases.json'),
      JSON.stringify({
        cases: [
          { caseId: 'c0', category: 'normal', inputShapes: { x: [16, 1024], weight: [1024] } },
          { caseId: 'c1', category: 'tail', inputShapes: { x: [33, 4099], weight: [4099] } },
        ],
      }),
      'utf8',
    );

    const contract = makeSampleContract({
      operatorName: 'RmsNorm',
      inputs: [
        { name: 'x', dtype: 'FP16', format: 'ND', targetShapes: [[16, 1024]] },
        { name: 'weight', dtype: 'FP16', format: 'ND', targetShapes: [[1024]] },
      ],
      outputs: [{ name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [[16, 1024]] }],
      attributes: { eps: 1e-6 },
      frozenFiles: {
        goldenScriptRelPath: 'golden_reference.py',
        testCasesRelPath: 'test_cases.json',
        manifestSha256: 'abc123',
      },
    });

    const recorded: SshExecRequest[] = [];
    let hardwareDetailMode: 'ok' | 'fail' = 'ok';
    let fastMsprofMode: 'valid' | 'missing' | 'invalid' = 'valid';
    let sourceBuildFails = false;
    const fakeExec: SshCommandExecutor = async (req) => {
      recorded.push(req);
      if (req.command === 'tar') {
        return {
          exitCode: 0,
          stdout: 'TAR_BYTES',
          stderr: '',
          stdoutBuffer: Buffer.from('TAR_BYTES'),
          durationMs: 2,
        };
      }
      const remoteCmd = req.args[req.args.length - 1] ?? '';
      if (remoteCmd.includes('__MULTIOPS_CACHE_SHA__')) {
        return {
          exitCode: 0,
          stdout: `__MULTIOPS_CACHE_SHA__so=${ELF_SHA} san=${createHash('sha256').update(ELF_BYTES).digest('hex')}\n__MULTIOPS_CACHE_FILES__ready\n`,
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
      if (
        remoteCmd.includes('sha256sum') &&
        !remoteCmd.includes('verify_double_golden') &&
        !remoteCmd.includes('mssanitizer') &&
        !remoteCmd.includes('msprof')
      ) {
        const caseOut = /sha256sums+'?([^'s]+)'?/.exec(remoteCmd);
        const target = caseOut?.[1] ?? '';
        return { exitCode: 0, stdout: target.includes('build_san') ? createHash('sha256').update(ELF_BYTES).digest('hex') : ELF_SHA, stderr: '', durationMs: 1 };
      }
      if (remoteCmd.includes('__MULTIOPS_ABI__')) {
        return { exitCode: 0, stdout: '__MULTIOPS_ABI__{"v":2}', stderr: '', durationMs: 1 };
      }
      if (remoteCmd.includes('cmake --build') && remoteCmd.includes('build_source_g')) {
        if (sourceBuildFails) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: 'simulated source debug build failure',
            durationMs: 2,
          };
        }
        return { exitCode: 0, stdout: 'source debug build ok', stderr: '', durationMs: 2 };
      }
      const runnerRequest = parseRemoteRunnerRequest(remoteCmd);
      if (runnerRequest?.op === 'sanitizer_suite') {
        const remoteSanSo = String(runnerRequest.remoteSanSo ?? '');
        const toolNames = Array.isArray(runnerRequest.tools)
          ? runnerRequest.tools.map(String)
          : ['memcheck', 'initcheck', 'racecheck', 'synccheck'];
        const toolsResult: Record<string, { exitCode: number; output: string }> = {};
        for (const tool of toolNames) {
          toolsResult[tool] = {
            exitCode: 0,
            output: `[mssanitizer] Sanitizer finished on kernel rms_norm_kernel. No error detected.\nmultiops_bench ok (2 cases: c0,c1) abi=2 artifact=${remoteSanSo}`,
          };
        }
        return {
          exitCode: 0,
          stdout: remoteRunnerMarker({
            ok: true,
            op: 'sanitizer_suite',
            postSoSha256: ELF_SHA,
            tools: toolsResult,
          }),
          stderr: '',
          durationMs: 5,
        };
      }
      if (runnerRequest?.op === 'fast_profile') {
        const manifestSha = createHash('sha256')
          .update(['abc123', ''].join(String.fromCharCode(10)))
          .digest('hex');
        const benchJson = {
          warmupRuns: Number(runnerRequest.warmup ?? 1),
          repeatRuns: Number(runnerRequest.repeat ?? 3),
          samplesUs: [7.1, 6.8, 6.9],
          medianLatencyUs: 7.0,
          timing: {
            protocolVersion: '2',
            method: 'npu_event',
            primaryCaseId: 'c0',
            samplesUs: [7.1, 6.8, 6.9],
            warmupRuns: 1,
            repeatRuns: 3,
          },
          executedCaseIds: ['c0'],
          abiVersion: 2,
          device: 'npu:0',
          soSha256: ELF_SHA,
          manifestSha256: manifestSha,
        };
        const fastCsv = [
          'Op Name,Task Type,Task Duration(us),aicore_time(us),aiv_time(us),aiv_vec_ratio,aiv_scalar_ratio,aiv_mte2_ratio,aiv_mte3_ratio',
          'rms_norm_kernel,AI_VECTOR_CORE,6.309,0.0,5.54,0.175,0.228,0.354,0.156',
        ].join('\n');
        return {
          exitCode: 0,
          stdout: remoteRunnerMarker({
            ok: true,
            op: 'fast_profile',
            soSha256: ELF_SHA,
            benchExitCode: 0,
            benchStdout: `${MULTIOPS_JSON_BEGIN_MARKER}\n${JSON.stringify(benchJson)}\n${MULTIOPS_JSON_END_MARKER}`,
            benchStderr: '',
            benchJson,
            ...(fastMsprofMode === 'missing'
              ? {}
              : {
                  fastMsprof: {
                    caseId: String(runnerRequest.primaryCaseId ?? 'c0'),
                    exitCode: fastMsprofMode === 'invalid' ? 1 : 0,
                    stdout: 'multiops_bench ok (1 cases: c0)',
                    stderr: '',
                    summaryCsv:
                      fastMsprofMode === 'invalid'
                        ? 'Op Name,Task Type\nrms_norm_kernel,AI_VECTOR_CORE'
                        : fastCsv,
                  },
                }),
          }),
          stderr: '',
          durationMs: 5,
        };
      }
      if (runnerRequest?.op === 'full_profile') {
        const soPath = String(runnerRequest.soPath ?? '');
        const manifestSha = createHash('sha256')
          .update(['abc123', ''].join(String.fromCharCode(10)))
          .digest('hex');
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
          abiVersion: 2,
          device: 'npu:0',
          soSha256: ELF_SHA,
          manifestSha256: manifestSha,
        };
        const expectedCaseIds = Array.isArray(runnerRequest.expectedCaseIds)
          ? runnerRequest.expectedCaseIds.map(String)
          : ['c0', 'c1'];
        const csv = [
          'Op Name,Task Type,Task Duration(us),aicore_time(us),aiv_time(us),aiv_vec_ratio,aiv_scalar_ratio,aiv_mte2_ratio,aiv_mte3_ratio',
          'rms_norm_kernel,AI_VECTOR_CORE,6.309,0.0,5.54,0.175,0.228,0.354,0.156',
        ].join('\n');
        const msprofCases = expectedCaseIds.map((caseId) => ({
          caseId,
          exitCode: 0,
          stdout: `multiops_bench ok (1 cases: ${caseId}) abi=2 artifact=${soPath}`,
          stderr: '',
          summaryCsv: csv,
        }));
        let hardwareDetail: Record<string, unknown>;
        if (hardwareDetailMode === 'fail') {
          hardwareDetail = {
            exitCode: 7,
            stdout: '',
            stderr: 'simulated msprof op detail failure',
          };
        } else {
          const opBasic = [
            'Op Name,Op Type,Task Duration(us),Block Dim,Current Freq(MHz),Rated Freq(MHz)',
            'rms_norm_kernel,AI_VECTOR_CORE,6.0,32,1650,1800',
          ].join('\n');
          const pipe = [
            'block_id,aiv_time_us,aiv_mte1_active_bw(GB/s),aiv_mte2_active_bw(GB/s),aic_fixpipe_active_bw(GB/s),aic_fixpipe_ratio,aiv_vec_ratio,aiv_scalar_wait_time(us)',
            '0,6.0,25,120,18,0.15,0.6,1.2',
            '1,7.5,35,140,22,0.25,0.7,1.8',
          ].join('\n');
          const resource = [
            'block_id,aiv_vec_bank_cflt_ratio,aiv_vec_bankgroup_cflt_ratio,aiv_vec_wait_ratio',
            '0,0.08,0.09,0.12',
          ].join('\n');
          const memoryUb = [
            'block_id,aiv_ub_read_bw_vector(GB/s)',
            '0,150',
          ].join('\n');
          const l2 = [
            'block_id,aiv_read_hit_rate,aiv_write_hit_rate,aiv_total_hit_rate',
            '0,82,61,72',
          ].join('\n');
          const memory = [
            'block_id,gm_read_bytes,gm_write_bytes',
            '0,8388608,4194304',
          ].join('\n');
          const memoryL0 = [
            'block_id,aic_l1_read_bw_gb_s,aic_l1_write_bw_gb_s,aic_l0a_read_bw_gb_s,aic_l0b_read_bw_gb_s,aic_l0c_read_bw_gb_s,aic_l0c_write_bw_gb_s',
            '0,180,90,240,220,60,75',
          ].join('\n');
          const arithmetic = [
            'block_id,aiv_vec_fp16_ratio',
            '0,0.55',
          ].join('\n');
          const hwStdout = [
            `multiops_bench ok (1 cases: c0) abi=2 artifact=${soPath}`,
            'RoofLine Summary Report:',
            '  Memory Bandwidth: 55%',
            '[INFO] done',
            'Performance Summary Report:',
            '1) Reduce GM traffic.',
            '[INFO] end',
            'Occupancy Summary Report:',
            '1) vector0 of core[1] takes more time than other vector cores.',
            '[INFO] occupancy end',
          ].join('\n');
          hardwareDetail = {
            exitCode: 0,
            stdout: hwStdout,
            stderr: '',
            opBasicInfoCsv: opBasic,
            pipeUtilizationCsv: pipe,
            resourceConflictCsv: resource,
            memoryUbCsv: memoryUb,
            l2CacheCsv: l2,
            memoryCsv: memory,
            memoryL0Csv: memoryL0,
            arithmeticCsv: arithmetic,
          };
        }
        return {
          exitCode: 0,
          stdout: remoteRunnerMarker({
            ok: true,
            op: 'full_profile',
            preSoSha256: ELF_SHA,
            postSoSha256: ELF_SHA,
            bench: {
              exitCode: 0,
              stdout: `MULTIOPS_EXECUTED_CASES=c0,c1\n${MULTIOPS_JSON_BEGIN_MARKER}\n${JSON.stringify(benchJson)}\n${MULTIOPS_JSON_END_MARKER}`,
              stderr: '',
              json: benchJson,
            },
            msprofCases,
            hardwareDetail,
            ...(runnerRequest.collectSource === true && runnerRequest.sourceDebugReady === true
              ? {
                  sourceDetail: {
                    sourceFdata: '1 rms_norm_kernel 304 4096\n',
                    sourceSymbolizer: [
                      '@@OFFSET 0x304',
                      'KernelRmsNorm<float>::Process() (.vector)',
                      '/workspace/op_kernel/rms_norm_kernel.cpp:60:19',
                    ].join('\n'),
                    sourceOpName: 'rms_norm_kernel',
                    sourceExitCode: 0,
                    sourceError: '',
                    sourceTruncated: false,
                  },
                }
              : {}),
          }),
          stderr: '',
          durationMs: 5,
        };
      }
      if (remoteCmd.includes('verify_double_golden.py')) {
        return {
          exitCode: 0,
          stdout: `MULTIOPS_EXECUTED_CASES=c0,c1\n${MULTIOPS_JSON_BEGIN_MARKER}\n${JSON.stringify(
            {
              ...makeAccuracyResult(true, ['c0', 'c1']),
              manifestSha256: createHash('sha256').update(['abc123', ''].join('\n')).digest('hex'),
            },
          )}\n${MULTIOPS_JSON_END_MARKER}`,
          stderr: `__MULTIOPS_SAN_PRE_SHA__${ELF_SHA}\n`,
          durationMs: 5,
        };
      }
      if (remoteCmd.includes('mssanitizer')) {
        return {
          exitCode: 0,
          stdout:
            `[mssanitizer] Sanitizer finished on kernel rms_norm_kernel. No error detected.\nmultiops_bench ok (2 cases: c0,c1) abi=2 artifact=${extractArtifactPath(remoteCmd)}`,
          stderr: `__MULTIOPS_SAN_POST_SHA__${ELF_SHA}\n__MULTIOPS_SAN_RC__0\n`,
          durationMs: 5,
        };
      }
      if (remoteCmd.includes('benchmark_stream_sync.py')) {
        return {
          exitCode: 0,
          stdout: `MULTIOPS_EXECUTED_CASES=c0,c1\n${MULTIOPS_JSON_BEGIN_MARKER}\n${JSON.stringify({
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
            abiVersion: 2,
            device: 'npu:0',
            soSha256: ELF_SHA,
            manifestSha256: createHash('sha256').update(['abc123', ''].join(String.fromCharCode(10))).digest('hex'),
          })}\n${MULTIOPS_JSON_END_MARKER}`,
          stderr: '',
          durationMs: 5,
        };
      }
      if (remoteCmd.includes('opprof_detail')) {
        if (hardwareDetailMode === 'fail') {
          return { exitCode: 7, stdout: '', stderr: 'simulated msprof op detail failure', durationMs: 2 };
        }
        const block = (name: string, body: string): string =>
          `__MULTIOPS_HW_${name}_BEGIN__\n${body}\n__MULTIOPS_HW_${name}_END__`;
        const opBasic = [
          'Op Name,Op Type,Task Duration(us),Block Dim,Current Freq(MHz),Rated Freq(MHz)',
          'rms_norm_kernel,AI_VECTOR_CORE,6.0,32,1650,1800',
        ].join('\n');
        const pipe = [
          'block_id,aiv_time_us,aiv_mte1_active_bw(GB/s),aiv_mte2_active_bw(GB/s),aic_fixpipe_active_bw(GB/s),aic_fixpipe_ratio,aiv_vec_ratio,aiv_scalar_wait_time(us)',
          '0,6.0,25,120,18,0.15,0.6,1.2',
          '1,7.5,35,140,22,0.25,0.7,1.8',
        ].join('\n');
        const resource = [
          'block_id,aiv_vec_bank_cflt_ratio,aiv_vec_bankgroup_cflt_ratio,aiv_vec_wait_ratio',
          '0,0.08,0.09,0.12',
        ].join('\n');
        const memoryUb = [
          'block_id,aiv_ub_read_bw_vector(GB/s)',
          '0,150',
        ].join('\n');
        const l2 = [
          'block_id,aiv_read_hit_rate,aiv_write_hit_rate,aiv_total_hit_rate',
          '0,82,61,72',
        ].join('\n');
        const memory = [
          'block_id,gm_read_bytes,gm_write_bytes',
          '0,8388608,4194304',
        ].join('\n');
        const memoryL0 = [
          'block_id,aic_l1_read_bw_gb_s,aic_l1_write_bw_gb_s,aic_l0a_read_bw_gb_s,aic_l0b_read_bw_gb_s,aic_l0c_read_bw_gb_s,aic_l0c_write_bw_gb_s',
          '0,180,90,240,220,60,75',
        ].join('\n');
        const arithmetic = [
          'block_id,aiv_vec_fp16_ratio',
          '0,0.55',
        ].join('\n');
        const stdout = [
          `multiops_bench ok (1 cases: c0) abi=2 artifact=${extractArtifactPath(remoteCmd)}`,
          'RoofLine Summary Report:',
          '  Memory Bandwidth: 55%',
          '[INFO] done',
          'Performance Summary Report:',
          '1) Reduce GM traffic.',
          '[INFO] end',
          block('OP_BASIC', opBasic),
          block('PIPE', pipe),
          block('RESOURCE', resource),
          block('MEMORY_UB', memoryUb),
          block('L2', l2),
          block('MEMORY', memory),
          block('MEMORY_L0', memoryL0),
          block('ARITHMETIC', arithmetic),
        ].join('\n');
        return { exitCode: 0, stdout, stderr: '', durationMs: 5 };
      }
      if (remoteCmd.includes('msprof')) {
        const csv = [
          'Op Name,Task Type,Task Duration(us),aicore_time(us),aiv_time(us),aiv_vec_ratio,aiv_scalar_ratio,aiv_mte2_ratio,aiv_mte3_ratio',
          'rms_norm_kernel,AI_VECTOR_CORE,6.309,0.0,5.54,0.175,0.228,0.354,0.156',
        ].join('\n');
        const profiledCase = /--case-ids[\s\S]{0,200}?\b(c[0-9]+)\b/.exec(remoteCmd)?.[1] ?? 'c0';
        return {
          exitCode: 0,
          stdout: `multiops_bench ok (1 cases: ${profiledCase}) abi=2 artifact=${extractArtifactPath(remoteCmd)}\n__MULTIOPS_PROF_BEGIN__\n${csv}\n__MULTIOPS_PROF_END__`,
          stderr: '',
          durationMs: 5,
        };
      }
      if (
        remoteCmd.includes('libmultiops_op.so') &&
        remoteCmd.includes('cat ') &&
        !remoteCmd.includes('msprof') &&
        !remoteCmd.includes('mssanitizer')
      ) {
        const elfBytes = ELF_BYTES;
        return {
          exitCode: 0,
          stdout: elfBytes.toString('latin1'),
          stderr: '',
          stdoutBuffer: elfBytes,
          durationMs: 2,
        };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 3 };
    };

    const runner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@ascend-host.example',
      workerIsolationCommand: ['true'],
      commandExecutor: fakeExec,
    });
    expect(runner.kind).toBe('real-cann');

    const initRes = await runner.initOperatorProject({ workDir, contract });
    expect(initRes.ok).toBe(true);
    expect(initRes.generatedFiles).toContain('CMakeLists.txt');
    expect(initRes.generatedFiles).toContain('op_kernel/rms_norm_kernel.cpp');
    expect(initRes.generatedFiles).toContain('op_host/bench_main.cpp');
    expect(initRes.generatedFiles).toContain('python/verify_double_golden.py');
    const cmakeText = await fs.readFile(path.join(workDir, 'CMakeLists.txt'), 'utf8');
    expect(cmakeText).toContain('find_package(ASC REQUIRED)');
    expect(cmakeText).toContain('--npu-soc=Ascend950DT_9582');
    expect(cmakeText).toContain('ENABLE_SANITIZER');

    const cleanRes = await runner.runCleanBuildVerification({
      cleanDir,
      sourceDir: workDir,
      contract,
      frozenDirPath: frozenDir,
      expectedManifestSha256: 'abc123',
      deviceEnv: { ASCEND_RT_VISIBLE_DEVICES: '0' },
    });

    expect(cleanRes.passed).toBe(true);
    expect(cleanRes.build.ok).toBe(true);
    expect(cleanRes.verify?.accuracy.passed).toBe(true);
    expect(cleanRes.verify?.sanitizer.zeroError).toBe(true);
    // Device-event median (7.0 us) wins over the CSV diagnostic value (6.309 us).
    expect(cleanRes.profile?.profiling.medianLatencyUs).toBeCloseTo(7.0, 4);
    expect(cleanRes.profile?.profiling.mteRatio).toBeCloseTo(0.354, 4);
    // Hardware details from `msprof op` are attached and memory amplification is synced.
    expect(cleanRes.profile?.hardwareDetails).toMatchObject({
      opName: 'rms_norm_kernel',
      opType: 'AI_VECTOR_CORE',
      blockDim: 32,
      deviceTaskDurationUs: 6,
      hostEventMedianUs: 7,
      launchOverheadUs: 1,
      coreImbalance: {
        activeBlocks: 2,
        imbalanceRatio: 1.25,
        slowestBlockId: 1,
      },
      resourceConflict: {
        vecBankConflictRatio: 0.08,
        vecBankgroupConflictRatio: 0.09,
        vecWaitRatio: 0.12,
      },
      pipeDetails: {
        mte1ActiveBwGBs: 30,
        mte2ActiveBwGBs: 130,
        fixpipeActiveBwGBs: 20,
        fixpipeRatio: 0.2,
        vecRatio: 0.65,
        scalarWaitUs: 1.5,
      },
      memoryDetails: {
        l1ReadBwGBs: 180,
        l1WriteBwGBs: 90,
        l0aReadBwGBs: 240,
        l0bReadBwGBs: 220,
        l0cReadBwGBs: 60,
        l0cWriteBwGBs: 75,
        l2ReadHitRatePct: 82,
        actualGmTotalBytes: 12_582_912,
        memoryAmplification: 2,
      },
      arithmeticDetails: { vecFp16Ratio: 0.55 },
      performanceAdvice: [
        'Reduce GM traffic.',
        '[Occupancy] vector0 of core[1] takes more time than other vector cores.',
      ],
    });
    expect(cleanRes.profile?.hardwareDetails?.rooflineSummary).toContain('Memory Bandwidth: 55%');
    expect(cleanRes.profile?.profiling.memoryAmplification).toBeCloseTo(2, 4);
    expect(cleanRes.profile?.rawLog).toContain('[ssh-msprof-op-detail NPU=0 exit=0]');

    // Best-effort hardware detail failure must not break the authoritative main profile.
    hardwareDetailMode = 'fail';
    const degradedProfile = await runner.benchmarkAndProfile({
      workDir: cleanDir,
      contract,
      frozenDirPath: frozenDir,
      deviceEnv: { ASCEND_RT_VISIBLE_DEVICES: '0' },
    });
    expect(degradedProfile.ok).toBe(true);
    expect(degradedProfile.profiling.medianLatencyUs).toBeCloseTo(7.0, 4);
    expect(degradedProfile.hardwareDetails).toBeUndefined();
    expect(degradedProfile.rawLog).toContain('[ssh-msprof-op-detail NPU=0 exit=7]');

    // r1_fast: lightweight single-primary-case msprof attaches device diagnostics
    // while npu_event remains the sole timing authority.
    const fastProfile = await runner.benchmarkAndProfile({
      workDir: cleanDir,
      contract,
      frozenDirPath: frozenDir,
      deviceEnv: { ASCEND_RT_VISIBLE_DEVICES: '0' },
      smokeOnly: true,
      maxRung: 'rung1_smoke',
      collectDetailedHardware: false,
      compareVendorBaseline: false,
      warmupRuns: 1,
      repeatRuns: 3,
    });
    expect(fastProfile.ok).toBe(true);
    expect(fastProfile.achievedRung).toBe('rung1_smoke');
    expect(fastProfile.profiling.medianLatencyUs).toBeCloseTo(7.0, 4);
    expect(fastProfile.profiling.vectorUtil).toBeCloseTo(0.175, 4);
    expect(fastProfile.profiling.scalarRatio).toBeCloseTo(0.228, 4);
    expect(fastProfile.profiling.mteRatio).toBeCloseTo(0.354, 4);
    expect(fastProfile.profiling.primaryBottleneck).toBe('memory_gm_ub');
    expect(fastProfile.profiling.memoryAmplification).toBeCloseTo(1, 4);
    expect(fastProfile.hardwareDetails).toEqual({
      deviceTaskDurationUs: 6.309,
      hostEventMedianUs: 7,
      launchOverheadUs: 0.691,
      pipeDetails: {
        vecRatio: 0.175,
        scalarRatio: 0.228,
        mte2Ratio: 0.354,
      },
    });
    const fastRunnerRequest = recorded
      .filter((call) => call.command === 'ssh')
      .map((call) => parseRemoteRunnerRequest(call.args.at(-1) ?? ''))
      .find((parsed) => parsed?.op === 'fast_profile');
    expect(fastRunnerRequest).toMatchObject({
      op: 'fast_profile',
      benchRel: '.multiops-runner/driver/build/multiops_bench',
      primaryCaseId: 'c0',
      warmup: 1,
      repeat: 3,
    });

    // Missing or invalid fastMsprof degrades smoothly: bench result still succeeds.
    fastMsprofMode = 'missing';
    const fastMissingMsprof = await runner.benchmarkAndProfile({
      workDir: cleanDir,
      contract,
      frozenDirPath: frozenDir,
      deviceEnv: { ASCEND_RT_VISIBLE_DEVICES: '0' },
      smokeOnly: true,
      maxRung: 'rung1_smoke',
      collectDetailedHardware: false,
      compareVendorBaseline: false,
      warmupRuns: 1,
      repeatRuns: 3,
    });
    expect(fastMissingMsprof.ok).toBe(true);
    expect(fastMissingMsprof.profiling.medianLatencyUs).toBeCloseTo(7.0, 4);
    expect(fastMissingMsprof.hardwareDetails).toBeUndefined();

    fastMsprofMode = 'invalid';
    const fastInvalidMsprof = await runner.benchmarkAndProfile({
      workDir: cleanDir,
      contract,
      frozenDirPath: frozenDir,
      deviceEnv: { ASCEND_RT_VISIBLE_DEVICES: '0' },
      smokeOnly: true,
      maxRung: 'rung1_smoke',
      collectDetailedHardware: false,
      compareVendorBaseline: false,
      warmupRuns: 1,
      repeatRuns: 3,
    });
    expect(fastInvalidMsprof.ok).toBe(true);
    expect(fastInvalidMsprof.profiling.medianLatencyUs).toBeCloseTo(7.0, 4);
    expect(fastInvalidMsprof.hardwareDetails).toBeUndefined();

    const sshCalls = recorded.filter((c) => c.command === 'ssh');
    expect(sshCalls.some((c) => (c.args.at(-1) ?? '').includes('ASCEND_RT_VISIBLE_DEVICES'))).toBe(true);
    expect(sshCalls.some((c) => (c.args.at(-1) ?? '').includes('Ascend950DT_9582'))).toBe(true);

    const decodedCommands = sshCalls.map((c) => decodeShellQuoteEscapes(c.args.at(-1) ?? ''));
    const hardwareCommand = decodedCommands.find(
      (cmd) => parseRemoteRunnerRequest(cmd)?.op === 'full_profile',
    );
    expect(hardwareCommand).toBeDefined();
    const hardwareReq = parseRemoteRunnerRequest(hardwareCommand ?? '');
    expect(hardwareReq).toMatchObject({
      op: 'full_profile',
      benchRel: '.multiops-runner/driver/build/multiops_bench',
      expectedCaseIds: ['c0', 'c1'],
      primaryCaseId: 'c0',
      warmup: 2,
      repeat: 5,
      collectDetailedHardware: true,
      compareVendorBaseline: true,
      coldCache: false,
      collectSource: false,
      goldenRelPath: 'golden_reference.py',
    });
    expect(String(hardwareReq?.benchScriptRel ?? '')).toContain('benchmark_stream_sync.py');
    expect(hardwareCommand).not.toContain('opprof_detail');
    expect(hardwareCommand).not.toContain('__MULTIOPS_HW_MEMORY_L0_BEGIN__');
    const hardwareRequest = sshCalls.find(
      (call) => parseRemoteRunnerRequest(call.args.at(-1) ?? '')?.op === 'full_profile',
    );
    expect(hardwareRequest).toBeDefined();
    expect(hardwareRequest?.cwd).toBe(cleanDir);
    expect(hardwareRequest?.cwd).not.toBe(runner.remoteWorkRoot);
    expect(hardwareRequest?.cwd.startsWith(runner.remoteWorkRoot)).toBe(false);
    const remoteTmp = `${runner.remoteWorkRoot}/.tmp`;
    const envCommands = decodedCommands.filter((cmd) =>
      cmd.includes('ASCEND_RT_VISIBLE_DEVICES'),
    );
    expect(envCommands.length).toBeGreaterThan(0);
    for (const cmd of envCommands) {
      expect(cmd).toContain(`mkdir -p '${remoteTmp}'`);
      expect(cmd).toContain(
        `export TMPDIR='${remoteTmp}' TEMP='${remoteTmp}' TMP='${remoteTmp}'`,
      );
    }

    hardwareDetailMode = 'ok';
    const coldSourceProfile = await runner.benchmarkAndProfile({
      workDir: cleanDir,
      contract,
      frozenDirPath: frozenDir,
      deviceEnv: { ASCEND_RT_VISIBLE_DEVICES: '0' },
      coldCache: true,
      collectSource: true,
    });
    expect(coldSourceProfile.ok).toBe(true);
    expect(coldSourceProfile.hardwareDetails?.replayMode).toBe('application_cold');
    expect(coldSourceProfile.hardwareDetails?.deviceSourceHotspots).toEqual([
      {
        location: 'rms_norm_kernel.cpp:60',
        cycles: 4096,
        sharePct: 100,
        instruction: 'KernelRmsNorm<float>::Process() (.vector)',
      },
    ]);
    expect(coldSourceProfile.rawLog).toContain('[ssh-msprof-source NPU=0 exit=0 ok]');
    const allDecoded = recorded
      .filter((c) => c.command === 'ssh')
      .map((c) => decodeShellQuoteEscapes(c.args.at(-1) ?? ''));
    const coldSourceReq = parseRemoteRunnerRequest(
      allDecoded.find((cmd) => parseRemoteRunnerRequest(cmd)?.op === 'full_profile' && parseRemoteRunnerRequest(cmd)?.coldCache === true) ?? '',
    );
    expect(coldSourceReq).toMatchObject({
      op: 'full_profile',
      coldCache: true,
      collectSource: true,
      sourceDebugReady: true,
    });
    expect(String(coldSourceReq?.sourceBenchRel ?? '')).toContain(
      'build_source_g/multiops_bench',
    );
    expect(String(coldSourceReq?.sourceSoRel ?? '')).toContain(
      'build_source_g/libmultiops_op.so',
    );
    const sourceBuildCmd = allDecoded.find(
      (cmd) =>
        cmd.includes('cmake --build') &&
        cmd.includes('build_source_g') &&
        cmd.includes('CMAKE_BUILD_TYPE=RelWithDebInfo'),
    );
    expect(sourceBuildCmd).toBeDefined();
    expect(sourceBuildCmd).toContain('-O2 -g');
    expect(
      allDecoded.some(
        (cmd) => cmd.includes('rm -rf') && cmd.includes('build_source_g'),
      ),
    ).toBe(true);

    sourceBuildFails = true;
    const degradedSource = await runner.benchmarkAndProfile({
      workDir: cleanDir,
      contract,
      frozenDirPath: frozenDir,
      deviceEnv: { ASCEND_RT_VISIBLE_DEVICES: '0' },
      collectSource: true,
    });
    expect(degradedSource.ok).toBe(true);
    expect(degradedSource.hardwareDetails?.replayMode).toBe('kernel_warm');
    expect(degradedSource.hardwareDetails?.deviceSourceHotspots).toBeUndefined();
    expect(degradedSource.rawLog).not.toContain('[ssh-msprof-source');
    const finalDecoded = recorded
      .filter((c) => c.command === 'ssh')
      .map((c) => decodeShellQuoteEscapes(c.args.at(-1) ?? ''));
    const degradedSourceReq = parseRemoteRunnerRequest(
      finalDecoded
        .filter((cmd) => parseRemoteRunnerRequest(cmd)?.op === 'full_profile')
        .at(-1) ?? '',
    );
    expect(degradedSourceReq).toMatchObject({
      collectSource: true,
      sourceDebugReady: false,
    });
  });

  it('runs ascend_sim_profile on CPU without device locks and falls back when the debug build fails', async () => {
    const workDir = await createTempDir('multiops-ssh-sim-work-');
    const frozenDir = await createTempDir('multiops-ssh-sim-frozen-');
    await fs.writeFile(path.join(frozenDir, 'manifest.sha256'), 'abc123\n', 'utf8');
    await fs.writeFile(
      path.join(frozenDir, 'golden_reference.py'),
      'def golden(x, w): return x\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(frozenDir, 'test_cases.json'),
      JSON.stringify({
        randomSeed: 11,
        cases: [
          {
            caseId: 'c0',
            category: 'normal',
            inputShapes: { x: [8192, 4096], weight: [4096] },
          },
          {
            caseId: 'c1',
            category: 'tail',
            inputShapes: { x: [33, 4099], weight: [4099] },
          },
        ],
      }),
      'utf8',
    );
    await fs.mkdir(path.join(workDir, 'op_kernel'), { recursive: true });
    await fs.writeFile(path.join(workDir, 'CMakeLists.txt'), 'project(multiops)\n', 'utf8');
    await fs.writeFile(path.join(workDir, 'op_kernel', 'vector_add.cpp'), '// kernel\n', 'utf8');

    const contract = makeSampleContract({
      operatorName: 'VectorAdd',
      inputs: [
        { name: 'x', dtype: 'FP16', format: 'ND', targetShapes: [[8192, 4096]] },
        { name: 'weight', dtype: 'FP16', format: 'ND', targetShapes: [[4096]] },
      ],
      outputs: [{ name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [[8192, 4096]] }],
      attributes: {},
    });

    const recorded: SshExecRequest[] = [];
    const simPayloads: string[] = [];
    const simRequests: Record<string, unknown>[] = [];
    const runnerUploads: string[] = [];
    let debugBuildSucceeds = false;
    const fakeExec: SshCommandExecutor = async (req) => {
      recorded.push(req);
      if (req.command === 'tar') {
        return {
          exitCode: 0,
          stdout: 'TAR_BYTES',
          stderr: '',
          stdoutBuffer: Buffer.from('TAR_BYTES'),
          durationMs: 2,
        };
      }
      const remoteCmd = req.args[req.args.length - 1] ?? '';
      if (
        remoteCmd.includes('remote_runner.py') &&
        remoteCmd.includes('cat >') &&
        !remoteCmd.includes('--stdin')
      ) {
        runnerUploads.push(
          Buffer.isBuffer(req.stdin) ? req.stdin.toString('utf8') : String(req.stdin ?? ''),
        );
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
      }
      const runnerRequest =
        parseRemoteRunnerRequest(remoteCmd) ?? parseRemoteRunnerStdin(req.stdin);
      if (runnerRequest?.op === 'sim_profile') {
        simRequests.push(runnerRequest);
        simPayloads.push(String(runnerRequest.simCasesJson ?? ''));
        const traceEvents: Array<Record<string, unknown>> = [
          { ph: 'M', name: 'process_name', pid: 1, args: { name: 'SCALAR' } },
          { ph: 'M', name: 'process_name', pid: 2, args: { name: 'VECTOR' } },
          { ph: 'X', pid: 1, ts: 0, dur: 8 },
          { ph: 'X', pid: 2, ts: 4, dur: 8.5 },
        ];
        if (runnerRequest.collectOverhead === true) {
          traceEvents.push(
            { ph: 'X', pid: 3, ts: 1, dur: 2, name: 'cache_time' },
            { ph: 'X', pid: 3, ts: 5, dur: 1, name: 'ccu_time' },
          );
        }
        const trace = JSON.stringify({ traceEvents });
        const instrCsv = [
          'instr,pipe,call_count,cycles,running_time_us,detail',
          'WAIT_FLAG,SCALAR,2,100,0.5,wait flag',
          'VMUL,VECTOR,56,100,0.2,vector compute',
        ].join('\n');
        const codeCsv = debugBuildSucceeds
          ? ['code,cycles,pipe', 'rmsnorm_kernel.cpp:142,800,VECTOR'].join('\n')
          : '';
        return {
          exitCode: 0,
          stdout: remoteRunnerMarker({
            ok: true,
            op: 'sim_profile',
            exitCode: 0,
            socVersion: runnerRequest.socVersion,
            stdout:
              'core0.0 duration_time(us) 12.5 running_time(us) 9.25\nTotal tick: 20000',
            stderr: '',
            instrExeCsv: instrCsv,
            codeExeCsv: codeCsv,
            traceJson: trace,
            traceTruncated: false,
          }),
          stderr: '',
          durationMs: 5,
        };
      }
      if (
        typeof req.stdin === 'string' &&
        remoteCmd.includes('sim_cases.json') &&
        remoteCmd.includes('cat >')
      ) {
        simPayloads.push(req.stdin);
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
      }
      if (remoteCmd.includes('CMAKE_BUILD_TYPE=RelWithDebInfo')) {
        if (debugBuildSucceeds) {
          return { exitCode: 0, stdout: 'debug build ok', stderr: '', durationMs: 2 };
        }
        return { exitCode: 1, stdout: '', stderr: 'simulated debug build failure', durationMs: 2 };
      }
      if (remoteCmd.includes('msprof op simulator')) {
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
        const codeCsv = debugBuildSucceeds
          ? ['code,cycles,pipe', 'rmsnorm_kernel.cpp:142,800,VECTOR'].join('\n')
          : '';
        const stdout = [
          'core0.0 duration_time(us) 12.5 running_time(us) 9.25',
          'Total tick: 20000',
          '__MULTIOPS_SIM_INSTR_BEGIN__',
          instrCsv,
          '__MULTIOPS_SIM_INSTR_END__',
          '__MULTIOPS_SIM_CODE_BEGIN__',
          codeCsv,
          '__MULTIOPS_SIM_CODE_END__',
          '__MULTIOPS_SIM_TRACE_BEGIN__',
          trace,
          '__MULTIOPS_SIM_TRACE_END__',
        ].join('\n');
        return { exitCode: 0, stdout, stderr: '', durationMs: 5 };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 2 };
    };
    const runner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@ascend-host.example',
      commandExecutor: fakeExec,
    });

    const result = await runner.simulateProfile({
      workDir,
      contract,
      frozenDirPath: frozenDir,
      maxOuterRows: 6,
      withDebugSymbols: true,
    });
    expect(result.ok).toBe(true);
    expect(result).toMatchObject({
      socVersion: 'Ascend950DT_9582',
      coreId: 0,
      caseId: 'c0',
      simulatedShapeSummary: 'x[6,4096], weight[4096], y[6,4096]',
      outerDimReduced: true,
      debugSymbolsAvailable: false,
      durationUs: 12.5,
      runningUs: 9.25,
      totalCycles: 20000,
    });
    expect(result.topInstructions).toHaveLength(2);
    expect(result.topInstructions?.[0]).toMatchObject({
      instr: 'WAIT_FLAG',
      pipe: 'SCALAR',
      callCount: 2,
      cycles: 100,
      cycleSharePct: 50,
    });
    expect(result.topSourceLines).toBeUndefined();
    expect(result.asciiTimeline).toContain('Steady-State Pipe Timeline (');
    expect(result.asciiTimeline).toContain('SCALAR');
    expect(result.asciiTimeline).toContain('VECTOR');
    expect(result.overlap).toMatchObject({
      totalWallCycles: 20000,
      unionActiveCycles: 20000,
      sumPipeActiveCycles: 26400,
      concurrencyRatio: 1.32,
      bubbleCycles: 0,
      bubbleRatio: 0,
    });
    expect(result.segments).toMatchObject({
      prologueCycles: 4000,
      steadyStateCycles: 12000,
      epilogueCycles: 4000,
    });
    expect(result.asciiTimeline).toContain('2.5..10.0 us');

    expect(simPayloads).toHaveLength(1);
    const reducedPayload = JSON.parse(simPayloads[0]!) as {
      primaryCaseId: string;
      cases: Array<{
        caseId: string;
        inputs: Array<{ name: string; shape: number[] }>;
        outputs: Array<{ name: string; shape: number[] }>;
      }>;
    };
    expect(reducedPayload.primaryCaseId).toBe('c0');
    expect(reducedPayload.cases[0]?.inputs).toMatchObject([
      { name: 'x', shape: [6, 4096] },
      { name: 'weight', shape: [4096] },
    ]);
    expect(reducedPayload.cases[0]?.outputs).toMatchObject([{ name: 'y', shape: [6, 4096] }]);

    const sshCalls = recorded.filter((c) => c.command === 'ssh');
    const decoded = sshCalls.map((c) => decodeShellQuoteEscapes(c.args.at(-1) ?? ''));
    for (const cmd of decoded) {
      expect(cmd.length).toBeLessThan(4096);
      expect(cmd).not.toContain('ASCEND_RT_VISIBLE_DEVICES');
      expect(cmd).not.toContain('flock');
    }
    const debugCommand = decoded.find((cmd) => cmd.includes('CMAKE_BUILD_TYPE=RelWithDebInfo'));
    expect(debugCommand).toBeDefined();
    expect(debugCommand).toContain('-DCMAKE_BUILD_TYPE=RelWithDebInfo');
    expect(debugCommand).toContain('-O2 -g');
    expect(debugCommand).not.toContain('-DCMAKE_BUILD_TYPE=Debug');
    const simUploadCommand = decoded.find(
      (cmd) => cmd.includes('cat >') && cmd.includes('remote_runner.py'),
    );
    expect(simUploadCommand).toBeDefined();
    const simCommand = decoded.find(
      (cmd) => cmd.includes('--stdin') && cmd.includes('remote_runner.py'),
    );
    expect(simCommand).toBeDefined();
    expect(simCommand).not.toContain('__MULTIOPS_REMOTE_RUNNER_SRC__');
    expect(simCommand).not.toContain('def _op_sim_profile(req):');
    expect(runnerUploads).toHaveLength(1);
    const uploadedRunner = runnerUploads[0]!;
    expect(uploadedRunner).toBe(buildRemoteRunnerScript());
    expect(uploadedRunner).toContain('--output=./sim_out');
    expect(uploadedRunner).toContain('--aic-metrics=PipeUtilization,ResourceConflictRatio');
    expect(uploadedRunner).toContain('sim_cases.json');
    expect(uploadedRunner).not.toMatch(/--cases\s/);
    expect(simRequests).toHaveLength(1);
    const simRequest = simRequests[0];
    expect(simRequest).toMatchObject({
      op: 'sim_profile',
      socVersion: 'Ascend950DT_9582',
      coreId: 0,
      caseId: 'c0',
      maxTraceBytes: 8 * 1024 * 1024,
    });
    expect(String(simRequest?.benchPath ?? '')).toContain('/build/multiops_bench');
    expect(String(simRequest?.soPath ?? '')).toContain('/build/libmultiops_op.so');
    expect(String(simRequest?.benchPath ?? '')).not.toContain('/src/build/multiops_bench');
    const cleanupCommand = decoded.find(
      (cmd) => cmd.includes('rm -rf') && cmd.includes(`${runner.remoteWorkRoot}/.sim/`),
    );
    expect(cleanupCommand).toBeDefined();
    expect(recorded.some((c) => c.command === 'tar')).toBe(true);

    // Debug build success uses the isolated debug artifacts.
    debugBuildSucceeds = true;
    const debugResult = await runner.simulateProfile({
      workDir,
      contract,
      frozenDirPath: frozenDir,
      maxOuterRows: 4,
      withDebugSymbols: true,
    });
    expect(debugResult.ok).toBe(true);
    expect(debugResult.debugSymbolsAvailable).toBe(true);
    expect(debugResult.topSourceLines).toEqual([
      { file: 'rmsnorm_kernel.cpp', line: 142, cycles: 800, cycleSharePct: 100, pipe: 'VECTOR' },
    ]);
    expect(debugResult.outerDimReduced).toBe(true);
    expect(runnerUploads).toHaveLength(2);
    const secondSimRequest = simRequests.at(-1);
    expect(secondSimRequest).toBeDefined();
    expect(String(secondSimRequest?.benchPath ?? '')).toContain('/src/build/multiops_bench');
    expect(String(secondSimRequest?.soPath ?? '')).toContain('/src/build/libmultiops_op.so');
    expect(simRequests[0]).toMatchObject({ simTimeoutSec: 90, collectOverhead: false });

    const crossChip = await runner.simulateProfile({
      workDir,
      contract,
      frozenDirPath: frozenDir,
      maxOuterRows: 6,
      withDebugSymbols: false,
      socVersion: 'Ascend910B4',
      timeoutMs: 55_000,
      collectOverhead: true,
    });
    expect(crossChip.ok).toBe(true);
    expect(crossChip.socVersion).toBe('Ascend910B4');
    expect(crossChip.overheadSummary).toMatchObject({
      cacheTimeTotalUs: 2,
      ccuTimeTotalUs: 1,
      cacheTimeEvents: 1,
      ccuTimeEvents: 1,
    });
    expect(crossChip.pipes?.map((pipe) => pipe.pipe).sort()).toEqual(['SCALAR', 'VECTOR']);
    expect(simRequests.at(-1)).toMatchObject({
      op: 'sim_profile',
      socVersion: 'Ascend910B4',
      simTimeoutSec: 45,
      collectOverhead: true,
    });

    const clampedTimeout = await runner.simulateProfile({
      workDir,
      contract,
      frozenDirPath: frozenDir,
      withDebugSymbols: false,
      simTimeoutSec: 5,
    });
    expect(clampedTimeout.ok).toBe(true);
    expect(simRequests.at(-1)).toMatchObject({
      simTimeoutSec: 15,
      collectOverhead: false,
    });

    const beforeInvalidCount = simRequests.length;
    const invalidSoc = await runner.simulateProfile({
      workDir,
      contract,
      frozenDirPath: frozenDir,
      withDebugSymbols: false,
      socVersion: 'Ascend910B4;rm -rf /',
    });
    expect(invalidSoc.ok).toBe(false);
    expect(invalidSoc.reason).toContain('socVersion 非法');
    expect(simRequests).toHaveLength(beforeInvalidCount);
  });

  it('returns the abi-so hint for python-callable contracts without issuing SSH commands', async () => {
    let calls = 0;
    const runner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@ascend-host.example',
      commandExecutor: async () => {
        calls += 1;
        return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1 };
      },
    });
    const workDir = await createTempDir('multiops-ssh-sim-unsupported-');
    const contract = makeSampleContract({
      executionPlan: {
        planVersion: 1,
        language: { id: 'tilelang', revision: '0.1.4' },
        invocation: {
          adapter: 'python-callable',
          protocolVersion: 1,
          entryPoint: 'vector_add',
        },
        sanitizer: {
          mode: 'unavailable',
          capabilityRevision: 'none',
          reason: 'no sanitizer adapter',
        },
        sealing: { mode: 'source-bundle' },
      } as NonNullable<FrozenSpecContract['executionPlan']>,
    });
    const result = await runner.simulateProfile({
      workDir,
      contract,
      withDebugSymbols: true,
    });
    expect(result).toEqual({
      ok: false,
      reason:
        'ascend_sim_profile 仅支持编译型 abi-so 内核（如 ascendc）；python-callable 内核请使用真机 ascend_profile。',
    });
    expect(calls).toBe(0);
  });
});

describe('SSH sync excludes stage skill mounts', () => {
  it('passes exact loader paths as tar excludes while keeping ordinary sources', async () => {
    const workDir = await createTempDir('multiops-ssh-skills-');
    const mountRel = '.agents/skills/demo-skill';
    await fs.mkdir(path.join(workDir, mountRel), { recursive: true });
    await fs.writeFile(path.join(workDir, mountRel, 'SKILL.md'), '# skill\n', 'utf8');
    await fs.mkdir(path.join(workDir, 'op_kernel'), { recursive: true });
    await fs.writeFile(path.join(workDir, 'op_kernel', 'vector_add.cpp'), '// kernel\n', 'utf8');
    await fs.writeFile(
      path.join(workDir, '.multiops-stage-skills.json'),
      JSON.stringify({
        schemaVersion: '1.0',
        skills: [{ id: 'demo-skill', scope: 'stage2_shared', targetRelPath: mountRel }],
        updatedAt: new Date().toISOString(),
      }),
      'utf8',
    );

    const tarArgs: string[] = [];
    const executor: SshCommandExecutor = async (req) => {
      if (req.command === 'tar') {
        tarArgs.push(...req.args);
        return {
          exitCode: 0,
          stdout: 'TAR',
          stdoutBuffer: Buffer.from('TAR'),
          stderr: '',
          durationMs: 1,
        };
      }
      if (req.args.at(-1)?.includes('libmultiops_op.so')) {
        return { exitCode: 0, stdout: '', stdoutBuffer: Buffer.from([0x7f, 0x45, 0x4c, 0x46]), stderr: '', durationMs: 1 };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1 };
    };
    const runner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@a5-host',
      commandExecutor: executor,
    });
    await runner.build({ workDir, contract: makeSampleContract() });

    expect(tarArgs).toContain(`--exclude=${mountRel}`);
    expect(tarArgs).toContain('--exclude=.multiops-stage-skills.json');
    expect(tarArgs).not.toContain('--exclude=op_kernel');
  });
});

describe('ForgeKernel phase 2 SSH paired bench and remote strip guards', () => {
  it('generates same-process paired bench flags and remote strip/CDLL load fallback', async () => {
    const benchSource = buildA5BenchMain(makeSampleContract());
    expect(benchSource).toContain('--ref-so');
    expect(benchSource).toContain('--expect-ref-so-sha256');
    expect(benchSource).toContain('--paired');
    expect(benchSource).toContain('ref -> candidate -> candidate -> ref');
    expect(benchSource).toContain('dlopen(refSoPath.c_str()');
    expect(benchSource).toContain('kPairedOrder');
    expect(benchSource).toContain('\\"paired\\":');
    expect(benchSource).toContain('refSamplesUs');
    // Real paired timing: ACL device events, sealed-ref SHA check, and confirmed verdict.
    expect(benchSource).toContain('aclrtEventElapsedTime');
    expect(benchSource).toContain('aclrtRecordEvent');
    expect(benchSource).toContain('multiops_sha256_file_hex(refSoPath)');
    expect(benchSource).toContain('\\"confirmed\\": ');
    expect(benchSource).toContain('dlsym(refHandle, "launch_op")');
    // Paired timing takes a median over multiple batched event samples to suppress jitter.
    expect(benchSource).toContain('const int sampleCount = 5');
    expect(benchSource).toContain('std::sort(samples.begin(), samples.end())');
    expect(benchSource).toContain('samples[samples.size() / 2]');

    const runnerSource = await fs.readFile(
      path.resolve(process.cwd(), 'packages/ascend-toolchain/src/ssh-cann-runner.ts'),
      'utf8',
    );
    expect(runnerSource).toContain('llvm-strip --strip-debug');
    expect(runnerSource).toContain('ctypes.CDLL');
    expect(runnerSource).toContain('__MULTIOPS_STRIP_LOAD_OK__');
    expect(runnerSource).toContain('stripDebug=fallback_cdll_load_failed');
    // Paired benchmark uses enough warmup/repeat to amortize host launch latency.
    expect(runnerSource).toContain('Math.max(5, req.warmupRuns ?? 5)');
    expect(runnerSource).toContain('Math.max(50, req.repeatRuns ?? 50)');
    // CANN 9.2 msobjdump has no --sass; fall back to llvm-objdump on the extracted aicore ELF.
    expect(runnerSource).toContain('--extract-elf libmultiops_op.so');
    expect(runnerSource).toContain('llvm-objdump -d');
    expect(runnerSource).toContain('--sass');
  });
});
