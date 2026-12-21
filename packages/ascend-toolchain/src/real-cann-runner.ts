import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  computeRooflineMetrics,
  type AccuracyResult,
  type Dtype,
  type FidelityRung,
  type FrozenSpecContract,
  type SanitizerResult,
  type TensorFormat,
  type VerificationEvidence,
} from '@multiops/contracts';
import { z } from 'zod';
import {
  extractExecutedCaseIds,
  extractMarkedJsonPayload,
  hasValidMsprofMeasurement,
  parseBishengDiagnostics,
  parseDoubleGoldenJsonOutput,
  parseMsprofSummary,
  parseMsSanitizerReport,
} from './cann-parsers.js';
import { buildA5BenchMain, buildA5MultiOpsAbiHeader } from './generic-a5-harness.js';
import {
  buildCaseManifest,
  diffExecutedCaseIds,
  selectSanitizerCaseIds,
  type CaseManifest,
} from './case-manifest.js';
import {
  assembleRunnerDriver,
  computeDriverHarnessSha256,
  RUNNER_DRIVER_GENERATOR_VERSION,
  computeRunnerDriverBuildKey,
  computeSourceSetSha256,
  readBuildMeta,
  runnerDriverLayout,
  writeBuildMeta,
  writeRunnerDriverArtifacts,
  type RunnerDriverLayout,
} from './runner-driver.js';
import {
  DEFAULT_ASCEND_910B_BPEAK_BYTES_PER_SEC,
  DEFAULT_ASCEND_910B_PPEAK_OPS_PER_SEC,
} from './mock-runner.js';
import type {
  AscendToolchainPort,
  BuildRequest,
  BuildResult,
  CleanBuildGate,
  CleanBuildVerifyRequest,
  CleanBuildVerifyResult,
  InitProjectRequest,
  InitProjectResult,
  ProfileRequest,
  ProfileResult,
  VerifyRequest,
  VerifyResult,
} from './ports.js';
import {
  buildDoubleGoldenDriverScript,
  buildStreamSyncBenchmarkScript,
} from './python-scripts.js';

export interface CannExecRequest {
  command: string;
  args: string[];
  cwd: string;
  env?: Readonly<Record<string, string | undefined>>;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Run candidate-native code under the configured restricted identity/container. */
  isolate?: boolean;
}

export interface CannExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut?: boolean;
}

export type CannCommandExecutor = (req: CannExecRequest) => Promise<CannExecResult>;

export interface RealCannRunnerOptions {
  cannHome?: string;
  socVersion?: string;
  npuArch?: string;
  msOpGenBin?: string;
  cmakeBin?: string;
  bishengBin?: string;
  ccacheBin?: string;
  msSanitizerBin?: string;
  msprofBin?: string;
  pythonBin?: string;
  ccacheDir?: string;
  defaultPPeakOpsPerSec?: number;
  defaultBPeakBytesPerSec?: number;
  commandExecutor?: CannCommandExecutor;
  /** Explicit trusted declaration that this project is a known legacy RmsNorm ABI v1 project. */
  legacyAbiV1?: boolean;
  /** Optional sandbox/restricted-user prefix for candidate-native execution. */
  workerIsolationCommand?: readonly string[];
  now?: () => number;
}

const BenchmarkOutputSchema = z.object({
  warmupRuns: z.number().int().nonnegative(),
  repeatRuns: z.number().int().positive(),
  samplesUs: z.array(z.number().positive()).min(1),
  medianLatencyUs: z.number().positive(),
  perCaseLatenciesUs: z.record(z.number().positive()).optional(),
  primaryShapeLatencyUs: z.number().positive().optional(),
  timing: z.object({
    protocolVersion: z.string(),
    method: z.string(),
    primaryCaseId: z.string().optional(),
    samplesUs: z.array(z.number().positive()).optional(),
    caseMediansUs: z.record(z.number().positive()).optional(),
    warmupRuns: z.number().int().nonnegative().optional(),
    repeatRuns: z.number().int().positive().optional(),
  }).optional(),
  geoMeanLatencyUs: z.number().positive().optional(),
  executedCaseIds: z.array(z.string()).optional(),
  validMeasurements: z.boolean().optional(),
  abiVersion: z.number().int().optional(),
  device: z.string().optional(),
  soSha256: z.string().optional(),
  manifestSha256: z.string().optional(),
});

async function readFrozenCaseManifest(
  contract: FrozenSpecContract,
  frozenDir: string,
  workDir: string,
  explicitOnly = false,
): Promise<CaseManifest | undefined> {
  const rel = contract.frozenFiles.testCasesRelPath;
  const candidateDirs = explicitOnly ? [frozenDir] : [frozenDir, path.join(workDir, 'frozen')];
  for (const candidateDir of candidateDirs) {
    try {
      const raw = JSON.parse(await fs.readFile(path.join(candidateDir, rel), 'utf8')) as unknown;
      return buildCaseManifest(raw, contract);
    } catch {
      // Try the next location
    }
  }
  return undefined;
}

async function sha256OfFile(filePath: string | undefined): Promise<string | undefined> {
  if (filePath === undefined) {
    return undefined;
  }
  try {
    return createHash('sha256').update(await fs.readFile(filePath)).digest('hex');
  } catch {
    return undefined;
  }
}

function emptyAccuracyResult(reason: string): AccuracyResult {
  return {
    passed: false,
    cases: [],
    worstMaxRelError: 0,
    worstMaxAbsError: 0,
    worstRmse: 0,
    worstAbsErrorBalance: 0,
    failedCaseIds: [],
    executedCaseIds: [],
    toolFailure: true,
    error: reason,
  };
}

function buildSanitizerCMakeLists(npuArch: string, headerDir: string): string {
  return `cmake_minimum_required(VERSION 3.16)
find_package(ASC REQUIRED)
project(multiops_stage3_sanitizer LANGUAGES ASC CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(SOC_VERSION "\${SOC_VERSION}" CACHE STRING "Ascend SoC version")

set(ASCEND_HOME_PATH $ENV{ASCEND_HOME_PATH})
if(NOT ASCEND_HOME_PATH)
  message(FATAL_ERROR "ASCEND_HOME_PATH is not set. Source CANN set_env.sh first.")
endif()

add_compile_options($<$<COMPILE_LANGUAGE:ASC>:--npu-arch=${npuArch}>)
add_compile_options("SHELL:$<$<COMPILE_LANGUAGE:ASC>:-g --cce-enable-sanitizer>")
add_link_options("SHELL:$<$<COMPILE_LANGUAGE:ASC>:--cce-enable-sanitizer --npu-arch=${npuArch}>")

link_directories(\${ASCEND_HOME_PATH}/lib64)
set(MULTIOPS_ASCEND_LIBS
  ascendc_runtime runtime profapi mmpa ascend_dump c_sec error_manager ascendcl
  tiling_api nnopbase platform dl
)

file(GLOB CANDIDATE_KERNELS CONFIGURE_DEPENDS "\${CMAKE_CURRENT_SOURCE_DIR}/../../op_kernel/*.cpp")
set_source_files_properties(\${CANDIDATE_KERNELS} PROPERTIES LANGUAGE ASC)

add_library(multiops_op SHARED \${CANDIDATE_KERNELS})
set_target_properties(multiops_op PROPERTIES POSITION_INDEPENDENT_CODE ON OUTPUT_NAME multiops_op)
target_include_directories(multiops_op PRIVATE
  "\${CMAKE_CURRENT_SOURCE_DIR}"
  "\${CMAKE_CURRENT_SOURCE_DIR}/../../op_host"
  "\${ASCEND_HOME_PATH}/include"
)
target_link_libraries(multiops_op PRIVATE \${MULTIOPS_ASCEND_LIBS})

add_executable(multiops_bench "\${CMAKE_CURRENT_SOURCE_DIR}/bench_main.cpp")
target_include_directories(multiops_bench PRIVATE "\${CMAKE_CURRENT_SOURCE_DIR}" "\${ASCEND_HOME_PATH}/include")
target_link_libraries(multiops_bench PRIVATE multiops_op \${MULTIOPS_ASCEND_LIBS})
`;
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === 'AbortError') {
    return reason;
  }
  const message =
    typeof reason === 'string' && reason.length > 0
      ? reason
      : reason instanceof Error
        ? reason.message
        : 'Operation aborted';
  const err = new Error(message, reason !== undefined ? { cause: reason } : undefined);
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }
}

function killProcessTree(pid: number | undefined): void {
  if (pid === undefined || pid <= 0) {
    return;
  }
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.unref();
    } catch {
      // Ignore best-effort cleanup errors
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Process may have already exited
    }
  }
}

/**
 * Default cross-platform child_process command executor with process-tree timeout and abort kill.
 */
export const defaultCannCommandExecutor: CannCommandExecutor = (req) => {
  throwIfAborted(req.signal);
  const startedMs = Date.now();

  return new Promise<CannExecResult>((resolve, reject) => {
    const mergedEnv: NodeJS.ProcessEnv = { ...process.env };
    if (req.env) {
      for (const [key, value] of Object.entries(req.env)) {
        if (value === undefined) {
          delete mergedEnv[key];
        } else {
          mergedEnv[key] = value;
        }
      }
    }

    const child = spawn(req.command, req.args, {
      cwd: req.cwd,
      env: mergedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
        timeoutHandle = undefined;
      }
      if (req.signal) {
        req.signal.removeEventListener('abort', onAbort);
      }
    };

    const onAbort = () => {
      if (settled) {
        return;
      }
      aborted = true;
      killProcessTree(child.pid);
      cleanup();
      settled = true;
      reject(createAbortError(req.signal?.reason));
    };

    if (req.signal) {
      req.signal.addEventListener('abort', onAbort, { once: true });
    }

    if (req.timeoutMs !== undefined && req.timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        if (settled) {
          return;
        }
        timedOut = true;
        killProcessTree(child.pid);
      }, req.timeoutMs);
      if (typeof timeoutHandle === 'object' && 'unref' in timeoutHandle) {
        timeoutHandle.unref();
      }
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    child.on('error', (err) => {
      if (settled) {
        return;
      }
      cleanup();
      settled = true;
      reject(err);
    });

    child.on('close', (code) => {
      if (settled || aborted) {
        return;
      }
      cleanup();
      settled = true;
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      resolve({
        exitCode: code ?? (timedOut ? 124 : 1),
        stdout,
        stderr: timedOut ? `${stderr}\n[timeout] Command exceeded ${req.timeoutMs}ms`.trim() : stderr,
        durationMs: Math.max(1, Date.now() - startedMs),
        timedOut,
      });
    });
  });
};

function toSnakeCase(name: string): string {
  const sanitized = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
  return sanitized.length > 0 ? sanitized : 'custom_op';
}

function mapDtypeToCann(dtype: Dtype): string {
  switch (dtype) {
    case 'FP16':
      return 'float16';
    case 'BF16':
      return 'bfloat16';
    case 'FP32':
      return 'float';
    case 'FP64':
      return 'double';
    case 'INT8':
      return 'int8';
    case 'INT32':
      return 'int32';
    case 'INT64':
      return 'int64';
    case 'BOOL':
      return 'bool';
  }
}

function mapFormatToCann(format: TensorFormat): string {
  return format;
}

function buildOpProtoJson(contract: FrozenSpecContract): string {
  const descriptor = [
    {
      op: contract.operatorName,
      input_desc: contract.inputs.map((inp) => ({
        name: inp.name,
        param_type: 'required',
        format: [mapFormatToCann(inp.format)],
        type: [mapDtypeToCann(inp.dtype)],
      })),
      output_desc: contract.outputs.map((out) => ({
        name: out.name,
        param_type: 'required',
        format: [mapFormatToCann(out.format)],
        type: [mapDtypeToCann(out.dtype)],
      })),
      attr: Object.entries(contract.attributes).map(([name, value]) => ({
        name,
        type: typeof value === 'number' ? (Number.isInteger(value) ? 'int' : 'float') : typeof value === 'boolean' ? 'bool' : 'str',
        default_value: value,
      })),
    },
  ];
  return JSON.stringify(descriptor, null, 2);
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function collectMatchingFiles(
  rootDir: string,
  predicate: (relPath: string, fileName: string) => boolean,
): Promise<string[]> {
  if (!(await fileExists(rootDir))) {
    return [];
  }
  const matches: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const absPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(absPath);
      } else if (entry.isFile()) {
        const relPath = path.relative(rootDir, absPath).replace(/\\/g, '/');
        if (predicate(relPath, entry.name)) {
          matches.push(absPath);
        }
      }
    }
  };
  await walk(rootDir);
  return matches;
}

async function copyWorkspaceCleanly(srcDir: string, destDir: string): Promise<void> {
  await fs.rm(destDir, { recursive: true, force: true });
  await fs.mkdir(destDir, { recursive: true });

  const skipDirs = new Set([
    '.git',
    'build',
    'dist',
    'node_modules',
    '.ccache',
    '.multiops-runner',
  ]);

  const copyRecursive = async (currentSrc: string, currentDest: string): Promise<void> => {
    const entries = await fs.readdir(currentSrc, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && skipDirs.has(entry.name)) {
        continue;
      }
      const srcPath = path.join(currentSrc, entry.name);
      const destPath = path.join(currentDest, entry.name);
      if (entry.isDirectory()) {
        await fs.mkdir(destPath, { recursive: true });
        await copyRecursive(srcPath, destPath);
      } else if (entry.isFile()) {
        await fs.copyFile(srcPath, destPath);
      }
    }
  };

  await copyRecursive(srcDir, destDir);
}

function parseCcacheHitRate(output: string): number | undefined {
  const match = /(?:Hits|cache hit rate)[^\d]*(\d+(?:\.\d+)?)\s*%/i.exec(output);
  if (match?.[1]) {
    const pct = Number(match[1]);
    if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
      return Math.round((pct / 100) * 10_000) / 10_000;
    }
  }
  return undefined;
}

/**
 * Physical Ascend NPU CANN 8.5+ toolchain runner implementing `AscendToolchainPort`.
 * Supports injecting a scripted `CannCommandExecutor` for deterministic unit testing
 * of command assembly, environment variables, and output parsing on any OS.
 */
export class RealCANNToolchainRunner implements AscendToolchainPort {
  readonly kind = 'real-cann' as const;

  readonly cannHome: string;
  readonly socVersion: string;
  readonly npuArch: string;
  readonly msOpGenBin: string;
  readonly cmakeBin: string;
  readonly bishengBin: string;
  readonly ccacheBin: string;
  readonly msSanitizerBin: string;
  readonly msprofBin: string;
  readonly pythonBin: string;
  readonly ccacheDir?: string;

  private readonly defaultPPeakOpsPerSec: number;
  private readonly defaultBPeakBytesPerSec: number;
  private readonly commandExecutor: CannCommandExecutor;
  private readonly legacyAbiV1: boolean;
  private readonly workerIsolationCommand: readonly string[];
  private readonly now: () => number;

  constructor(options: RealCannRunnerOptions = {}) {
    this.cannHome =
      options.cannHome ??
      process.env.ASCEND_HOME_PATH ??
      '/usr/local/Ascend/ascend-toolkit/latest';
    this.socVersion = options.socVersion ?? 'Ascend910B1';
    this.npuArch = options.npuArch ?? 'dav-3510';
    this.msOpGenBin = options.msOpGenBin ?? 'msopgen';
    this.cmakeBin = options.cmakeBin ?? 'cmake';
    this.bishengBin = options.bishengBin ?? 'bisheng';
    this.ccacheBin = options.ccacheBin ?? 'ccache';
    this.msSanitizerBin = options.msSanitizerBin ?? 'mssanitizer';
    this.msprofBin = options.msprofBin ?? 'msprof';
    this.pythonBin = options.pythonBin ?? 'python3';
    this.ccacheDir = options.ccacheDir;
    this.defaultPPeakOpsPerSec =
      options.defaultPPeakOpsPerSec ?? DEFAULT_ASCEND_910B_PPEAK_OPS_PER_SEC;
    this.defaultBPeakBytesPerSec =
      options.defaultBPeakBytesPerSec ?? DEFAULT_ASCEND_910B_BPEAK_BYTES_PER_SEC;
    this.commandExecutor = options.commandExecutor ?? defaultCannCommandExecutor;
    this.legacyAbiV1 = options.legacyAbiV1 === true;
    this.workerIsolationCommand = options.workerIsolationCommand ?? [];
    this.now = options.now ?? Date.now;
  }

  private buildBaseEnv(
    deviceEnv?: Readonly<Record<string, string>>,
    extraEnv?: Readonly<Record<string, string | undefined>>,
  ): Record<string, string | undefined> {
    return {
      ASCEND_HOME_PATH: this.cannHome,
      ASCEND_OPP_PATH: `${this.cannHome}/opp`,
      ...deviceEnv,
      ...extraEnv,
    };
  }

  /**
   * Convert a non-abort executor rejection into a structured non-zero result, preserving
   * user cancellation semantics (`AbortError` always propagates).
   */
  private async runCommandSafe(req: CannExecRequest): Promise<CannExecResult> {
    const isolatedReq: CannExecRequest =
      req.isolate === true && this.workerIsolationCommand.length > 0
        ? {
            ...req,
            command: this.workerIsolationCommand[0]!,
            args: [...this.workerIsolationCommand.slice(1), req.command, ...req.args],
          }
        : req;
    try {
      return await this.commandExecutor(isolatedReq);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw err;
      }
      if (req.signal?.aborted) {
        throw createAbortError(req.signal.reason);
      }
      return {
        exitCode: 127,
        stdout: '',
        stderr: `[executor error] ${err instanceof Error ? err.message : String(err)}`,
        durationMs: 1,
      };
    }
  }

  async initOperatorProject(req: InitProjectRequest): Promise<InitProjectResult> {
    throwIfAborted(req.signal);
    const startedMs = this.now();

    await fs.mkdir(req.workDir, { recursive: true });
    const opProtoPath = path.join(req.workDir, 'op_proto.json');
    if (req.overwrite !== false || !(await fileExists(opProtoPath))) {
      await fs.writeFile(opProtoPath, buildOpProtoJson(req.contract), 'utf8');
    }

    const res = await this.runCommandSafe({
      command: this.msOpGenBin,
      args: [
        'gen',
        '-i',
        opProtoPath,
        '-c',
        `ai_core-${this.socVersion}`,
        '-lan',
        'cpp',
        '-out',
        req.workDir,
      ],
      cwd: req.workDir,
      env: this.buildBaseEnv(),
      signal: req.signal,
    });

    const snakeName = toSnakeCase(req.contract.operatorName);
    const allGeneratedAbs = await collectMatchingFiles(req.workDir, () => true);
    const generatedFiles = allGeneratedAbs.map((abs) =>
      path.relative(req.workDir, abs).replace(/\\/g, '/'),
    );

    const kernelRelPath =
      generatedFiles.find((f) => f.startsWith('op_kernel/') && /\.(cpp|cc|c)$/.test(f)) ??
      `op_kernel/${snakeName}.cpp`;
    const tilingRelPath =
      generatedFiles.find((f) => f.startsWith('op_host/') && /tiling.*\.h$/i.test(f)) ??
      `op_host/${snakeName}_tiling.h`;
    const cmakeRelPath =
      generatedFiles.find((f) => f === 'CMakeLists.txt') ?? 'CMakeLists.txt';

    const ok = res.exitCode === 0;
    const message = ok
      ? `msOpGen initialized ${req.contract.operatorName} for ${this.socVersion}`
      : `msOpGen failed (exit=${res.exitCode}): ${res.stderr || res.stdout}`;

    return {
      ok,
      projectDir: req.workDir,
      operatorName: req.contract.operatorName,
      generatedFiles,
      kernelSourceRelPath: kernelRelPath,
      tilingHeaderRelPath: tilingRelPath,
      cmakeRelPath,
      durationMs: Math.max(1, this.now() - startedMs),
      message,
    };
  }

  async build(req: BuildRequest): Promise<BuildResult> {
    throwIfAborted(req.signal);
    const startedMs = this.now();

    const buildDir = path.join(req.workDir, 'build');
    const clean = req.clean === true;
    const useCcache = req.useCcache !== false && !clean;

    if (clean) {
      await fs.rm(buildDir, { recursive: true, force: true });
    }
    await fs.mkdir(buildDir, { recursive: true });

    const effectiveCcacheDir = this.ccacheDir ?? path.join(req.workDir, '.ccache');
    if (useCcache) {
      await fs.mkdir(effectiveCcacheDir, { recursive: true });
    }

    const buildEnv = this.buildBaseEnv(
      undefined,
      useCcache
        ? {
            CCACHE_DIR: effectiveCcacheDir,
            CCACHE_DISABLE: undefined,
          }
        : {
            CCACHE_DISABLE: '1',
            CCACHE_DIR: undefined,
          },
    );

    const cmakeConfigureArgs = [
      '-S',
      req.workDir,
      '-B',
      buildDir,
      `-DSOC_VERSION=${this.socVersion}`,
      `-DCMAKE_CXX_COMPILER=${this.bishengBin}`,
    ];
    if (useCcache) {
      cmakeConfigureArgs.push(
        `-DCMAKE_C_COMPILER_LAUNCHER=${this.ccacheBin}`,
        `-DCMAKE_CXX_COMPILER_LAUNCHER=${this.ccacheBin}`,
      );
    }

    const configureRes = await this.runCommandSafe({
      command: this.cmakeBin,
      args: cmakeConfigureArgs,
      cwd: req.workDir,
      env: buildEnv,
      isolate: true,
      timeoutMs: req.timeoutMs,
      signal: req.signal,
    });

    let buildRes: CannExecResult | undefined;
    if (configureRes.exitCode === 0) {
      buildRes = await this.runCommandSafe({
        command: this.cmakeBin,
        args: ['--build', buildDir, '-j'],
        cwd: req.workDir,
        env: buildEnv,
        isolate: true,
        timeoutMs: req.timeoutMs,
        signal: req.signal,
      });
    }

    const combinedStdout = [configureRes.stdout, buildRes?.stdout ?? ''].filter(Boolean).join('\n');
    const combinedStderr = [configureRes.stderr, buildRes?.stderr ?? ''].filter(Boolean).join('\n');
    const diagnostics = parseBishengDiagnostics(combinedStderr, combinedStdout);

    const finalExitCode = configureRes.exitCode !== 0 ? configureRes.exitCode : (buildRes?.exitCode ?? 0);
    const hasErrorDiag = diagnostics.some((d) => d.severity === 'error');
    const ok = finalExitCode === 0 && !hasErrorDiag;

    let ccacheHitRate: number | undefined = useCcache
      ? parseCcacheHitRate(`${combinedStdout}\n${combinedStderr}`)
      : 0;
    if (useCcache && ccacheHitRate === undefined) {
      ccacheHitRate = 0;
    }

    let artifactPath: string | undefined;
    if (ok) {
      const artifacts = await collectMatchingFiles(buildDir, (_rel, name) =>
        /\.(so|o|a|run)$/i.test(name),
      );
      artifactPath = artifacts[0];
    }

    const rawLog = [
      `[cmake configure exit=${configureRes.exitCode}]`,
      configureRes.stdout,
      configureRes.stderr,
      buildRes ? `[cmake build exit=${buildRes.exitCode}]` : '',
      buildRes?.stdout ?? '',
      buildRes?.stderr ?? '',
    ]
      .filter((part) => part.length > 0)
      .join('\n');

    return {
      ok,
      exitCode: finalExitCode,
      durationMs: Math.max(1, this.now() - startedMs),
      ccacheHitRate,
      ...(artifactPath ? { artifactPath } : {}),
      diagnostics,
      rawLog,
    };
  }

  private async probeLocalAbi(
    soPath: string,
    req: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ ok: true; abiVersion: 1 | 2 } | { ok: false; reason: string }> {
    const probe =
      'import ctypes,json,sys\n' +
      'lib=ctypes.CDLL(sys.argv[1])\n' +
      "v=int(lib.multiops_abi_version()) if hasattr(lib,'multiops_abi_version') else 0\n" +
      "print('__MULTIOPS_ABI__'+json.dumps({'v':v}))\n";
    const res = await this.runCommandSafe({
      command: this.pythonBin,
      args: ['-c', probe, soPath],
      isolate: true,
      cwd: path.dirname(soPath),
      env: this.buildBaseEnv(),
      timeoutMs: req.timeoutMs,
      signal: req.signal,
    });
    const match = /__MULTIOPS_ABI__(\{[^\n]*\})/.exec(res.stdout);
    if (res.exitCode !== 0 || !match) {
      return {
        ok: false,
        reason: `ABI probe failed (exit=${res.exitCode}): ${(res.stderr || res.stdout).slice(0, 400)}`,
      };
    }
    try {
      const parsed = JSON.parse(match[1]!) as { v?: number };
      if (parsed.v === 0) {
        return this.legacyAbiV1
          ? { ok: true, abiVersion: 1 }
          : {
              ok: false,
              reason:
                'library exports no multiops_abi_version and the project is not declared as a legacy RmsNorm v1 project',
            };
      }
      if (parsed.v !== 1 && parsed.v !== 2) {
        return { ok: false, reason: `unknown ABI version ${String(parsed.v)}; explicit v1/v2 required` };
      }
      return { ok: true, abiVersion: parsed.v };
    } catch (err) {
      return { ok: false, reason: `ABI probe JSON invalid: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  private async buildRunnerDriverLocal(params: {
    workDir: string;
    sourceDir: string;
    contract: FrozenSpecContract;
    manifest: CaseManifest;
    timeoutMs?: number;
    signal?: AbortSignal;
    warmupRuns: number;
    repeatRuns: number;
    manifestSha256?: string;
  }): Promise<
    | { ok: true; layout: RunnerDriverLayout; abiVersion: 1 | 2 }
    | { ok: false; reason: string; layout: RunnerDriverLayout; source: 'candidate' | 'tool' }
  > {
    const sourceSha256 = await computeSourceSetSha256(params.sourceDir);
    const manifestSha256 =
      params.manifestSha256 ??
      (await sha256OfFile(path.join(params.workDir, 'frozen', 'manifest.sha256')));
    const cacheLayout = runnerDriverLayout(params.workDir);
    const toolchainSignature = [
      this.socVersion,
      this.npuArch,
      this.cannHome,
      this.bishengBin,
      this.pythonBin,
      this.legacyAbiV1 ? 'legacy-v1' : 'auto-abi',
    ].join('|');
    const buildKey = computeRunnerDriverBuildKey({
      sourceSha256,
      manifestSha256,
      generatorVersion: RUNNER_DRIVER_GENERATOR_VERSION,
      toolchainSignature,
    });
    const existing = await readBuildMeta(params.workDir, buildKey);
    if (existing !== undefined) {
      const cacheLayout = runnerDriverLayout(params.workDir);
      await writeRunnerDriverArtifacts(cacheLayout, params.contract, params.manifest, existing.abiVersion, {
        warmupRuns: params.warmupRuns,
        repeatRuns: params.repeatRuns,
      });
      const currentHarness = await computeDriverHarnessSha256(cacheLayout);
      if (currentHarness === existing.harnessSha256) {
        return { ok: true, layout: cacheLayout, abiVersion: existing.abiVersion };
      }
    }
    const layout = await assembleRunnerDriver({
      workDir: params.workDir,
      sourceDir: params.sourceDir,
      contract: params.contract,
      manifest: params.manifest,
      npuArch: this.npuArch,
      // Mirror the ssh-cann runner: prefer --npu-soc=<soc> over --npu-arch so the
      // kernel ISA matches the actual chip (e.g. Ascend910B3), not a guessed arch.
      npuSoc: this.socVersion,
    });

    const env = this.buildBaseEnv();
    const build = async (
      buildDir: string,
      sanitizer: boolean,
      target?: string,
    ): Promise<{ res: CannExecResult; phase: 'configure' | 'build' }> => {
      const configure = await this.runCommandSafe({
        command: this.cmakeBin,
        args: [
          '-S',
          layout.absRoot,
          '-B',
          buildDir,
          `-DSOC_VERSION=${this.socVersion}`,
          ...(sanitizer ? ['-DENABLE_SANITIZER=ON'] : []),
        ],
        cwd: params.workDir,
        env,
        isolate: true,
        timeoutMs: params.timeoutMs,
        signal: params.signal,
      });
      if (configure.exitCode !== 0) {
        return { res: configure, phase: 'configure' };
      }
      const built = await this.runCommandSafe({
        command: this.cmakeBin,
        args: ['--build', buildDir, '-j', ...(target !== undefined ? ['--target', target] : [])],
        cwd: params.workDir,
        env,
        isolate: true,
        timeoutMs: params.timeoutMs,
        signal: params.signal,
      });
      return { res: built, phase: 'build' };
    };
    const classifyBuildFailure = (
      outcome: { res: CannExecResult; phase: 'configure' | 'build' },
    ): 'candidate' | 'tool' => {
      const { res, phase } = outcome;
      if (
        phase === 'configure' ||
        res.timedOut === true ||
        res.exitCode === 124 ||
        res.exitCode === 127 ||
        res.exitCode === 255
      ) {
        return 'tool';
      }
      const output = `${res.stderr}\n${res.stdout}`;
      // Missing SDK headers, CMake/linker dependency failures and similar environment
      // problems are tool faults; only a diagnostic at a candidate source line is the
      // candidate's own defect.
      const missingHeader = /fatal error:\s*['"]([^'"]+)['"]\s*(?:file not found|No such file)/i.exec(
        output,
      );
      if (
        /fatal error:.*No such file or directory/i.test(output) ||
        (missingHeader !== null && /^(?:kernel_operator|acl\/|aclnn|tikcpp|ascend)/i.test(missingHeader[1]!))
      ) {
        return 'tool';
      }
      const hasCandidateSourceError =
        /(?:^|\n)\s*[^\n:]*\/(?:op_kernel|op_host)\/[^\s:]+:\d+(?::\d+)?:?\s*(?:fatal\s+)?error\b/i.test(
          output,
        ) ||
        /(?:^|\n)\s*(?:\.\/)?(?:op_kernel|op_host)\/[^\s:]+:\d+(?::\d+)?:?\s*(?:fatal\s+)?error\b/i.test(
          output,
        );
      return hasCandidateSourceError ? 'candidate' : 'tool';
    };

    // Phase 1 builds only the shared library, so legacy v1 without multiops_abi_version
    // never fails linking a v2 bench_main.
    const normalBuild = await build(path.join(layout.absRoot, 'build'), false, 'multiops_op');
    if (normalBuild.res.exitCode !== 0) {
      return {
        ok: false,
        layout,
        source: classifyBuildFailure(normalBuild),
        reason: `runner-owned clean build failed (exit=${normalBuild.res.exitCode}): ${(normalBuild.res.stderr || normalBuild.res.stdout).slice(0, 800)}`,
      };
    }

    const soPath = path.join(params.workDir, layout.soRel);
    const probe = await this.probeLocalAbi(soPath, {
      timeoutMs: params.timeoutMs,
      signal: params.signal,
    });
    if (!probe.ok) {
      return { ok: false, layout, source: 'tool', reason: probe.reason };
    }

    try {
      await writeRunnerDriverArtifacts(layout, params.contract, params.manifest, probe.abiVersion, {
        warmupRuns: params.warmupRuns,
        repeatRuns: params.repeatRuns,
      });
    } catch (err) {
      return {
        ok: false,
        layout,
        source: 'tool',
        reason: `legacy ABI v1 contract is not supported (ABI ${probe.abiVersion}): ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    // Phase 3 builds the ABI-specific host harness.
    const harnessBuild = await build(path.join(layout.absRoot, 'build'), false);
    if (harnessBuild.res.exitCode !== 0) {
      return {
        ok: false,
        layout,
        source: classifyBuildFailure(harnessBuild),
        reason: `ABI ${probe.abiVersion} host harness build failed (exit=${harnessBuild.res.exitCode}): ${(harnessBuild.res.stderr || harnessBuild.res.stdout).slice(0, 800)}`,
      };
    }

    const sanBuild = await build(path.join(layout.absRoot, 'build_san'), true);
    if (sanBuild.res.exitCode !== 0) {
      return {
        ok: false,
        layout,
        source: 'tool',
        reason: `runner-owned sanitizer build failed (exit=${sanBuild.res.exitCode}): ${(sanBuild.res.stderr || sanBuild.res.stdout).slice(0, 800)}`,
      };
    }

    for (const required of [layout.soRel, layout.sanSoRel]) {
      if (!(await fileExists(path.join(params.workDir, required)))) {
        return { ok: false, layout, source: 'tool', reason: `runner-owned artifact missing after build: ${required}` };
      }
    }
    const normalSoSha = await sha256OfFile(soPath);
    const sanSoSha = await sha256OfFile(path.join(params.workDir, layout.sanSoRel));
    if (normalSoSha === undefined || sanSoSha === undefined) {
      return {
        ok: false,
        layout,
        source: 'tool',
        reason: 'runner-built artifacts could not be registered with a SHA-256 fingerprint',
      };
    }
    const finalHarnessSha256 = (await computeDriverHarnessSha256(layout)) ?? '';
    const finalBuildKey = computeRunnerDriverBuildKey({
      sourceSha256,
      manifestSha256,
      generatorVersion: RUNNER_DRIVER_GENERATOR_VERSION,
      toolchainSignature,
    });
    await writeBuildMeta(params.workDir, {
      buildKey: finalBuildKey,
      sourceSha256: sourceSha256 ?? '',
      manifestSha256: manifestSha256 ?? '',
      harnessSha256: finalHarnessSha256,
      abiVersion: probe.abiVersion,
      soSha256: normalSoSha,
      sanitizerSoSha256: sanSoSha,
      builtAt: new Date().toISOString(),
    });
    return { ok: true, layout, abiVersion: probe.abiVersion };
  }

  private async loadFrozenManifest(
    frozenDir: string,
    workDir: string,
    contract: FrozenSpecContract,
    explicitOnly = false,
  ): Promise<{ ok: true; manifest: CaseManifest } | { ok: false; reason: string }> {
    const manifest = await readFrozenCaseManifest(contract, frozenDir, workDir, explicitOnly);
    return manifest !== undefined
      ? { ok: true, manifest }
      : {
          ok: false,
          reason:
            'frozen verification manifest is missing or does not satisfy the ABI admission rules (ND layout, rank<=8, positive dimensions, supported dtype, no overflow)',
        };
  }

  async verifyAccuracyAndMemory(req: VerifyRequest): Promise<VerifyResult> {
    throwIfAborted(req.signal);
    const startedMs = this.now();
    const isSmoke = req.smokeOnly === true || req.maxRung === 'rung1_smoke';
    const skipSanitizer = isSmoke || req.skipSanitizer === true || req.runSanitizer === false;
    const achievedRung: FidelityRung = isSmoke ? 'rung1_smoke' : 'rung2_full_verify';
    const localFrozen = req.frozenDirPath ?? path.join(req.workDir, 'frozen');

    const loaded = await this.loadFrozenManifest(
      localFrozen,
      req.workDir,
      req.contract,
      req.frozenDirPath !== undefined,
    );
    if (!loaded.ok) {
      return {
        ok: false,
        accuracy: emptyAccuracyResult(loaded.reason),
        sanitizer: {
          passed: false,
          zeroError: false,
          issueCount: 1,
          issues: [{ kind: 'other', message: loaded.reason }],
          rawSummary: loaded.reason,
          completed: false,
          executedCaseIds: [],
        },
        achievedRung,
        durationMs: Math.max(1, this.now() - startedMs),
        rawLog: `[manifest-admission] ${loaded.reason}`,
        verificationEvidence: {
          schemaVersion: '1.0',
          accuracy: {
            status: 'unavailable',
            expectedCaseIds: [],
            executedCaseIds: [],
            exitCode: 1,
            toolFailure: true,
            failureReason: loaded.reason,
          },
        },
        toolFailure: { reason: loaded.reason },
        failureSource: 'tool',
      };
    }
    const manifest = loaded.manifest;
    const expectedCaseIds = manifest.cases.map((c) => c.caseId);

    const built = await this.buildRunnerDriverLocal({
      workDir: req.workDir,
      sourceDir: req.workDir,
      contract: req.contract,
      manifest,
      manifestSha256: await sha256OfFile(path.join(req.frozenDirPath ?? path.join(req.workDir, 'frozen'), 'manifest.sha256')),
      timeoutMs: req.timeoutMs,
      signal: req.signal,
      warmupRuns: 2,
      repeatRuns: 5,
    });
    if (!built.ok) {
      return {
        ok: false,
        accuracy: emptyAccuracyResult(built.reason),
        sanitizer: {
          passed: false,
          zeroError: false,
          issueCount: 1,
          issues: [{ kind: 'other', message: built.reason }],
          rawSummary: built.reason,
          completed: false,
          executedCaseIds: [],
        },
        achievedRung,
        durationMs: Math.max(1, this.now() - startedMs),
        rawLog: `[runner-owned-build] ${built.reason}`,
        toolFailure: { reason: built.reason },
        failureSource: 'tool',
      };
    }
    const { layout, abiVersion } = built;
    const deviceId = req.deviceEnv?.ASCEND_RT_VISIBLE_DEVICES ?? '0';
    const env = this.buildBaseEnv(req.deviceEnv);
    const soAbs = path.join(req.workDir, layout.soRel);
    const expectedSoSha256 = await sha256OfFile(soAbs);
    const expectedManifestSha256 = await sha256OfFile(
      path.join(localFrozen, 'manifest.sha256'),
    );
    const requiredIdentity = req.expectedArtifactIdentity;
    if (requiredIdentity !== undefined) {
      const actualSourceSha = await computeSourceSetSha256(req.workDir);
      const actualSanSha = await sha256OfFile(path.join(req.workDir, layout.sanSoRel));
      const mismatch =
        (requiredIdentity.artifactSha256 !== undefined &&
          requiredIdentity.artifactSha256 !== expectedSoSha256) ||
        (requiredIdentity.sourceSha256 !== undefined &&
          requiredIdentity.sourceSha256 !== actualSourceSha) ||
        (requiredIdentity.manifestSha256 !== undefined &&
          requiredIdentity.manifestSha256 !== expectedManifestSha256) ||
        (requiredIdentity.abiVersion !== undefined &&
          requiredIdentity.abiVersion !== abiVersion) ||
        (requiredIdentity.sanitizerArtifactSha256 !== undefined &&
          requiredIdentity.sanitizerArtifactSha256 !== actualSanSha);
      if (mismatch) {
        const reason = 'R2 artifact identity does not match the registered R1 candidate';
        return {
          ok: false,
          accuracy: emptyAccuracyResult(reason),
          sanitizer: {
            passed: false,
            zeroError: false,
            issueCount: 1,
            issues: [{ kind: 'other', message: reason }],
            rawSummary: reason,
            completed: false,
            executedCaseIds: [],
          },
          achievedRung,
          durationMs: Math.max(1, this.now() - startedMs),
          rawLog: `[artifact-identity] ${reason}`,
          toolFailure: { reason },
          failureSource: 'tool',
        };
      }
    }

    const pyArgs = [
      path.join(req.workDir, layout.verifierRel),
      '--work-dir',
      req.workDir,
      '--frozen-dir',
      localFrozen,
      '--worker-script',
      path.join(req.workDir, layout.workerRel),
      '--so',
      soAbs,
      '--abi-version',
      String(abiVersion),
      '--require-npu',
      '--isolation-command',
      JSON.stringify(this.workerIsolationCommand),
      ...(expectedSoSha256 !== undefined ? ['--expect-so-sha256', expectedSoSha256] : []),
      ...(expectedManifestSha256 !== undefined
        ? ['--expect-frozen-sha256', expectedManifestSha256]
        : []),
    ];
    if (isSmoke) {
      pyArgs.push('--smoke-only', '--max-cases', '2');
    }
    // Trusted verifier parent stays outside the candidate domain.
    const pyRes = await this.runCommandSafe({
      command: this.pythonBin,
      args: pyArgs,
      cwd: req.workDir,
      env,
      timeoutMs: req.timeoutMs,
      signal: req.signal,
    });
    throwIfAborted(req.signal);

    let accuracy: AccuracyResult;
    let accuracyToolFailure = false;
    let accuracyFailureReason: string | undefined;
    let executedCaseIds = extractExecutedCaseIds(pyRes.stdout);
    if (pyRes.exitCode !== 0) {
      accuracyToolFailure = true;
      accuracyFailureReason = `Double-golden driver exited with code ${pyRes.exitCode}`;
      accuracy = { ...emptyAccuracyResult(accuracyFailureReason), executedCaseIds };
    } else {
      try {
        accuracy = parseDoubleGoldenJsonOutput(pyRes.stdout);
      } catch (err) {
        accuracyToolFailure = true;
        accuracyFailureReason = `Double-golden driver emitted no valid JSON: ${
          err instanceof Error ? err.message : String(err)
        }`;
        accuracy = { ...emptyAccuracyResult(accuracyFailureReason), executedCaseIds };
      }
    }
    if (executedCaseIds.length === 0) {
      executedCaseIds = accuracy.executedCaseIds ?? accuracy.cases.map((c) => c.caseId);
    }
    if (accuracy.toolFailure === true) {
      accuracyToolFailure = true;
      accuracyFailureReason = accuracy.error ?? accuracyFailureReason;
    }
    const identityMissing =
      accuracy.soSha256 === undefined ||
      accuracy.manifestSha256 === undefined ||
      accuracy.abiVersion === undefined ||
      accuracy.device === undefined;
    if (!accuracyToolFailure && identityMissing) {
      accuracyToolFailure = true;
      accuracyFailureReason =
        'verifier did not report its actual loaded artifact SHA-256, ABI version and device';
      accuracy = { ...accuracy, passed: false, toolFailure: true, error: accuracyFailureReason };
    }
    const artifactMismatch =
      (expectedSoSha256 !== undefined &&
        accuracy.soSha256 !== undefined &&
        accuracy.soSha256 !== expectedSoSha256) ||
      (expectedManifestSha256 !== undefined &&
        accuracy.manifestSha256 !== undefined &&
        accuracy.manifestSha256 !== expectedManifestSha256);
    const childAbiMismatch =
      accuracy.abiVersion !== undefined && accuracy.abiVersion !== abiVersion;
    const cpuFallback = accuracy.device === 'cpu';
    if (!accuracyToolFailure && (artifactMismatch || childAbiMismatch || cpuFallback)) {
      accuracyToolFailure = true;
      accuracyFailureReason = artifactMismatch
        ? 'verifier reported a different artifact/frozen manifest SHA-256 than the runner bound'
        : childAbiMismatch
          ? 'verifier reported a different ABI version than the runner probed'
          : 'verifier fell back to CPU; real-device verification requires NPU';
      accuracy = { ...accuracy, passed: false, toolFailure: true, error: accuracyFailureReason };
    }
    const rowIds = accuracy.cases.map((c) => c.caseId);
    const rowDiff = diffExecutedCaseIds(executedCaseIds, rowIds);
    if (!accuracyToolFailure && (!rowDiff.ok || rowIds.length === 0)) {
      accuracyToolFailure = true;
      accuracyFailureReason = `accuracy result rows do not match executed case IDs (rows=${rowIds.length}, executed=${executedCaseIds.length})`;
      accuracy = { ...accuracy, passed: false, toolFailure: true, error: accuracyFailureReason };
    }
    const caseDiff =
      !isSmoke && expectedCaseIds.length > 0
        ? diffExecutedCaseIds(expectedCaseIds, executedCaseIds)
        : { ok: true, missing: [], unexpected: [], duplicates: [] };
    if (!caseDiff.ok && !accuracyToolFailure) {
      accuracyToolFailure = true;
      accuracyFailureReason = [
        caseDiff.missing.length > 0 ? `missing cases [${caseDiff.missing.join(',')}]` : '',
        caseDiff.unexpected.length > 0 ? `unexpected cases [${caseDiff.unexpected.join(',')}]` : '',
        caseDiff.duplicates.length > 0 ? `duplicate cases [${caseDiff.duplicates.join(',')}]` : '',
        executedCaseIds.length === 0 ? 'no cases executed' : '',
      ]
        .filter((part) => part.length > 0)
        .join('; ');
      accuracy = {
        ...accuracy,
        passed: false,
        toolFailure: true,
        error: accuracyFailureReason,
        executedCaseIds,
      };
    }

    let sanitizer: SanitizerResult;
    let sanLog = '';
    let sanExitCode = 0;
    let sanitizerFailureReason: string | undefined;
    let sanitizerToolFailure = false;
    if (skipSanitizer) {
      sanitizer = {
        passed: true,
        zeroError: true,
        issueCount: 0,
        issues: [],
        rawSummary: isSmoke
          ? 'msSanitizer skipped in rung1_smoke mode'
          : 'msSanitizer skipped by request',
        completed: false,
        executedCaseIds: [],
      };
    } else {
      const expectedSanPath = path.join(req.workDir, layout.sanSoRel);
      const expectedSanSha = await sha256OfFile(expectedSanPath);
      const requiredSanSha = req.expectedArtifactIdentity?.sanitizerArtifactSha256;
      if (
        expectedSanSha === undefined ||
        (requiredSanSha !== undefined && requiredSanSha !== expectedSanSha)
      ) {
        sanitizerToolFailure = true;
        sanitizerFailureReason = `sanitizer artifact SHA-256 ${expectedSanSha ?? 'missing'} does not match the registered ${requiredSanSha ?? 'missing'} value before execution`;
        sanitizer = {
          passed: false,
          zeroError: false,
          issueCount: 1,
          issues: [{ kind: 'other', message: sanitizerFailureReason }],
          rawSummary: sanitizerFailureReason,
          completed: false,
          executedCaseIds: [],
        };
        sanLog = `[msSanitizer preflight] ${sanitizerFailureReason}`;
      } else {
      const sanRes = await this.runCommandSafe({
        command: this.msSanitizerBin,
        isolate: true,
        args: [
          '--tool=memcheck',
          '--',
          path.join(req.workDir, layout.sanBenchRel),
          '--warmup',
          '0',
          '--repeat',
          '1',
          '--case-ids',
          expectedCaseIds.join(','),
          '--artifact-path',
          expectedSanPath,
        ],
        cwd: req.workDir,
        env,
        timeoutMs: req.timeoutMs,
        signal: req.signal,
      });
      throwIfAborted(req.signal);
      sanExitCode = sanRes.exitCode;
      const sanCombined = `${sanRes.stdout}\n${sanRes.stderr}`;
      sanLog = `[msSanitizer exit=${sanRes.exitCode}]\n${sanCombined}`;
      const parsedSan = parseMsSanitizerReport(sanCombined);
      const parsedCases = extractExecutedCaseIds(sanCombined);
      sanitizer = {
        ...parsedSan,
        ...(parsedCases.length > 0 ? { executedCaseIds: parsedCases } : {}),
      };
      const completed = parsedSan.completed === true;
      const completedSummary = parsedSan.completedSummary;
      const sanCovers = expectedCaseIds.every((id) => parsedCases.includes(id));
      if (sanitizerFailureReason === undefined) {
        const artifactLine = /multiops_bench ok .*?abi=(\d+)\s+artifact=(\S+)/.exec(sanCombined);
        if (artifactLine === null) {
          sanitizerToolFailure = true;
          sanitizerFailureReason = 'sanitizer binary did not report its loaded artifact path and ABI';
        } else if (
          Number(artifactLine[1]) !== abiVersion ||
          artifactLine[2] !== expectedSanPath
        ) {
          sanitizerToolFailure = true;
          sanitizerFailureReason = `sanitizer binary reported ABI=${artifactLine[1]} artifact=${artifactLine[2]}, expected ABI ${abiVersion} ${expectedSanPath}`;
        }
      }
      if (!completed) {
        sanitizerToolFailure = true;
        sanitizerFailureReason = 'msSanitizer produced no recognized completion summary';
      } else if (sanExitCode !== 0 && parsedSan.issues.length === 0) {
        sanitizerToolFailure = true;
        sanitizerFailureReason = `msSanitizer exited with code ${sanExitCode} without a diagnostic`;
      } else if (!sanCovers) {
        sanitizerToolFailure = true;
        sanitizerFailureReason = `msSanitizer did not execute the full frozen case set (executed=${parsedCases.join(',') || 'none'})`;
      }
      if (sanitizerFailureReason !== undefined) {
        sanitizer = {
          ...sanitizer,
          passed: false,
          zeroError: false,
          issues:
            sanitizer.issues.length > 0
              ? sanitizer.issues
              : [{ kind: 'other', message: `${sanitizerFailureReason}: ${sanRes.stderr || sanRes.stdout}`.trim() }],
          rawSummary: sanitizerFailureReason,
          ...(completedSummary !== undefined ? { completedSummary } : {}),
        };
      }
      }
    }

    const sanitizerOk = req.contract.accuracyPolicy.requireSanitizerZeroError
      ? sanitizer.zeroError && sanitizer.passed
      : sanitizer.passed;
    const ok = accuracy.passed && sanitizerOk && !accuracyToolFailure;
    const artifactSha256 = await sha256OfFile(soAbs);
    const sourceSha256 = await computeSourceSetSha256(req.workDir);
    const sanArtifactSha256 = await sha256OfFile(path.join(req.workDir, layout.sanSoRel));
    const anyToolFailure = accuracyToolFailure || sanitizerToolFailure;

    const verificationEvidence: VerificationEvidence = {
      schemaVersion: '1.0',
      accuracy: {
        status: accuracyToolFailure ? 'unavailable' : accuracy.passed ? 'passed' : 'failed',
        expectedCaseIds,
        executedCaseIds,
        passed: accuracy.passed,
        failedCaseIds: accuracy.failedCaseIds,
        exitCode: pyRes.exitCode,
        device: deviceId,
        abiVersion,
        ...(artifactSha256 !== undefined ? { artifactSha256 } : {}),

        ...(sourceSha256 !== undefined ? { sourceSha256 } : {}),
        manifestSha256: req.contract.frozenFiles.manifestSha256,
        toolFailure: accuracyToolFailure,
        ...(accuracyFailureReason !== undefined ? { failureReason: accuracyFailureReason } : {}),
      },
      sanitizer: {
        status: skipSanitizer
          ? 'skipped'
          : sanitizerToolFailure
            ? 'unavailable'
            : sanitizer.zeroError
              ? 'passed'
              : 'failed',
        expectedCaseIds,
        executedCaseIds: sanitizer.executedCaseIds ?? [],
        exitCode: sanExitCode,
        device: deviceId,
        abiVersion,
        ...(sanArtifactSha256 !== undefined ? { artifactSha256: sanArtifactSha256 } : {}),
        manifestSha256: req.contract.frozenFiles.manifestSha256,
        toolFailure: sanitizerToolFailure,
        ...(sanitizerFailureReason !== undefined ? { failureReason: sanitizerFailureReason } : {}),
        ...(sanitizer.completedSummary !== undefined
          ? { completedSummary: sanitizer.completedSummary }
          : {}),
      },
    };

    const rawLog = [
      `[double-golden abi=${abiVersion} exit=${pyRes.exitCode}]`,
      pyRes.stdout,
      pyRes.stderr,
      sanLog,
    ]
      .filter((s) => s.length > 0)
      .join('\n');

    return {
      ok,
      accuracy,
      sanitizer,
      achievedRung,
      durationMs: Math.max(1, this.now() - startedMs),
      rawLog,
      verificationEvidence,
      failureSource: anyToolFailure ? 'tool' : ok ? undefined : 'candidate',
      ...(anyToolFailure
        ? { toolFailure: { reason: accuracyFailureReason ?? sanitizerFailureReason ?? 'verification tool failure' } }
        : {}),
    };
  }

  async benchmarkAndProfile(req: ProfileRequest): Promise<ProfileResult> {
    throwIfAborted(req.signal);
    const startedMs = this.now();
    const warmupRuns = req.warmupRuns ?? 2;
    const repeatRuns = req.repeatRuns ?? 5;
    const localFrozen = req.frozenDirPath ?? path.join(req.workDir, 'frozen');
    const deviceId = req.deviceEnv?.ASCEND_RT_VISIBLE_DEVICES ?? '0';

    const fallbackProfile = (reason: string, exitCode: number): ProfileResult => ({
      ok: false,
      profiling: parseMsprofSummary('', 1),
      roofline: computeRooflineMetrics({
        ops: req.contract.theoreticalCost.ops,
        minBytes: req.contract.theoreticalCost.minBytes,
        tBaseUs: 1,
        tFirstUs: 1,
        tBestUs: 1,
        pPeakOpsPerSec: req.pPeakOpsPerSec ?? this.defaultPPeakOpsPerSec,
        bPeakBytesPerSec: req.bPeakBytesPerSec ?? this.defaultBPeakBytesPerSec,
      }),
      samplesUs: [1],
      achievedRung: 'rung3_profile',
      warmupRuns,
      repeatRuns,
      durationMs: Math.max(1, this.now() - startedMs),
      rawLog: `[runner-owned-profile] ${reason}`,
      failureSource: 'tool',
      verificationEvidence: {
        schemaVersion: '1.0',
        profiling: {
          status: 'unavailable',
          expectedCaseIds: [],
          executedCaseIds: [],
          exitCode,
          device: deviceId,
          toolFailure: true,
          failureReason: reason,
          validMeasurements: false,
          measuredCaseIds: [],
        },
      },
      toolFailure: { reason },
    });

    const loaded = await this.loadFrozenManifest(
      localFrozen,
      req.workDir,
      req.contract,
      req.frozenDirPath !== undefined,
    );
    if (!loaded.ok) {
      return fallbackProfile(loaded.reason, 1);
    }
    const manifest = loaded.manifest;
    const expectedCaseIds = manifest.cases.map((c) => c.caseId);

    const built = await this.buildRunnerDriverLocal({
      workDir: req.workDir,
      sourceDir: req.workDir,
      contract: req.contract,
      manifest,
      manifestSha256: await sha256OfFile(path.join(req.frozenDirPath ?? path.join(req.workDir, 'frozen'), 'manifest.sha256')),
      timeoutMs: req.timeoutMs,
      signal: req.signal,
      warmupRuns,
      repeatRuns,
    });
    if (!built.ok) {
      return fallbackProfile(built.reason, 1);
    }
    const { layout, abiVersion } = built;
    const env = this.buildBaseEnv(req.deviceEnv);
    const runnerDir = path.join(req.workDir, layout.relRoot);
    const profOutDir = path.join(runnerDir, 'msprof_out');
    await fs.rm(profOutDir, { recursive: true, force: true });
    await fs.mkdir(profOutDir, { recursive: true });
    const soAbs = path.join(req.workDir, layout.soRel);
    const expectedSoSha256 = await sha256OfFile(soAbs);
    const expectedManifestSha256 = await sha256OfFile(
      path.join(localFrozen, 'manifest.sha256'),
    );

    const benchRes = await this.runCommandSafe({
      command: this.pythonBin,
      isolate: true,
      args: [
        path.join(req.workDir, layout.streamBenchRel),
        '--work-dir',
        req.workDir,
        '--frozen-dir',
        localFrozen,
        '--so',
        soAbs,
        '--abi-version',
        String(abiVersion),
        '--warmup',
        String(warmupRuns),
        '--repeat',
        String(repeatRuns),
        '--require-npu',
        ...(expectedSoSha256 !== undefined ? ['--expect-so-sha256', expectedSoSha256] : []),
        ...(expectedManifestSha256 !== undefined
          ? ['--expect-frozen-sha256', expectedManifestSha256]
          : []),
      ],
      cwd: req.workDir,
      env,
      timeoutMs: req.timeoutMs,
      signal: req.signal,
    });
    throwIfAborted(req.signal);

    const artifactSha256 = await sha256OfFile(soAbs);
    const sourceSha256 = await computeSourceSetSha256(req.workDir);
    let benchParsed: z.infer<typeof BenchmarkOutputSchema> | undefined;
    let benchFailureReason: string | undefined;
    let executedCaseIds = extractExecutedCaseIds(benchRes.stdout);
    if (benchRes.exitCode !== 0) {
      benchFailureReason = `Stream-sync benchmark exited with code ${benchRes.exitCode}`;
    } else {
      try {
        benchParsed = BenchmarkOutputSchema.parse(extractMarkedJsonPayload(benchRes.stdout));
        executedCaseIds =
          benchParsed.executedCaseIds ?? Object.keys(benchParsed.perCaseLatenciesUs ?? {});
        const benchIdentityMissing =
          benchParsed.soSha256 === undefined ||
          benchParsed.manifestSha256 === undefined ||
          benchParsed.abiVersion === undefined ||
          benchParsed.device === undefined;
        const benchArtifactMismatch =
          (expectedSoSha256 !== undefined &&
            benchParsed.soSha256 !== undefined &&
            benchParsed.soSha256 !== expectedSoSha256) ||
          (expectedManifestSha256 !== undefined &&
            benchParsed.manifestSha256 !== undefined &&
            benchParsed.manifestSha256 !== expectedManifestSha256);
        if (benchIdentityMissing) {
          benchFailureReason =
            'benchmark did not report its actual loaded artifact SHA-256, ABI version and device';
        } else if (benchArtifactMismatch) {
          benchFailureReason =
            'benchmark reported a different artifact/frozen manifest SHA-256 than the runner bound';
        } else if (benchParsed.abiVersion !== undefined && benchParsed.abiVersion !== abiVersion) {
          benchFailureReason = 'benchmark reported a different ABI version than the runner probed';
        } else if (benchParsed.device === 'cpu') {
          benchFailureReason = 'benchmark fell back to CPU; real-device profiling requires NPU';
        } else if (benchParsed.timing?.protocolVersion !== '2') {
          benchFailureReason = 'benchmark timing protocol is not version 2';
        } else if (benchParsed.timing?.method !== 'npu_event') {
          benchFailureReason = 'benchmark timing method is not an NPU device event';
        } else if (benchParsed.timing?.primaryCaseId !== manifest.primaryCaseId) {
          benchFailureReason = `benchmark primary case ${benchParsed.timing?.primaryCaseId ?? 'missing'} does not match manifest primary ${manifest.primaryCaseId}`;
        } else if (
          !Array.isArray(benchParsed.timing?.samplesUs) ||
          benchParsed.timing.samplesUs.length === 0 ||
          benchParsed.timing.samplesUs.some(
            (sample) => !Number.isFinite(sample) || sample <= 0,
          )
        ) {
          benchFailureReason = 'benchmark has no valid device-event samples for the manifest primary case';
        }
      } catch (err) {
        benchFailureReason = `Stream-sync benchmark emitted no valid JSON: ${
          err instanceof Error ? err.message : String(err)
        }`;
      }
    }

    const fallbackMedianUs =
      benchParsed?.medianLatencyUs ??
      (req.baselineLatencyUs !== undefined && req.baselineLatencyUs > 0 ? req.baselineLatencyUs : 1);

    let profiling = parseMsprofSummary('', fallbackMedianUs);
    let rawProfSummary = '';
    let profExitCode = 0;
    let msprofFailureReason: string | undefined;
    const profExecutedCaseIds: string[] = [];
    const msprofMedianByCase: Record<string, number> = {};
    if (benchFailureReason === undefined) {
      // One msprof run per case, so each measured ID is backed by its own op_summary CSV.
      for (let index = 0; index < expectedCaseIds.length; index += 1) {
        const caseId = expectedCaseIds[index]!;
        const caseOutDir = `${profOutDir}_${index}`;
        await fs.rm(caseOutDir, { recursive: true, force: true });
        await fs.mkdir(caseOutDir, { recursive: true });
        const profRes = await this.runCommandSafe({
          command: this.msprofBin,
          isolate: true,
          args: [
            `--output=${caseOutDir}`,
            `--application=${path.join(req.workDir, layout.benchRel)} --warmup ${warmupRuns} --repeat ${repeatRuns} --case-ids ${caseId} --artifact-path ${path.join(req.workDir, layout.soRel)}`,
          ],
          cwd: req.workDir,
          env,
          timeoutMs: req.timeoutMs,
          signal: req.signal,
        });
        throwIfAborted(req.signal);
        profExitCode = profRes.exitCode;
        const summaryFiles = await collectMatchingFiles(caseOutDir, (_rel, name) =>
          /op_summary.*\.(csv|json)$/i.test(name),
        );
        const caseSummary = summaryFiles[0]
          ? await fs.readFile(summaryFiles[0], 'utf8')
          : profRes.stdout;
        if (profRes.exitCode !== 0) {
          msprofFailureReason = `msprof exited with code ${profRes.exitCode} for case ${caseId}`;
          break;
        }
        const profileArtifact = /multiops_bench ok .*?abi=(\d+)\s+artifact=(\S+)/.exec(
          profRes.stdout,
        );
        const expectedNormalPath = path.join(req.workDir, layout.soRel);
        if (profileArtifact === null) {
          msprofFailureReason = `profile binary did not report its loaded artifact for case ${caseId}`;
          break;
        }
        if (
          Number(profileArtifact[1]) !== abiVersion ||
          profileArtifact[2] !== expectedNormalPath
        ) {
          msprofFailureReason = `profile binary reported ABI=${profileArtifact[1]} artifact=${profileArtifact[2]} for case ${caseId}`;
          break;
        }
        const completion = /multiops_bench ok \((\d+) cases?: ([^)]*)\)/.exec(profRes.stdout);
        const completedIds =
          completion === null
            ? []
            : completion[2]!.split(',').map((id) => id.trim()).filter((id) => id.length > 0);
        if (
          completion === null ||
          Number(completion[1]) !== 1 ||
          completedIds.length !== 1 ||
          completedIds[0] !== caseId
        ) {
          msprofFailureReason = `profile run for case ${caseId} actually completed [${
            completedIds.join(',') || 'none'
          }]`;
          break;
        }
        if (!hasValidMsprofMeasurement(caseSummary)) {
          msprofFailureReason = `msprof produced no valid op_summary measurement for case ${caseId}`;
          break;
        }
        profExecutedCaseIds.push(caseId);
        const caseProfiling = parseMsprofSummary(caseSummary, fallbackMedianUs);
        msprofMedianByCase[caseId] = caseProfiling.medianLatencyUs;
        rawProfSummary =
          rawProfSummary.length > 0 ? `${rawProfSummary}\n${caseSummary}` : caseSummary;
        // perf_target is evaluated against the manifest's explicit primary case.
        if (caseId === manifest.primaryCaseId) {
          profiling = caseProfiling;
        }
      }
    }

    const measuredCaseIds = profExecutedCaseIds;
    if (msprofFailureReason === undefined) {
      const coverageOk = expectedCaseIds.every((id) => measuredCaseIds.includes(id));
      if (!coverageOk) {
        msprofFailureReason = `profiling did not measure every frozen case (measured=${measuredCaseIds.join(',') || 'none'})`;
      }
    }

    const pPeak = req.pPeakOpsPerSec ?? this.defaultPPeakOpsPerSec;
    const bPeak = req.bPeakBytesPerSec ?? this.defaultBPeakBytesPerSec;
    // Device-event primary measurement is the single timing authority; msprof CSV only
    // contributes bottleneck/diagnostics fields.
    const devicePrimaryUs = benchParsed?.medianLatencyUs;
    const deviceTimingValid =
      devicePrimaryUs !== undefined &&
      Number.isFinite(devicePrimaryUs) &&
      devicePrimaryUs > 0 &&
      benchParsed?.validMeasurements !== false &&
      benchParsed?.timing?.protocolVersion === '2' &&
      benchParsed?.timing?.method === 'npu_event' &&
      benchParsed?.timing?.primaryCaseId === manifest.primaryCaseId &&
      Array.isArray(benchParsed?.timing?.samplesUs) &&
      benchParsed.timing.samplesUs.length > 0;
    if (!deviceTimingValid && benchFailureReason === undefined) {
      benchFailureReason = 'no valid device-event primary measurement';
    }
    if (deviceTimingValid) {
      profiling = { ...profiling, medianLatencyUs: devicePrimaryUs };
    }
    const tBestUs = deviceTimingValid ? devicePrimaryUs : profiling.medianLatencyUs;
    const tBaseUs = req.baselineLatencyUs ?? tBestUs;
    const tFirstUs = req.firstCandidateLatencyUs ?? tBestUs;
    const roofline = computeRooflineMetrics({
      ops: req.contract.theoreticalCost.ops,
      minBytes: req.contract.theoreticalCost.minBytes,
      tBaseUs,
      tFirstUs,
      tBestUs,
      pPeakOpsPerSec: pPeak,
      bPeakBytesPerSec: bPeak,
    });

    const ok =
      benchFailureReason === undefined &&
      msprofFailureReason === undefined &&
      benchParsed !== undefined;
    const failureReason = benchFailureReason ?? msprofFailureReason;

    const rawLog = [
      `[stream-sync-bench abi=${abiVersion} exit=${benchRes.exitCode}]`,
      benchRes.stdout,
      benchRes.stderr,
      `[msprof exit=${profExitCode}]`,
      rawProfSummary,
    ]
      .filter((s) => s.length > 0)
      .join('\n');

    return {
      ok,
      profiling,
      roofline,
      samplesUs: benchParsed?.samplesUs ?? [tBestUs],
      ...(Object.keys(msprofMedianByCase).length > 0 || benchParsed?.perCaseLatenciesUs
        ? {
            perCaseLatenciesUs: {
              ...msprofMedianByCase,
              ...(benchParsed?.perCaseLatenciesUs ?? {}),
            },
          }
        : {}),
      ...(benchParsed?.timing !== undefined ? { timing: benchParsed.timing } : {}),
      ...(msprofMedianByCase[manifest.primaryCaseId] !== undefined ||
      benchParsed?.primaryShapeLatencyUs !== undefined
        ? {
            primaryShapeLatencyUs:
              benchParsed?.primaryShapeLatencyUs ?? devicePrimaryUs,
          }
        : {}),
      ...(benchParsed?.geoMeanLatencyUs !== undefined
        ? { geoMeanLatencyUs: benchParsed.geoMeanLatencyUs }
        : {}),
      achievedRung: 'rung3_profile',
      warmupRuns: benchParsed?.warmupRuns ?? warmupRuns,
      repeatRuns: benchParsed?.repeatRuns ?? repeatRuns,
      durationMs: Math.max(1, this.now() - startedMs),
      rawLog,
      failureSource: ok ? undefined : 'tool',
      verificationEvidence: {
        schemaVersion: '1.0',
        profiling: {
          status: ok ? 'passed' : 'unavailable',
          expectedCaseIds,
          executedCaseIds: measuredCaseIds,
          exitCode: profExitCode,
          device: deviceId,
          abiVersion,
          ...(artifactSha256 !== undefined ? { artifactSha256 } : {}),

          ...(sourceSha256 !== undefined ? { sourceSha256 } : {}),
          manifestSha256: req.contract.frozenFiles.manifestSha256,
          toolFailure: !ok,
          ...(failureReason !== undefined ? { failureReason } : {}),
          validMeasurements: ok,
          measuredCaseIds,
        },
      },
      ...(!ok ? { toolFailure: { reason: failureReason ?? 'profiling unavailable' } } : {}),
    };
  }

  async runCleanBuildVerification(req: CleanBuildVerifyRequest): Promise<CleanBuildVerifyResult> {
    throwIfAborted(req.signal);
    const startedMs = this.now();
    const failedGates: CleanBuildGate[] = [];
    const manifestVerified = await this.verifyManifest(req);

    await copyWorkspaceCleanly(req.sourceDir, req.cleanDir);
    if (req.frozenDirPath && (await fileExists(req.frozenDirPath))) {
      await copyWorkspaceCleanly(req.frozenDirPath, path.join(req.cleanDir, 'frozen'));
    }

    const loaded = await this.loadFrozenManifest(
      path.join(req.cleanDir, 'frozen'),
      req.cleanDir,
      req.contract,
      true,
    );
    if (!loaded.ok) {
      return {
        passed: false,
        failedGates: ['clean_build'],
        cleanDir: req.cleanDir,
        manifestVerified,
        build: {
          ok: false,
          exitCode: 1,
          durationMs: 0,
          diagnostics: [],
          rawLog: `manifest admission failed: ${loaded.reason}`,
        },
        durationMs: Math.max(1, this.now() - startedMs),
        rawReport: `CleanBuildVerification failed at [clean_build]: ${loaded.reason}`,
        toolFailure: { reason: loaded.reason },
        failureSource: 'tool',
      };
    }
    const manifest = loaded.manifest;

    const built = await this.buildRunnerDriverLocal({
      workDir: req.cleanDir,
      sourceDir: req.cleanDir,
      contract: req.contract,
      manifest,
      manifestSha256: await sha256OfFile(path.join(req.frozenDirPath ?? path.join(req.cleanDir, 'frozen'), 'manifest.sha256')),
      timeoutMs: req.timeoutMs,
      signal: req.signal,
      warmupRuns: req.warmupRuns ?? 2,
      repeatRuns: req.repeatRuns ?? 5,
    });
    if (!built.ok) {
      failedGates.push('clean_build');
      return {
        passed: false,
        failedGates,
        cleanDir: req.cleanDir,
        manifestVerified,
        build: {
          ok: false,
          exitCode: 1,
          durationMs: 0,
          diagnostics: [],
          rawLog: built.reason,
        },
        durationMs: Math.max(1, this.now() - startedMs),
        rawReport: `CleanBuildVerification failed at clean_build:\n${built.reason}`,
        failureSource: built.source,
      };
    }
    const build: BuildResult = {
      ok: true,
      exitCode: 0,
      durationMs: 0,
      artifactPath: path.join(req.cleanDir, built.layout.soRel),
      ccacheHitRate: 0,
      diagnostics: [],
      rawLog: `[runner-owned-build] abi=${built.abiVersion} so=${built.layout.soRel}`,
    };

    const verify = await this.verifyAccuracyAndMemory({
      workDir: req.cleanDir,
      contract: req.contract,
      frozenDirPath: path.join(req.cleanDir, 'frozen'),
      timeoutMs: req.timeoutMs,
      deviceEnv: req.deviceEnv,
      signal: req.signal,
    });
    if (!verify.accuracy.passed) {
      failedGates.push('double_golden');
    }
    if (!verify.sanitizer.zeroError || !verify.sanitizer.passed) {
      failedGates.push('ms_sanitizer');
    }

    if (failedGates.length > 0) {
      return {
        passed: false,
        failedGates,
        cleanDir: req.cleanDir,
        manifestVerified,
        build,
        verify,
        durationMs: Math.max(1, this.now() - startedMs),
        rawReport: [
          `CleanBuildVerification failed at [${failedGates.join(',')}]; skipping benchmarkAndProfile`,
          build.rawLog,
          verify.rawLog,
        ].join('\n'),
        verificationEvidence: verify.verificationEvidence,
        failureSource: verify.failureSource ?? (verify.toolFailure !== undefined ? 'tool' : 'candidate'),
        ...(verify.toolFailure !== undefined ? { toolFailure: verify.toolFailure } : {}),
      };
    }

    const profile = await this.benchmarkAndProfile({
      workDir: req.cleanDir,
      contract: req.contract,
      frozenDirPath: path.join(req.cleanDir, 'frozen'),
      baselineLatencyUs: req.baselineLatencyUs,
      firstCandidateLatencyUs: req.firstCandidateLatencyUs,
      pPeakOpsPerSec: req.pPeakOpsPerSec,
      bPeakBytesPerSec: req.bPeakBytesPerSec,
      warmupRuns: req.warmupRuns,
      repeatRuns: req.repeatRuns,
      timeoutMs: req.timeoutMs,
      deviceEnv: req.deviceEnv,
      signal: req.signal,
    });

    let perfTargetMet = true;
    const validProfile = profile.ok && profile.toolFailure === undefined;
    if (req.contract.deliveryMode.kind === 'explicit_target') {
      if (validProfile) {
        const { targetSpeedup, targetLatencyUs } = req.contract.deliveryMode;
        const speedupOk =
          targetSpeedup === undefined || profile.roofline.speedup >= targetSpeedup;
        const latencyOk =
          targetLatencyUs === undefined || profile.profiling.medianLatencyUs <= targetLatencyUs;
        perfTargetMet = speedupOk && latencyOk;
        if (!perfTargetMet) {
          failedGates.push('perf_target');
        }
      } else {
        perfTargetMet = false;
      }
    }
    if (!validProfile) {
      failedGates.push('profiling');
    }

    const passed = manifestVerified && failedGates.length === 0;
    const rawReport = [
      `CleanBuildVerification passed=${passed} manifestVerified=${manifestVerified} failedGates=[${failedGates.join(',')}]`,
      build.rawLog,
      verify.rawLog,
      profile.rawLog,
    ].join('\n');

    return {
      passed,
      failedGates,
      cleanDir: req.cleanDir,
      manifestVerified,
      build,
      verify,
      profile,
      perfTargetMet,
      durationMs: Math.max(1, this.now() - startedMs),
      rawReport,
      ...(verify.toolFailure !== undefined || profile.toolFailure !== undefined
        ? { failureSource: 'tool' as const }
        : {}),
      verificationEvidence: {
        schemaVersion: '1.0',
        ...(verify.verificationEvidence?.accuracy !== undefined
          ? { accuracy: verify.verificationEvidence.accuracy }
          : {}),
        ...(verify.verificationEvidence?.sanitizer !== undefined
          ? { sanitizer: verify.verificationEvidence.sanitizer }
          : {}),
        ...(profile.verificationEvidence?.profiling !== undefined
          ? { profiling: profile.verificationEvidence.profiling }
          : {}),
      },
      ...(verify.toolFailure !== undefined
        ? { toolFailure: verify.toolFailure }
        : profile.toolFailure !== undefined
          ? { toolFailure: profile.toolFailure }
          : {}),
    };
  }

  private async verifyManifest(req: CleanBuildVerifyRequest): Promise<boolean> {
    if (!req.expectedManifestSha256) {
      return true;
    }

    if (req.frozenDirPath) {
      const manifestPath = path.join(req.frozenDirPath, 'manifest.sha256');
      if (await fileExists(manifestPath)) {
        const content = await fs.readFile(manifestPath, 'utf8');
        const digest = createHash('sha256').update(content).digest('hex');
        return (
          digest === req.expectedManifestSha256 ||
          content.trim() === req.expectedManifestSha256
        );
      }
      return false;
    }

    return req.contract.frozenFiles.manifestSha256 === req.expectedManifestSha256;
  }
}
