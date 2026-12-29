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
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildA5BenchMain,
  buildA5DoubleGoldenScript,
  buildA5KernelSource,
  buildA5MultiOpsAbiHeader,
  buildA5StreamSyncBenchScript,
  buildDoubleGoldenDriverScript,
  buildStreamSyncBenchmarkScript,
  HttpMcpRelayServer,
  MockAscendToolchainRunner,
  MULTIOPS_JSON_BEGIN_MARKER,
  MULTIOPS_JSON_END_MARKER,
  NpuDeviceLeaseManager,
  RealCANNToolchainRunner,
  ScopedMcpToolDispatcher,
  selectSanitizerCaseIds,
  SshRemoteCannToolchainRunner,
  type CannCommandExecutor,
  type McpRagPort,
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

function makeContract(overrides: Partial<FrozenSpecContract> = {}): FrozenSpecContract {
  return {
    schemaVersion: '1.0',
    taskId: 'task-wave2-001',
    operatorName: 'RmsNorm',
    operatorCategory: 'normalization',
    mathSpec: 'y = x * rsqrt(mean(x^2) + eps) * weight',
    inputs: [
      { name: 'x', dtype: 'FP16', format: 'ND', targetShapes: [[16, 1024]] },
      { name: 'weight', dtype: 'FP16', format: 'ND', targetShapes: [[1024]] },
    ],
    outputs: [{ name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [[16, 1024]] }],
    attributes: { eps: 1e-6 },
    theoreticalCost: {
      ops: 100_000,
      minBytes: 65_536,
      dominantUnit: 'vector',
    },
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

function remoteRunnerMarker(payload: Record<string, unknown>): string {
  return `${MULTIOPS_JSON_BEGIN_MARKER}\n${JSON.stringify(payload)}\n${MULTIOPS_JSON_END_MARKER}`;
}

function makeAccuracyResult(passed: boolean, caseIds = ['normal_0', 'boundary_1']): AccuracyResult {
  return {
    passed,
    cases: caseIds.map((caseId) => ({
      caseId,
      passed,
      totalElements: 1024,
      hasNanOrInf: false,
      elementwiseFailCount: passed ? 0 : 8,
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
    failedCaseIds: passed ? [] : [caseIds[0]!],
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

describe('Generic A5 C ABI v2 & multi-operator scaffolds', () => {
  it('defines MultiOpsTensorDesc ABI header and generates v2 kernels for RmsNorm, MatMul, LayerNorm, Softmax, FlashAttention, and generic multi-IO ops', () => {
    const abiHeader = buildA5MultiOpsAbiHeader();
    expect(abiHeader).toContain('struct MultiOpsTensorDesc');
    expect(abiHeader).toContain('int32_t dtype; // 0=fp16, 1=bf16, 2=fp32, 3=int32, 4=int64, 5=int8, 6=uint8, 7=bool');
    expect(abiHeader).toContain('extern "C" int multiops_abi_version();');
    expect(abiHeader).toContain('const MultiOpsTensorDesc* inputs');
    expect(abiHeader).toContain('MultiOpsTensorDesc* outputs');
    expect(abiHeader).toContain('multiops_parse_attr_double');

    const matmulContract = makeContract({
      operatorName: 'MatMul',
      operatorCategory: 'matmul',
      inputs: [
        { name: 'a', dtype: 'FP16', format: 'ND', targetShapes: [[64, 128]] },
        { name: 'b', dtype: 'FP16', format: 'ND', targetShapes: [[128, 256]] },
      ],
      outputs: [{ name: 'c', dtype: 'FP16', format: 'ND', targetShapes: [[64, 256]] }],
      attributes: {},
    });
    const matmulKernel = buildA5KernelSource(matmulContract);
    expect(matmulKernel).toContain('multiops_abi_version()');
    expect(matmulKernel).toContain('return 2;');
    expect(matmulKernel).toContain('class KernelMatMul');
    expect(matmulKernel).toContain('a.shape[a.ndim - 2]');
    expect(matmulKernel).toContain('b.shape[b.ndim - 1]');
    expect(matmulKernel).toContain('bfloat16_t');

    const layerNormContract = makeContract({
      operatorName: 'LayerNorm',
      inputs: [
        { name: 'x', dtype: 'BF16', format: 'ND', targetShapes: [[32, 768]] },
        { name: 'gamma', dtype: 'BF16', format: 'ND', targetShapes: [[768]] },
        { name: 'beta', dtype: 'BF16', format: 'ND', targetShapes: [[768]] },
      ],
      outputs: [{ name: 'y', dtype: 'BF16', format: 'ND', targetShapes: [[32, 768]] }],
      attributes: { eps: 1e-5 },
    });
    const lnKernel = buildA5KernelSource(layerNormContract);
    expect(lnKernel).toContain('class KernelLayerNorm');
    expect(lnKernel).toContain('hasGamma');
    expect(lnKernel).toContain('hasBeta');
    expect(lnKernel).toContain('multiops_abi_version()');

    const softmaxContract = makeContract({
      operatorName: 'Softmax',
      inputs: [{ name: 'x', dtype: 'FP32', format: 'ND', targetShapes: [[16, 512]] }],
      outputs: [{ name: 'y', dtype: 'FP32', format: 'ND', targetShapes: [[16, 512]] }],
      attributes: {},
    });
    const smKernel = buildA5KernelSource(softmaxContract);
    expect(smKernel).toContain('class KernelSoftmax');
    expect(smKernel).toContain('ReduceMax<float>');
    expect(smKernel).toContain('Exp(');
    expect(smKernel).toContain('ReduceSum<float>');

    const faContract = makeContract({
      operatorName: 'FlashAttention',
      inputs: [
        { name: 'q', dtype: 'FP16', format: 'ND', targetShapes: [[2, 4, 64, 64]] },
        { name: 'k', dtype: 'FP16', format: 'ND', targetShapes: [[2, 4, 64, 64]] },
        { name: 'v', dtype: 'FP16', format: 'ND', targetShapes: [[2, 4, 64, 64]] },
      ],
      outputs: [{ name: 'o', dtype: 'FP16', format: 'ND', targetShapes: [[2, 4, 64, 64]] }],
      attributes: { scale: 0.125, causal: true },
    });
    const faKernel = buildA5KernelSource(faContract);
    expect(faKernel).toContain('class KernelFlashAttention');
    expect(faKernel).toContain('is_causal');
    expect(faKernel).toContain('multiops_abi_version()');

    const rmsKernel = buildA5KernelSource(makeContract());
    expect(rmsKernel).toContain('class KernelRmsNorm');
    expect(rmsKernel).toContain('multiops_abi_version()');

    const multiIoContract = makeContract({
      operatorName: 'SplitFuseOp',
      inputs: [
        { name: 'x', dtype: 'INT32', format: 'ND', targetShapes: [[8, 64]] },
      ],
      outputs: [
        { name: 'out0', dtype: 'INT32', format: 'ND', targetShapes: [[8, 64]] },
        { name: 'out1', dtype: 'INT32', format: 'ND', targetShapes: [[8, 64]] },
      ],
      attributes: {},
    });
    const multiIoKernel = buildA5KernelSource(multiIoContract);
    expect(multiIoKernel).toContain('GM_ADDR in0, GM_ADDR out0, GM_ADDR out1');
    expect(multiIoKernel).toContain('num_inputs != 1');
    expect(multiIoKernel).toContain('num_outputs != 2');
    // Every output is sized and written from its own declared numel.
    expect(multiIoKernel).toContain('outLens[0]');
    expect(multiIoKernel).toContain('outLens[1]');
    expect(multiIoKernel).toContain('kGenericSemanticsImplemented');
  });

  it('generates dynamic bench_main.cpp without hardcoded uint16_t/xBytes and supports multi-dtype + case filtering', () => {
    const matmulContract = makeContract({
      operatorName: 'MatMul',
      inputs: [
        { name: 'a', dtype: 'FP32', format: 'ND', targetShapes: [[16, 32]] },
        { name: 'b', dtype: 'FP32', format: 'ND', targetShapes: [[32, 64]] },
      ],
      outputs: [{ name: 'c', dtype: 'FP32', format: 'ND', targetShapes: [[16, 64]] }],
      attributes: { transposeB: false },
    });
    const benchMain = buildA5BenchMain(matmulContract);
    expect(benchMain).toContain('#include "multiops_abi.h"');
    expect(benchMain).toContain('multiops_dtype_size(spec.dtype)');
    expect(benchMain).toContain('--cases-file');
    expect(benchMain).toContain('--case-ids');
    expect(benchMain).toContain('kIsMatMul = true');
    expect(benchMain).not.toContain('const size_t xBytes = totalElems * sizeof(uint16_t)');
  });

  it('supports ABI v2 detection with legacy 7-arg launch_op fallback, int/bool dtype safety, and golden output inference in Python scripts', async () => {
    const intBoolContract = makeContract({
      operatorName: 'WhereSelect',
      inputs: [
        { name: 'cond', dtype: 'BOOL', format: 'ND', targetShapes: [[16, 64]] },
        { name: 'x', dtype: 'INT32', format: 'ND', targetShapes: [[16, 64]] },
        { name: 'y', dtype: 'INT64', format: 'ND', targetShapes: [[16, 64]] },
      ],
      outputs: [{ name: 'out', dtype: 'INT64', format: 'ND', targetShapes: [[16, 64]] }],
      attributes: {},
    });

    const a5Verify = buildA5DoubleGoldenScript(intBoolContract);
    expect(a5Verify).toContain('multiops_abi_version');
    expect(a5Verify).toContain('launch_op (ABI v2)');
    expect(a5Verify).toContain('launch_op (legacy ABI v1)');
    expect(a5Verify).toContain('torch.randint(0, 2, tuple(shape), dtype=torch.int64).bool()');
    expect(a5Verify).toContain('torch.randint(lo, hi, tuple(shape), dtype=dtype)');
    expect(a5Verify).toContain('_normalize_tensor_outputs');
    expect(a5Verify).toContain('--smoke-only');

    const a5Bench = buildA5StreamSyncBenchScript(intBoolContract, { warmupRuns: 2, repeatRuns: 4 });
    expect(a5Bench).toContain('multiops_abi_version');
    expect(a5Bench).toContain('perCaseLatenciesUs');
    expect(a5Bench).toContain('geoMeanLatencyUs');
    expect(a5Bench).toContain('primaryShapeLatencyUs');
    expect(a5Bench).toContain('torch.randint');
    // ABI v1/v2 prepare outputs, descriptors, attrs and stream before warmup; the timed
    // section only invokes the prepared launcher.
    expect(a5Bench).toContain('def _prepare_abi_v2');
    expect(a5Bench).toContain('def _prepare_legacy_abi');
    expect(a5Bench).toContain('_run_abi_v2.prepare = _prepare_abi_v2');
    expect(a5Bench).toContain('candidate_fn.prepare(');
    const eventTimedRegion =
      /start_event\.record\(\)([\s\S]*?)end_event\.record\(\)/.exec(a5Bench)?.[1] ?? '';
    expect(eventTimedRegion).toContain('_launch_kernel()');
    for (const forbidden of [
      'torch.empty',
      '_to_tensor_desc',
      'json.dumps',
      '.contiguous(',
      'torch.empty_like',
    ]) {
      expect(eventTimedRegion).not.toContain(forbidden);
    }

    // Local python-scripts.ts delegates to the shared manifest-driven generator
    const localVerify = buildDoubleGoldenDriverScript(intBoolContract);
    expect(localVerify).toContain('MANIFEST = json.loads');
    expect(localVerify).toContain('CASES = MANIFEST["cases"]');
    expect(localVerify).toContain('_check_tensor_contract');
    expect(localVerify).toContain('MULTIOPS_EXECUTED_CASES=');
    expect(localVerify).toContain('torch.randint(0, 2, tuple(shape), dtype=torch.int64).bool()');
    expect(localVerify).toContain('torch.randint(lo, hi, tuple(shape), dtype=dtype)');
    expect(localVerify).toContain('--smoke-only');

    const localBench = buildStreamSyncBenchmarkScript(intBoolContract, { warmupRuns: 1, repeatRuns: 3 });
    expect(localBench).toContain('MANIFEST = json.loads');
    expect(localBench).toContain('perCaseLatenciesUs');
    expect(localBench).toContain('executedCaseIds');

    // Verify all generated Python scripts are syntactically valid Python
    const tmpDir = await createTempDir('multiops-pycompile-');
    const scripts: Array<[string, string]> = [
      ['a5_verify.py', a5Verify],
      ['a5_bench.py', a5Bench],
      ['local_verify.py', localVerify],
      ['local_bench.py', localBench],
    ];
    for (const [name, src] of scripts) {
      const p = path.join(tmpDir, name);
      await fs.writeFile(p, src, 'utf8');
      execFileSync('python', ['-m', 'py_compile', p], { stdio: 'pipe' });
    }
  });
});

describe('Audit defect fixes & multi-fidelity evaluation', () => {
  it('selects targetShapes[0] + boundary + tail cases for msSanitizer and propagates multi-case latencies in SshRemoteCannToolchainRunner', async () => {
    const workDir = await createTempDir('multiops-a5-cases-');
    const frozenDir = await createTempDir('multiops-a5-frozen-');
    const contract = makeContract({
      operatorName: 'MatMul',
      inputs: [
        { name: 'a', dtype: 'FP16', format: 'ND', targetShapes: [[32, 64]] },
        { name: 'b', dtype: 'FP16', format: 'ND', targetShapes: [[64, 48]] },
      ],
      outputs: [{ name: 'c', dtype: 'FP16', format: 'ND', targetShapes: [[32, 48]] }],
      attributes: {},
    });

    const testCasesPayload = {
      cases: [
        { caseId: 'normal_main', inputShapes: { a: [32, 64], b: [64, 48] } },
        { caseId: 'mid_shape', inputShapes: { a: [16, 64], b: [64, 48] } },
        { caseId: 'boundary_min_1x1', category: 'boundary', inputShapes: { a: [1, 1], b: [1, 1] } },
        { caseId: 'tail_odd_37', category: 'tail', inputShapes: { a: [7, 37], b: [37, 19] } },
      ],
    };
    await fs.writeFile(
      path.join(frozenDir, 'test_cases.json'),
      JSON.stringify(testCasesPayload),
      'utf8',
    );
    await fs.writeFile(
      path.join(frozenDir, 'golden_reference.py'),
      'def golden_reference(a, b): return a @ b\n',
      'utf8',
    );

    expect(selectSanitizerCaseIds(testCasesPayload)).toEqual([
      'normal_main',
      'boundary_min_1x1',
      'tail_odd_37',
    ]);

    const sshCmds: string[] = [];
    const fakeExec: SshCommandExecutor = async (req: SshExecRequest) => {
      if (req.command === 'tar') {
        return { exitCode: 0, stdout: '', stderr: '', stdoutBuffer: Buffer.from('tar'), durationMs: 1 };
      }
      const cmd = req.args.at(-1) ?? '';
      sshCmds.push(cmd);

      if (cmd.includes('__MULTIOPS_CACHE_SHA__')) {
        return {
          exitCode: 0,
          stdout: `__MULTIOPS_CACHE_SHA__so=${ELF_SHA} san=${ELF_SHA}
__MULTIOPS_CACHE_FILES__ready
`,
          stderr: '',
          durationMs: 1,
        };
      }
      if (cmd.includes('__MULTIOPS_ARTIFACT_SHA__')) {
        return {
          exitCode: 0,
          stdout: '',
          stdoutBuffer: ELF_BYTES,
          stderr: `__MULTIOPS_ARTIFACT_SHA__${ELF_SHA}
`,
          durationMs: 1,
        };
      }
      if (cmd.includes('__MULTIOPS_ABI__')) {
        return { exitCode: 0, stdout: '__MULTIOPS_ABI__{"v":2}', stderr: '', durationMs: 1 };
      }
      const runnerRequest = parseRemoteRunnerRequest(cmd);
      if (runnerRequest?.op === 'full_profile') {
        const soPath = String(runnerRequest.soPath ?? '');
        const benchJson = {
          warmupRuns: 2,
          repeatRuns: 3,
          samplesUs: [10.0, 10.2, 10.1, 4.0, 4.2, 4.1],
          medianLatencyUs: 7.1,
          timing: {
            protocolVersion: '2',
            method: 'npu_event',
            primaryCaseId: 'normal_main',
            samplesUs: [10.0, 10.2, 10.1],
            warmupRuns: 2,
            repeatRuns: 3,
          },
          geoMeanLatencyUs: 6.435,
          primaryShapeLatencyUs: 10.1,
          executedCaseIds: ['normal_main', 'mid_shape', 'boundary_min_1x1', 'tail_odd_37'],
          abiVersion: 2,
          device: 'npu:0',
          soSha256: ELF_SHA,
          manifestSha256: 'manifest-sha',
          perCaseLatenciesUs: {
            normal_main: 10.1,
            boundary_min_1x1: 4.1,
          },
        };
        const expectedCaseIds = Array.isArray(runnerRequest.expectedCaseIds)
          ? runnerRequest.expectedCaseIds.map(String)
          : ['normal_main', 'mid_shape', 'boundary_min_1x1', 'tail_odd_37'];
        const caseCsv = [
          'Op Name,Task Type,Task Duration(us),aicore_time(us),aiv_time(us),aiv_vec_ratio,aiv_scalar_ratio,aiv_mte2_ratio,aiv_mte3_ratio',
          'rms_norm_kernel,AI_VECTOR_CORE,7.1,0.0,6.0,0.4,0.3,0.05,0.05',
        ].join('\n');
        const msprofCases = expectedCaseIds.map((caseId) => ({
          caseId,
          exitCode: 0,
          stdout: `multiops_bench ok (1 cases: ${caseId}) abi=2 artifact=${soPath}`,
          stderr: '',
          summaryCsv: caseCsv,
        }));
        return {
          exitCode: 0,
          stdout: remoteRunnerMarker({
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
      if (
        cmd.includes('sha256sum') &&
        !cmd.includes('verify_double_golden') &&
        !cmd.includes('mssanitizer') &&
        !cmd.includes('msprof')
      ) {
        return { exitCode: 0, stdout: ELF_SHA, stderr: '', durationMs: 1 };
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
      if (cmd.includes('verify_double_golden.py')) {
        const executed = cmd.includes('--smoke-only')
          ? ['normal_main', 'tail_odd_37']
          : ['normal_main', 'mid_shape', 'boundary_min_1x1', 'tail_odd_37'];
        return {
          exitCode: 0,
          stdout: `MULTIOPS_EXECUTED_CASES=${executed.join(',')}\n${MULTIOPS_JSON_BEGIN_MARKER}\n${JSON.stringify(
            makeAccuracyResult(true, executed),
          )}\n${MULTIOPS_JSON_END_MARKER}`,
          stderr: `__MULTIOPS_SAN_PRE_SHA__${ELF_SHA}\n`,
          durationMs: 2,
        };
      }
      if (cmd.includes('mssanitizer')) {
        return {
          exitCode: 0,
          stdout: `[mssanitizer] Sanitizer finished. No error detected.\nmultiops_bench ok (4 cases: normal_main,mid_shape,boundary_min_1x1,tail_odd_37) abi=2 artifact=${extractArtifactPath(cmd)}`,
          stderr: `__MULTIOPS_SAN_POST_SHA__${ELF_SHA}\n__MULTIOPS_SAN_RC__0\n`,
          durationMs: 2,
        };
      }
      if (cmd.includes('benchmark_stream_sync.py')) {
        return {
          exitCode: 0,
          stdout: `${MULTIOPS_JSON_BEGIN_MARKER}\n${JSON.stringify({
            warmupRuns: 2,
            repeatRuns: 3,
            samplesUs: [10.0, 10.2, 10.1, 4.0, 4.2, 4.1],
            medianLatencyUs: 7.1,
            timing: {
              protocolVersion: '2',
              method: 'npu_event',
              primaryCaseId: 'normal_main',
              samplesUs: [10.0, 10.2, 10.1],
              warmupRuns: 2,
              repeatRuns: 3,
            },
            geoMeanLatencyUs: 6.435,
            primaryShapeLatencyUs: 10.1,
            executedCaseIds: ['normal_main', 'mid_shape', 'boundary_min_1x1', 'tail_odd_37'],
            abiVersion: 2,
            device: 'npu:0',
            soSha256: ELF_SHA,
            manifestSha256: 'manifest-sha',
            perCaseLatenciesUs: {
              normal_main: 10.1,
              boundary_min_1x1: 4.1,
            },
          })}\n${MULTIOPS_JSON_END_MARKER}`,
          stderr: '',
          durationMs: 2,
        };
      }
      if (cmd.includes('msprof')) {
        return {
          exitCode: 0,
          stdout: '__MULTIOPS_PROF_BEGIN__\n__MULTIOPS_PROF_END__',
          stderr: '',
          durationMs: 2,
        };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1 };
    };

    const runner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@a5-host',
      workerIsolationCommand: ['true'],
      commandExecutor: fakeExec,
    });

    await runner.initOperatorProject({ workDir, contract });

    // Full verify (rung2_full_verify) runs msSanitizer across normal + boundary + tail cases
    const fullVerify = await runner.verifyAccuracyAndMemory({
      workDir,
      contract,
      frozenDirPath: frozenDir,
    });
    expect(fullVerify.ok).toBe(true);
    expect(fullVerify.achievedRung).toBe('rung2_full_verify');
    const sanCmd = sshCmds.find((c) => c.includes('mssanitizer'))!;
    expect(sanCmd).toContain('--case-ids');
    expect(sanCmd).toContain('normal_main,mid_shape,boundary_min_1x1,tail_odd_37');

    // Smoke verify (rung1_smoke) passes --smoke-only and SKIPS msSanitizer
    sshCmds.length = 0;
    const smokeVerify = await runner.verifyAccuracyAndMemory({
      workDir,
      contract,
      frozenDirPath: frozenDir,
      smokeOnly: true,
      maxRung: 'rung1_smoke',
    });
    expect(smokeVerify.ok).toBe(true);
    expect(smokeVerify.achievedRung).toBe('rung1_smoke');
    expect(sshCmds.some((c) => c.includes('verify_double_golden.py') && c.includes('--smoke-only'))).toBe(true);
    expect(sshCmds.some((c) => c.includes('mssanitizer'))).toBe(false);

    // Benchmark & profile preserves perCaseLatenciesUs, primaryShapeLatencyUs, geoMeanLatencyUs, achievedRung='rung3_profile'
    const profRes = await runner.benchmarkAndProfile({
      workDir,
      contract,
      frozenDirPath: frozenDir,
    });
    expect(profRes.achievedRung).toBe('rung3_profile');
    expect(profRes.perCaseLatenciesUs).toEqual({
      normal_main: 10.1,
      mid_shape: 7.1,
      boundary_min_1x1: 4.1,
      tail_odd_37: 7.1,
    });
    expect(profRes.primaryShapeLatencyUs).toBeCloseTo(10.1, 3);
    expect(profRes.geoMeanLatencyUs).toBeCloseTo(6.435, 3);
    expect(profRes.profiling.medianLatencyUs).toBeCloseTo(7.1, 3);
  });

  it('short-circuits Stage 3 benchmarkAndProfile when double_golden or ms_sanitizer fails and marks build.ok=false when .so pull fails', async () => {
    const workDir = await createTempDir('multiops-s3-short-');
    const cleanDir = await createTempDir('multiops-s3-clean-');
    const frozenDir = await createTempDir('multiops-s3-frozen-');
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

    const contract = makeContract();

    // Case A: libmultiops_op.so pull fails -> build.ok = false, no remote Linux path leaked
    const pullFailRunner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@a5-host',
      workerIsolationCommand: ['true'],
      commandExecutor: async (req) => {
        if (req.command === 'tar') {
          return { exitCode: 0, stdout: '', stderr: '', stdoutBuffer: Buffer.from('tar'), durationMs: 1 };
        }
        const cmd = req.args.at(-1) ?? '';
        if (cmd.includes('libmultiops_op.so') && cmd.includes('cat ')) {
          return { exitCode: 42, stdout: '', stderr: 'missing remote libmultiops_op.so', durationMs: 1 };
        }
        return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1 };
      },
    });
    await pullFailRunner.initOperatorProject({ workDir, contract });
    const failedPullBuild = await pullFailRunner.build({ workDir, operatorName: contract.operatorName });
    expect(failedPullBuild.ok).toBe(false);
    expect(failedPullBuild.artifactPath).toBeUndefined();
    expect(failedPullBuild.diagnostics.some((d) => d.code === 'ARTIFACT_PULL_FAILED')).toBe(true);

    // Case B: double_golden fails in Stage 3 -> immediately short-circuits and NEVER calls benchmark_stream_sync.py or msprof
    const executedCmds: string[] = [];
    const shortCircuitRunner = new SshRemoteCannToolchainRunner({
      sshTarget: 'user@a5-host',
      workerIsolationCommand: ['true'],
      commandExecutor: async (req) => {
        if (req.command === 'tar') {
          return { exitCode: 0, stdout: '', stderr: '', stdoutBuffer: Buffer.from('tar'), durationMs: 1 };
        }
        const cmd = req.args.at(-1) ?? '';
        executedCmds.push(cmd);
        if (cmd.includes('__MULTIOPS_ARTIFACT_SHA__')) {
          return {
            exitCode: 0,
            stdout: '',
            stdoutBuffer: ELF_BYTES,
            stderr: `__MULTIOPS_ARTIFACT_SHA__${ELF_SHA}
`,
            durationMs: 1,
          };
        }
        if (cmd.includes('__MULTIOPS_ABI__')) {
          return { exitCode: 0, stdout: '__MULTIOPS_ABI__{"v":2}', stderr: '', durationMs: 1 };
        }
        if (cmd.includes('sha256sum')) {
          return { exitCode: 0, stdout: `${ELF_SHA}\n`, stderr: '', durationMs: 1 };
        }
        if (cmd.includes('libmultiops_op.so') && cmd.includes('cat ')) {
          const elf = ELF_BYTES;
          return { exitCode: 0, stdout: elf.toString('latin1'), stderr: '', stdoutBuffer: elf, durationMs: 1 };
        }
        if (cmd.includes('verify_double_golden.py')) {
          return {
            exitCode: 0,
            stdout: `MULTIOPS_EXECUTED_CASES=c0,c1\n${MULTIOPS_JSON_BEGIN_MARKER}\n${JSON.stringify(
              makeAccuracyResult(false, ['c0', 'c1']),
            )}\n${MULTIOPS_JSON_END_MARKER}`,
            stderr: '',
            durationMs: 2,
          };
        }
        if (cmd.includes('mssanitizer')) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: '====== ERROR: Out of bounds write at 0x12400100\n====== ERROR SUMMARY: 1 errors',
            durationMs: 2,
          };
        }
        return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1 };
      },
    });

    const stage3 = await shortCircuitRunner.runCleanBuildVerification({
      cleanDir,
      sourceDir: workDir,
      contract,
      frozenDirPath: frozenDir,
    });
    expect(stage3.passed).toBe(false);
    expect(stage3.failedGates).toEqual(['double_golden', 'ms_sanitizer']);
    expect(stage3.profile).toBeUndefined();
    expect(executedCmds.some((c) => c.includes('benchmark_stream_sync.py'))).toBe(false);
    expect(executedCmds.some((c) => c.includes('msprof'))).toBe(false);
  });

  it('supports rung1_smoke vs rung2_full_verify vs rung3_profile on MockAscendToolchainRunner and RealCANNToolchainRunner', async () => {
    const workDir = await createTempDir('multiops-rung-mock-');
    const contract = makeContract();
    const mockRunner = new MockAscendToolchainRunner();
    const initRes = await mockRunner.initOperatorProject({ workDir, contract });
    const kernelAbs = path.join(workDir, initRes.kernelSourceRelPath);
    const orig = await fs.readFile(kernelAbs, 'utf8');
    // Inject sanitizer marker to prove smokeOnly skips msSanitizer while full verify catches it
    await fs.writeFile(kernelAbs, `// MOCK_SANITIZER_FAIL: out_of_bounds\n${orig}`, 'utf8');

    const smokeRes = await mockRunner.verifyAccuracyAndMemory({ workDir, contract, smokeOnly: true });
    expect(smokeRes.ok).toBe(true);
    expect(smokeRes.achievedRung).toBe('rung1_smoke');
    expect(smokeRes.accuracy.cases).toHaveLength(2);
    expect(smokeRes.sanitizer.rawSummary).toContain('rung1_smoke');

    const fullRes = await mockRunner.verifyAccuracyAndMemory({ workDir, contract, maxRung: 'rung2_full_verify' });
    expect(fullRes.ok).toBe(false);
    expect(fullRes.achievedRung).toBe('rung2_full_verify');
    expect(fullRes.accuracy.cases).toHaveLength(3);
    expect(fullRes.sanitizer.zeroError).toBe(false);

    const profRes = await mockRunner.benchmarkAndProfile({ workDir, contract });
    expect(profRes.achievedRung).toBe('rung3_profile');

    // Also verify RealCANNToolchainRunner forwards --smoke-only and sets achievedRung
    const realFrozen = await createTempDir('multiops-rung-real-frozen-');
    await fs.writeFile(
      path.join(realFrozen, 'test_cases.json'),
      JSON.stringify({
        cases: [
          { caseId: 'c0', category: 'normal', inputShapes: { x: [16, 1024], weight: [1024] } },
          { caseId: 'c1', category: 'tail', inputShapes: { x: [33, 4099], weight: [4099] } },
        ],
      }),
      'utf8',
    );
    await fs.writeFile(
      path.join(realFrozen, 'golden_reference.py'),
      'def compute_golden(x, w): return x\n',
      'utf8',
    );
    const realCalls: string[] = [];
    const realExecutor: CannCommandExecutor = async (rawReq) => {
      const req = rawReq.command === 'true'
        ? { ...rawReq, command: rawReq.args[0]!, args: rawReq.args.slice(1) }
        : rawReq;
      realCalls.push(`${req.command} ${req.args.join(' ')}`);
      if (req.command === 'cmake' && req.args[0] === '--build') {
        const buildDir = req.args[1]!;
        await fs.mkdir(buildDir, { recursive: true });
        await fs.writeFile(path.join(buildDir, 'libmultiops_op.so'), 'ELF');
        await fs.writeFile(path.join(buildDir, 'multiops_bench'), 'BIN');
      }
      if (req.command === 'python3' && req.args[0] === '-c') {
        return { exitCode: 0, stdout: '__MULTIOPS_ABI__{"v":2}', stderr: '', durationMs: 1 };
      }
      if (req.command === 'python3' && req.args[0]?.endsWith('verify_double_golden.py')) {
        const smokeOnly = req.args.includes('--smoke-only');
        const executed = smokeOnly ? ['c0', 'c1'] : ['c0', 'c1'];
        return {
          exitCode: 0,
          stdout: `MULTIOPS_EXECUTED_CASES=${executed.join(',')}\n${MULTIOPS_JSON_BEGIN_MARKER}\n${JSON.stringify(
            makeAccuracyResult(true, executed),
          )}\n${MULTIOPS_JSON_END_MARKER}`,
          stderr: '',
          durationMs: 2,
        };
      }
      if (req.command === 'mssanitizer') {
        return {
          exitCode: 0,
          stdout:
            '====== ERROR SUMMARY: 0 errors\nmultiops_bench ok (2 cases: c0,c1)',
          stderr: '',
          durationMs: 2,
        };
      }
      return { exitCode: 0, stdout: '====== ERROR SUMMARY: 0 errors', stderr: '', durationMs: 2 };
    };
    const realRunner = new RealCANNToolchainRunner({
      commandExecutor: realExecutor,
      workerIsolationCommand: ['true'],
    });
    const realSmoke = await realRunner.verifyAccuracyAndMemory({
      workDir,
      contract,
      frozenDirPath: realFrozen,
      smokeOnly: true,
    });
    expect(realSmoke.achievedRung).toBe('rung1_smoke');
    expect(realCalls.some((c) => c.includes('--smoke-only'))).toBe(true);
    expect(realCalls.some((c) => c.startsWith('mssanitizer'))).toBe(false);

    const realFull = await realRunner.verifyAccuracyAndMemory({
      workDir,
      contract,
      frozenDirPath: realFrozen,
    });
    expect(realFull.achievedRung).toBe('rung2_full_verify');
    expect(realCalls.some((c) => c.startsWith('mssanitizer'))).toBe(true);
  });
});

describe('MCP ascend_rag_query anti_patterns & collection routing', () => {
  it('routes collection=anti_patterns/refactor_cases/static_specs with targetSoc, cannVersion, failureClass, includeAntiPatterns to ragPort and gracefully degrades when queryAntiPatterns is missing', async () => {
    const workDir = await createTempDir('multiops-mcp-rag-');
    const contract = makeContract();
    const port = new MockAscendToolchainRunner();
    const leaseManager = new NpuDeviceLeaseManager({ deviceIds: [0] });

    const queryStaticSpecs = vi.fn(async () => [
      { id: 'spec-1', collection: 'cann_static_specs' as const, title: 'UB alignment', content: '32B align' },
    ]);
    const queryRefactorCases = vi.fn(async () => [
      {
        id: 'rc-1',
        title: 'Double buffering',
        operatorCategory: 'normalization',
        bottleneckType: 'memory_gm_ub' as const,
        refactorAction: 'Use BUFFER_NUM=2',
        content: 'Pipeline MTE2/VEC',
      },
    ]);
    const queryAntiPatterns = vi.fn(async () => [
      { id: 'ap-1', title: 'Missing PipeBarrier', content: 'RAW hazard on UB' },
    ]);

    const ragPort: McpRagPort = {
      enabled: true,
      queryStaticSpecs,
      queryRefactorCases,
      queryAntiPatterns,
    };

    const dispatcher = new ScopedMcpToolDispatcher({
      taskId: contract.taskId,
      branchId: 'arch-rag-0',
      worktreePath: workDir,
      contract,
      maxEvalQuota: 3,
      allowRag: true,
      port,
      leaseManager,
      ragPort,
    });

    const apRes = await dispatcher.invoke('ascend_rag_query', {
      queryText: 'UB out of bounds on odd tail',
      collection: 'anti_patterns',
      includeAntiPatterns: true,
      targetSoc: 'Ascend950DT_9582',
      cannVersion: '9.3.0',
      failureClass: 'memory_violation',
      topK: 4,
    });
    expect(apRes).toHaveLength(1);
    expect(queryAntiPatterns).toHaveBeenCalledWith({
      operatorName: 'RmsNorm',
      queryText: 'UB out of bounds on odd tail',
      operatorCategory: undefined,
      failureClass: 'memory_violation',
      targetSoc: 'Ascend950DT_9582',
      cannVersion: '9.3.0',
      includeAntiPatterns: true,
      topK: 4,
    });

    // includeAntiPatterns=false suppresses anti_patterns results cleanly
    const suppressedRes = await dispatcher.invoke('ascend_rag_query', {
      queryText: 'UB hazard',
      collection: 'anti_patterns',
      includeAntiPatterns: false,
    });
    expect(suppressedRes).toEqual([]);

    // refactor_cases routing preserves targetSoc, cannVersion, includeAntiPatterns
    const rcRes = await dispatcher.invoke('ascend_rag_query', {
      queryText: 'reduce MTE2 stalls',
      collection: 'refactor_cases',
      operatorCategory: 'normalization',
      includeAntiPatterns: true,
      targetSoc: 'Ascend950DT_9582',
      cannVersion: '9.3.0',
    });
    expect(rcRes).toHaveLength(1);
    expect(queryRefactorCases).toHaveBeenCalledWith({
      queryText: 'reduce MTE2 stalls',
      operatorCategory: 'normalization',
      topK: 5,
      includeAntiPatterns: true,
      targetSoc: 'Ascend950DT_9582',
      cannVersion: '9.3.0',
    });

    // Graceful degradation when ragPort lacks queryAntiPatterns
    const portWithoutAntiPatterns: McpRagPort = {
      enabled: true,
      queryStaticSpecs,
      queryRefactorCases,
    };
    const degradedDispatcher = new ScopedMcpToolDispatcher({
      taskId: contract.taskId,
      branchId: 'arch-rag-1',
      worktreePath: workDir,
      contract,
      maxEvalQuota: 3,
      allowRag: true,
      port,
      leaseManager,
      ragPort: portWithoutAntiPatterns,
    });
    const degradedRes = await degradedDispatcher.invoke('ascend_rag_query', {
      queryText: 'anything',
      collection: 'anti_patterns',
      failureClass: 'compile_error',
    });
    expect(degradedRes).toEqual([]);
    expect(degradedDispatcher.getAuditLog().at(-1)?.ok).toBe(true);

    // Also verify HttpMcpRelayServer tools/list schema advertises anti_patterns & extended params
    const server = new HttpMcpRelayServer();
    activeServers.push(server);
    await server.start({ host: '127.0.0.1', port: 0 });
    const endpoint = server.mountDispatcher(dispatcher);
    const listHttp = await fetch(endpoint.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${endpoint.bearerToken}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const listBody = (await listHttp.json()) as {
      result: { tools: Array<{ name: string; inputSchema: { properties: Record<string, any> } }> };
    };
    const ragTool = listBody.result.tools.find((t) => t.name === 'ascend_rag_query')!;
    expect(ragTool.inputSchema.properties.collection.enum).toEqual([
      'static_specs',
      'refactor_cases',
      'anti_patterns',
    ]);
    expect(ragTool.inputSchema.properties.failureClass).toBeDefined();
    expect(ragTool.inputSchema.properties.targetSoc).toBeDefined();
    expect(ragTool.inputSchema.properties.cannVersion).toBeDefined();
    expect(ragTool.inputSchema.properties.includeAntiPatterns).toBeDefined();
  });
});
