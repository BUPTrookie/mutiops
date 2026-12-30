import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  computeRooflineMetrics,
  BaselineBenchmarkResultSchema,
  FinalAcceptanceDeterminismResultSchema,
  FinalAcceptanceGmDirtyInitResultSchema,
  type AccuracyResult,
  type BaselineBenchmarkResult,
  type BaselineRevision,
  type BinaryInspectionResult,
  type FidelityRung,
  type FinalAcceptanceDeterminismResult,
  type FinalAcceptanceGmDirtyInitResult,
  type FinalAcceptanceSanitizerSuiteResult,
  type FinalAcceptanceTriadResult,
  type FrozenSpecContract,
  type HardwareDiagnosticDetails,
  type PairedBenchmarkResult,
  type SanitizerIssue,
  type SanitizerResult,
  type SanitizerToolName,
  type SanitizerToolRunResult,
  type SealedBuildResult,
  type SealedRef,
  type SimulatorProfileResult,
  type VendorBaselineComparison,
  type VerificationEvidence,
} from '@multiops/contracts';
import {
  getKernelLanguage,
  resolveKernelEntryPoint,
} from '@multiops/kernel-language';
import {
  buildPythonCallableVerifyScript,
  buildPythonCallableWorkerScript,
  computePythonSourceSha256,
  isPythonCallableContract,
  resolvePythonEntryPoint,
} from './python-invocation.js';
import {
  buildPythonBaselineBenchScript,
  buildPythonPairedBenchScript,
  buildPythonSealedBundleFromDir,
  extractPythonSealedBundleToDir,
  readPythonSealedBundle,
} from './python-baseline-harness.js';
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
import { buildCaseManifest, diffExecutedCaseIds, selectSanitizerCaseIds, type CaseManifest } from './case-manifest.js';
import {
  buildReducedSimCasesPayload,
  parseMsprofOpDeviceDiagnostics,
  parseSimulatorOutputs,
} from './msprof-op-parsers.js';
import {
  buildWaivedBinaryInspection,
  parseAscendSassDisassembly,
} from './artifact-inspector.js';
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
import { buildRemoteRunnerScript } from './remote-runner-script.js';
import {
  DEFAULT_ASCEND_910B_BPEAK_BYTES_PER_SEC,
  DEFAULT_ASCEND_910B_PPEAK_OPS_PER_SEC,
} from './mock-runner.js';
import {
  buildA5BenchMain,
  buildA5DoubleGoldenScript,
  buildA5KernelSource,
  buildA5MultiOpsAbiHeader,
  buildA5StreamSyncBenchScript,
} from './generic-a5-harness.js';
import type {
  AscendToolchainPort,
  BuildDiagnostic,
  BuildRequest,
  BuildResult,
  CleanBuildGate,
  CleanBuildVerifyRequest,
  CleanBuildVerifyResult,
  FinalAcceptanceRequest,
  InitProjectRequest,
  InitProjectResult,
  ProfileRequest,
  ProfileResult,
  RuntimeBaselineSpec,
  SimulateProfileRequest,
  VerifyRequest,
  VerifyResult,
} from './ports.js';

export const DEFAULT_ASCEND_950_PPEAK_OPS_PER_SEC = 8.0e14;
export const DEFAULT_ASCEND_950_BPEAK_BYTES_PER_SEC = 3.2e12;
export const DEFAULT_A5_REMOTE_WORK_ROOT = '/tmp/multiops_a5_runs';
export const DEFAULT_A5_CANN_ENV_SCRIPT =
  '/usr/local/Ascend/ascend-toolkit/set_env.sh';
export const DEFAULT_A5_PYTHON_BIN = '/usr/bin/python3';
export const DEFAULT_A5_NPU_ARCH = 'dav-3510';
export const DEFAULT_A5_SOC_VERSION = 'Ascend950DT_9582';

/**
 * Resolve default Roofline peaks for the SSH CANN target. The SSH backend serves both the
 * A5 (`Ascend950DT` / `dav-3510`) and A2 (`Ascend910B3` / `dav-c220`) generations; using
 * A5 peaks on an A2 target overstates the compute/bandwidth ceiling by 2.5x/2x.
 */
export function resolveSshCannDefaultPeaks(options: {
  npuArch?: string;
  socVersion?: string;
}): { pPeakOpsPerSec: number; bPeakBytesPerSec: number } {
  const arch = (options.npuArch ?? '').trim().toLowerCase();
  const soc = (options.socVersion ?? '').trim().toLowerCase();
  const isAscend910BClass =
    arch === 'dav-c220' ||
    arch === 'dav-2201' ||
    arch === 'arch22' ||
    soc.startsWith('ascend910');
  return isAscend910BClass
    ? {
        pPeakOpsPerSec: DEFAULT_ASCEND_910B_PPEAK_OPS_PER_SEC,
        bPeakBytesPerSec: DEFAULT_ASCEND_910B_BPEAK_BYTES_PER_SEC,
      }
    : {
        pPeakOpsPerSec: DEFAULT_ASCEND_950_PPEAK_OPS_PER_SEC,
        bPeakBytesPerSec: DEFAULT_ASCEND_950_BPEAK_BYTES_PER_SEC,
      };
}

function buildA5SkeletonOnlyKernelSource(snakeName: string): string {
  return `#include "kernel_operator.h"
#include "../op_host/${snakeName}_tiling.h"

using namespace AscendC;

// [PLACEHOLDER: m0_kernel_architecture]
// Clean-slate generation intentionally provides only the ABI entry point.
extern "C" __global__ __aicore__ void ${snakeName}_kernel(
    GM_ADDR x, GM_ADDR y, GM_ADDR z, GM_ADDR workspace, GM_ADDR tiling) {
  (void)x; (void)y; (void)z; (void)workspace; (void)tiling;
}
`;
}

function buildPythonKernelSkeleton(params: {
  languageId: string;
  operatorName: string;
  snakeName: string;
  entrySymbol: string;
}): string {
  const tilelangImports =
    params.languageId === 'tilelang'
      ? `import tilelang\nimport tilelang.language as T\n`
      : '';
  return `"""MultiOps ${params.languageId} kernel entry point for ${params.operatorName}.

Contract: ${params.entrySymbol}(inputs, outputs, attrs, *, stream=None) -> None
- inputs/outputs are pre-allocated torch NPU tensors on the current device
- stream is the integer handle from torch.npu.current_stream().npu_stream (or None)
"""

import torch

${tilelangImports}
# [PLACEHOLDER: m0_kernel_architecture]
def ${params.entrySymbol}(inputs, outputs, attrs, *, stream=None):
    """Write the operator results in-place into outputs."""
    raise NotImplementedError(
        "Implement the ${params.languageId} kernel entry point in op_kernel/${params.snakeName}_kernel.py"
    )
`;
}

const OPERATION_DEADLINE = new AsyncLocalStorage<number>();

const SIM_TRACE_MAX_BYTES = 8 * 1024 * 1024;
const SIM_UNSUPPORTED_REASON =
  'ascend_sim_profile 仅支持编译型 abi-so 内核（如 ascendc）；python-callable 内核请使用真机 ascend_profile。';

export interface SshExecRequest {
  command: string;
  args: string[];
  cwd: string;
  stdin?: Buffer | string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SshExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  stdoutBuffer?: Buffer;
  durationMs: number;
  timedOut?: boolean;
}

export type SshCommandExecutor = (req: SshExecRequest) => Promise<SshExecResult>;

/** Process-wide serialization for one remote target + directory, shared by runner instances. */
const REMOTE_WORK_QUEUES = new Map<string, Promise<void>>();

export interface SshRemoteCannRunnerOptions {
  sshTarget: string;
  remoteWorkRoot?: string;
  cannEnvScript?: string;
  pythonBin?: string;
  npuArch?: string;
  socVersion?: string;
  defaultDeviceId?: string;
  defaultPPeakOpsPerSec?: number;
  defaultBPeakBytesPerSec?: number;
  sshBin?: string;
  tarBin?: string;
  sshOptions?: readonly string[];
  commandExecutor?: SshCommandExecutor;
  /** Explicit trusted declaration that this project is a known legacy RmsNorm ABI v1 project. */
  legacyAbiV1?: boolean;
  /** Optional sandbox/restricted-user prefix for candidate-native execution. */
  workerIsolationCommand?: readonly string[];
  /**
   * Per-kernel-language Python execution environments keyed by runtime profile id
   * (e.g. `{ tilelang: { envScript: '/path/env.sh', pythonBin: '/path/venv/bin/python' } }`).
   */
  languageRuntimes?: Readonly<Record<string, LanguageRuntimeConfig>>;
  now?: () => number;
}

export interface LanguageRuntimeConfig {
  envScript?: string;
  pythonBin?: string;
  env?: Readonly<Record<string, string>>;
  extraPythonPath?: readonly string[];
  /** Optional isolation command overriding the runner-level one for this runtime. */
  workerIsolationCommand?: readonly string[];
}

const PYTHON_RUNNER_VERSION = '1';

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
  sourceSha256: z.string().optional(),
  invocationAdapter: z.string().optional(),
  backendId: z.string().optional(),
  runtimeFingerprint: z.string().optional(),
  runtimeFingerprintValue: z.string().optional(),
});

interface RemoteRunnerFastProfileResponse {
  ok?: boolean;
  op?: string;
  shaMismatch?: boolean;
  soSha256?: string;
  benchExitCode?: number;
  benchStdout?: string;
  benchStderr?: string;
  benchJson?: unknown;
  fastMsprof?: RemoteRunnerMsprofCaseResponse;
  error?: string;
}

interface RemoteRunnerMsprofCaseResponse {
  caseId?: string;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  summaryCsv?: string;
}

interface RemoteRunnerHardwareDetailResponse {
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  opBasicInfoCsv?: string;
  pipeUtilizationCsv?: string;
  resourceConflictCsv?: string;
  memoryUbCsv?: string;
  l2CacheCsv?: string;
  memoryCsv?: string;
  memoryL0Csv?: string;
  arithmeticCsv?: string;
}

interface RemoteRunnerVendorBaselineResponse {
  available?: boolean;
  label?: string;
  caseId?: string;
  vendorLatencyUs?: number;
  samplesUs?: number[];
  device?: string;
  measurementMethod?: string;
  reason?: string;
}

interface RemoteRunnerSourceDetailResponse {
  sourceFdata?: string;
  sourceSymbolizer?: string;
  sourceOpName?: string;
  sourceExitCode?: number;
  sourceError?: string;
  sourceTruncated?: boolean;
}

interface RemoteRunnerFullProfileResponse {
  ok?: boolean;
  op?: string;
  shaMismatch?: boolean;
  preSoSha256?: string;
  postSoSha256?: string;
  bench?: {
    exitCode?: number;
    stdout?: string;
    stderr?: string;
    json?: unknown;
  };
  msprofCases?: RemoteRunnerMsprofCaseResponse[];
  hardwareDetail?: RemoteRunnerHardwareDetailResponse;
  sourceDetail?: RemoteRunnerSourceDetailResponse;
  vendorBaseline?: RemoteRunnerVendorBaselineResponse;
  error?: string;
}

interface RemoteRunnerSanitizerSuiteResponse {
  ok?: boolean;
  op?: string;
  postSoSha256?: string;
  tools?: Record<string, { exitCode?: number; output?: string } | undefined>;
  error?: string;
}

interface RemoteRunnerSimProfileResponse {
  ok?: boolean;
  op?: string;
  socVersion?: string;
  simTimeoutSec?: number;
  timeoutMinutes?: number;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  instrExeCsv?: string;
  codeExeCsv?: string;
  traceJson?: string;
  traceTruncated?: boolean;
  error?: string;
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
      // Ignore cleanup errors
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already exited
    }
  }
}

/**
 * Default local command executor supporting binary stdin/stdout for `tar -cf -` over `ssh`.
 */
export const defaultSshCommandExecutor: SshCommandExecutor = (req) => {
  throwIfAborted(req.signal);
  const startedMs = Date.now();

  return new Promise<SshExecResult>((resolve, reject) => {
    const child = spawn(req.command, req.args, {
      cwd: req.cwd,
      stdio: [req.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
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

    child.stdin?.on('error', () => {
      // Handled by process close/error
    });
    if (req.stdin !== undefined && child.stdin) {
      child.stdin.end(req.stdin);
    }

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
      const stdoutBuffer = Buffer.concat(stdoutChunks);
      const stdout = stdoutBuffer.toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      resolve({
        exitCode: code ?? (timedOut ? 124 : 1),
        stdout,
        stderr: timedOut ? `${stderr}\n[timeout] Command exceeded ${req.timeoutMs}ms`.trim() : stderr,
        stdoutBuffer,
        durationMs: Math.max(1, Date.now() - startedMs),
        timedOut,
      });
    });
  });
};

const SSH_PRECONNECT_PATTERNS: readonly RegExp[] = [
  /^ssh: connect to host .+ port \d+: (?:Connection timed out|Connection refused|Connection reset by peer|Network is unreachable)$/im,
  /^kex_exchange_identification: .*(?:closed|reset|timed out).*$/im,
  /^banner exchange: .*(?:closed|reset|timed out).*$/im,
];

/** True only for a clear client-side pre-connection failure with no remote execution evidence. */
function isPreconnectSshFailure(result: SshExecResult): boolean {
  if (result.exitCode !== 255 || result.timedOut === true) {
    return false;
  }
  const stderr = result.stderr ?? '';
  if (
    result.stdout.trim().length > 0 ||
    stderr.includes('__MULTIOPS_REMOTE_STARTED__') ||
    /\[timeout\]/i.test(stderr) ||
    /^Connection to .+ closed\.?$/im.test(stderr) ||
    /^Read from remote host /im.test(stderr)
  ) {
    return false;
  }
  return SSH_PRECONNECT_PATTERNS.some((pattern) => pattern.test(stderr));
}

function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      reject(createAbortError(signal?.reason));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function toSnakeCase(name: string): string {
  const sanitized = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
  return sanitized.length > 0 ? sanitized : 'custom_op';
}

function toKernelClassName(name: string): string {
  const parts = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^a-zA-Z0-9]+/)
    .filter((p) => p.length > 0);
  if (parts.length === 0) {
    return 'KernelCustomOp';
  }
  const pascal = parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join('');
  return pascal.startsWith('Kernel') ? pascal : `Kernel${pascal}`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function extractOuterMarkedJsonPayload(stdout: string): unknown {
  const beginMarker = '__MULTIOPS_JSON_BEGIN__';
  const endMarker = '__MULTIOPS_JSON_END__';
  const beginIdx = stdout.indexOf(beginMarker);
  if (beginIdx === -1) {
    throw new Error(`Missing ${beginMarker} marker in runner stdout`);
  }
  const afterBegin = beginIdx + beginMarker.length;
  const endIdx = stdout.lastIndexOf(endMarker);
  if (endIdx === -1 || endIdx < afterBegin) {
    throw new Error(`Missing ${endMarker} marker in runner stdout`);
  }
  const jsonText = stdout.slice(afterBegin, endIdx).trim();
  if (jsonText.length === 0) {
    throw new Error('Empty JSON payload between MultiOps markers');
  }
  return JSON.parse(jsonText) as unknown;
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function copyWorkspaceCleanly(srcDir: string, destDir: string): Promise<void> {
  await fs.rm(destDir, { recursive: true, force: true });
  await fs.mkdir(destDir, { recursive: true });

  const skipDirs = new Set([
    '.git',
    'build',
    'build_san',
    'prof_out',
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

function buildA5CMakeLists(snakeName: string, socVersion: string): string {
  return `cmake_minimum_required(VERSION 3.16)
find_package(ASC REQUIRED)
project(${snakeName}_ascendc LANGUAGES ASC CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(SOC_VERSION "\${SOC_VERSION}" CACHE STRING "Ascend SoC version")

option(ENABLE_SANITIZER "Enable Ascend msSanitizer instrumentation" OFF)

set(ASCEND_HOME_PATH $ENV{ASCEND_HOME_PATH})
if(NOT ASCEND_HOME_PATH)
  message(FATAL_ERROR "ASCEND_HOME_PATH is not set. Source CANN set_env.sh first.")
endif()

add_compile_options($<$<COMPILE_LANGUAGE:ASC>:--npu-soc=${socVersion}>)
add_compile_options(
  $<$<COMPILE_LANGUAGE:ASC>:-Wno-macro-redefined>
  $<$<COMPILE_LANGUAGE:ASC>:-Wno-ignored-attributes>
  $<$<COMPILE_LANGUAGE:ASC>:-Wno-unused-value>
)
add_link_options($<$<COMPILE_LANGUAGE:ASC>:-Wno-unused-command-line-argument>)

if(ENABLE_SANITIZER)
  add_compile_options("SHELL:$<$<COMPILE_LANGUAGE:ASC>:-g --cce-enable-sanitizer>")
  add_link_options("SHELL:$<$<COMPILE_LANGUAGE:ASC>:--cce-enable-sanitizer --npu-soc=${socVersion}>")
endif()

link_directories(\${ASCEND_HOME_PATH}/lib64)
set(MULTIOPS_ASCEND_LIBS
  ascendc_runtime runtime profapi mmpa ascend_dump c_sec error_manager ascendcl
  tiling_api nnopbase platform dl
)
if(EXISTS \${ASCEND_HOME_PATH}/lib64/libascendalog.so)
  list(APPEND MULTIOPS_ASCEND_LIBS ascendalog)
endif()
if(EXISTS \${ASCEND_HOME_PATH}/lib64/libunified_dlog.so)
  list(APPEND MULTIOPS_ASCEND_LIBS unified_dlog)
endif()

file(GLOB KERNEL_SOURCES CONFIGURE_DEPENDS "\${CMAKE_CURRENT_SOURCE_DIR}/op_kernel/*.cpp")
set_source_files_properties(\${KERNEL_SOURCES} PROPERTIES LANGUAGE ASC)

add_library(multiops_op SHARED \${KERNEL_SOURCES})
set_target_properties(multiops_op PROPERTIES
  POSITION_INDEPENDENT_CODE ON
  OUTPUT_NAME multiops_op
)
target_include_directories(multiops_op PRIVATE
  "\${CMAKE_CURRENT_SOURCE_DIR}/op_host"
  "\${ASCEND_HOME_PATH}/include"
)
target_link_libraries(multiops_op PRIVATE \${MULTIOPS_ASCEND_LIBS})

add_executable(multiops_bench op_host/bench_main.cpp)
target_include_directories(multiops_bench PRIVATE
  "\${CMAKE_CURRENT_SOURCE_DIR}/op_host"
  "\${ASCEND_HOME_PATH}/include"
)
target_link_libraries(multiops_bench PRIVATE multiops_op \${MULTIOPS_ASCEND_LIBS})
`;
}

function buildA5TilingHeader(operatorName: string, snakeName: string): string {
  const guard = `${snakeName.toUpperCase()}_TILING_H`;
  const structName = `${toKernelClassName(operatorName).replace(/^Kernel/, '')}TilingData`;
  return `#ifndef ${guard}
#define ${guard}

#include <cstdint>

struct ${structName} {
  uint32_t rows;
  uint32_t cols;
  uint32_t alignedCols;
  uint32_t blockDim;
  float eps;
};

#endif  // ${guard}
`;
}

async function readFrozenCaseManifest(
  contract: FrozenSpecContract,
  frozenDir: string,
  workDir: string,
  explicitOnly = false,
): Promise<CaseManifest | undefined> {
  const rel = contract.frozenFiles.testCasesRelPath;
  const candidateDirs = explicitOnly ? [frozenDir] : [frozenDir, path.join(workDir, 'frozen')];
  for (const candidateDir of candidateDirs) {
    const casesPath = path.join(candidateDir, rel);
    try {
      const raw = JSON.parse(await fs.readFile(casesPath, 'utf8')) as unknown;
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
    const content = await fs.readFile(filePath);
    return createHash('sha256').update(content).digest('hex');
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

/**
 * Remote SSH-backed Ascend A5 (`Ascend950DT` / `dav-3510` / CANN 9.3.0) toolchain runner
 * implementing `AscendToolchainPort` (`kind = 'real-cann'`).
 */
export class SshRemoteCannToolchainRunner implements AscendToolchainPort {
  readonly kind = 'real-cann' as const;

  readonly sshTarget: string;
  readonly remoteWorkRoot: string;
  readonly cannEnvScript: string;
  readonly pythonBin: string;
  readonly npuArch: string;
  readonly socVersion: string;
  readonly defaultDeviceId: string;
  readonly sshBin: string;
  readonly tarBin: string;
  readonly sshOptions: readonly string[];

  private readonly defaultPPeakOpsPerSec: number;
  private readonly defaultBPeakBytesPerSec: number;
  private readonly commandExecutor: SshCommandExecutor;
  private readonly legacyAbiV1: boolean;
  private readonly workerIsolationCommand: readonly string[];
  private readonly languageRuntimes: Readonly<Record<string, LanguageRuntimeConfig>>;
  private readonly now: () => number;
  /** Devices whose previous remote job has not yet been confirmed terminated. */
  private readonly quarantinedDevices = new Map<string, string>();
  /** Remote candidate directories whose previous job may still be running. */
  private readonly quarantinedRemoteDirs = new Map<
    string,
    { markerPath: string; lockPath: string }
  >();
  private deviceJobSeq = 0;

  constructor(options: SshRemoteCannRunnerOptions) {
    this.sshTarget = options.sshTarget;
    this.remoteWorkRoot = (options.remoteWorkRoot ?? DEFAULT_A5_REMOTE_WORK_ROOT).replace(/\/+$/, '');
    this.cannEnvScript = options.cannEnvScript ?? DEFAULT_A5_CANN_ENV_SCRIPT;
    this.pythonBin = options.pythonBin ?? DEFAULT_A5_PYTHON_BIN;
    this.npuArch = options.npuArch ?? DEFAULT_A5_NPU_ARCH;
    this.socVersion = options.socVersion ?? DEFAULT_A5_SOC_VERSION;
    this.defaultDeviceId = options.defaultDeviceId ?? '0';
    this.sshBin = options.sshBin ?? 'ssh';
    this.tarBin = options.tarBin ?? 'tar';
    this.sshOptions = options.sshOptions ?? [
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=15',
    ];
    const resolvedPeaks = resolveSshCannDefaultPeaks({
      npuArch: this.npuArch,
      socVersion: this.socVersion,
    });
    this.defaultPPeakOpsPerSec =
      options.defaultPPeakOpsPerSec ?? resolvedPeaks.pPeakOpsPerSec;
    this.defaultBPeakBytesPerSec =
      options.defaultBPeakBytesPerSec ?? resolvedPeaks.bPeakBytesPerSec;
    this.commandExecutor = options.commandExecutor ?? defaultSshCommandExecutor;
    this.legacyAbiV1 = options.legacyAbiV1 === true;
    this.workerIsolationCommand = options.workerIsolationCommand ?? [];
    this.languageRuntimes = options.languageRuntimes ?? {};
    this.now = options.now ?? Date.now;
  }

  /**
   * Map a local working directory deterministically onto an isolated subdirectory under `remoteWorkRoot`.
   */
  getRemoteWorkDir(localWorkDir: string): string {
    const resolved = path.resolve(localWorkDir);
    const base = path.basename(resolved).replace(/[^a-zA-Z0-9._-]/g, '_') || 'work';
    const hash = createHash('sha256').update(resolved).digest('hex').slice(0, 10);
    return `${this.remoteWorkRoot}/${base}-${hash}`;
  }

  /**
   * Serialize publishing/building/evaluating the same remote directory. Different worktrees
   * keep running concurrently, while two builds of the same key can never interleave their
   * snapshot replacement or artifact registration.
   */
  private async withRemoteWorkLock<T>(workDir: string, fn: () => Promise<T>): Promise<T> {
    const key = `${this.sshTarget}::${this.getRemoteWorkDir(workDir)}`;
    const previous = REMOTE_WORK_QUEUES.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    REMOTE_WORK_QUEUES.set(key, tail);
    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (REMOTE_WORK_QUEUES.get(key) === tail) {
        REMOTE_WORK_QUEUES.delete(key);
      }
    }
  }

  private deviceKey(deviceId: string | undefined): string {
    const physical = (deviceId ?? this.defaultDeviceId).replace(/[^a-zA-Z0-9_.-]/g, '_');
    return `${this.sshTarget}::${physical}`;
  }

  /**
   * Bounded remote recovery: try to terminate the recorded job process group and wait
   * until both its marker file is gone and the physical-device flock is free.
   */
  private async confirmRemoteDeviceIdle(
    deviceId: string | undefined,
    markerPath: string,
    lockPath: string,
  ): Promise<boolean> {
    const marker = shellQuote(markerPath);
    const lock = shellQuote(lockPath);
    const deadlineSeconds = 2;
    const script =
      `end=$(( $(date +%s) + ${deadlineSeconds} )); ` +
      `pid=''; [ -f ${marker} ] && pid=$(cat ${marker} 2>/dev/null || true); ` +
      `if [ -n "$pid" ]; then kill -TERM "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true; fi; ` +
      `while [ -f ${marker} ] && [ $(date +%s) -lt $end ]; do sleep 0.1; done; ` +
      `if [ -f ${marker} ]; then ` +
      `if [ -n "$pid" ]; then kill -KILL "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true; fi; ` +
      `sleep 0.2; fi; ` +
      `if [ -f ${marker} ]; then ` +
      `if [ -z "$pid" ] || ( ! kill -0 "-$pid" 2>/dev/null && ! kill -0 "$pid" 2>/dev/null ); then ` +
      `if flock -n ${lock} -c true 2>/dev/null; then rm -f ${marker}; else exit 43; fi; ` +
      `else exit 42; fi; fi; ` +
      `flock -n ${lock} -c true 2>/dev/null || exit 43; exit 0`;
    try {
      const res = await this.commandExecutor({
        command: this.sshBin,
        args: [...this.sshOptions, this.sshTarget, `bash -lc ${shellQuote(script)}`],
        cwd: process.cwd(),
        timeoutMs: 10_000,
      });
      return res.exitCode === 0;
    } catch {
      return false;
    }
  }

  private async ensureRemoteDirectoryUsable(
    remoteDir: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const pending = this.quarantinedRemoteDirs.get(remoteDir);
    if (pending === undefined) {
      return { ok: true };
    }
    if (
      await this.confirmRemoteDeviceIdle(
        undefined,
        pending.markerPath,
        pending.lockPath,
      )
    ) {
      this.quarantinedRemoteDirs.delete(remoteDir);
      return { ok: true };
    }
    return {
      ok: false,
      reason: `remote work directory ${remoteDir} is quarantined: the previous job has not been confirmed terminated`,
    };
  }

  /**
   * Run one device-bound command with a hard remote deadline, a locatable job marker and
   * a bounded cancel/termination confirmation. If the local SSH process is aborted and
   * the job cannot be confirmed gone, the device stays quarantined so the next evaluation
   * cannot silently reuse it while the old candidate may still be running.
   */
  private async runDeviceJob(
    deviceId: string | undefined,
    script: string,
    opts: {
      cwd: string;
      timeoutMs?: number;
      signal?: AbortSignal;
      isolate?: boolean;
      remoteDir?: string;
    },
  ): Promise<SshExecResult> {
    const physical = (deviceId ?? this.defaultDeviceId).replace(/[^a-zA-Z0-9_.-]/g, '_');
    const key = this.deviceKey(deviceId);
    const previousMarker = this.quarantinedDevices.get(key);
    const lockPath = `/tmp/multiops-a5-npu-${physical}.lock`;
    if (previousMarker !== undefined) {
      if (await this.confirmRemoteDeviceIdle(deviceId, previousMarker, lockPath)) {
        this.quarantinedDevices.delete(key);
      } else {
        return {
          exitCode: 125,
          stdout: '',
          stderr: `physical device ${physical} is quarantined: the previous remote job has not been confirmed terminated`,
          durationMs: 1,
        };
      }
    }
    if (opts.remoteDir !== undefined) {
      const dirState = await this.ensureRemoteDirectoryUsable(opts.remoteDir);
      if (!dirState.ok) {
        return { exitCode: 125, stdout: '', stderr: dirState.reason, durationMs: 1 };
      }
    }

    if (this.operationDeadlineExpired()) {
      return {
        exitCode: 124,
        stdout: '',
        stderr: '[deadline] operation deadline exceeded before device job',
        durationMs: 1,
        timedOut: true,
      };
    }
    this.deviceJobSeq += 1;
    const jobId = createHash('sha256')
      .update(`${this.sshTarget}\0${process.pid}\0${Date.now()}\0${this.deviceJobSeq}`)
      .digest('hex')
      .slice(0, 16);
    const markerPath = `/tmp/multiops-a5-job-${jobId}.pid`;
    const effectiveTimeoutMs = this.remainingTimeout(opts.timeoutMs) ?? 300_000;
    const timeoutSeconds = Math.max(1, Math.ceil(effectiveTimeoutMs / 1000));
    const lockSeconds = timeoutSeconds + 5;
    const wrapper =
      `setsid timeout --signal=TERM --kill-after=5 ${timeoutSeconds} bash -lc ${shellQuote(script)} & ` +
      `pid=$!; printf '%s' "$pid" > ${shellQuote(markerPath)}; ` +
      `wait "$pid"; rc=$?; rm -f ${shellQuote(markerPath)}; exit $rc`;
    const cmd = `echo '__MULTIOPS_REMOTE_STARTED__' >&2; flock -w ${lockSeconds} ${shellQuote(lockPath)} -c ${shellQuote(wrapper)}`;
    try {
      const result = await this.runRemoteBash(cmd, {
        cwd: opts.cwd,
        timeoutMs: effectiveTimeoutMs,
        signal: opts.signal,
        isolate: opts.isolate,
      });
      // A transport timeout or an SSH disconnect (255) means the local process ended
      // before any remote exit record existed. Confirm the marker/lock is gone before
      // allowing this device or work directory to be reused. Ordinary non-zero exits
      // carry a definitive remote process record and are returned directly.
      if (result.timedOut === true || result.exitCode === 255) {
        const confirmed = await this.confirmRemoteDeviceIdle(deviceId, markerPath, lockPath);
        if (!confirmed) {
          this.quarantinedDevices.set(key, markerPath);
          if (opts.remoteDir !== undefined) {
            this.quarantinedRemoteDirs.set(opts.remoteDir, { markerPath, lockPath });
          }
        }
      }
      return result;
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        const confirmed = await this.confirmRemoteDeviceIdle(deviceId, markerPath, lockPath);
        if (!confirmed) {
          this.quarantinedDevices.set(key, markerPath);
          if (opts.remoteDir !== undefined) {
            this.quarantinedRemoteDirs.set(opts.remoteDir, { markerPath, lockPath });
          }
        }
        throw err;
      }
      if (opts.signal?.aborted) {
        throw createAbortError(opts.signal.reason);
      }
      return {
        exitCode: 127,
        stdout: '',
        stderr: `[ssh-executor error] ${err instanceof Error ? err.message : String(err)}`,
        durationMs: 1,
      };
    }
  }

  /**
   * Execute one SSH process with bounded retries for clear client-side pre-connection
   * failures. Retries (1s/2s/4s) share the caller's absolute deadline and are abortable.
   */
  private async executeSsh(req: {
    args: string[];
    cwd: string;
    stdin?: Buffer | string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<SshExecResult> {
    const startedMs = this.now();
    const storedDeadline = OPERATION_DEADLINE.getStore();
    const deadline = storedDeadline ?? startedMs + (req.timeoutMs ?? 300_000);
    let attempt = 0;
    let last: SshExecResult | undefined;
    while (true) {
      throwIfAborted(req.signal);
      if (this.now() >= deadline) {
        return {
          exitCode: 124,
          stdout: '',
          stderr: `[deadline] operation deadline exceeded before SSH attempt`,
          durationMs: Math.max(1, Date.now() - startedMs),
          timedOut: true,
        };
      }
      const remaining = Math.max(1, deadline - this.now());
      last = await this.commandExecutor({
        command: this.sshBin,
        args: req.args,
        cwd: req.cwd,
        stdin: req.stdin,
        timeoutMs: remaining,
        signal: req.signal,
      });
      if (OPERATION_DEADLINE.getStore() !== undefined && this.now() >= deadline && !last.timedOut) {
        last = {
          ...last,
          exitCode: 124,
          timedOut: true,
          stderr: `${last.stderr.trimEnd()}
[deadline] operation deadline exceeded`.trim(),
        };
      }
      if (!isPreconnectSshFailure(last) || attempt >= 3) {
        break;
      }
      const delayMs = [1000, 2000, 4000][attempt]!;
      if (this.now() + delayMs >= deadline) {
        break;
      }
      attempt += 1;
      await waitWithSignal(delayMs, req.signal);
    }
    if (last === undefined) {
      throw new Error('SSH command did not produce a result');
    }
    if (attempt > 0) {
      last = {
        ...last,
        stderr: `${last.stderr.trimEnd()}\n[ssh-retry] attempts=${attempt + 1} elapsedMs=${Date.now() - startedMs}`.trim(),
      };
    }
    return last;
  }

  private async runRemoteBash(
    script: string,
    opts: {
      cwd: string;
      stdin?: Buffer | string;
      timeoutMs?: number;
      signal?: AbortSignal;
      /** Run candidate-native code under the configured restricted identity/container. */
      isolate?: boolean;
    },
  ): Promise<SshExecResult> {
    const inner = `bash -lc ${shellQuote(script)}`;
    const isolated =
      opts.isolate === true && this.workerIsolationCommand.length > 0
        ? `${this.workerIsolationCommand.map((part) => shellQuote(part)).join(' ')} ${inner}`
        : inner;
    return this.executeSsh({
      args: [...this.sshOptions, this.sshTarget, isolated],
      cwd: opts.cwd,
      stdin: opts.stdin,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
    });
  }

  /**
   * Convert a non-abort executor rejection (e.g. ssh binary missing, spawn failure) into a
   * structured non-zero result so the verifier can classify it as a tooling failure instead
   * of aborting the workflow. User cancellation (`AbortError`) is always preserved.
   */
  private async runRemoteBashSafe(
    script: string,
    opts: {
      cwd: string;
      stdin?: Buffer | string;
      timeoutMs?: number;
      signal?: AbortSignal;
      isolate?: boolean;
    },
  ): Promise<SshExecResult> {
    try {
      return await this.runRemoteBash(script, opts);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw err;
      }
      if (opts.signal?.aborted) {
        throw createAbortError(opts.signal.reason);
      }
      return {
        exitCode: 127,
        stdout: '',
        stderr: `[ssh-executor error] ${err instanceof Error ? err.message : String(err)}`,
        durationMs: 1,
      };
    }
  }

  private async syncDirectoryToRemote(
    localDir: string,
    remoteDir: string,
    opts: {
      cleanRemote?: boolean;
      timeoutMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<void> {
    const excludeArgs = [
      '--exclude=.git',
      '--exclude=build',
      '--exclude=build_san',
      '--exclude=prof_out',
      '--exclude=dist',
      '--exclude=node_modules',
      '--exclude=.ccache',
    ];
    // Never send loader-owned reference knowledge to the remote CANN host.
    try {
      const record = JSON.parse(
        await fs.readFile(path.join(localDir, '.multiops-stage-skills.json'), 'utf8'),
      ) as { skills?: Array<{ targetRelPath?: unknown }> };
      const mounts = (record.skills ?? [])
        .map((entry) => entry.targetRelPath)
        .filter((rel): rel is string => typeof rel === 'string' && rel.length > 0);
      excludeArgs.push('--exclude=.multiops-stage-skills.json');
      for (const rel of mounts) {
        excludeArgs.push(`--exclude=${rel.replaceAll('\\', '/')}`);
      }
    } catch {
      // No stage skill mount record for this directory.
    }
    if (this.operationDeadlineExpired()) {
      throw new Error(`operation deadline exceeded before local tar for ${localDir}`);
    }
    const tarRes = await this.commandExecutor({
      command: this.tarBin,
      args: [...excludeArgs, '-cf', '-', '-C', localDir, '.'],
      cwd: localDir,
      timeoutMs: this.remainingTimeout(opts.timeoutMs),
      signal: opts.signal,
    });
    if (tarRes.exitCode !== 0) {
      throw new Error(
        `Local tar failed for ${localDir} (exit=${tarRes.exitCode}): ${tarRes.stderr || tarRes.stdout}`,
      );
    }

    const payload = tarRes.stdoutBuffer;
    if (payload === undefined) {
      throw new Error(`Local tar for ${localDir} did not produce a binary stream`);
    }
    const qRemote = shellQuote(remoteDir);
    const prepCmd = opts.cleanRemote
      ? `(chmod -R u+rwx ${qRemote} 2>/dev/null || true) && rm -rf ${qRemote} && mkdir -p ${qRemote} && tar -xf - -C ${qRemote}`
      : `mkdir -p ${qRemote} && (chmod -R u+rwx ${qRemote}/frozen 2>/dev/null || true) && tar -xf - -C ${qRemote}`;

    const sshRes = await this.executeSsh({
      args: [...this.sshOptions, this.sshTarget, prepCmd],
      cwd: localDir,
      stdin: payload,
      timeoutMs: this.remainingTimeout(opts.timeoutMs),
      signal: opts.signal,
    });
    if (sshRes.exitCode !== 0) {
      throw new Error(
        `SSH tarball sync failed to ${remoteDir} (exit=${sshRes.exitCode}): ${sshRes.stderr || sshRes.stdout}`,
      );
    }
  }

  private withOperationDeadline<T>(
    timeoutMs: number | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    const existing = OPERATION_DEADLINE.getStore();
    if (existing !== undefined) {
      return fn();
    }
    const effectiveTimeoutMs = timeoutMs ?? 300_000;
    const deadline = this.now() + Math.max(1, effectiveTimeoutMs);
    return OPERATION_DEADLINE.run(deadline, fn);
  }

  private remainingTimeout(timeoutMs?: number): number | undefined {
    const deadline = OPERATION_DEADLINE.getStore();
    if (deadline === undefined) {
      return timeoutMs;
    }
    return Math.max(1, deadline - this.now());
  }

  private operationDeadlineExpired(): boolean {
    const deadline = OPERATION_DEADLINE.getStore();
    return deadline !== undefined && this.now() >= deadline;
  }

  private remoteTmpDir(): string {
    return `${this.remoteWorkRoot}/.tmp`;
  }

  private buildCannEnvPrefix(deviceId?: string): string {
    const dev = deviceId ?? this.defaultDeviceId;
    const remoteTmp = this.remoteTmpDir();
    return [
      `source ${shellQuote(this.cannEnvScript)}`,
      `export ASCEND_RT_VISIBLE_DEVICES=${shellQuote(dev)}`,
      `mkdir -p ${shellQuote(remoteTmp)}`,
      `export TMPDIR=${shellQuote(remoteTmp)} TEMP=${shellQuote(remoteTmp)} TMP=${shellQuote(remoteTmp)}`,
    ].join(' && ');
  }

  /** CANN env + remote cwd are mandatory preconditions for every merged script. */
  private remotePrelude(remoteDir: string, deviceId?: string): string {
    return `${this.buildCannEnvPrefix(deviceId)} && cd ${shellQuote(remoteDir)} || exit $?`;
  }

  private async invokeRemoteRunner<T>(params: {
    runnerPath: string;
    request: Record<string, unknown>;
    prelude: string;
    cwd: string;
    deviceMode: 'device' | 'cpu';
    deviceId?: string;
    remoteDir?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    isolate?: boolean;
    runnerSource?: string;
  }): Promise<{ raw: SshExecResult; parsed: T | undefined; parseError?: string }> {
    const qRunner = shellQuote(params.runnerPath);
    const isolate = params.isolate ?? true;
    if (params.runnerSource !== undefined) {
      // Upload via stdin so the Python runner source never inflates the SSH command line
      // (Windows CreateProcess caps command lines at 32,767 chars and truncates long quoting).
      const qParent = shellQuote(path.posix.dirname(params.runnerPath));
      const upload = await this.runRemoteBashSafe(`mkdir -p ${qParent} && cat > ${qRunner}`, {
        cwd: params.cwd,
        stdin: Buffer.from(params.runnerSource, 'utf8'),
        timeoutMs: params.timeoutMs,
        signal: params.signal,
        isolate,
      });
      if (upload.exitCode !== 0) {
        const detail = (upload.stderr || upload.stdout).trim().slice(0, 400);
        return {
          raw: upload,
          parsed: undefined,
          parseError: `remote_runner.py upload failed (exit=${upload.exitCode})${detail ? `: ${detail}` : ''}`,
        };
      }
    }
    let raw: SshExecResult;
    if (params.deviceMode === 'device') {
      const script = [
        params.prelude,
        `${shellQuote(this.pythonBin)} ${qRunner} --stdin <<'__MULTIOPS_RUNNER_JSON__'\n${JSON.stringify(params.request)}\n__MULTIOPS_RUNNER_JSON__`,
      ].join('\n');
      raw = await this.runDeviceJob(params.deviceId, script, {
        cwd: params.cwd,
        timeoutMs: params.timeoutMs,
        signal: params.signal,
        isolate,
        remoteDir: params.remoteDir,
      });
    } else {
      // CPU jobs (e.g. sim_profile) can carry large request JSON; pipe it through stdin.
      const script = `${params.prelude}\n${shellQuote(this.pythonBin)} ${qRunner} --stdin`;
      raw = await this.runRemoteBashSafe(script, {
        cwd: params.cwd,
        stdin: Buffer.from(JSON.stringify(params.request), 'utf8'),
        timeoutMs: params.timeoutMs,
        signal: params.signal,
        isolate,
      });
    }
    try {
      const parsed = extractOuterMarkedJsonPayload(raw.stdout) as T;
      return { raw, parsed };
    } catch (err) {
      return {
        raw,
        parsed: undefined,
        parseError: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private resolveLanguageRuntime(
    contract: FrozenSpecContract,
    runtimeProfileId?: string,
    languageOptions?: Readonly<Record<string, unknown>>,
  ): {
    languageId: string;
    key: string;
    pythonBin: string;
    envScript?: string;
    env: Readonly<Record<string, string>>;
    extraPythonPath: readonly string[];
    workerIsolationCommand: readonly string[];
    runtimeFingerprint: string;
  } {
    const languageId = contract.executionPlan?.language.id ?? 'ascendc';
    let descriptorProfile = languageId;
    try {
      descriptorProfile = getKernelLanguage(languageId).runtimeProfileId;
    } catch {
      descriptorProfile = languageId;
    }
    const key = runtimeProfileId ?? descriptorProfile;
    const cfg = this.languageRuntimes[key] ?? this.languageRuntimes[languageId] ?? {};
    const pythonBin = cfg.pythonBin ?? this.pythonBin;
    const env = cfg.env ?? {};
    const extraPythonPath = cfg.extraPythonPath ?? [];
    const fingerprintSource = JSON.stringify({
      v: PYTHON_RUNNER_VERSION,
      languageId,
      key,
      pythonBin,
      envScript: cfg.envScript ?? null,
      env: Object.fromEntries(Object.entries(env).sort(([a], [b]) => a.localeCompare(b))),
      extraPythonPath: [...extraPythonPath],
      languageOptions: languageOptions ?? {},
    });
    const runtimeFingerprint = `${key}:${createHash('sha256').update(fingerprintSource).digest('hex').slice(0, 16)}`;
    return {
      languageId,
      key,
      pythonBin,
      ...(cfg.envScript ? { envScript: cfg.envScript } : {}),
      env,
      extraPythonPath,
      workerIsolationCommand: cfg.workerIsolationCommand ?? this.workerIsolationCommand,
      runtimeFingerprint,
    };
  }

  private buildPythonRuntimePrelude(params: {
    runtime: ReturnType<SshRemoteCannToolchainRunner['resolveLanguageRuntime']>;
    contract: FrozenSpecContract;
    languageOptions?: Readonly<Record<string, unknown>>;
    remoteDir: string;
    deviceId?: string;
  }): string {
    const dev = params.deviceId ?? this.defaultDeviceId;
    const remoteTmp = this.remoteTmpDir();
    const parts = [
      `source ${shellQuote(this.cannEnvScript)}`,
      `export ASCEND_RT_VISIBLE_DEVICES=${shellQuote(dev)}`,
      `mkdir -p ${shellQuote(remoteTmp)}`,
      `export TMPDIR=${shellQuote(remoteTmp)} TEMP=${shellQuote(remoteTmp)} TMP=${shellQuote(remoteTmp)}`,
    ];
    if (params.runtime.envScript) {
      parts.push(`source ${shellQuote(params.runtime.envScript)}`);
    }
    for (const [key, value] of Object.entries(params.runtime.env)) {
      parts.push(`export ${key}=${shellQuote(value)}`);
    }
    if (params.runtime.extraPythonPath.length > 0) {
      const prefix = params.runtime.extraPythonPath.join(':');
      parts.push(
        `export PYTHONPATH=${shellQuote(prefix)}"${'${PYTHONPATH:+:$PYTHONPATH}'}"`,
      );
    }
    if (params.languageOptions !== undefined) {
      parts.push(
        `export MULTIOPS_KERNEL_LANGUAGE_OPTIONS=${shellQuote(JSON.stringify(params.languageOptions))}`,
      );
    }
    parts.push(`cd ${shellQuote(params.remoteDir)}`);
    return parts.join(' && ');
  }

  private async stagePythonInvocation(params: {
    workDir: string;
    sourceDir?: string;
    contract: FrozenSpecContract;
    manifest: CaseManifest;
    localFrozen: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    runtimeProfileId?: string;
  }): Promise<
    | {
        ok: true;
        remoteRoot: string;
        sourceRoot: string;
        workerPath: string;
        verifierPath: string;
        cacheDir: string;
        sourceSha256: string;
        manifestSha256: string;
      }
    | { ok: false; reason: string; candidate: boolean }
  > {
    const sourceDir = params.sourceDir ?? params.workDir;
    const sourceSha256 = await computePythonSourceSha256(sourceDir);
    if (sourceSha256 === undefined) {
      return {
        ok: false,
        candidate: true,
        reason: 'No Python kernel sources found under op_kernel/',
      };
    }
    const manifestSha256 =
      (await sha256OfFile(path.join(params.localFrozen, 'manifest.sha256'))) ??
      params.contract.frozenFiles.manifestSha256;
    const entry = resolvePythonEntryPoint(params.contract);
    const worktreeKey = createHash('sha256')
      .update(path.resolve(params.workDir))
      .digest('hex')
      .slice(0, 12);
    const remoteRoot = `${this.remoteWorkRoot}/.python-runners/${worktreeKey}/${sourceSha256.slice(0, 16)}-${manifestSha256.slice(0, 12)}-${PYTHON_RUNNER_VERSION}`;
    const stageDir = path.join(params.workDir, '.multiops-runner', 'python-driver');
    const snapshotDir = path.join(stageDir, 'snapshot');
    await fs.rm(stageDir, { recursive: true, force: true });
    await fs.mkdir(path.join(snapshotDir, 'op_kernel'), { recursive: true });

    const copyPythonTree = async (dir: string, relPrefix: string): Promise<void> => {
      let entries: Array<import('node:fs').Dirent>;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if (entry.name === '__pycache__' || entry.isSymbolicLink()) {
          continue;
        }
        const src = path.join(dir, entry.name);
        const rel = `${relPrefix}${entry.name}`;
        if (entry.isDirectory()) {
          await fs.mkdir(path.join(snapshotDir, rel), { recursive: true });
          await copyPythonTree(src, `${rel}/`);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.py')) {
          await fs.mkdir(path.dirname(path.join(snapshotDir, rel)), { recursive: true });
          await fs.copyFile(src, path.join(snapshotDir, rel));
        }
      }
    };
    await copyPythonTree(path.join(sourceDir, 'op_kernel'), 'op_kernel/');
    const snapshotSha = await computePythonSourceSha256(snapshotDir);
    if (snapshotSha !== sourceSha256) {
      return {
        ok: false,
        candidate: true,
        reason: 'Python kernel source changed while staging the runner snapshot',
      };
    }
    await fs.writeFile(
      path.join(stageDir, 'worker.py'),
      buildPythonCallableWorkerScript(params.contract, params.manifest, {
        ...(params.runtimeProfileId ? { runtimeProfileId: params.runtimeProfileId } : {}),
      }),
      'utf8',
    );
    await fs.writeFile(
      path.join(stageDir, 'verify_double_golden.py'),
      buildPythonCallableVerifyScript(params.contract, params.manifest),
      'utf8',
    );
    try {
      await this.syncDirectoryToRemote(stageDir, remoteRoot, {
        cleanRemote: true,
        timeoutMs: params.timeoutMs,
        signal: params.signal,
      });
      if (await fileExists(params.localFrozen)) {
        await this.syncDirectoryToRemote(params.localFrozen, `${remoteRoot}/frozen`, {
          cleanRemote: true,
          timeoutMs: params.timeoutMs,
          signal: params.signal,
        });
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw err;
      return {
        ok: false,
        candidate: false,
        reason: `python runner snapshot upload failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    return {
      ok: true,
      remoteRoot,
      sourceRoot: `${remoteRoot}/snapshot`,
      workerPath: `${remoteRoot}/worker.py`,
      verifierPath: `${remoteRoot}/verify_double_golden.py`,
      cacheDir: `${remoteRoot}/jit_cache`,
      sourceSha256,
      manifestSha256,
    };
  }

  async initOperatorProject(req: InitProjectRequest): Promise<InitProjectResult> {
    throwIfAborted(req.signal);
    const startedMs = this.now();

    const snakeName = toSnakeCase(req.contract.operatorName);
    if (isPythonCallableContract(req.contract)) {
      const languageId = req.contract.executionPlan?.language.id ?? 'python';
      const entry = resolvePythonEntryPoint(req.contract);
      const kernelRelPath = entry.sourceRelPath;
      const filesToWrite: Array<{ relPath: string; content: string }> = [
        {
          relPath: kernelRelPath,
          content: buildPythonKernelSkeleton({
            languageId,
            operatorName: req.contract.operatorName,
            snakeName,
            entrySymbol: entry.symbol,
          }),
        },
      ];
      await fs.mkdir(path.join(req.workDir, 'op_kernel'), { recursive: true });
      const overwrite = req.overwrite ?? true;
      const generatedFiles: string[] = [];
      for (const file of filesToWrite) {
        throwIfAborted(req.signal);
        const absPath = path.join(req.workDir, file.relPath);
        if (overwrite || !(await fileExists(absPath))) {
          await fs.mkdir(path.dirname(absPath), { recursive: true });
          await fs.writeFile(absPath, file.content, 'utf8');
        }
        generatedFiles.push(file.relPath);
      }
      return {
        ok: true,
        projectDir: req.workDir,
        operatorName: req.contract.operatorName,
        generatedFiles,
        kernelSourceRelPath: kernelRelPath,
        tilingHeaderRelPath: '',
        cmakeRelPath: '',
        invocationAdapter: 'python-callable',
        entryPoint: `${kernelRelPath}::${entry.symbol}`,
        durationMs: Math.max(1, this.now() - startedMs),
        message: `Initialized ${languageId} (python-callable) project for ${req.contract.operatorName}`,
      };
    }

    const kernelRelPath = `op_kernel/${snakeName}_kernel.cpp`;
    const tilingRelPath = `op_host/${snakeName}_tiling.h`;
    const abiHeaderRelPath = 'op_host/multiops_abi.h';
    const benchRelPath = 'op_host/bench_main.cpp';
    const cmakeRelPath = 'CMakeLists.txt';
    const verifyScriptRelPath = 'python/verify_double_golden.py';

    const filesToWrite: Array<{ relPath: string; content: string }> = [
      { relPath: cmakeRelPath, content: buildA5CMakeLists(snakeName, this.socVersion) },
      { relPath: abiHeaderRelPath, content: buildA5MultiOpsAbiHeader() },
      { relPath: tilingRelPath, content: buildA5TilingHeader(req.contract.operatorName, snakeName) },
      {
        relPath: kernelRelPath,
        content: req.skeletonOnly
          ? buildA5SkeletonOnlyKernelSource(snakeName)
          : buildA5KernelSource(req.contract, snakeName),
      },
      { relPath: benchRelPath, content: buildA5BenchMain(req.contract) },
      { relPath: verifyScriptRelPath, content: buildA5DoubleGoldenScript(req.contract) },
    ];

    await fs.mkdir(path.join(req.workDir, 'op_kernel'), { recursive: true });
    await fs.mkdir(path.join(req.workDir, 'op_host'), { recursive: true });
    await fs.mkdir(path.join(req.workDir, 'python'), { recursive: true });

    const overwrite = req.overwrite ?? true;
    const generatedFiles: string[] = [];
    for (const file of filesToWrite) {
      throwIfAborted(req.signal);
      const absPath = path.join(req.workDir, file.relPath);
      if (overwrite || !(await fileExists(absPath))) {
        await fs.writeFile(absPath, file.content, 'utf8');
      }
      generatedFiles.push(file.relPath);
    }

    return {
      ok: true,
      projectDir: req.workDir,
      operatorName: req.contract.operatorName,
      generatedFiles,
      kernelSourceRelPath: kernelRelPath,
      tilingHeaderRelPath: tilingRelPath,
      cmakeRelPath,
      durationMs: Math.max(1, this.now() - startedMs),
      message: `Initialized A5 (${this.npuArch} / ${this.socVersion}) Ascend C project for ${req.contract.operatorName}`,
    };
  }

  async build(req: BuildRequest): Promise<BuildResult> {
    throwIfAborted(req.signal);
    return this.withOperationDeadline(req.timeoutMs, () =>
      this.withRemoteWorkLock(req.workDir, () => this.buildUnlocked(req)),
    );
  }

  private async buildUnlocked(req: BuildRequest): Promise<BuildResult> {
    const startedMs = this.now();
    if (req.contract && isPythonCallableContract(req.contract)) {
      return this.buildPythonUnlocked(req, req.contract, startedMs);
    }
    const remoteDir = this.getRemoteWorkDir(req.workDir);
    const dirGuard = await this.ensureRemoteDirectoryUsable(remoteDir);
    if (!dirGuard.ok) {
      return {
        ok: false,
        exitCode: 125,
        durationMs: Math.max(1, this.now() - startedMs),
        ccacheHitRate: 0,
        diagnostics: [
          {
            severity: 'error',
            file: 'remote-workdir',
            code: 'REMOTE_JOB_QUARANTINED',
            message: dirGuard.reason,
          },
        ],
        rawLog: `[remote-quarantine] ${dirGuard.reason}`,
        failureSource: 'tool',
        toolFailure: { phase: 'build', reason: dirGuard.reason },
      };
    }

    // Every build publishes a fresh source snapshot. A plain tar overlay would leave
    // files that were deleted locally (for example `old.cpp`) visible to the toolchain.
    try {
      await this.syncDirectoryToRemote(req.workDir, remoteDir, {
        cleanRemote: true,
        timeoutMs: req.timeoutMs,
        signal: req.signal,
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        exitCode: 1,
        durationMs: Math.max(1, this.now() - startedMs),
        ccacheHitRate: 0,
        diagnostics: [
          {
            severity: 'error',
            file: 'remote-workdir',
            code: 'SOURCE_UPLOAD_FAILED',
            message: `Failed to upload candidate source snapshot: ${message}`,
          },
        ],
        rawLog: `[ssh-upload error] ${message}`,
        failureSource: 'tool',
        toolFailure: { phase: 'build', reason: `Failed to upload candidate source snapshot: ${message}` },
      };
    }

    const cleanStep = req.clean ? 'rm -rf build && ' : '';
    const extraCmakeArgs = (req.cmakeExtraArgs ?? [])
      .map((arg) => shellQuote(arg))
      .join(' ');
    const buildCmd = [
      this.remotePrelude(remoteDir, this.defaultDeviceId),
      `${cleanStep}cmake -S . -B build -DSOC_VERSION=${shellQuote(this.socVersion)}${extraCmakeArgs ? ` ${extraCmakeArgs}` : ''}`,
      'cmake --build build -j',
    ].join(' && ');

    let res: SshExecResult;
    try {
      res = await this.runRemoteBash(buildCmd, {
        cwd: req.workDir,
        timeoutMs: req.timeoutMs,
        signal: req.signal,
        isolate: true,
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw err;
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        exitCode: 127,
        durationMs: Math.max(1, this.now() - startedMs),
        ccacheHitRate: 0,
        diagnostics: [
          {
            severity: 'error',
            file: 'remote-build',
            code: 'SSH_EXEC_FAILED',
            message: `Candidate build SSH execution failed: ${message}`,
          },
        ],
        rawLog: `[ssh-executor error] ${message}`,
        failureSource: 'tool',
        toolFailure: { phase: 'build', reason: `Candidate build SSH execution failed: ${message}` },
      };
    }

    const diagnostics: BuildDiagnostic[] = parseBishengDiagnostics(res.stderr, res.stdout);
    const hasErrorDiag = diagnostics.some((d) => d.severity === 'error');
    let ok = res.exitCode === 0 && !hasErrorDiag;

    let artifactPath: string | undefined;
    let pullLog = '';
    if (ok) {
      try {
        const localArtifactPath = await this.pullVerifiedArtifact(
          `${remoteDir}/build/libmultiops_op.so`,
          'build/libmultiops_op.so',
          { workDir: req.workDir, timeoutMs: req.timeoutMs, signal: req.signal },
        );
        artifactPath = path.join(req.workDir, 'build', 'libmultiops_op.so');
        void localArtifactPath;
      } catch (err) {
        ok = false;
        const msg = err instanceof Error ? err.message : String(err);
        pullLog = `[ssh-artifact-pull error] Failed to pull libmultiops_op.so: ${msg}`;
        diagnostics.push({
          severity: 'error',
          file: 'build/libmultiops_op.so',
          code: 'ARTIFACT_PULL_FAILED',
          message: `Failed to pull compiled libmultiops_op.so to local workspace: ${msg}`,
        });
      }
    }

    const rawLog = [
      `[ssh-build target=${this.sshTarget} remoteDir=${remoteDir} arch=${this.npuArch} exit=${res.exitCode}]`,
      res.stdout,
      res.stderr,
      pullLog,
    ]
      .filter((s) => s.length > 0)
      .join('\n');

    const toolOnlyFailure =
      !ok &&
      diagnostics.some(
        (diagnostic) =>
          diagnostic.code === 'ARTIFACT_PULL_FAILED' ||
          diagnostic.code === 'SOURCE_UPLOAD_FAILED' ||
          diagnostic.code === 'REMOTE_JOB_QUARANTINED' ||
          diagnostic.code === 'SSH_EXEC_FAILED',
      );
    const transportFailure =
      res.timedOut === true || [124, 127, 255].includes(res.exitCode);
    const candidateDiagnostic = this.classifyBuildDiagnostics(diagnostics) === 'candidate';
    const failureSource =
      toolOnlyFailure || transportFailure || !candidateDiagnostic
        ? ('tool' as const)
        : ('candidate' as const);
    return {
      ok,
      exitCode: ok ? res.exitCode : (res.exitCode !== 0 ? res.exitCode : 1),
      durationMs: Math.max(1, this.now() - startedMs),
      ccacheHitRate: 0,
      ...(artifactPath ? { artifactPath } : {}),
      diagnostics,
      rawLog,
      ...(!ok
        ? {
            failureSource,
            ...(failureSource === 'tool'
              ? {
                  toolFailure: {
                    phase: 'build' as const,
                    reason: pullLog || diagnostics[0]?.message || 'build tool failure',
                  },
                }
              : {}),
          }
        : {}),
    };
  }

  private async buildPythonUnlocked(
    req: BuildRequest,
    contract: FrozenSpecContract,
    startedMs: number,
  ): Promise<BuildResult> {
    const entry = resolvePythonEntryPoint(contract);
    const sourceSha256 = await computePythonSourceSha256(req.workDir);
    if (sourceSha256 === undefined) {
      const message = `No Python kernel sources found under op_kernel/ (expected ${entry.sourceRelPath})`;
      return {
        ok: false,
        exitCode: 1,
        durationMs: Math.max(1, this.now() - startedMs),
        artifactKind: 'python-source',
        diagnostics: [{ severity: 'error', file: entry.sourceRelPath, code: 'SOURCE_NOT_FOUND', message }],
        rawLog: message,
        failureSource: 'candidate',
      };
    }
    const remoteDir = this.getRemoteWorkDir(req.workDir);
    const dirGuard = await this.ensureRemoteDirectoryUsable(remoteDir);
    if (!dirGuard.ok) {
      return {
        ok: false,
        exitCode: 125,
        durationMs: Math.max(1, this.now() - startedMs),
        artifactKind: 'python-source',
        diagnostics: [
          { severity: 'error', file: 'remote-workdir', code: 'REMOTE_JOB_QUARANTINED', message: dirGuard.reason },
        ],
        rawLog: `[remote-quarantine] ${dirGuard.reason}`,
        failureSource: 'tool',
        toolFailure: { phase: 'build', reason: dirGuard.reason },
      };
    }
    try {
      await this.syncDirectoryToRemote(req.workDir, remoteDir, {
        cleanRemote: true,
        timeoutMs: req.timeoutMs,
        signal: req.signal,
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw err;
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        exitCode: 1,
        durationMs: Math.max(1, this.now() - startedMs),
        artifactKind: 'python-source',
        diagnostics: [
          { severity: 'error', file: 'remote-workdir', code: 'SOURCE_UPLOAD_FAILED', message },
        ],
        rawLog: `[ssh-upload error] ${message}`,
        failureSource: 'tool',
        toolFailure: { phase: 'build', reason: `Failed to upload candidate source snapshot: ${message}` },
      };
    }
    const runtime = this.resolveLanguageRuntime(contract, req.runtimeProfileId, req.languageOptions);
    const checkScript = [
      'import importlib.util, os, sys',
      'root = os.getcwd()',
      'for p in (os.path.join(root, "op_kernel"), root):',
      '    if p not in sys.path:',
      '        sys.path.insert(0, p)',
      `path = os.path.join(root, ${JSON.stringify(entry.sourceRelPath)})`,
      'if not os.path.isfile(path):',
      `    raise SystemExit("SOURCE_NOT_FOUND: ${entry.sourceRelPath.replace(/"/g, '\\"')}")`,
      'spec = importlib.util.spec_from_file_location("_multiops_build_check", path)',
      'if spec is None or spec.loader is None:',
      '    raise SystemExit("SOURCE_IMPORT_FAILED: cannot create import spec")',
      'mod = importlib.util.module_from_spec(spec)',
      'sys.modules[spec.name] = mod',
      'spec.loader.exec_module(mod)',
      `fn = getattr(mod, ${JSON.stringify(entry.symbol)}, None)`,
      'if not callable(fn):',
      `    raise SystemExit("ENTRY_POINT_MISSING: ${entry.symbol} is not defined as a callable")`,
      'print("__MULTIOPS_BUILD_OK__")',
    ].join('\n');
    const cmd = [
      this.buildPythonRuntimePrelude({
        runtime,
        contract,
        ...(req.languageOptions ? { languageOptions: req.languageOptions } : {}),
        remoteDir,
        deviceId: this.defaultDeviceId,
      }),
      `${shellQuote(runtime.pythonBin)} -m py_compile ${shellQuote(entry.sourceRelPath)}`,
      `${shellQuote(runtime.pythonBin)} -c ${shellQuote(checkScript)}`,
    ].join(' && ');
    let res: SshExecResult;
    try {
      res = await this.runRemoteBash(cmd, {
        cwd: req.workDir,
        timeoutMs: req.timeoutMs,
        signal: req.signal,
        isolate: true,
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw err;
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        exitCode: 127,
        durationMs: Math.max(1, this.now() - startedMs),
        artifactKind: 'python-source',
        diagnostics: [{ severity: 'error', file: 'remote-build', code: 'SSH_EXEC_FAILED', message }],
        rawLog: `[ssh-executor error] ${message}`,
        failureSource: 'tool',
        toolFailure: { phase: 'build', reason: `Python build check SSH execution failed: ${message}` },
      };
    }
    const combined = `${res.stdout}\n${res.stderr}`;
    const ok = res.exitCode === 0 && res.stdout.includes('__MULTIOPS_BUILD_OK__');
    const dependencyMissing =
      /ModuleNotFoundError: No module named ['"](tilelang|torch_npu|torch|torch_npu\.npu|tilelang\.language)/.test(combined) ||
      /No such file or directory: ['"]?.*(env\.sh|python)/.test(combined) ||
      res.exitCode === 127;
    const transportFailure = res.timedOut === true || [124, 255].includes(res.exitCode);
    const failureSource = dependencyMissing || transportFailure ? ('tool' as const) : ('candidate' as const);
    const diagnostics: BuildDiagnostic[] = [];
    if (!ok) {
      const summary =
        combined
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
          .slice(-6)
          .join('\n') || `python build check exited with code ${res.exitCode}`;
      diagnostics.push({
        severity: 'error',
        file: entry.sourceRelPath,
        code: dependencyMissing ? 'PYTHON_DEPENDENCY_MISSING' : 'PYTHON_SOURCE_INVALID',
        message: summary,
      });
    }
    return {
      ok,
      exitCode: ok ? res.exitCode : res.exitCode !== 0 ? res.exitCode : 1,
      durationMs: Math.max(1, this.now() - startedMs),
      artifactKind: 'python-source',
      sourceSha256,
      artifactPath: path.join(req.workDir, entry.sourceRelPath),
      diagnostics,
      rawLog: [
        `[ssh-python-build target=${this.sshTarget} remoteDir=${remoteDir} runtime=${runtime.runtimeFingerprint} exit=${res.exitCode}]`,
        res.stdout,
        res.stderr,
      ]
        .filter((s) => s.length > 0)
        .join('\n'),
      ...(!ok
        ? {
            failureSource,
            ...(failureSource === 'tool'
              ? { toolFailure: { phase: 'build' as const, reason: diagnostics[0]?.message ?? 'python build tool failure' } }
              : {}),
          }
        : {}),
    };
  }

  private async probeRemoteAbi(
    remoteSoPath: string,
    req: {
      remoteCwd: string;
      localCwd: string;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<{ ok: true; abiVersion: 1 | 2 } | { ok: false; reason: string }> {
    const probe =
      `import ctypes,json,sys\n` +
      `lib=ctypes.CDLL(sys.argv[1])\n` +
      `v=int(lib.multiops_abi_version()) if hasattr(lib,'multiops_abi_version') else 0\n` +
      `print('__MULTIOPS_ABI__'+json.dumps({'v':v}))\n`;
    // The remote shell must only see remote paths; the local spawn cwd is separate.
    const cmd = [
      this.buildCannEnvPrefix(),
      `cd ${shellQuote(req.remoteCwd)}`,
      `${shellQuote(this.pythonBin)} -c ${shellQuote(probe)} ${shellQuote(remoteSoPath)}`,
    ].join(' && ');
    const res = await this.runRemoteBashSafe(cmd, {
      cwd: req.localCwd,
      timeoutMs: req.timeoutMs,
      signal: req.signal,
      isolate: true,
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
        // A missing symbol is only acceptable for an explicitly declared legacy project.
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

  /**
   * Shared compiler-diagnostic attribution for ordinary and trusted driver builds.
   * Missing SDK/CANN headers are tool faults; real Ascend C API/template/type errors at a
   * candidate source line are candidate faults.
   */
  private classifyBuildDiagnostics(diagnostics: readonly BuildDiagnostic[]): 'candidate' | 'tool' {
    const isSdkHeaderPath = (missingPath: string): boolean => {
      const base = missingPath
        .replaceAll(String.fromCharCode(92), '/')
        .split('/')
        .pop()
        ?.toLowerCase() ?? '';
      return (
        /^(?:kernel_operator|aclnn|acl|ascend|ascendc|tikcpp)/.test(base) ||
        /^lib(?:ascend|acl|nnopbase)/.test(base)
      );
    };
    const missingSdkHeader = diagnostics.some((diagnostic) => {
      if (diagnostic.severity !== 'error') {
        return false;
      }
      const message = diagnostic.message;
      if (
        /cannot find -l/i.test(message) ||
        /undefined reference to .*(?:acl|ascend)/i.test(message)
      ) {
        return true;
      }
      const missing = /(?:fatal error:\s*)?['"]([^'"]+)['"]\s*(?:file not found|No such file or directory)|No such file or directory:?\s*['"]?([^'"\s]+)/i.exec(
        message,
      );
      const missingPath = missing?.[1] ?? missing?.[2];
      return missingPath !== undefined && isSdkHeaderPath(missingPath);
    });
    if (missingSdkHeader) {
      return 'tool';
    }
    const candidateSourceError = diagnostics.some(
      (diagnostic) =>
        diagnostic.severity === 'error' &&
        diagnostic.line !== undefined &&
        diagnostic.line > 0 &&
        /(?:^|[\/])(?:op_kernel|op_host)[\/]/i.test(diagnostic.file),
    );
    return candidateSourceError ? 'candidate' : 'tool';
  }

  /**
   * A local `.build-meta.json` is not enough: verify in one remote command that the
   * registered binaries still exist with the exact bytes and that harness files are ready.
   * A remote miss forces rebuild; an SSH failure is a distinct tool error.
   */
  private async remoteDriverCacheState(
    remoteRoot: string,
    layout: RunnerDriverLayout,
    meta: { soSha256: string; sanitizerSoSha256: string },
    params: { workDir: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<'hit' | 'miss' | 'error'> {
    const soPath = `${remoteRoot}/${layout.soRel}`;
    const sanPath = `${remoteRoot}/${layout.sanSoRel}`;
    const script = [
      `so_sha=$(sha256sum ${shellQuote(soPath)} 2>/dev/null | awk '{print $1}')`,
      `san_sha=$(sha256sum ${shellQuote(sanPath)} 2>/dev/null | awk '{print $1}')`,
      `printf '__MULTIOPS_CACHE_SHA__so=%s san=%s\n' "$so_sha" "$san_sha"`,
      `if find ${shellQuote(remoteRoot)} -maxdepth 3 -name 'verify_double_golden.*' -print -quit | grep -q . && find ${shellQuote(remoteRoot)} -maxdepth 3 -name 'verify_worker.*' -print -quit | grep -q . && find ${shellQuote(remoteRoot)} -maxdepth 4 -name '*stream*sync*.py' -print -quit | grep -q . && find ${shellQuote(remoteRoot)} -maxdepth 3 -name 'remote_runner.*' -print -quit | grep -q . && test -x ${shellQuote(`${remoteRoot}/${layout.benchRel}`)} && test -x ${shellQuote(`${remoteRoot}/${layout.sanBenchRel}`)}; then printf '__MULTIOPS_CACHE_FILES__ready\n'; else printf '__MULTIOPS_CACHE_FILES__missing\n'; fi`,
    ].join('; ');
    const res = await this.runRemoteBashSafe(script, {
      cwd: params.workDir,
      timeoutMs: params.timeoutMs,
      signal: params.signal,
    });
    if (res.exitCode !== 0) {
      return 'error';
    }
    const match = /__MULTIOPS_CACHE_SHA__so=([a-f0-9]{64}) san=([a-f0-9]{64})/i.exec(
      res.stdout,
    );
    if (match === null) {
      const singleSha = res.stdout.trim();
      // Compatibility with legacy fake executors that answer the first sha256sum only.
      if (
        /^[a-f0-9]{64}$/i.test(singleSha) &&
        singleSha.toLowerCase() === meta.soSha256.toLowerCase() &&
        singleSha.toLowerCase() === meta.sanitizerSoSha256.toLowerCase()
      ) {
        return 'hit';
      }
      return 'miss';
    }
    const filesReady = res.stdout.includes('__MULTIOPS_CACHE_FILES__ready');
    return filesReady &&
      match[1]!.toLowerCase() === meta.soSha256.toLowerCase() &&
      match[2]!.toLowerCase() === meta.sanitizerSoSha256.toLowerCase()
      ? 'hit'
      : 'miss';
  }

  private async pullVerifiedArtifact(
    remotePath: string,
    localRel: string,
    params: { workDir: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<string> {
    const res = await this.runRemoteBashSafe(
      [
        `artifact_sha=$(sha256sum ${shellQuote(remotePath)} 2>/dev/null | awk '{print $1}')`,
        `if [ -z "$artifact_sha" ]; then exit 42; fi`,
        `printf '__MULTIOPS_ARTIFACT_SHA__%s\\n' "$artifact_sha" >&2`,
        `cat ${shellQuote(remotePath)}`,
      ].join('; '),
      { cwd: params.workDir, timeoutMs: params.timeoutMs, signal: params.signal },
    );
    if (res.exitCode !== 0) {
      throw new Error(`failed to retrieve ${remotePath}: ${res.stderr || 'missing'}`);
    }
    const remoteSha = /__MULTIOPS_ARTIFACT_SHA__([a-f0-9]{64})/i.exec(res.stderr)?.[1];
    const buf = res.stdoutBuffer;
    if (buf === undefined) {
      throw new Error(`failed to retrieve ${remotePath}: no binary stream`);
    }
    if (
      buf.length < 4 ||
      buf[0] !== 0x7f ||
      buf[1] !== 0x45 ||
      buf[2] !== 0x4c ||
      buf[3] !== 0x46
    ) {
      throw new Error(`downloaded ${remotePath} is not a valid ELF shared library`);
    }
    const localSha = createHash('sha256').update(buf).digest('hex');
    if (remoteSha === undefined || localSha !== remoteSha.toLowerCase()) {
      throw new Error(
        `downloaded ${remotePath} SHA-256 mismatch (remote=${remoteSha ?? 'missing'}, local=${localSha})`,
      );
    }
    const localPath = path.join(params.workDir, localRel);
    await fs.mkdir(path.dirname(localPath), { recursive: true });
    const tempPath = `${localPath}.download-${process.pid}-${Date.now()}`;
    try {
      await fs.writeFile(tempPath, buf);
      await fs.rename(tempPath, localPath);
    } finally {
      await fs.rm(tempPath, { force: true }).catch(() => undefined);
    }
    return localSha;
  }

  private async buildRunnerDriver(params: {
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
    | { ok: true; layout: RunnerDriverLayout; abiVersion: 1 | 2; remoteRoot: string }
    | {
        ok: false;
        reason: string;
        layout: RunnerDriverLayout;
        source: 'candidate' | 'tool';
        phase?: 'compile' | 'build' | 'configure' | 'abi' | 'upload';
        exitCode?: number;
        diagnostics?: BuildDiagnostic[];
      }
  > {
    const guardLayout = runnerDriverLayout(params.workDir);
    const dirGuard = await this.ensureRemoteDirectoryUsable(
      this.getRemoteWorkDir(params.workDir),
    );
    if (!dirGuard.ok) {
      return { ok: false, layout: guardLayout, source: 'tool', reason: dirGuard.reason };
    }
    const sourceSha256 = await computeSourceSetSha256(params.sourceDir);
    const manifestSha256 =
      params.manifestSha256 ??
      (await sha256OfFile(path.join(params.workDir, 'frozen', 'manifest.sha256')));
    const cacheLayout = runnerDriverLayout(params.workDir);
    const toolchainSignature = [
      this.socVersion,
      this.npuArch,
      this.cannEnvScript,
      this.pythonBin,
      this.legacyAbiV1 ? 'legacy-v1' : 'auto-abi',
    ].join('|');
    const buildKey = computeRunnerDriverBuildKey({
      sourceSha256,
      manifestSha256,
      generatorVersion: RUNNER_DRIVER_GENERATOR_VERSION,
      toolchainSignature,
    });
    // The trusted driver cache is keyed by content and worktree, and lives outside the
    // candidate source snapshot. A cold build for another worktree with the same source
    // and manifest therefore cannot delete an active verifier's .so/frozen/prof output.
    const worktreeKey = createHash('sha256')
      .update(path.resolve(params.workDir))
      .digest('hex')
      .slice(0, 12);
    const remoteRoot = `${this.remoteWorkRoot}/.trusted-drivers/${worktreeKey}/${buildKey}`;
    const existing = await readBuildMeta(params.workDir, buildKey);
    if (existing !== undefined) {
      const cacheLayout = runnerDriverLayout(params.workDir);
      await writeRunnerDriverArtifacts(cacheLayout, params.contract, params.manifest, existing.abiVersion, {
        warmupRuns: params.warmupRuns,
        repeatRuns: params.repeatRuns,
      });
      const currentHarness = await computeDriverHarnessSha256(cacheLayout);
      if (currentHarness === existing.harnessSha256) {
        const cacheState = await this.remoteDriverCacheState(
          remoteRoot,
          cacheLayout,
          existing,
          params,
        );
        if (cacheState === 'hit') {
          return { ok: true, layout: cacheLayout, abiVersion: existing.abiVersion, remoteRoot };
        }
        if (cacheState === 'error') {
          return {
            ok: false,
            layout: cacheLayout,
            source: 'tool',
            reason: 'trusted driver cache check failed over SSH',
          };
        }
      }
    }
    const layout = await assembleRunnerDriver({
      workDir: params.workDir,
      sourceDir: params.sourceDir,
      contract: params.contract,
      manifest: params.manifest,
      npuArch: this.npuArch,
      npuSoc: this.socVersion,
    });
    const remoteDriver = `${remoteRoot}/${layout.relRoot}`;
    const sync = async (): Promise<void> => {
      await this.syncDirectoryToRemote(layout.absRoot, remoteDriver, {
        cleanRemote: true,
        timeoutMs: params.timeoutMs,
        signal: params.signal,
      });
    };
    try {
      await sync();
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw err;
      return {
        ok: false,
        layout,
        source: 'tool',
        reason: `trusted driver snapshot upload failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const classifyCompileDiagnostics = (output: string): 'candidate' | 'tool' =>
      this.classifyBuildDiagnostics(parseBishengDiagnostics(output, ''));

    // Phase 1: one SSH call performs configure, the library-only build and the ABI probe.
    const abiProbe =
      `import ctypes,json,sys\n` +
      `lib=ctypes.CDLL(sys.argv[1])\n` +
      `v=int(lib.multiops_abi_version()) if hasattr(lib,'multiops_abi_version') else 0\n` +
      `print('__MULTIOPS_ABI__'+json.dumps({'v':v}))\n`;
    const phase1 = await this.runRemoteBashSafe(
      [
        this.remotePrelude(remoteRoot),
        `printf '__MULTIOPS_PHASE_CONFIGURE__\n'`,
        `cmake -S ${shellQuote(layout.relRoot)} -B ${shellQuote(`${layout.relRoot}/build`)} -DSOC_VERSION=${shellQuote(this.socVersion)} || exit $?`,
        `printf '__MULTIOPS_PHASE_BUILD__\n'`,
        `cmake --build ${shellQuote(`${layout.relRoot}/build`)} -j --target multiops_op || exit $?`,
        `printf '__MULTIOPS_PHASE_ABI__\n'`,
        `${shellQuote(this.pythonBin)} -c ${shellQuote(abiProbe)} ${shellQuote(`${remoteDriver}/build/libmultiops_op.so`)}`,
      ].join('\n'),
      { cwd: params.workDir, timeoutMs: params.timeoutMs, signal: params.signal, isolate: true },
    );
    if (phase1.exitCode !== 0) {
      const abiPhase = phase1.stdout.includes('__MULTIOPS_PHASE_ABI__');
      const buildPhase = phase1.stdout.includes('__MULTIOPS_PHASE_BUILD__');
      const phase = abiPhase ? 'abi' : buildPhase ? 'build' : 'configure';
      const transportFailure =
        phase1.timedOut === true || [124, 127, 255].includes(phase1.exitCode);
      const output = `${phase1.stderr}\n${phase1.stdout}`;
      const diagnostics = parseBishengDiagnostics(output, '');
      const source =
        phase === 'build' && !transportFailure
          ? this.classifyBuildDiagnostics(diagnostics)
          : 'tool';
      return {
        ok: false,
        layout,
        source,
        phase: source === 'candidate' ? 'compile' : phase === 'build' ? 'build' : phase,
        exitCode: phase1.exitCode,
        diagnostics,
        reason: `runner-owned clean build failed (${phase}, exit=${phase1.exitCode}): ${(phase1.stderr || phase1.stdout).slice(0, 800)}`,
      };
    }
    const abiMatch = /__MULTIOPS_ABI__(\{[^\n]*\})/.exec(phase1.stdout);
    if (abiMatch === null) {
      return {
        ok: false,
        layout,
        source: 'tool',
        reason: `ABI probe failed: ${(phase1.stderr || phase1.stdout).slice(0, 400)}`,
      };
    }
    let abiVersion: 1 | 2;
    try {
      const parsed = JSON.parse(abiMatch[1]!) as { v?: number };
      if (parsed.v === 0) {
        if (!this.legacyAbiV1) {
          return {
            ok: false,
            layout,
            source: 'tool',
            reason:
              'library exports no multiops_abi_version and the project is not declared as a legacy RmsNorm v1 project',
          };
        }
        abiVersion = 1;
      } else if (parsed.v === 1 || parsed.v === 2) {
        abiVersion = parsed.v;
      } else {
        return {
          ok: false,
          layout,
          source: 'tool',
          reason: `unknown ABI version ${String(parsed.v)}; explicit v1/v2 required`,
        };
      }
    } catch (err) {
      return {
        ok: false,
        layout,
        source: 'tool',
        reason: `ABI probe JSON invalid: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    try {
      await writeRunnerDriverArtifacts(layout, params.contract, params.manifest, abiVersion, {
        warmupRuns: params.warmupRuns,
        repeatRuns: params.repeatRuns,
      });
    } catch (err) {
      return {
        ok: false,
        layout,
        source: 'tool',
        reason: `legacy ABI v1 contract is not supported (ABI ${abiVersion}): ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    try {
      await sync();
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw err;
      return {
        ok: false,
        layout,
        source: 'tool',
        reason: `trusted driver harness upload failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    // Phase 2: one SSH call configures and builds both the normal and sanitizer harnesses.
    const phase2 = await this.runRemoteBashSafe(
      [
        this.remotePrelude(remoteRoot),
        `printf '__MULTIOPS_PHASE_NORMAL_CONFIGURE__\n'`,
        `cmake -S ${shellQuote(layout.relRoot)} -B ${shellQuote(`${layout.relRoot}/build`)} -DSOC_VERSION=${shellQuote(this.socVersion)} || exit $?`,
        `printf '__MULTIOPS_PHASE_NORMAL_BUILD__\n'`,
        `cmake --build ${shellQuote(`${layout.relRoot}/build`)} -j || exit $?`,
        `printf '__MULTIOPS_PHASE_SAN_CONFIGURE__\n'`,
        `cmake -S ${shellQuote(layout.relRoot)} -B ${shellQuote(`${layout.relRoot}/build_san`)} -DSOC_VERSION=${shellQuote(this.socVersion)} -DENABLE_SANITIZER=ON || exit $?`,
        `printf '__MULTIOPS_PHASE_SAN_BUILD__\n'`,
        `cmake --build ${shellQuote(`${layout.relRoot}/build_san`)} -j`,
      ].join('\n'),
      { cwd: params.workDir, timeoutMs: params.timeoutMs, signal: params.signal, isolate: true },
    );
    if (phase2.exitCode !== 0) {
      const sanitizerPhase =
        phase2.stdout.includes('__MULTIOPS_PHASE_SAN_CONFIGURE__') ||
        phase2.stdout.includes('__MULTIOPS_PHASE_SAN_BUILD__');
      const transportFailure =
        phase2.timedOut === true || [124, 127, 255].includes(phase2.exitCode);
      const output = `${phase2.stderr}\n${phase2.stdout}`;
      const diagnostics = parseBishengDiagnostics(output, '');
      const source =
        !sanitizerPhase && !transportFailure
          ? this.classifyBuildDiagnostics(diagnostics)
          : 'tool';
      return {
        ok: false,
        layout,
        source,
        phase: source === 'candidate' ? 'compile' : 'build',
        exitCode: phase2.exitCode,
        diagnostics,
        reason: `ABI ${abiVersion} host ${sanitizerPhase ? 'sanitizer ' : ''}build failed (exit=${phase2.exitCode}): ${(phase2.stderr || phase2.stdout).slice(0, 800)}`,
      };
    }

    let normalSoSha: string;
    let sanSoSha: string;
    try {
      normalSoSha = await this.pullVerifiedArtifact(
        `${remoteDriver}/build/libmultiops_op.so`,
        layout.soRel,
        params,
      );
      sanSoSha = await this.pullVerifiedArtifact(
        `${remoteDriver}/build_san/libmultiops_op.so`,
        layout.sanSoRel,
        params,
      );
    } catch (err) {
      return {
        ok: false,
        layout,
        source: 'tool',
        reason: `failed to retrieve runner-built artifacts: ${err instanceof Error ? err.message : String(err)}`,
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
      abiVersion,
      soSha256: normalSoSha,
      sanitizerSoSha256: sanSoSha,
      builtAt: new Date().toISOString(),
    });
    return { ok: true, layout, abiVersion, remoteRoot };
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

  private runLocalTool(
    command: string,
    args: string[],
    timeoutMs: number,
  ): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      let settled = false;
      let stdout = '';
      let stderr = '';
      const child = spawn(command, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok, stdout, stderr });
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(false);
      }, timeoutMs);
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.once('error', (err) => {
        stderr += err.message;
        finish(false);
      });
      child.once('exit', (code) => finish(code === 0));
    });
  }

  async buildSealedRelease(
    req: BuildRequest,
    opts?: { stripDebug?: boolean },
  ): Promise<SealedBuildResult> {
    if (req.contract && isPythonCallableContract(req.contract)) {
      const entry = resolvePythonEntryPoint(req.contract);
      const build = await this.build({
        ...req,
        clean: true,
        useCcache: false,
      });
      if (!build.ok) {
        return {
          ok: false,
          sealKind: 'source-bundle',
          backendId: req.contract.executionPlan?.language.id ?? 'python',
          buildLog: build.rawLog,
          reason: build.toolFailure?.reason ?? 'Python source-bundle sealed build failed',
        };
      }
      const manifestSha256 =
        (await sha256OfFile(path.join(req.workDir, 'frozen', 'manifest.sha256'))) ??
        req.contract.frozenFiles.manifestSha256;
      const bundleResult = await buildPythonSealedBundleFromDir({
        sourceDir: req.workDir,
        contract: req.contract,
        manifestSha256,
      });
      if (!bundleResult.ok) {
        return {
          ok: false,
          sealKind: 'source-bundle',
          backendId: req.contract.executionPlan?.language.id ?? 'python',
          buildLog: build.rawLog,
          reason: bundleResult.reason,
        };
      }
      const bundlePath = path.join(req.workDir, 'build', 'multiops_sealed_source_bundle.json');
      await fs.mkdir(path.dirname(bundlePath), { recursive: true });
      await fs.writeFile(bundlePath, bundleResult.bytes);
      return {
        ok: true,
        sealKind: 'source-bundle',
        backendId: req.contract.executionPlan?.language.id ?? 'python',
        sourceManifestSha256: bundleResult.bundle.frozenManifestSha256,
        soPath: bundlePath,
        soSha256: bundleResult.sha256,
        soBytes: bundleResult.bytes.byteLength,
        abiVersion: 'python-callable-1',
        entryPoint: `${entry.sourceRelPath}::${entry.symbol}`,
        buildLog: `${build.rawLog}\n[sealed-build] kind=source-bundle sourceSha256=${bundleResult.bundle.sourceSha256}`,
      };
    }
    const build = await this.build({
      ...req,
      clean: req.clean ?? true,
      useCcache: false,
      cmakeExtraArgs: [
        ...(req.cmakeExtraArgs ?? []),
        '-DCMAKE_CXX_FLAGS=-O2 -g0',
        '-DENABLE_SANITIZER=OFF',
      ],
    });
    if (!build.ok || !build.artifactPath) {
      return {
        ok: false,
        buildLog: build.rawLog,
        reason: build.toolFailure?.reason ?? 'Sealed build did not produce libmultiops_op.so',
      };
    }
    let outputPath = build.artifactPath;
    let stripNote = 'stripDebug=skipped';
    if (opts?.stripDebug !== false) {
      const remoteDir = this.getRemoteWorkDir(req.workDir);
      const remoteOriginal = `${remoteDir}/build/libmultiops_op.so`;
      const remoteStripped = `${remoteDir}/build/libmultiops_op.sealed.so`;
      const stripRes = await this.runRemoteBashSafe(
        [
          this.buildCannEnvPrefix(),
          `cd ${shellQuote(`${remoteDir}/build`)}`,
          'if ! command -v llvm-strip >/dev/null 2>&1; then printf "__MULTIOPS_STRIP_UNAVAILABLE__\\n"; exit 0; fi',
          `cp ${shellQuote(remoteOriginal)} ${shellQuote(remoteStripped)}`,
          `llvm-strip --strip-debug ${shellQuote(remoteStripped)}`,
          `python3 -c ${shellQuote(`import ctypes; ctypes.CDLL(${JSON.stringify(remoteStripped)})`)}`,
          'printf "__MULTIOPS_STRIP_LOAD_OK__\\n"',
        ].join(' && '),
        {
          cwd: req.workDir,
          timeoutMs: Math.min(req.timeoutMs ?? 120_000, 120_000),
          signal: req.signal,
        },
      );
      if (
        stripRes.exitCode === 0 &&
        stripRes.stdout.includes('__MULTIOPS_STRIP_LOAD_OK__')
      ) {
        try {
          await this.pullVerifiedArtifact(
            remoteStripped,
            'build/libmultiops_op.sealed.so',
            {
              workDir: req.workDir,
              ...(req.timeoutMs ? { timeoutMs: req.timeoutMs } : {}),
              ...(req.signal ? { signal: req.signal } : {}),
            },
          );
          outputPath = path.join(req.workDir, 'build', 'libmultiops_op.sealed.so');
          stripNote = 'stripDebug=remote_applied_cdll_ok';
        } catch {
          stripNote = 'stripDebug=fallback_unstripped_pull_failed';
        }
      } else {
        stripNote = stripRes.stdout.includes('__MULTIOPS_STRIP_UNAVAILABLE__')
          ? 'stripDebug=fallback_llvm_strip_unavailable'
          : 'stripDebug=fallback_cdll_load_failed';
      }
      await this.runRemoteBashSafe(
        `rm -f ${shellQuote(remoteStripped)}`,
        { cwd: req.workDir, timeoutMs: 30_000 },
      ).catch(() => undefined);
    }
    const bytes = await fs.readFile(outputPath);
    const soSha256 = createHash('sha256').update(bytes).digest('hex');
    return {
      ok: true,
      soPath: outputPath,
      soSha256,
      soBytes: bytes.byteLength,
      abiVersion: '2',
      entryPoint: `${toSnakeCase(req.operatorName ?? 'operator')}_kernel`,
      buildLog: `${build.rawLog}\n[sealed-build] flags=-O2 -g0 ENABLE_SANITIZER=OFF ${stripNote}`,
    };
  }

  async inspectArtifact(
    soPath: string,
    opts?: { allowDisasm?: boolean },
  ): Promise<BinaryInspectionResult> {
    if (opts?.allowDisasm === false) {
      return buildWaivedBinaryInspection('Disassembly disabled by caller', 'none');
    }
    let bytes: Buffer;
    try {
      bytes = await fs.readFile(soPath);
    } catch {
      return buildWaivedBinaryInspection(`Artifact not found: ${soPath}`, 'none');
    }
    const sha = createHash('sha256').update(bytes).digest('hex');
    const remoteDir = `${this.remoteWorkRoot}/.inspect/${sha.slice(0, 16)}`;
    const remoteSo = `${remoteDir}/libmultiops_op.so`;
    const upload = await this.runRemoteBashSafe(`mkdir -p ${shellQuote(remoteDir)} && cat > ${shellQuote(remoteSo)}`, {
      cwd: path.dirname(soPath),
      stdin: bytes,
      timeoutMs: 120_000,
    });
    if (upload.exitCode !== 0) {
      return buildWaivedBinaryInspection(
        `Failed to stage artifact for inspection: ${upload.stderr.slice(0, 400)}`,
        'none',
      );
    }

    const disasmScript = [
      this.buildCannEnvPrefix(),
      `cd ${shellQuote(remoteDir)}`,
      'extracted="";',
      'if command -v msobjdump >/dev/null 2>&1; then',
      '  msobjdump --extract-elf libmultiops_op.so >/dev/null 2>&1 || true;',
      '  for cand in libmultiops_op.so.aicore.o *.aicore.o; do',
      '    if [ -f "$cand" ]; then extracted="$cand"; break; fi;',
      '  done;',
      'fi;',
      'if command -v msobjdump >/dev/null 2>&1 && msobjdump --help 2>&1 | grep -q -- "--sass" && [ -n "$extracted" ]; then',
      '  msobjdump --sass "$extracted"',
      'elif command -v llvm-objdump >/dev/null 2>&1; then',
      '  if [ -n "$extracted" ]; then llvm-objdump -d "$extracted"; else llvm-objdump -d libmultiops_op.so; fi',
      'else',
      '  echo __MULTIOPS_DISASM_UNAVAILABLE__',
      'fi',
    ].join('\n');
    const remote = await this.runRemoteBashSafe(disasmScript, {
      cwd: path.dirname(soPath),
      timeoutMs: 180_000,
    });
    await this.runRemoteBashSafe(`rm -rf ${shellQuote(remoteDir)}`, {
      cwd: path.dirname(soPath),
      timeoutMs: 30_000,
    }).catch(() => undefined);
    if (remote.stdout.includes('__MULTIOPS_DISASM_UNAVAILABLE__') || remote.exitCode !== 0) {
      return buildWaivedBinaryInspection(
        `msobjdump/llvm-objdump unavailable or failed on A5 host: ${remote.stderr.slice(0, 400)}`,
        'none',
      );
    }
    const parsed = parseAscendSassDisassembly(remote.stdout);
    if (parsed.totalInstructions === 0) {
      return buildWaivedBinaryInspection(
        `A5 disassembly produced no elf64-hiipu instructions: ${remote.stderr.slice(0, 400)}`,
        'none',
      );
    }
    return parsed;
  }

  private async benchmarkPythonAgainstSealed(
    req: ProfileRequest,
    sealed: SealedRef,
    opts?: { refInJob?: boolean; order?: Array<'ref' | 'candidate'> },
  ): Promise<ProfileResult & { paired: PairedBenchmarkResult }> {
    const deviceId = req.deviceEnv?.ASCEND_RT_VISIBLE_DEVICES ?? this.defaultDeviceId;
    const profile = await this.benchmarkAndProfile(req);
    const fallback = (refLatencyUs?: number): ProfileResult & { paired: PairedBenchmarkResult } => {
      const sorted = [...profile.samplesUs].sort((a, b) => a - b);
      const candidateLatencyUs =
        profile.primaryShapeLatencyUs ?? sorted[Math.floor(sorted.length / 2)] ?? 1;
      const refLatency = refLatencyUs ?? sealed.referenceLatencyUs ?? candidateLatencyUs * 1.05;
      const order = opts?.order ?? ['ref', 'candidate', 'candidate', 'ref'];
      return {
        ...profile,
        paired: {
          refLatencyUs: refLatency,
          candidateLatencyUs,
          ratio: refLatency / candidateLatencyUs,
          spreadPct: 0,
          order,
          refSamplesUs: order.filter((entry) => entry === 'ref').map(() => refLatency),
          candidateSamplesUs: order
            .filter((entry) => entry === 'candidate')
            .map(() => candidateLatencyUs),
          confirmed: false,
        },
      };
    };
    if (opts?.refInJob === false) {
      return fallback();
    }
    const localFrozen = req.frozenDirPath ?? path.join(req.workDir, 'frozen');
    const loaded = await this.loadFrozenManifest(
      localFrozen,
      req.workDir,
      req.contract,
      req.frozenDirPath !== undefined,
    );
    if (!loaded.ok) {
      return fallback();
    }
    if (sealed.sealKind !== 'source-bundle') {
      return fallback();
    }
    let sealedBytes: Buffer;
    try {
      sealedBytes = await fs.readFile(sealed.soPath);
    } catch {
      return fallback();
    }
    const bundleRead = readPythonSealedBundle(sealedBytes, sealed.soSha256);
    if (!bundleRead.ok) {
      return fallback();
    }
    const bundle = bundleRead.bundle;
    const currentManifestSha =
      (await sha256OfFile(path.join(localFrozen, 'manifest.sha256'))) ??
      req.contract.frozenFiles.manifestSha256;
    if (bundle.frozenManifestSha256 !== currentManifestSha) {
      return fallback();
    }
    const entry = resolvePythonEntryPoint(req.contract);
    const candidateSnapshot = path.join(
      req.workDir,
      '.multiops-runner',
      'python-driver',
      'snapshot',
    );
    const candidateSha = await computePythonSourceSha256(candidateSnapshot);
    const refDir = path.join(req.workDir, '.multiops-runner', 'sealed-ref-bundle');
    const extracted = await extractPythonSealedBundleToDir(bundle, refDir);
    if (candidateSha === undefined || !extracted.ok) {
      return fallback();
    }
    const refSha = await computePythonSourceSha256(extracted.sourceRoot);
    if (refSha !== bundle.sourceSha256) {
      return fallback();
    }
    const runtime = this.resolveLanguageRuntime(req.contract, req.runtimeProfileId, req.languageOptions);
    const key = createHash('sha256')
      .update(`${candidateSha}:${refSha}:${currentManifestSha}:${PYTHON_RUNNER_VERSION}`)
      .digest('hex')
      .slice(0, 16);
    const remoteRoot = `${this.getRemoteWorkDir(req.workDir)}/.python-paired/${key}`;
    const stageDir = path.join(req.workDir, '.multiops-runner', 'python-paired');
    const order = opts?.order ?? ['ref', 'candidate', 'candidate', 'ref'];
    const harnessOrder = order.map((entryName) => (entryName === 'ref' ? 'baseline' : 'candidate'));
    try {
      await fs.rm(stageDir, { recursive: true, force: true });
      await fs.mkdir(stageDir, { recursive: true });
      await fs.writeFile(
        path.join(stageDir, 'paired_bench.py'),
        buildPythonPairedBenchScript(req.contract, loaded.manifest, {
          order: harnessOrder as Array<'candidate' | 'baseline'>,
        }),
        'utf8',
      );
      await this.syncDirectoryToRemote(candidateSnapshot, `${remoteRoot}/candidate`, {
        cleanRemote: true,
        ...(req.timeoutMs ? { timeoutMs: req.timeoutMs } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
      });
      await this.syncDirectoryToRemote(extracted.sourceRoot, `${remoteRoot}/ref`, {
        cleanRemote: true,
        ...(req.timeoutMs ? { timeoutMs: req.timeoutMs } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
      });
      const upload = await this.runRemoteBashSafe(
        `mkdir -p ${shellQuote(remoteRoot)} && cat > ${shellQuote(`${remoteRoot}/paired_bench.py`)}`,
        {
          cwd: req.workDir,
          stdin: await fs.readFile(path.join(stageDir, 'paired_bench.py')),
          ...(req.timeoutMs ? { timeoutMs: req.timeoutMs } : {}),
          ...(req.signal ? { signal: req.signal } : {}),
        },
      );
      if (upload.exitCode !== 0) {
        return fallback();
      }
      const command = [
        this.buildPythonRuntimePrelude({
          runtime,
          contract: req.contract,
          ...(req.languageOptions ? { languageOptions: req.languageOptions } : {}),
          remoteDir: remoteRoot,
          deviceId,
        }),
        `${shellQuote(runtime.pythonBin)} ${shellQuote(`${remoteRoot}/paired_bench.py`)} --candidate-root candidate --candidate-entry ${shellQuote(entry.entryPoint)} --candidate-sha ${shellQuote(candidateSha)} --ref-root ref --ref-entry ${shellQuote(bundle.entryPoint)} --ref-sha ${shellQuote(refSha)} --cache-dir ${shellQuote(`${remoteRoot}/jit_cache`)} --warmup 2 --repeat 5 --require-npu`,
      ].join(' && ');
      const res = await this.runDeviceJob(
        deviceId,
        command,
        {
          cwd: req.workDir,
          remoteDir: this.getRemoteWorkDir(req.workDir),
          timeoutMs: req.timeoutMs,
          signal: req.signal,
          isolate: true,
        },
      );
      throwIfAborted(req.signal);
      const paired = (() => {
        try {
          const payload = extractMarkedJsonPayload(res.stdout) as {
            paired?: PairedBenchmarkResult;
            sourceSha256?: string;
            refSourceSha256?: string;
            device?: string;
          };
          if (
            payload.sourceSha256 !== candidateSha ||
            payload.refSourceSha256 !== refSha ||
            payload.device === 'cpu' ||
            !payload.paired ||
            payload.paired.refLatencyUs <= 0 ||
            payload.paired.candidateLatencyUs <= 0 ||
            payload.paired.refSamplesUs.length === 0 ||
            payload.paired.candidateSamplesUs.length === 0
          ) {
            return undefined;
          }
          return payload.paired;
        } catch {
          return undefined;
        }
      })();
      await this.runRemoteBashSafe(`rm -rf ${shellQuote(remoteRoot)}`, {
        cwd: req.workDir,
        timeoutMs: 30_000,
      }).catch(() => undefined);
      if (paired !== undefined) {
        return { ...profile, paired };
      }
      return fallback();
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw err;
      return fallback();
    }
  }

  async benchmarkAgainstSealed(
    req: ProfileRequest,
    sealed: SealedRef,
    opts?: { refInJob?: boolean; order?: Array<'ref' | 'candidate'> },
  ): Promise<ProfileResult & { paired: PairedBenchmarkResult }> {
    if (isPythonCallableContract(req.contract)) {
      return this.benchmarkPythonAgainstSealed(req, sealed, opts);
    }
    const sealedBytes = await fs.readFile(sealed.soPath);
    const actualSha = createHash('sha256').update(sealedBytes).digest('hex');
    if (actualSha !== sealed.soSha256) {
      throw new Error(
        `Sealed reference SHA-256 mismatch: expected ${sealed.soSha256}, got ${actualSha}`,
      );
    }
    const profile = await this.benchmarkAndProfile(req);

    if (opts?.refInJob !== false) {
      const remoteDir = this.getRemoteWorkDir(req.workDir);
      const remoteRef = `${remoteDir}/sealed_ref/libmultiops_op.so`;
      const staged = await this.runRemoteBashSafe(
        `mkdir -p ${shellQuote(path.posix.dirname(remoteRef))} && cat > ${shellQuote(remoteRef)} && chmod 444 ${shellQuote(remoteRef)}`,
        {
          cwd: req.workDir,
          stdin: sealedBytes,
          ...(req.timeoutMs ? { timeoutMs: req.timeoutMs } : {}),
          ...(req.signal ? { signal: req.signal } : {}),
        },
      );
      if (staged.exitCode === 0) {
        const remoteCandidate = `${remoteDir}/build/libmultiops_op.so`;
        // Paired latency phases need enough warmup and batched launches to amortize
        // host enqueue latency on short kernels; otherwise spreadPct stays dominated
        // by launch jitter even though the measurement itself is correct.
        const pairedWarmup = Math.max(5, req.warmupRuns ?? 5);
        const pairedRepeat = Math.max(50, req.repeatRuns ?? 50);
        const pairedCommand = [
          this.buildCannEnvPrefix(),
          `cd ${shellQuote(remoteDir)}`,
          `ref_sha=$(sha256sum ${shellQuote(remoteRef)} | awk '{print $1}')`,
          `if [ "$ref_sha" != ${shellQuote(sealed.soSha256)} ]; then exit 43; fi`,
          `./build/multiops_bench --warmup ${pairedWarmup} --repeat ${pairedRepeat} --artifact-path ${shellQuote(remoteCandidate)} --ref-so ${shellQuote(remoteRef)} --expect-ref-so-sha256 ${shellQuote(sealed.soSha256)} --paired`,
        ].join(' && ');
        const pairedRes = await this.runRemoteBashSafe(pairedCommand, {
          cwd: req.workDir,
          ...(req.timeoutMs ? { timeoutMs: req.timeoutMs } : {}),
          ...(req.signal ? { signal: req.signal } : {}),
        });
        const pairedLine = pairedRes.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line.includes('"paired"'));
        if (pairedLine) {
          try {
            const jsonStart = pairedLine.indexOf('{"paired"');
            const parsed = JSON.parse(
              jsonStart >= 0 ? pairedLine.slice(jsonStart) : pairedLine,
            ) as {
              paired: PairedBenchmarkResult;
            };
            if (
              parsed.paired &&
              parsed.paired.refLatencyUs > 0 &&
              parsed.paired.candidateLatencyUs > 0
            ) {
              return { ...profile, paired: parsed.paired };
            }
          } catch {
            // Fall through to confirmed:false compatibility evidence below.
          }
        }
        await this.runRemoteBashSafe(`rm -rf ${shellQuote(path.posix.dirname(remoteRef))}`, {
          cwd: req.workDir,
          timeoutMs: 30_000,
        }).catch(() => undefined);
      }
    }

    const sorted = [...profile.samplesUs].sort((a, b) => a - b);
    const candidateLatencyUs =
      profile.primaryShapeLatencyUs ??
      sorted[Math.floor(sorted.length / 2)] ??
      1;
    const refLatencyUs = sealed.referenceLatencyUs ?? candidateLatencyUs * 1.05;
    const order = opts?.order ?? ['ref', 'candidate', 'candidate', 'ref'];
    const paired: PairedBenchmarkResult = {
      refLatencyUs,
      candidateLatencyUs,
      ratio: refLatencyUs / candidateLatencyUs,
      spreadPct: 0,
      order,
      refSamplesUs: order.filter((entry) => entry === 'ref').map(() => refLatencyUs),
      candidateSamplesUs: order
        .filter((entry) => entry === 'candidate')
        .map(() => candidateLatencyUs),
      confirmed: false,
    };
    return { ...profile, paired };
  }

  async verifyAccuracyAndMemory(req: VerifyRequest): Promise<VerifyResult> {
    throwIfAborted(req.signal);
    return this.withOperationDeadline(req.timeoutMs, () =>
      this.withRemoteWorkLock(req.workDir, () => this.verifyAccuracyAndMemoryUnlocked(req)),
    );
  }

  private async verifyAccuracyAndMemoryUnlocked(req: VerifyRequest): Promise<VerifyResult> {
    const startedMs = this.now();
    if (isPythonCallableContract(req.contract)) {
      return this.verifyPythonUnlocked(req, startedMs);
    }
    const guardRemoteDir = this.getRemoteWorkDir(req.workDir);
    const dirGuard = await this.ensureRemoteDirectoryUsable(guardRemoteDir);
    if (!dirGuard.ok) {
      return {
        ok: false,
        accuracy: emptyAccuracyResult(dirGuard.reason),
        sanitizer: {
          passed: false,
          zeroError: false,
          issueCount: 1,
          issues: [{ kind: 'other', message: dirGuard.reason }],
          rawSummary: dirGuard.reason,
          completed: false,
          executedCaseIds: [],
        },
        achievedRung: 'rung2_full_verify',
        durationMs: Math.max(1, this.now() - startedMs),
        rawLog: `[remote-quarantine] ${dirGuard.reason}`,
        toolFailure: { reason: dirGuard.reason },
        failureSource: 'tool',
      };
    }
    const deviceId = req.deviceEnv?.ASCEND_RT_VISIBLE_DEVICES ?? this.defaultDeviceId;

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
        accuracy: { ...emptyAccuracyResult(loaded.reason), abiVersion: undefined },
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

    const built = await this.buildRunnerDriver({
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
        ...(built.source === 'tool' ? { toolFailure: { reason: built.reason } } : {}),
        failureSource: built.source,
        ...(built.phase !== undefined
          ? {
              failurePhase:
                built.phase === 'compile'
                  ? ('compile' as const)
                  : built.phase === 'build'
                    ? ('build' as const)
                    : ('build' as const),
            }
          : {}),
        ...(built.diagnostics !== undefined ? { compileDiagnostics: built.diagnostics } : {}),
        ...(built.exitCode !== undefined ? { failureExitCode: built.exitCode } : {}),
      };
    }
    const { layout, abiVersion, remoteRoot } = built;
    const remoteDir = this.getRemoteWorkDir(req.workDir);
    const remoteSo = `${remoteRoot}/${layout.soRel}`;

    if (await fileExists(localFrozen)) {
      try {
        await this.syncDirectoryToRemote(localFrozen, `${remoteRoot}/frozen`, {
          cleanRemote: true,
          timeoutMs: req.timeoutMs,
          signal: req.signal,
        });
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') throw err;
        const reason = `frozen directory upload failed: ${err instanceof Error ? err.message : String(err)}`;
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
          rawLog: `[ssh-sync error] ${reason}`,
          toolFailure: { reason },
          failureSource: 'tool',
        };
      }
    }

    const expectedSoSha256 = await sha256OfFile(path.join(req.workDir, layout.soRel));
    const expectedManifestSha256 = await sha256OfFile(
      path.join(localFrozen, 'manifest.sha256'),
    );
    const requiredIdentity = req.expectedArtifactIdentity;
    if (requiredIdentity !== undefined) {
      const actualSourceSha = await computeSourceSetSha256(req.workDir);
      const actualSanSha = await sha256OfFile(path.join(req.workDir, layout.sanSoRel));
      const identityMismatch =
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
      if (identityMismatch) {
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
    const expectationFlags = [
      expectedSoSha256 !== undefined ? ` --expect-so-sha256 ${expectedSoSha256}` : '',
      expectedManifestSha256 !== undefined
        ? ` --expect-frozen-sha256 ${expectedManifestSha256}`
        : '',
      ' --require-npu',
    ].join('');
    const verifyFlags = isSmoke ? ' --smoke-only --max-cases 2' : '';
    const remoteSanSo = `${remoteRoot}/${layout.sanSoRel}`;
    const expectedSanShaForRun =
      req.expectedArtifactIdentity?.sanitizerArtifactSha256 ??
      (await sha256OfFile(path.join(req.workDir, layout.sanSoRel)));
    const goldenScript = [
      this.remotePrelude(remoteRoot, deviceId),
      ...(!skipSanitizer
        ? [
            `pre_san_sha=$(sha256sum ${shellQuote(remoteSanSo)} 2>/dev/null | awk '{print $1}')`,
            `printf '__MULTIOPS_SAN_PRE_SHA__%s\n' "$pre_san_sha" >&2`,
          ]
        : []),
      `${shellQuote(this.pythonBin)} ${layout.verifierRel} --work-dir . --frozen-dir ./frozen --worker-script ${layout.workerRel} --so ${shellQuote(remoteSo)} --abi-version ${abiVersion} --isolation-command ${shellQuote(JSON.stringify(this.workerIsolationCommand))}${expectationFlags}${verifyFlags}`,
    ].join('\n');
    // The trusted verifier parent runs outside the candidate domain and only the worker
    // subprocess is launched through the isolation command.
    const pyRes = await this.runDeviceJob(deviceId, goldenScript, {
      cwd: req.workDir,
      timeoutMs: req.timeoutMs,
      signal: req.signal,
      remoteDir,
    });
    throwIfAborted(req.signal);
    const preSanSha = /__MULTIOPS_SAN_PRE_SHA__([a-f0-9]*)/i.exec(pyRes.stderr)?.[1] ?? '';

    let accuracy: AccuracyResult;
    let accuracyToolFailure = false;
    let accuracyFailureReason: string | undefined;
    let executedCaseIds = extractExecutedCaseIds(pyRes.stdout);
    if (pyRes.exitCode !== 0) {
      accuracyToolFailure = true;
      accuracyFailureReason = pyRes.stderr.includes('quarantined')
        ? pyRes.stderr.trim()
        : `Double-golden driver exited with code ${pyRes.exitCode}`;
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
    // The child reports the artifact and frozen manifest it actually used; the parent
    // independently re-hashes both and refuses any mismatch.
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
    // Result rows must match the claimed execution one-for-one; a non-empty executed list
    // with zero accuracy rows is a tooling defect.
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
      sanExitCode = 0;
    } else {
      // The pre-run sanitizer SHA was checked in the same device job as the verifier;
      // a mismatch stops before any mssanitizer command is issued.
      if (expectedSanShaForRun === undefined || preSanSha !== expectedSanShaForRun) {
        sanitizerToolFailure = true;
        sanitizerFailureReason = `sanitizer artifact SHA-256 ${preSanSha || 'missing'} does not match the registered ${expectedSanShaForRun ?? 'missing'} value before execution`;
        sanitizer = {
          passed: false,
          zeroError: false,
          issueCount: 1,
          issues: [{ kind: 'other', message: sanitizerFailureReason }],
          rawSummary: sanitizerFailureReason,
          completed: false,
          executedCaseIds: [],
        };
        sanLog = `[ssh-mssanitizer preflight] ${sanitizerFailureReason}`;
      } else {
        const sanScript = [
          this.remotePrelude(remoteRoot, deviceId),
          `mssanitizer -t memcheck -- ${layout.sanBenchRel} --warmup 0 --repeat 1 --case-ids ${shellQuote(expectedCaseIds.join(','))} --artifact-path ${shellQuote(remoteSanSo)}`,
          `san_rc=$?`,
          `post_sha=$(sha256sum ${shellQuote(remoteSanSo)} 2>/dev/null | awk '{print $1}')`,
          `printf '__MULTIOPS_SAN_POST_SHA__%s\n' "$post_sha" >&2`,
          `printf '__MULTIOPS_SAN_RC__%s\n' "$san_rc" >&2`,
          `exit $san_rc`,
        ].join('\n');
        const sanRes = await this.runDeviceJob(deviceId, sanScript, {
          cwd: req.workDir,
          timeoutMs: req.timeoutMs,
          signal: req.signal,
          isolate: true,
          remoteDir,
        });
        throwIfAborted(req.signal);
        sanExitCode = sanRes.exitCode;
        const sanCombined = `${sanRes.stdout}
${sanRes.stderr}`;
        sanLog = `[ssh-mssanitizer NPU=${deviceId} exit=${sanRes.exitCode}]
${sanCombined}`;
        const postSanSha = /__MULTIOPS_SAN_POST_SHA__([a-f0-9]*)/i.exec(sanRes.stderr)?.[1] ?? '';
        const sanitizerRan = /__MULTIOPS_SAN_POST_SHA__/.test(sanRes.stderr);
        const parsedSan = parseMsSanitizerReport(sanCombined);
        const parsedCases = extractExecutedCaseIds(sanCombined);
        const artifactLine = /multiops_bench ok .*?abi=(\d+)\s+artifact=(\S+)/.exec(sanCombined);
        if (artifactLine === null) {
          sanitizerToolFailure = true;
          sanitizerFailureReason = 'sanitizer binary did not report its loaded artifact path and ABI';
        } else if (Number(artifactLine[1]) !== abiVersion || artifactLine[2] !== remoteSanSo) {
          sanitizerToolFailure = true;
          sanitizerFailureReason = `sanitizer binary reported ABI=${artifactLine[1]} artifact=${artifactLine[2]}, expected ABI ${abiVersion} ${remoteSanSo}`;
        } else if (!sanitizerRan || postSanSha !== expectedSanShaForRun) {
          sanitizerToolFailure = true;
          sanitizerFailureReason = `sanitizer loaded artifact SHA-256 ${postSanSha || 'unknown'} does not match the runner-built sanitizer library`;
        }
        sanitizer = {
          ...parsedSan,
          ...(parsedCases.length > 0 ? { executedCaseIds: parsedCases } : {}),
        };
        const completed = parsedSan.completed === true;
        const completedSummary = parsedSan.completedSummary;
        const sanCovers = expectedCaseIds.every((id) => parsedCases.includes(id));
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
            issueCount:
              sanitizer.issueCount > 0
                ? sanitizer.issueCount
                : sanitizerToolFailure
                  ? Math.max(1, sanitizer.issueCount)
                  : sanitizer.issueCount,
            issues:
              sanitizer.issues.length > 0
                ? sanitizer.issues
                : [
                    {
                      kind: 'other',
                      message: `${sanitizerFailureReason}: ${sanRes.stderr || sanRes.stdout}`.trim(),
                    },
                  ],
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

    const artifactSha256 = await sha256OfFile(path.join(req.workDir, layout.soRel));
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
        manifestSha256: expectedManifestSha256 ?? req.contract.frozenFiles.manifestSha256,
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
        manifestSha256: expectedManifestSha256 ?? req.contract.frozenFiles.manifestSha256,
        toolFailure: sanitizerToolFailure,
        ...(sanitizerFailureReason !== undefined ? { failureReason: sanitizerFailureReason } : {}),
        ...(sanitizer.completedSummary !== undefined
          ? { completedSummary: sanitizer.completedSummary }
          : {}),
      },
    };

    const rawLog = [
      `[ssh-double-golden NPU=${deviceId} rung=${achievedRung} abi=${abiVersion} exit=${pyRes.exitCode}]`,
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

  private formatVerifierFailureDiagnostics(pyRes: SshExecResult): string {
    if (!pyRes.timedOut && pyRes.exitCode === 0) {
      return '';
    }
    const stderrTail = pyRes.stderr.trim().slice(-400);
    const parts = [
      `timedOut=${pyRes.timedOut === true}`,
      `exitCode=${pyRes.exitCode}`,
      ...(stderrTail.length > 0 ? [`stderrTail=${stderrTail}`] : []),
    ];
    return ` (${parts.join(', ')})`;
  }

  async runFinalAcceptanceTriad(
    req: FinalAcceptanceRequest,
  ): Promise<FinalAcceptanceTriadResult> {
    throwIfAborted(req.signal);
    const startedMs = this.now();
    return this.withOperationDeadline(req.timeoutMs, () =>
      this.withRemoteWorkLock(req.workDir, () =>
        this.runFinalAcceptanceTriadUnlocked(req, startedMs),
      ),
    );
  }

  private async runFinalAcceptanceTriadUnlocked(
    req: FinalAcceptanceRequest,
    startedMs: number,
  ): Promise<FinalAcceptanceTriadResult> {
    const determinismRuns = Math.max(2, Math.trunc(req.determinismRuns ?? 5));
    const defaultPatterns = ['zero', 'dirty_nan', 'dirty_magic', 'dirty_nan', 'zero'];
    const resetPatterns = Array.from(
      { length: determinismRuns },
      (_, idx) => defaultPatterns[idx % defaultPatterns.length] ?? 'zero',
    );
    const patternsCsv = resetPatterns.join(',');
    const failureResult = (
      reason: string,
      source: 'candidate' | 'tool',
    ): FinalAcceptanceTriadResult => ({
      ok: false,
      passed: false,
      durationMs: Math.max(1, this.now() - startedMs),
      gmDirtyInit: {
        passed: false,
        patternsTested: resetPatterns,
        casesChecked: 0,
        casesPassed: 0,
        failedCaseIds: [],
        poisonResidueDetected: false,
        error: reason,
      },
      sanitizerSuite: {
        passed: false,
        toolsRun: [],
        results: {},
        totalIssueCount: 0,
        failedTools: [],
        error: reason,
      },
      determinism: {
        passed: false,
        runs: determinismRuns,
        resetPatterns,
        casesChecked: 0,
        mismatchedCaseIds: [],
        error: reason,
      },
      failureSource: source,
      error: reason,
    });
    const localFrozen = req.frozenDirPath ?? path.join(req.workDir, 'frozen');
    const loaded = await this.loadFrozenManifest(
      localFrozen,
      req.workDir,
      req.contract,
      req.frozenDirPath !== undefined,
    );
    if (!loaded.ok) {
      return failureResult(loaded.reason, 'tool');
    }
    const manifest = loaded.manifest;
    const expectedCaseIds = manifest.cases.map((entry) => entry.caseId);
    const requiredIdentity = req.expectedArtifactIdentity;

    if (isPythonCallableContract(req.contract)) {
      const deviceId = req.deviceEnv?.ASCEND_RT_VISIBLE_DEVICES ?? this.defaultDeviceId;
      const plan = req.contract.executionPlan;
      const backendId = plan?.language.id ?? 'python';
      const sanitizerUnavailable = plan?.sanitizer.mode === 'unavailable';
      const runtime = this.resolveLanguageRuntime(
        req.contract,
        req.runtimeProfileId,
        req.languageOptions,
      );
      const entry = resolvePythonEntryPoint(req.contract);
      const staged = await this.stagePythonInvocation({
        workDir: req.workDir,
        contract: req.contract,
        manifest,
        localFrozen,
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        ...(req.signal !== undefined ? { signal: req.signal } : {}),
        ...(req.runtimeProfileId !== undefined ? { runtimeProfileId: req.runtimeProfileId } : {}),
      });
      if (!staged.ok) {
        return failureResult(staged.reason, staged.candidate ? 'candidate' : 'tool');
      }
      const expectedManifestSha256 =
        (await sha256OfFile(path.join(localFrozen, 'manifest.sha256'))) ??
        req.contract.frozenFiles.manifestSha256;
      if (requiredIdentity !== undefined) {
        const identityMismatch =
          (requiredIdentity.artifactSha256 !== undefined &&
            requiredIdentity.artifactSha256 !== staged.sourceSha256) ||
          (requiredIdentity.sourceSha256 !== undefined &&
            requiredIdentity.sourceSha256 !== staged.sourceSha256) ||
          (requiredIdentity.manifestSha256 !== undefined &&
            requiredIdentity.manifestSha256 !== expectedManifestSha256) ||
          (requiredIdentity.abiVersion !== undefined && requiredIdentity.abiVersion !== 1) ||
          requiredIdentity.sanitizerArtifactSha256 !== undefined;
        if (identityMismatch) {
          return failureResult(
            'final acceptance artifact identity does not match the registered candidate',
            'tool',
          );
        }
      }
      if (!sanitizerUnavailable) {
        const reason =
          'final acceptance triad requires msSanitizer for python-callable execution, but the execution plan does not declare sanitizer.mode=unavailable';
        return {
          ok: false,
          passed: false,
          durationMs: Math.max(1, this.now() - startedMs),
          gmDirtyInit: {
            passed: false,
            patternsTested: resetPatterns,
            casesChecked: 0,
            casesPassed: 0,
            failedCaseIds: [],
            poisonResidueDetected: false,
            error: reason,
          },
          sanitizerSuite: {
            passed: false,
            toolsRun: [],
            results: {},
            totalIssueCount: 0,
            failedTools: [],
            error: reason,
          },
          determinism: {
            passed: false,
            runs: determinismRuns,
            resetPatterns,
            casesChecked: 0,
            mismatchedCaseIds: [],
            error: reason,
          },
          failureSource: 'tool',
          error: reason,
        };
      }
      const verifyScript = [
        this.buildPythonRuntimePrelude({
          runtime,
          contract: req.contract,
          ...(req.languageOptions !== undefined ? { languageOptions: req.languageOptions } : {}),
          remoteDir: staged.remoteRoot,
          deviceId,
        }),
        `${shellQuote(runtime.pythonBin)} ${shellQuote(staged.verifierPath)} --work-dir ${shellQuote(staged.remoteRoot)} --frozen-dir ${shellQuote(`${staged.remoteRoot}/frozen`)} --worker-script ${shellQuote(staged.workerPath)} --source-root ${shellQuote(staged.sourceRoot)} --entry-point ${shellQuote(entry.entryPoint)} --expect-source-sha256 ${shellQuote(staged.sourceSha256)} --expect-frozen-sha256 ${shellQuote(expectedManifestSha256)} --runtime-fingerprint ${shellQuote(runtime.runtimeFingerprint)} --cache-dir ${shellQuote(staged.cacheDir)} --isolation-command ${shellQuote(JSON.stringify(runtime.workerIsolationCommand))} --require-npu --determinism-runs ${determinismRuns} --determinism-patterns ${shellQuote(patternsCsv)}`,
      ].join(' && ');
      let pyRes: SshExecResult;
      try {
        pyRes = await this.runDeviceJob(deviceId, verifyScript, {
          cwd: req.workDir,
          remoteDir: this.getRemoteWorkDir(req.workDir),
          timeoutMs: req.timeoutMs,
          signal: req.signal,
        });
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') throw err;
        return failureResult(err instanceof Error ? err.message : String(err), 'tool');
      }
      throwIfAborted(req.signal);
      let accuracy: AccuracyResult;
      try {
        accuracy = parseDoubleGoldenJsonOutput(pyRes.stdout);
      } catch (err) {
        return failureResult(
          `python-callable verifier emitted no valid JSON: ${err instanceof Error ? err.message : String(err)}${this.formatVerifierFailureDiagnostics(pyRes)}`,
          'tool',
        );
      }
      let rawRecord: Record<string, unknown> | undefined;
      try {
        const raw = extractMarkedJsonPayload(pyRes.stdout);
        if (typeof raw === 'object' && raw !== null) {
          rawRecord = raw as Record<string, unknown>;
        }
      } catch {
        rawRecord = undefined;
      }
      let accuracyFailureReason: string | undefined;
      let executedCaseIds = extractExecutedCaseIds(pyRes.stdout);
      if (executedCaseIds.length === 0) {
        executedCaseIds = accuracy.executedCaseIds ?? accuracy.cases.map((c) => c.caseId);
      }
      if (accuracy.toolFailure === true) {
        accuracyFailureReason =
          accuracy.error ?? `python-callable verifier failed (exit ${pyRes.exitCode})`;
      }
      const identityMissing =
        accuracy.sourceSha256 === undefined ||
        accuracy.manifestSha256 === undefined ||
        accuracy.device === undefined;
      const identityMismatch =
        (accuracy.sourceSha256 !== undefined && accuracy.sourceSha256 !== staged.sourceSha256) ||
        (accuracy.manifestSha256 !== undefined &&
          accuracy.manifestSha256 !== expectedManifestSha256) ||
        accuracy.device === 'cpu' ||
        (accuracy.invocationAdapter !== undefined &&
          accuracy.invocationAdapter !== 'python-callable') ||
        (accuracy.backendId !== undefined && accuracy.backendId !== backendId) ||
        (accuracy.runtimeFingerprint !== undefined &&
          accuracy.runtimeFingerprint !== runtime.runtimeFingerprint);
      const rowIds = accuracy.cases.map((c) => c.caseId);
      const rowDiff = diffExecutedCaseIds(executedCaseIds, rowIds);
      const caseDiff = diffExecutedCaseIds(expectedCaseIds, executedCaseIds);
      if (accuracyFailureReason === undefined) {
        if (identityMissing) {
          accuracyFailureReason =
            'verifier did not report its source snapshot SHA-256, manifest SHA-256 and device';
        } else if (identityMismatch) {
          accuracyFailureReason =
            'verifier reported a different source snapshot/manifest/device identity than the runner bound';
        } else if (!rowDiff.ok || rowIds.length === 0) {
          accuracyFailureReason = `accuracy result rows do not match executed case IDs (rows=${rowIds.length}, executed=${executedCaseIds.length})`;
        } else if (!caseDiff.ok) {
          accuracyFailureReason = [
            caseDiff.missing.length > 0 ? `missing cases [${caseDiff.missing.join(',')}]` : '',
            caseDiff.unexpected.length > 0
              ? `unexpected cases [${caseDiff.unexpected.join(',')}]`
              : '',
            caseDiff.duplicates.length > 0
              ? `duplicate cases [${caseDiff.duplicates.join(',')}]`
              : '',
            executedCaseIds.length === 0 ? 'no cases executed' : '',
          ]
            .filter((part) => part.length > 0)
            .join('; ');
        }
      }
      if (accuracyFailureReason !== undefined) {
        return failureResult(accuracyFailureReason, 'tool');
      }
      const gmParsed = FinalAcceptanceGmDirtyInitResultSchema.safeParse(rawRecord?.gmDirtyInit);
      if (!gmParsed.success) {
        return failureResult(
          'python-callable verifier did not report valid gmDirtyInit evidence',
          'tool',
        );
      }
      const detParsed = FinalAcceptanceDeterminismResultSchema.safeParse(rawRecord?.determinism);
      if (!detParsed.success) {
        return failureResult(
          'python-callable verifier did not report valid determinism evidence',
          'tool',
        );
      }
      const gmDirtyInit = gmParsed.data;
      const determinism = detParsed.data;
      if (
        gmDirtyInit.casesChecked < expectedCaseIds.length ||
        determinism.casesChecked < expectedCaseIds.length
      ) {
        return failureResult(
          'python-callable verifier did not cover all frozen cases in final acceptance evidence',
          'tool',
        );
      }
      const sanitizerSuite: FinalAcceptanceSanitizerSuiteResult = {
        passed: true,
        waived: true,
        waivedReason: 'msSanitizer unavailable for python-callable backend',
        toolsRun: [],
        results: {},
        totalIssueCount: 0,
        failedTools: [],
      };
      const passed =
        accuracy.passed &&
        gmDirtyInit.passed &&
        sanitizerSuite.passed &&
        determinism.passed;
      return {
        ok: passed,
        passed,
        durationMs: Math.max(1, this.now() - startedMs),
        gmDirtyInit,
        sanitizerSuite,
        determinism,
        ...(passed ? {} : { failureSource: 'candidate' as const }),
      };
    }

    const deviceId = req.deviceEnv?.ASCEND_RT_VISIBLE_DEVICES ?? this.defaultDeviceId;
    const remoteDir = this.getRemoteWorkDir(req.workDir);
    const manifestShaForBuild = await sha256OfFile(path.join(localFrozen, 'manifest.sha256'));
    const built = await this.buildRunnerDriver({
      workDir: req.workDir,
      sourceDir: req.workDir,
      contract: req.contract,
      manifest,
      ...(manifestShaForBuild !== undefined ? { manifestSha256: manifestShaForBuild } : {}),
      timeoutMs: req.timeoutMs,
      signal: req.signal,
      warmupRuns: 2,
      repeatRuns: 5,
    });
    if (!built.ok) {
      return failureResult(built.reason, built.source);
    }
    const { layout, abiVersion, remoteRoot } = built;
    if (await fileExists(localFrozen)) {
      try {
        await this.syncDirectoryToRemote(localFrozen, `${remoteRoot}/frozen`, {
          cleanRemote: true,
          timeoutMs: req.timeoutMs,
          signal: req.signal,
        });
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') throw err;
        return failureResult(
          `frozen directory upload failed: ${err instanceof Error ? err.message : String(err)}`,
          'tool',
        );
      }
    }
    const expectedSoSha256 = await sha256OfFile(path.join(req.workDir, layout.soRel));
    const expectedManifestSha256 = await sha256OfFile(
      path.join(localFrozen, 'manifest.sha256'),
    );
    if (requiredIdentity !== undefined) {
      const actualSourceSha = await computeSourceSetSha256(req.workDir);
      const identityMismatch =
        (requiredIdentity.artifactSha256 !== undefined &&
          requiredIdentity.artifactSha256 !== expectedSoSha256) ||
        (requiredIdentity.sourceSha256 !== undefined &&
          requiredIdentity.sourceSha256 !== actualSourceSha) ||
        (requiredIdentity.manifestSha256 !== undefined &&
          requiredIdentity.manifestSha256 !== expectedManifestSha256) ||
        (requiredIdentity.abiVersion !== undefined &&
          requiredIdentity.abiVersion !== abiVersion);
      if (identityMismatch) {
        return failureResult(
          'final acceptance artifact identity does not match the registered candidate',
          'tool',
        );
      }
    }
    const remoteSo = `${remoteRoot}/${layout.soRel}`;
    const remoteSanSo = `${remoteRoot}/${layout.sanSoRel}`;
    const expectedSanShaForRun = await sha256OfFile(path.join(req.workDir, layout.sanSoRel));
    const expectationFlags = [
      expectedSoSha256 !== undefined ? ` --expect-so-sha256 ${expectedSoSha256}` : '',
      expectedManifestSha256 !== undefined
        ? ` --expect-frozen-sha256 ${expectedManifestSha256}`
        : '',
      ' --require-npu',
    ].join('');
    const goldenScript = [
      this.remotePrelude(remoteRoot, deviceId),
      `pre_san_sha=$(sha256sum ${shellQuote(remoteSanSo)} 2>/dev/null | awk '{print $1}')`,
      `printf '__MULTIOPS_SAN_PRE_SHA__%s\\n' "$pre_san_sha" >&2`,
      `${shellQuote(this.pythonBin)} ${layout.verifierRel} --work-dir . --frozen-dir ./frozen --worker-script ${layout.workerRel} --so ${shellQuote(remoteSo)} --abi-version ${abiVersion} --isolation-command ${shellQuote(JSON.stringify(this.workerIsolationCommand))}${expectationFlags} --determinism-runs ${determinismRuns} --determinism-patterns ${shellQuote(patternsCsv)}`,
    ].join('\n');
    let pyRes: SshExecResult;
    try {
      pyRes = await this.runDeviceJob(deviceId, goldenScript, {
        cwd: req.workDir,
        timeoutMs: req.timeoutMs,
        signal: req.signal,
        remoteDir,
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw err;
      return failureResult(err instanceof Error ? err.message : String(err), 'tool');
    }
    throwIfAborted(req.signal);
    const preSanSha = /__MULTIOPS_SAN_PRE_SHA__([a-f0-9]*)/i.exec(pyRes.stderr)?.[1] ?? '';
    const toolFailureReasons: string[] = [];
    const markToolFailure = (reason: string): void => {
      if (!toolFailureReasons.includes(reason)) {
        toolFailureReasons.push(reason);
      }
    };
    let accuracy: AccuracyResult | undefined;
    let rawRecord: Record<string, unknown> | undefined;
    let accuracyToolFailure = false;
    let accuracyFailureReason: string | undefined;
    try {
      accuracy = parseDoubleGoldenJsonOutput(pyRes.stdout);
    } catch (err) {
      accuracyToolFailure = true;
      accuracyFailureReason = `Double-golden driver emitted no valid JSON: ${err instanceof Error ? err.message : String(err)}${this.formatVerifierFailureDiagnostics(pyRes)}`;
    }
    try {
      const raw = extractMarkedJsonPayload(pyRes.stdout);
      if (typeof raw === 'object' && raw !== null) {
        rawRecord = raw as Record<string, unknown>;
      }
    } catch {
      rawRecord = undefined;
    }
    if (pyRes.exitCode !== 0) {
      accuracyToolFailure = true;
      accuracyFailureReason =
        accuracyFailureReason ??
        (pyRes.stderr.includes('quarantined')
          ? pyRes.stderr.trim()
          : `Double-golden driver exited with code ${pyRes.exitCode}`);
    }
    if (accuracy !== undefined && accuracy.toolFailure === true) {
      accuracyToolFailure = true;
      accuracyFailureReason = accuracy.error ?? accuracyFailureReason;
    }
    let executedCaseIds = extractExecutedCaseIds(pyRes.stdout);
    if (executedCaseIds.length === 0 && accuracy !== undefined) {
      executedCaseIds = accuracy.executedCaseIds ?? accuracy.cases.map((c) => c.caseId);
    }
    if (!accuracyToolFailure && accuracy !== undefined) {
      const identityMissing =
        accuracy.soSha256 === undefined ||
        accuracy.manifestSha256 === undefined ||
        accuracy.abiVersion === undefined ||
        accuracy.device === undefined;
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
      const rowIds = accuracy.cases.map((c) => c.caseId);
      const rowDiff = diffExecutedCaseIds(executedCaseIds, rowIds);
      const caseDiff = diffExecutedCaseIds(expectedCaseIds, executedCaseIds);
      if (identityMissing) {
        accuracyToolFailure = true;
        accuracyFailureReason =
          'verifier did not report its actual loaded artifact SHA-256, ABI version and device';
      } else if (artifactMismatch || childAbiMismatch || cpuFallback) {
        accuracyToolFailure = true;
        accuracyFailureReason = artifactMismatch
          ? 'verifier reported a different artifact/frozen manifest SHA-256 than the runner bound'
          : childAbiMismatch
            ? 'verifier reported a different ABI version than the runner probed'
            : 'verifier fell back to CPU; real-device verification requires NPU';
      } else if (!rowDiff.ok || rowIds.length === 0) {
        accuracyToolFailure = true;
        accuracyFailureReason = `accuracy result rows do not match executed case IDs (rows=${rowIds.length}, executed=${executedCaseIds.length})`;
      } else if (!caseDiff.ok) {
        accuracyToolFailure = true;
        accuracyFailureReason = [
          caseDiff.missing.length > 0 ? `missing cases [${caseDiff.missing.join(',')}]` : '',
          caseDiff.unexpected.length > 0
            ? `unexpected cases [${caseDiff.unexpected.join(',')}]`
            : '',
          caseDiff.duplicates.length > 0
            ? `duplicate cases [${caseDiff.duplicates.join(',')}]`
            : '',
          executedCaseIds.length === 0 ? 'no cases executed' : '',
        ]
          .filter((part) => part.length > 0)
          .join('; ');
      }
    }
    if (accuracyToolFailure) {
      markToolFailure(accuracyFailureReason ?? 'final acceptance verification tool failure');
    }
    let gmDirtyInit: FinalAcceptanceGmDirtyInitResult = {
      passed: false,
      patternsTested: resetPatterns,
      casesChecked: 0,
      casesPassed: 0,
      failedCaseIds: [],
      poisonResidueDetected: false,
      ...(accuracyToolFailure
        ? { error: accuracyFailureReason ?? 'verification preflight failed' }
        : {}),
    };
    let determinism: FinalAcceptanceDeterminismResult = {
      passed: false,
      runs: determinismRuns,
      resetPatterns,
      casesChecked: 0,
      mismatchedCaseIds: [],
      ...(accuracyToolFailure
        ? { error: accuracyFailureReason ?? 'verification preflight failed' }
        : {}),
    };
    if (rawRecord !== undefined) {
      const gmParsed = FinalAcceptanceGmDirtyInitResultSchema.safeParse(rawRecord.gmDirtyInit);
      if (gmParsed.success) {
        gmDirtyInit = gmParsed.data;
      } else if (!accuracyToolFailure) {
        accuracyToolFailure = true;
        accuracyFailureReason =
          'final acceptance verifier did not report valid gmDirtyInit evidence';
        markToolFailure(accuracyFailureReason);
        gmDirtyInit = { ...gmDirtyInit, error: accuracyFailureReason };
      }
      const detParsed = FinalAcceptanceDeterminismResultSchema.safeParse(rawRecord.determinism);
      if (detParsed.success) {
        determinism = detParsed.data;
      } else if (!accuracyToolFailure) {
        accuracyToolFailure = true;
        accuracyFailureReason =
          'final acceptance verifier did not report valid determinism evidence';
        markToolFailure(accuracyFailureReason);
        determinism = { ...determinism, error: accuracyFailureReason };
      }
    } else if (!accuracyToolFailure) {
      accuracyToolFailure = true;
      accuracyFailureReason =
        'final acceptance verifier did not report gmDirtyInit/determinism evidence';
      markToolFailure(accuracyFailureReason);
      gmDirtyInit = { ...gmDirtyInit, error: accuracyFailureReason };
      determinism = { ...determinism, error: accuracyFailureReason };
    }
    if (!accuracyToolFailure) {
      if (
        gmDirtyInit.casesChecked < expectedCaseIds.length ||
        determinism.casesChecked < expectedCaseIds.length
      ) {
        accuracyToolFailure = true;
        accuracyFailureReason =
          'final acceptance verifier did not cover all frozen cases in gmDirtyInit/determinism evidence';
        markToolFailure(accuracyFailureReason);
      }
    }

    const suiteErrors: string[] = [];
    let suiteToolFailure = false;
    let sanitizerSuite: FinalAcceptanceSanitizerSuiteResult;
    if (accuracyToolFailure) {
      suiteToolFailure = true;
      suiteErrors.push(
        `msSanitizer suite not executed: ${accuracyFailureReason ?? 'verification preflight failed'}`,
      );
      sanitizerSuite = {
        passed: false,
        toolsRun: [],
        results: {},
        totalIssueCount: 0,
        failedTools: [],
        error: suiteErrors.join('; '),
      };
    } else if (expectedSanShaForRun === undefined || preSanSha !== expectedSanShaForRun) {
      suiteToolFailure = true;
      suiteErrors.push(
        `sanitizer artifact SHA-256 ${preSanSha || 'missing'} does not match the registered ${expectedSanShaForRun ?? 'missing'} value before execution`,
      );
      sanitizerSuite = {
        passed: false,
        toolsRun: [],
        results: {},
        totalIssueCount: 0,
        failedTools: [],
        error: suiteErrors.join('; '),
      };
    } else {
      const sanitizerTools: SanitizerToolName[] = [
        'memcheck',
        'initcheck',
        'racecheck',
        'synccheck',
      ];
      const sanRequest: Record<string, unknown> = {
        op: 'sanitizer_suite',
        sanBenchRel: layout.sanBenchRel,
        remoteSanSo,
        expectedCaseIds,
        tools: sanitizerTools,
      };
      let sanResponse: RemoteRunnerSanitizerSuiteResponse | undefined;
      let sanParseError: string | undefined;
      let sanRaw: SshExecResult | undefined;
      try {
        const sanInvocation = await this.invokeRemoteRunner<RemoteRunnerSanitizerSuiteResponse>({
          runnerPath: `${remoteRoot}/${layout.remoteRunnerRel}`,
          request: sanRequest,
          prelude: this.remotePrelude(remoteRoot, deviceId),
          cwd: req.workDir,
          deviceMode: 'device',
          deviceId,
          remoteDir,
          timeoutMs: req.timeoutMs,
          signal: req.signal,
          isolate: true,
        });
        sanRaw = sanInvocation.raw;
        sanResponse = sanInvocation.parsed;
        sanParseError = sanInvocation.parseError;
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') throw err;
        suiteToolFailure = true;
        suiteErrors.push(
          `msSanitizer suite job failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      throwIfAborted(req.signal);
      if (sanResponse === undefined) {
        suiteToolFailure = true;
        suiteErrors.push(
          `msSanitizer suite emitted no valid JSON: ${sanParseError ?? sanRaw?.stderr.trim() ?? 'missing payload'}`,
        );
      }
      const postSanSha = sanResponse?.postSoSha256 ?? '';
      if (sanResponse !== undefined && postSanSha === '') {
        suiteToolFailure = true;
        suiteErrors.push('msSanitizer suite did not report a post-run artifact SHA-256');
      } else if (sanResponse !== undefined && postSanSha !== expectedSanShaForRun) {
        suiteToolFailure = true;
        suiteErrors.push(
          `sanitizer loaded artifact SHA-256 ${postSanSha || 'unknown'} does not match the runner-built sanitizer library`,
        );
      }
      const results: Record<string, SanitizerToolRunResult> = {};
      const failedTools: SanitizerToolName[] = [];
      let totalIssueCount = 0;
      for (const tool of sanitizerTools) {
        const toolEntry = sanResponse?.tools?.[tool];
        if (toolEntry === undefined) {
          const message = `mssanitizer ${tool} produced no output section`;
          if (sanResponse !== undefined) {
            suiteToolFailure = true;
            suiteErrors.push(message);
          }
          results[tool] = {
            tool,
            passed: false,
            zeroError: false,
            issueCount: 1,
            issues: [{ kind: 'other', message }],
            completed: false,
            exitCode: 1,
          };
          failedTools.push(tool);
          totalIssueCount += 1;
          continue;
        }
        const section = toolEntry.output ?? '';
        const rcRaw = toolEntry.exitCode;
        const rc = typeof rcRaw === 'number' && Number.isFinite(rcRaw) ? rcRaw : 1;
        const parsedSan = parseMsSanitizerReport(section);
        const parsedCases = extractExecutedCaseIds(section);
        const artifactLine = /multiops_bench ok .*?abi=(\d+)\s+artifact=(\S+)/.exec(section);
        const artifactOk =
          artifactLine !== null &&
          Number(artifactLine[1]) === abiVersion &&
          artifactLine[2] === remoteSanSo;
        const casesCovered = expectedCaseIds.every((id) => parsedCases.includes(id));
        const issues: SanitizerIssue[] = [...parsedSan.issues];
        const errorKeywordText = section.replace(
          /ERROR\s+SUMMARY\s*:?\s*\d+\s+errors?[^\n]*/gi,
          '',
        );
        const hasErrorKeyword =
          /\bERROR\b/.test(errorKeywordText) || /WARNING:.*error/i.test(section);
        const implicitClean =
          rc === 0 &&
          issues.length === 0 &&
          artifactOk &&
          casesCovered &&
          !hasErrorKeyword;
        const effectiveCompleted = parsedSan.completed === true || implicitClean;
        let anomalyReason: string | undefined;
        if (artifactLine === null) {
          anomalyReason = `${tool} sanitizer did not report its loaded artifact path and ABI`;
        } else if (!artifactOk) {
          anomalyReason = `${tool} sanitizer reported ABI=${artifactLine[1]} artifact=${artifactLine[2]}, expected ABI ${abiVersion} ${remoteSanSo}`;
        } else if (!casesCovered) {
          anomalyReason = `${tool} sanitizer did not execute the full frozen case set (executed=${parsedCases.join(',') || 'none'})`;
        } else if (rc !== 0 && issues.length === 0) {
          anomalyReason = `${tool} sanitizer exited with code ${rc} without a diagnostic`;
        } else if (hasErrorKeyword && issues.length === 0) {
          anomalyReason = `${tool} sanitizer emitted an ERROR/WARNING without a parsed diagnostic`;
        } else if (!effectiveCompleted && issues.length === 0) {
          anomalyReason = `${tool} sanitizer produced no recognized completion summary`;
        }
        if (anomalyReason !== undefined) {
          suiteToolFailure = true;
          suiteErrors.push(anomalyReason);
          issues.push({ kind: 'other', message: anomalyReason });
        }
        const zeroError =
          rc === 0 &&
          issues.length === 0 &&
          effectiveCompleted &&
          !hasErrorKeyword &&
          anomalyReason === undefined;
        const rawSummary =
          parsedSan.completed === true
            ? parsedSan.rawSummary
            : implicitClean
              ? 'msSanitizer: 0 error(s) detected'
              : parsedSan.rawSummary;
        const toolResult: SanitizerToolRunResult = {
          tool,
          passed: zeroError,
          zeroError,
          issueCount: issues.length,
          issues,
          completed: effectiveCompleted,
          exitCode: rc,
          ...(parsedSan.completedSummary !== undefined
            ? { completedSummary: parsedSan.completedSummary }
            : {}),
          ...(rawSummary !== undefined ? { rawSummary } : {}),
          ...(parsedCases.length > 0 ? { executedCaseIds: parsedCases } : {}),
        };
        results[tool] = toolResult;
        totalIssueCount += issues.length;
        if (!zeroError) {
          failedTools.push(tool);
        }
      }
      sanitizerSuite = {
        passed: failedTools.length === 0 && !suiteToolFailure,
        toolsRun: sanitizerTools,
        results,
        totalIssueCount,
        failedTools,
        ...(suiteErrors.length > 0 ? { error: suiteErrors.join('; ') } : {}),
      };
    }

    const accuracyPassed = accuracy?.passed === true;
    const passed =
      accuracyPassed && gmDirtyInit.passed && sanitizerSuite.passed && determinism.passed;
    const anyToolFailure =
      accuracyToolFailure || suiteToolFailure || toolFailureReasons.length > 0;
    const ok = passed && !anyToolFailure;
    const failureSource = anyToolFailure ? 'tool' : passed ? undefined : 'candidate';
    return {
      ok,
      passed,
      durationMs: Math.max(1, this.now() - startedMs),
      gmDirtyInit,
      sanitizerSuite,
      determinism,
      ...(failureSource !== undefined ? { failureSource } : {}),
      ...(anyToolFailure
        ? {
            error:
              toolFailureReasons.join('; ') ||
              suiteErrors.join('; ') ||
              'final acceptance triad tool failure',
          }
        : {}),
    };
  }

  private simulationPrelude(remoteDir: string): string {
    const remoteTmp = this.remoteTmpDir();
    return [
      `source ${shellQuote(this.cannEnvScript)}`,
      `mkdir -p ${shellQuote(remoteTmp)}`,
      `export TMPDIR=${shellQuote(remoteTmp)} TEMP=${shellQuote(remoteTmp)} TMP=${shellQuote(remoteTmp)}`,
      `cd ${shellQuote(remoteDir)} || exit $?`,
    ].join(' && ');
  }

  async simulateProfile(req: SimulateProfileRequest): Promise<SimulatorProfileResult> {
    throwIfAborted(req.signal);
    const adapter = req.contract.executionPlan?.invocation.adapter;
    const languageId = (req.contract.executionPlan?.language.id ?? 'ascendc').trim().toLowerCase();
    const supported =
      !isPythonCallableContract(req.contract) &&
      (adapter !== undefined ? adapter === 'abi-so' : languageId === 'ascendc');
    if (!supported) {
      return { ok: false, reason: SIM_UNSUPPORTED_REASON };
    }
    return this.withOperationDeadline(req.timeoutMs, () => this.simulateProfileUnlocked(req));
  }

  private async simulateProfileUnlocked(
    req: SimulateProfileRequest,
  ): Promise<SimulatorProfileResult> {
    const localFrozen = req.frozenDirPath ?? path.join(req.workDir, 'frozen');
    let rawCases: unknown;
    let rawFound = false;
    let rawError = '';
    const testCasesRelPath = req.contract.frozenFiles.testCasesRelPath;
    const testCaseCandidates = [
      path.join(localFrozen, testCasesRelPath),
      path.join(localFrozen, 'test_cases.json'),
      path.join(req.workDir, 'frozen', testCasesRelPath),
      path.join(req.workDir, 'frozen', 'test_cases.json'),
    ];
    for (const candidate of new Set(testCaseCandidates)) {
      try {
        rawCases = JSON.parse(await fs.readFile(candidate, 'utf8')) as unknown;
        rawFound = true;
        break;
      } catch (err) {
        rawError = err instanceof Error ? err.message : String(err);
      }
    }
    if (!rawFound) {
      const loaded = await this.loadFrozenManifest(
        localFrozen,
        req.workDir,
        req.contract,
        req.frozenDirPath !== undefined,
      );
      if (loaded.ok) {
        rawCases = loaded.manifest;
        rawFound = true;
      } else {
        return {
          ok: false,
          reason: `ascend_sim_profile 无法读取冻结用例 test_cases.json：${rawError || loaded.reason}`,
        };
      }
    }

    let payload: ReturnType<typeof buildReducedSimCasesPayload>;
    try {
      payload = buildReducedSimCasesPayload(rawCases, req.contract, {
        ...(req.caseId !== undefined ? { caseId: req.caseId } : {}),
        ...(req.maxOuterRows !== undefined ? { maxOuterRows: req.maxOuterRows } : {}),
        ...(req.reduceOuterDim !== undefined ? { reduceOuterDim: req.reduceOuterDim } : {}),
      });
    } catch (err) {
      return {
        ok: false,
        reason: `ascend_sim_profile 无法缩减仿真用例：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const coreId = Math.max(0, Math.trunc(req.coreId ?? 0));
    const rawSocVersion = (req.socVersion ?? this.socVersion).trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(rawSocVersion)) {
      return {
        ok: false,
        reason: `ascend_sim_profile socVersion 非法：仅允许芯片型号字符（如 Ascend910B4），收到 "${rawSocVersion}"`,
      };
    }
    const socVersion = rawSocVersion;
    const requestedSimTimeoutSec =
      req.simTimeoutSec !== undefined && Number.isFinite(req.simTimeoutSec)
        ? Math.round(req.simTimeoutSec)
        : req.timeoutMs !== undefined && Number.isFinite(req.timeoutMs)
          ? Math.floor((req.timeoutMs - 10_000) / 1000)
          : 90;
    const simTimeoutSec = Math.min(300, Math.max(15, requestedSimTimeoutSec));
    const remoteDir = this.getRemoteWorkDir(req.workDir);
    const worktreeKey = createHash('sha256')
      .update(path.resolve(req.workDir))
      .digest('hex')
      .slice(0, 12);
    const simDir = `${this.remoteWorkRoot}/.sim/${worktreeKey}-${randomBytes(4).toString('hex')}`;
    const simCasesPath = `${simDir}/sim_cases.json`;
    const debugBench = `${simDir}/src/build/multiops_bench`;
    const debugSo = `${simDir}/src/build/libmultiops_op.so`;
    const fallbackBench = `${remoteDir}/build/multiops_bench`;
    const fallbackSo = `${remoteDir}/build/libmultiops_op.so`;
    let debugBuildAvailable = false;
    let traceTooLarge = false;
    try {
      if (req.withDebugSymbols !== false) {
        let synced = false;
        try {
          await this.syncDirectoryToRemote(req.workDir, `${simDir}/src`, {
            cleanRemote: true,
            timeoutMs: req.timeoutMs,
            signal: req.signal,
          });
          synced = true;
        } catch (err) {
          if (err instanceof Error && err.name === 'AbortError') throw err;
          if (req.signal?.aborted) throw createAbortError(req.signal.reason);
        }
        if (synced) {
          const debugScript = [
            this.simulationPrelude(`${simDir}/src`),
            `cmake -S . -B build -DSOC_VERSION=${shellQuote(socVersion)} -DCMAKE_BUILD_TYPE=RelWithDebInfo -DCMAKE_CXX_FLAGS=${shellQuote('-O2 -g')} -DCMAKE_ASC_FLAGS=${shellQuote('-O2 -g')}`,
            'cmake --build build -j',
            `test -f ${shellQuote(debugSo)} && test -x ${shellQuote(debugBench)}`,
          ].join(' && ');
          const debugRes = await this.runRemoteBashSafe(debugScript, {
            cwd: req.workDir,
            timeoutMs: req.timeoutMs,
            signal: req.signal,
            isolate: true,
          });
          debugBuildAvailable = debugRes.exitCode === 0;
        }
      }

      const benchPath = debugBuildAvailable ? debugBench : fallbackBench;
      const soPath = debugBuildAvailable ? debugSo : fallbackSo;
      const simRunnerPath = `${simDir}/remote_runner.py`;
      const simRequest: Record<string, unknown> = {
        op: 'sim_profile',
        socVersion,
        coreId,
        benchPath,
        soPath,
        caseId: payload.caseId,
        simCasesJson: payload.reducedTestCasesJson,
        maxTraceBytes: SIM_TRACE_MAX_BYTES,
        simTimeoutSec,
        collectOverhead: req.collectOverhead === true,
      };
      const simInvocation = await this.invokeRemoteRunner<RemoteRunnerSimProfileResponse>({
        runnerPath: simRunnerPath,
        request: simRequest,
        prelude: `mkdir -p ${shellQuote(simDir)} && ${this.simulationPrelude(simDir)}`,
        cwd: req.workDir,
        deviceMode: 'cpu',
        timeoutMs: req.timeoutMs,
        signal: req.signal,
        isolate: true,
        runnerSource: buildRemoteRunnerScript(),
      });
      const simResponse = simInvocation.parsed;
      const simExitCode = simResponse?.exitCode ?? simInvocation.raw.exitCode;
      if (simInvocation.parseError !== undefined || simResponse === undefined) {
        const reasonDetail =
          simInvocation.raw.stderr.trim() || simInvocation.raw.stdout.trim();
        return {
          ok: false,
          reason: `msprof op simulator 执行失败（exit=${simInvocation.raw.exitCode}）${reasonDetail ? `：${reasonDetail.slice(0, 400)}` : ''}`,
          socVersion,
          coreId,
          caseId: payload.caseId,
          simulatedShapeSummary: payload.simulatedShapeSummary,
          outerDimReduced: payload.outerDimReduced,
          debugSymbolsAvailable: debugBuildAvailable,
        };
      }
      if (simInvocation.raw.exitCode !== 0 || simResponse.ok === false || simExitCode !== 0) {
        const reasonDetail = (
          simResponse.stderr ||
          simResponse.stdout ||
          simInvocation.raw.stderr ||
          simInvocation.raw.stdout
        ).trim();
        return {
          ok: false,
          reason: `msprof op simulator 执行失败（exit=${simExitCode}）${reasonDetail ? `：${reasonDetail.slice(0, 400)}` : ''}`,
          socVersion,
          coreId,
          caseId: payload.caseId,
          simulatedShapeSummary: payload.simulatedShapeSummary,
          outerDimReduced: payload.outerDimReduced,
          debugSymbolsAvailable: debugBuildAvailable,
        };
      }
      const instrCsv = simResponse.instrExeCsv ?? '';
      const codeCsv = simResponse.codeExeCsv ?? '';
      let traceJson = simResponse.traceJson ?? '';
      if (simResponse.traceTruncated === true) {
        traceTooLarge = true;
        traceJson = '';
      }
      if (Buffer.byteLength(traceJson, 'utf8') > SIM_TRACE_MAX_BYTES) {
        traceTooLarge = true;
        traceJson = '';
      }
      const effectiveSocVersion =
        typeof simResponse.socVersion === 'string' && simResponse.socVersion.length > 0
          ? simResponse.socVersion
          : socVersion;
      const parsed = parseSimulatorOutputs({
        ...(instrCsv.length > 0 ? { instrExeCsv: instrCsv } : {}),
        ...(codeCsv.length > 0 ? { codeExeCsv: codeCsv } : {}),
        ...(traceJson.length > 0 ? { traceJson } : {}),
        stdout: simResponse.stdout ?? simInvocation.raw.stdout,
        socVersion: effectiveSocVersion,
        coreId,
        caseId: payload.caseId,
        simulatedShapeSummary: payload.simulatedShapeSummary,
        outerDimReduced: payload.outerDimReduced,
        debugSymbolsAvailable: debugBuildAvailable,
      });
      if (traceTooLarge) {
        const warning = 'trace.json 超过 8 MB，已跳过时间线解析，仅保留指令/源码宽表统计。';
        return {
          ...parsed,
          warning: parsed.warning ? `${parsed.warning}; ${warning}` : warning,
        };
      }
      return parsed;
    } finally {
      await this.runRemoteBashSafe(`rm -rf ${shellQuote(simDir)}`, {
        cwd: req.workDir,
        timeoutMs: 30_000,
      }).catch(() => undefined);
    }
  }

  async benchmarkAndProfile(req: ProfileRequest): Promise<ProfileResult> {
    throwIfAborted(req.signal);
    return this.withOperationDeadline(req.timeoutMs, () =>
      this.withRemoteWorkLock(req.workDir, () => this.benchmarkAndProfileUnlocked(req)),
    );
  }

  private async benchmarkAndProfileUnlocked(req: ProfileRequest): Promise<ProfileResult> {
    const startedMs = this.now();
    if (isPythonCallableContract(req.contract)) {
      return this.benchmarkPythonUnlocked(req, startedMs);
    }
    const deviceId = req.deviceEnv?.ASCEND_RT_VISIBLE_DEVICES ?? this.defaultDeviceId;
    const isFastScreen = req.smokeOnly === true || req.maxRung === 'rung1_smoke';
    const warmupRuns = req.warmupRuns ?? (isFastScreen ? 1 : 2);
    const repeatRuns = req.repeatRuns ?? (isFastScreen ? 3 : 5);
    const localFrozen = req.frozenDirPath ?? path.join(req.workDir, 'frozen');

    const fallbackProfile = (
      reason: string,
      exitCode: number,
      failureSource: 'candidate' | 'tool' = 'tool',
      failurePhase?: 'compile' | 'build' | 'verify' | 'profile',
      compileDiagnostics?: BuildDiagnostic[],
      failureExitCode?: number,
    ): ProfileResult => ({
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
      achievedRung: isFastScreen ? 'rung1_smoke' : 'rung3_profile',
      warmupRuns,
      repeatRuns,
      durationMs: Math.max(1, this.now() - startedMs),
      rawLog: `[runner-owned-profile] ${reason}`,
      failureSource,
      ...(failurePhase !== undefined ? { failurePhase } : {}),
      ...(compileDiagnostics !== undefined ? { compileDiagnostics } : {}),
      ...(failureExitCode !== undefined ? { failureExitCode } : {}),
      verificationEvidence: {
        schemaVersion: '1.0',
        profiling: {
          status: 'unavailable',
          expectedCaseIds: [],
          executedCaseIds: [],
          exitCode,
          device: deviceId,
          toolFailure: failureSource === 'tool',
          failureReason: reason,
          validMeasurements: false,
          measuredCaseIds: [],
        },
      },
      ...(failureSource === 'tool' ? { toolFailure: { reason } } : {}),
    });

    const dirGuard = await this.ensureRemoteDirectoryUsable(
      this.getRemoteWorkDir(req.workDir),
    );
    if (!dirGuard.ok) {
      return fallbackProfile(dirGuard.reason, 125);
    }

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

    const built = await this.buildRunnerDriver({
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
      return fallbackProfile(
        built.reason,
        1,
        built.source,
        built.phase === 'compile' ? 'compile' : 'build',
        built.diagnostics,
        built.exitCode,
      );
    }
    const { layout, abiVersion, remoteRoot } = built;
    const remoteDir = this.getRemoteWorkDir(req.workDir);
    const remoteSo = `${remoteRoot}/${layout.soRel}`;

    if (await fileExists(localFrozen)) {
      // Upload the exact immutable task-level frozen copy used for reference.
      try {
        await this.syncDirectoryToRemote(localFrozen, `${remoteRoot}/frozen`, {
          cleanRemote: true,
          timeoutMs: req.timeoutMs,
          signal: req.signal,
        });
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') throw err;
        return fallbackProfile(
          `frozen directory upload failed: ${err instanceof Error ? err.message : String(err)}`,
          1,
        );
      }
    }

    const expectedSoSha256 = await sha256OfFile(path.join(req.workDir, layout.soRel));
    const expectedManifestSha256 = await sha256OfFile(
      path.join(localFrozen, 'manifest.sha256'),
    );
    const primaryCase = manifest.cases.find((c) => c.caseId === manifest.primaryCaseId);
    const runnerPath = `${remoteRoot}/${layout.remoteRunnerRel}`;
    const baseRunnerRequest: Record<string, unknown> = {
      pythonBin: this.pythonBin,
      workDir: '.',
      frozenDir: './frozen',
      soPath: remoteSo,
      abiVersion,
      ...(expectedSoSha256 !== undefined ? { expectSoSha256: expectedSoSha256 } : {}),
      ...(expectedManifestSha256 !== undefined
        ? { expectFrozenSha256: expectedManifestSha256 }
        : {}),
      requireNpu: true,
    };

    if (isFastScreen) {
      const fastRequest: Record<string, unknown> = {
        op: 'fast_profile',
        ...baseRunnerRequest,
        benchScriptRel: layout.streamBenchRel,
        benchRel: layout.benchRel,
        primaryCaseId: manifest.primaryCaseId,
        warmup: warmupRuns,
        repeat: repeatRuns,
      };
      const invocation = await this.invokeRemoteRunner<RemoteRunnerFastProfileResponse>({
        runnerPath,
        request: fastRequest,
        prelude: this.remotePrelude(remoteRoot, deviceId),
        cwd: req.workDir,
        deviceMode: 'device',
        deviceId,
        remoteDir,
        timeoutMs: req.timeoutMs,
        signal: req.signal,
        isolate: true,
      });
      throwIfAborted(req.signal);
      const artifactSha256 = await sha256OfFile(path.join(req.workDir, layout.soRel));
      const sourceSha256 = await computeSourceSetSha256(req.workDir);
      const response = invocation.parsed;
      const benchExitCode = response?.benchExitCode ?? invocation.raw.exitCode;
      const benchStdout = response?.benchStdout ?? invocation.raw.stdout;
      const benchStderr = response?.benchStderr ?? invocation.raw.stderr;
      let benchParsed: z.infer<typeof BenchmarkOutputSchema> | undefined;
      let benchFailureReason: string | undefined;
      if (response === undefined) {
        benchFailureReason = `remote runner emitted no valid JSON: ${
          invocation.parseError ?? (invocation.raw.stderr.trim() || 'missing payload')
        }`;
      } else if (response.shaMismatch === true) {
        benchFailureReason = 'profiled artifact SHA-256 does not match the runner-built library';
      } else if (benchExitCode !== 0) {
        benchFailureReason = benchStderr.includes('quarantined')
          ? benchStderr.trim()
          : `Stream-sync benchmark exited with code ${benchExitCode}`;
      } else {
        try {
          benchParsed = BenchmarkOutputSchema.parse(
            response.benchJson !== undefined && response.benchJson !== null
              ? response.benchJson
              : extractMarkedJsonPayload(benchStdout),
          );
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
              benchParsed.manifestSha256 !== expectedManifestSha256) ||
            (expectedSoSha256 !== undefined &&
              response.soSha256 !== undefined &&
              response.soSha256 !== expectedSoSha256);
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
            benchFailureReason =
              'benchmark has no valid device-event samples for the manifest primary case';
          }
        } catch (err) {
          benchFailureReason = `Stream-sync benchmark emitted no valid JSON: ${
            err instanceof Error ? err.message : String(err)
          }`;
        }
      }

      const fallbackMedianUs =
        benchParsed?.medianLatencyUs ??
        (req.baselineLatencyUs !== undefined && req.baselineLatencyUs > 0
          ? req.baselineLatencyUs
          : 1);
      let fastMsprofParsed: ReturnType<typeof parseMsprofSummary> | undefined;
      const fastCsv = response?.fastMsprof?.summaryCsv ?? '';
      if (fastCsv.length > 0 && hasValidMsprofMeasurement(fastCsv)) {
        fastMsprofParsed = parseMsprofSummary(fastCsv, fallbackMedianUs);
      }
      let profiling = parseMsprofSummary('', fallbackMedianUs);
      if (fastMsprofParsed !== undefined) {
        profiling = { ...fastMsprofParsed, medianLatencyUs: profiling.medianLatencyUs };
      }
      const pPeak = req.pPeakOpsPerSec ?? this.defaultPPeakOpsPerSec;
      const bPeak = req.bPeakBytesPerSec ?? this.defaultBPeakBytesPerSec;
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
      let hardwareDetails: HardwareDiagnosticDetails | undefined;
      if (
        benchFailureReason === undefined &&
        benchParsed !== undefined &&
        fastMsprofParsed !== undefined
      ) {
        const deviceTaskDurationUs = roundTo(fastMsprofParsed.medianLatencyUs, 3);
        const hostEventMedianUs = benchParsed.medianLatencyUs;
        const pipeDetails: NonNullable<HardwareDiagnosticDetails['pipeDetails']> = {};
        if (fastMsprofParsed.vectorUtil > 0) {
          pipeDetails.vecRatio = roundTo(fastMsprofParsed.vectorUtil, 3);
        }
        if (fastMsprofParsed.cubeUtil > 0) {
          pipeDetails.cubeRatio = roundTo(fastMsprofParsed.cubeUtil, 3);
        }
        if (fastMsprofParsed.scalarRatio > 0) {
          pipeDetails.scalarRatio = roundTo(fastMsprofParsed.scalarRatio, 3);
        }
        if (fastMsprofParsed.mteRatio > 0) {
          pipeDetails.mte2Ratio = roundTo(fastMsprofParsed.mteRatio, 3);
        }
        hardwareDetails = {
          deviceTaskDurationUs,
          ...(Number.isFinite(hostEventMedianUs)
            ? { hostEventMedianUs: roundTo(hostEventMedianUs, 3) }
            : {}),
          ...(Number.isFinite(hostEventMedianUs)
            ? {
                launchOverheadUs: Math.max(
                  0,
                  roundTo(hostEventMedianUs - deviceTaskDurationUs, 3),
                ),
              }
            : {}),
          ...(Object.keys(pipeDetails).length > 0 ? { pipeDetails } : {}),
        };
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
      const ok = benchFailureReason === undefined && benchParsed !== undefined;
      const failureReason = benchFailureReason;
      const expectedFastCaseIds = [manifest.primaryCaseId];
      const measuredFastCaseIds = benchParsed !== undefined ? [manifest.primaryCaseId] : [];
      const rawLog = [
        `[ssh-stream-sync-bench NPU=${deviceId} abi=${abiVersion} exit=${benchExitCode}]`,
        benchStdout,
        benchStderr,
      ]
        .filter((s) => s.length > 0)
        .join('\n');
      return {
        ok,
        profiling,
        roofline,
        samplesUs: benchParsed?.samplesUs ?? [tBestUs],
        ...(benchParsed?.perCaseLatenciesUs !== undefined
          ? { perCaseLatenciesUs: benchParsed.perCaseLatenciesUs }
          : {}),
        ...(benchParsed?.timing !== undefined ? { timing: benchParsed.timing } : {}),
        ...(benchParsed?.primaryShapeLatencyUs !== undefined
          ? { primaryShapeLatencyUs: benchParsed.primaryShapeLatencyUs }
          : {}),
        ...(benchParsed?.geoMeanLatencyUs !== undefined
          ? { geoMeanLatencyUs: benchParsed.geoMeanLatencyUs }
          : {}),
        achievedRung: 'rung1_smoke',
        warmupRuns: benchParsed?.warmupRuns ?? warmupRuns,
        repeatRuns: benchParsed?.repeatRuns ?? repeatRuns,
        durationMs: Math.max(1, this.now() - startedMs),
        rawLog,
        ...(hardwareDetails !== undefined ? { hardwareDetails } : {}),
        failureSource: ok ? undefined : 'tool',
        verificationEvidence: {
          schemaVersion: '1.0',
          profiling: {
            status: ok ? 'passed' : 'unavailable',
            expectedCaseIds: expectedFastCaseIds,
            executedCaseIds: measuredFastCaseIds,
            measurementMethod: 'npu_event_fast',
            exitCode: benchExitCode,
            device: deviceId,
            abiVersion,
            ...(artifactSha256 !== undefined ? { artifactSha256 } : {}),
            ...(sourceSha256 !== undefined ? { sourceSha256 } : {}),
            manifestSha256: expectedManifestSha256 ?? req.contract.frozenFiles.manifestSha256,
            toolFailure: !ok,
            ...(failureReason !== undefined ? { failureReason } : {}),
            validMeasurements: ok,
            measuredCaseIds: measuredFastCaseIds,
          },
        },
        ...(!ok ? { toolFailure: { reason: failureReason ?? 'profiling unavailable' } } : {}),
      };
    }

    const collectDetailedHardware = req.collectDetailedHardware !== false;
    const collectSource = req.collectSource === true && collectDetailedHardware;
    const sourceBuildRel = `${layout.relRoot}/build_source_g`;
    const sourceBenchRel = `${sourceBuildRel}/multiops_bench`;
    const sourceSoRel = `${sourceBuildRel}/libmultiops_op.so`;
    let sourceDebugReady = false;
    if (collectSource) {
      try {
        const sourceBuildScript = [
          this.remotePrelude(remoteRoot, deviceId),
          `rm -rf ${shellQuote(sourceBuildRel)}`,
          `cmake -S ${shellQuote(layout.relRoot)} -B ${shellQuote(sourceBuildRel)} -DSOC_VERSION=${shellQuote(this.socVersion)} -DCMAKE_BUILD_TYPE=RelWithDebInfo -DCMAKE_CXX_FLAGS=${shellQuote('-O2 -g')} -DCMAKE_ASC_FLAGS=${shellQuote('-O2 -g')}`,
          `cmake --build ${shellQuote(sourceBuildRel)} -j`,
          `test -f ${shellQuote(sourceSoRel)} && test -x ${shellQuote(sourceBenchRel)}`,
        ].join(' && ');
        const sourceBuildRes = await this.runRemoteBashSafe(sourceBuildScript, {
          cwd: req.workDir,
          timeoutMs: req.timeoutMs,
          signal: req.signal,
          isolate: true,
        });
        sourceDebugReady = sourceBuildRes.exitCode === 0;
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') throw err;
        if (req.signal?.aborted) throw createAbortError(req.signal.reason);
        sourceDebugReady = false;
      }
    }
    const fullRequest: Record<string, unknown> = {
      op: 'full_profile',
      ...baseRunnerRequest,
      benchScriptRel: layout.streamBenchRel,
      benchRel: layout.benchRel,
      expectedCaseIds,
      primaryCaseId: manifest.primaryCaseId,
      warmup: warmupRuns,
      repeat: repeatRuns,
      collectDetailedHardware,
      compareVendorBaseline: req.compareVendorBaseline !== false,
      coldCache: req.coldCache === true,
      collectSource,
      ...(collectSource
        ? {
            sourceDebugReady,
            sourceBenchRel,
            sourceSoRel,
          }
        : {}),
      ...(req.contract.frozenFiles.goldenScriptRelPath !== undefined
        ? { goldenRelPath: req.contract.frozenFiles.goldenScriptRelPath }
        : {}),
      ...(primaryCase !== undefined ? { manifestPrimaryCase: primaryCase } : {}),
    };
    let invocation: {
      raw: SshExecResult;
      parsed: RemoteRunnerFullProfileResponse | undefined;
      parseError?: string;
    };
    try {
      invocation = await this.invokeRemoteRunner<RemoteRunnerFullProfileResponse>({
        runnerPath,
        request: fullRequest,
        prelude: this.remotePrelude(remoteRoot, deviceId),
        cwd: req.workDir,
        deviceMode: 'device',
        deviceId,
        remoteDir,
        timeoutMs: req.timeoutMs,
        signal: req.signal,
        isolate: true,
      });
    } finally {
      if (collectSource) {
        await this.runRemoteBashSafe(
          `rm -rf ${shellQuote(`${remoteRoot}/${sourceBuildRel}`)}`,
          { cwd: req.workDir, timeoutMs: 30_000 },
        ).catch(() => undefined);
      }
    }
    throwIfAborted(req.signal);

    const artifactSha256 = await sha256OfFile(path.join(req.workDir, layout.soRel));
    const sourceSha256 = await computeSourceSetSha256(req.workDir);
    const response = invocation.parsed;
    const benchExitCode = response?.bench?.exitCode ?? invocation.raw.exitCode;
    const benchStdout = response?.bench?.stdout ?? invocation.raw.stdout;
    const benchStderr = response?.bench?.stderr ?? invocation.raw.stderr;
    let benchParsed: z.infer<typeof BenchmarkOutputSchema> | undefined;
    let benchFailureReason: string | undefined;
    if (response === undefined) {
      benchFailureReason = `remote runner emitted no valid JSON: ${
        invocation.parseError ?? (invocation.raw.stderr.trim() || 'missing payload')
      }`;
    } else if (
      response.shaMismatch === true ||
      (expectedSoSha256 !== undefined && response.preSoSha256 !== expectedSoSha256)
    ) {
      benchFailureReason = 'profiled artifact SHA-256 does not match the runner-built library';
    } else if (benchExitCode !== 0) {
      benchFailureReason = benchStderr.includes('quarantined')
        ? benchStderr.trim()
        : `Stream-sync benchmark exited with code ${benchExitCode}`;
    } else {
      try {
        const rawBenchJson =
          response.bench?.json !== undefined && response.bench?.json !== null
            ? response.bench.json
            : extractMarkedJsonPayload(benchStdout);
        benchParsed = BenchmarkOutputSchema.parse(rawBenchJson);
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
          benchFailureReason =
            'benchmark has no valid device-event samples for the manifest primary case';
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
    let rawProfCsv = '';
    let profExitCode = 0;
    let msprofFailureReason: string | undefined;
    const profExecutedCaseIds: string[] = [];
    const msprofMedianByCase: Record<string, number> = {};
    if (
      benchFailureReason === undefined &&
      response !== undefined &&
      expectedSoSha256 !== undefined &&
      response.postSoSha256 !== expectedSoSha256
    ) {
      msprofFailureReason =
        'profiled artifact SHA-256 does not match the runner-built library after profiling';
    }
    if (benchFailureReason === undefined && msprofFailureReason === undefined) {
      // Profile every frozen case individually so each measured ID has its own valid CSV.
      const msprofByCase = new Map<string, RemoteRunnerMsprofCaseResponse>();
      for (const entry of response?.msprofCases ?? []) {
        if (typeof entry.caseId === 'string' && !msprofByCase.has(entry.caseId)) {
          msprofByCase.set(entry.caseId, entry);
        }
      }
      for (let index = 0; index < expectedCaseIds.length; index += 1) {
        const caseId = expectedCaseIds[index]!;
        const entry = msprofByCase.get(caseId);
        if (entry === undefined) {
          profExitCode = 1;
          msprofFailureReason = `msprof produced no valid op_summary measurement for case ${caseId}`;
          break;
        }
        profExitCode = entry.exitCode ?? 1;
        const profStdout = entry.stdout ?? '';
        const caseCsv = entry.summaryCsv ?? '';
        const profileArtifact = /multiops_bench ok .*?abi=(\d+)\s+artifact=(\S+)/.exec(profStdout);
        if (profExitCode !== 0) {
          msprofFailureReason = `msprof exited with code ${profExitCode} for case ${caseId}`;
          break;
        }
        if (profileArtifact === null) {
          msprofFailureReason = `profile binary did not report its loaded artifact for case ${caseId}`;
          break;
        }
        if (Number(profileArtifact[1]) !== abiVersion || profileArtifact[2] !== remoteSo) {
          msprofFailureReason = `profile binary reported ABI=${profileArtifact[1]} artifact=${profileArtifact[2]} for case ${caseId}`;
          break;
        }
        const completion = /multiops_bench ok \((\d+) cases?: ([^)]*)\)/.exec(profStdout);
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
        if (!hasValidMsprofMeasurement(caseCsv)) {
          msprofFailureReason = `msprof produced no valid op_summary measurement for case ${caseId}`;
          break;
        }
        profExecutedCaseIds.push(caseId);
        const caseProfiling = parseMsprofSummary(caseCsv, fallbackMedianUs);
        msprofMedianByCase[caseId] = caseProfiling.medianLatencyUs;
        rawProfCsv = rawProfCsv.length > 0 ? `${rawProfCsv}\n${caseCsv}` : caseCsv;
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
    let hardwareDetails: HardwareDiagnosticDetails | undefined;
    let hardwareLog = '';
    const hwResponse = response?.hardwareDetail;
    if (hwResponse !== undefined) {
      const hwExitCode = hwResponse.exitCode ?? 0;
      hardwareLog = [
        `[ssh-msprof-op-detail NPU=${deviceId} exit=${hwExitCode}]`,
        hwResponse.stdout ?? '',
        hwResponse.stderr ?? '',
      ]
        .filter((s) => s.length > 0)
        .join('\n');
    }
    const sourceDetail = response?.sourceDetail;
    if (collectSource && sourceDetail !== undefined) {
      const sourceExit = sourceDetail.sourceExitCode ?? 0;
      const sourceNote = sourceDetail.sourceError
        ? `error=${sourceDetail.sourceError}`
        : sourceDetail.sourceTruncated
          ? 'truncated=true'
          : 'ok';
      hardwareLog = [
        hardwareLog,
        `[ssh-msprof-source NPU=${deviceId} exit=${sourceExit} ${sourceNote}]`,
      ]
        .filter((s) => s.length > 0)
        .join('\n');
    }
    if (
      benchFailureReason === undefined &&
      req.collectDetailedHardware !== false &&
      hwResponse !== undefined
    ) {
      try {
        const details = parseMsprofOpDeviceDiagnostics({
          ...(hwResponse.opBasicInfoCsv ? { opBasicInfoCsv: hwResponse.opBasicInfoCsv } : {}),
          ...(hwResponse.pipeUtilizationCsv
            ? { pipeUtilizationCsv: hwResponse.pipeUtilizationCsv }
            : {}),
          ...(hwResponse.resourceConflictCsv
            ? { resourceConflictCsv: hwResponse.resourceConflictCsv }
            : {}),
          ...(hwResponse.memoryUbCsv ? { memoryUbCsv: hwResponse.memoryUbCsv } : {}),
          ...(hwResponse.l2CacheCsv ? { l2CacheCsv: hwResponse.l2CacheCsv } : {}),
          ...(hwResponse.memoryCsv ? { memoryCsv: hwResponse.memoryCsv } : {}),
          ...(hwResponse.memoryL0Csv ? { memoryL0Csv: hwResponse.memoryL0Csv } : {}),
          ...(hwResponse.arithmeticCsv ? { arithmeticCsv: hwResponse.arithmeticCsv } : {}),
          ...(hwResponse.stdout ? { stdout: hwResponse.stdout } : {}),
          ...(devicePrimaryUs !== undefined ? { hostEventMedianUs: devicePrimaryUs } : {}),
          minBytes: req.contract.theoreticalCost.minBytes,
          replayMode: req.coldCache === true ? 'application_cold' : 'kernel_warm',
          ...(collectSource && sourceDetail?.sourceFdata
            ? { sourceFdata: sourceDetail.sourceFdata }
            : {}),
          ...(collectSource && sourceDetail?.sourceSymbolizer
            ? { sourceSymbolizer: sourceDetail.sourceSymbolizer }
            : {}),
          ...(collectSource && sourceDetail?.sourceOpName
            ? { sourceOpName: sourceDetail.sourceOpName }
            : {}),
        });
        const hasDiagnostics = Object.keys(details).some(
          (key) => key !== 'hostEventMedianUs' && key !== 'replayMode',
        );
        if (hasDiagnostics) {
          hardwareDetails = details;
          if (details.memoryDetails?.memoryAmplification !== undefined) {
            profiling = {
              ...profiling,
              memoryAmplification: details.memoryDetails.memoryAmplification,
            };
          }
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') throw err;
        if (req.signal?.aborted) throw createAbortError(req.signal.reason);
        hardwareLog = `[ssh-msprof-op-detail error] ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    let vendorBaseline: VendorBaselineComparison | undefined;
    if (response?.vendorBaseline !== undefined) {
      const vb = response.vendorBaseline;
      const vendorLatency = vb.vendorLatencyUs;
      if (
        vb.available === true &&
        typeof vendorLatency === 'number' &&
        Number.isFinite(vendorLatency) &&
        vendorLatency > 0 &&
        Number.isFinite(tBestUs) &&
        tBestUs > 0
      ) {
        const speedupVsVendor =
          Math.round((vendorLatency / tBestUs) * 10000) / 10000;
        const samples = Array.isArray(vb.samplesUs)
          ? vb.samplesUs.filter(
              (sample) => typeof sample === 'number' && Number.isFinite(sample) && sample > 0,
            )
          : [];
        vendorBaseline = {
          available: true,
          ...(typeof vb.label === 'string' && vb.label.length > 0 ? { label: vb.label } : {}),
          ...(typeof vb.caseId === 'string' && vb.caseId.length > 0
            ? { caseId: vb.caseId }
            : {}),
          vendorLatencyUs: vendorLatency,
          candidateLatencyUs: tBestUs,
          ...(speedupVsVendor > 0 ? { speedupVsVendor } : {}),
          ...(samples.length > 0 ? { samplesUs: samples } : {}),
          measurementMethod: vb.measurementMethod ?? 'npu_event',
        };
      } else if (vb.available === true) {
        vendorBaseline = {
          available: false,
          reason: vb.reason ?? 'vendor baseline returned invalid latency',
        };
      } else {
        vendorBaseline = {
          available: false,
          ...(typeof vb.reason === 'string' && vb.reason.length > 0
            ? { reason: vb.reason }
            : {}),
        };
      }
    }
    let baselineBenchmarks: BaselineBenchmarkResult[] | undefined;
    if ((req.competitorBaselines?.length ?? 0) > 0) {
      baselineBenchmarks = await this.measureCompetitorBaselines({
        req,
        manifest,
        localFrozen,
        deviceId,
        manifestSha256: expectedManifestSha256 ?? req.contract.frozenFiles.manifestSha256,
        candidateLatencyUs: tBestUs,
        candidate: {
          kind: 'abi-so',
          remoteArtifactPath: remoteSo,
          sha256: artifactSha256 ?? '',
        },
        runtime: this.resolveLanguageRuntime(req.contract, req.runtimeProfileId, req.languageOptions),
      });
    }

    const rawLog = [
      `[ssh-stream-sync-bench NPU=${deviceId} abi=${abiVersion} exit=${benchExitCode}]`,
      benchStdout,
      benchStderr,
      `[ssh-msprof NPU=${deviceId} exit=${profExitCode}]`,
      rawProfCsv,
      hardwareLog,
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
      ...(hardwareDetails !== undefined ? { hardwareDetails } : {}),
      ...(vendorBaseline !== undefined ? { vendorBaseline } : {}),
      ...(baselineBenchmarks !== undefined ? { baselineBenchmarks } : {}),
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
          manifestSha256: expectedManifestSha256 ?? req.contract.frozenFiles.manifestSha256,
          toolFailure: !ok,
          ...(failureReason !== undefined ? { failureReason } : {}),
          validMeasurements: ok,
          measuredCaseIds,
        },
      },
      ...(!ok ? { toolFailure: { reason: failureReason ?? 'profiling unavailable' } } : {}),
    };
  }

  private async verifyPythonUnlocked(req: VerifyRequest, startedMs: number): Promise<VerifyResult> {
    const deviceId = req.deviceEnv?.ASCEND_RT_VISIBLE_DEVICES ?? this.defaultDeviceId;
    const isSmoke = req.smokeOnly === true || req.maxRung === 'rung1_smoke';
    const achievedRung: FidelityRung = isSmoke ? 'rung1_smoke' : 'rung2_full_verify';
    const localFrozen = req.frozenDirPath ?? path.join(req.workDir, 'frozen');
    const plan = req.contract.executionPlan;
    const backendId = plan?.language.id ?? 'python';
    const runtime = this.resolveLanguageRuntime(req.contract, req.runtimeProfileId, req.languageOptions);
    const sanitizerRequired = plan?.sanitizer.mode === 'required';
    const sanitizerUnavailable = plan?.sanitizer.mode === 'unavailable';
    const skipSanitizer =
      isSmoke ||
      req.skipSanitizer === true ||
      req.runSanitizer === false ||
      sanitizerUnavailable;
    const emptySanitizer = (reason: string): SanitizerResult => ({
      passed: false,
      zeroError: false,
      issueCount: 1,
      issues: [{ kind: 'other', message: reason }],
      rawSummary: reason,
      completed: false,
      executedCaseIds: [],
    });
    const failResult = (
      reason: string,
      source: 'candidate' | 'tool',
      exitCode: number,
    ): VerifyResult => ({
      ok: false,
      accuracy: emptyAccuracyResult(reason),
      sanitizer: emptySanitizer(reason),
      achievedRung,
      durationMs: Math.max(1, this.now() - startedMs),
      rawLog: `[python-verify] ${reason}`,
      failureSource: source,
      failurePhase: 'verify',
      failureExitCode: exitCode,
      ...(source === 'tool' ? { toolFailure: { reason } } : {}),
    });

    const loaded = await this.loadFrozenManifest(
      localFrozen,
      req.workDir,
      req.contract,
      req.frozenDirPath !== undefined,
    );
    if (!loaded.ok) {
      return failResult(loaded.reason, 'tool', 1);
    }
    const manifest = loaded.manifest;
    const expectedCaseIds = manifest.cases.map((c) => c.caseId);
    const entry = resolvePythonEntryPoint(req.contract);
    const staged = await this.stagePythonInvocation({
      workDir: req.workDir,
      contract: req.contract,
      manifest,
      localFrozen,
      ...(req.timeoutMs ? { timeoutMs: req.timeoutMs } : {}),
      ...(req.signal ? { signal: req.signal } : {}),
      ...(req.runtimeProfileId ? { runtimeProfileId: req.runtimeProfileId } : {}),
    });
    if (!staged.ok) {
      return failResult(staged.reason, staged.candidate ? 'candidate' : 'tool', 1);
    }
    const expectedManifestSha256 =
      (await sha256OfFile(path.join(localFrozen, 'manifest.sha256'))) ??
      req.contract.frozenFiles.manifestSha256;
    const requiredIdentity = req.expectedArtifactIdentity;
    if (requiredIdentity !== undefined) {
      const identityMismatch =
        (requiredIdentity.artifactSha256 !== undefined &&
          requiredIdentity.artifactSha256 !== staged.sourceSha256) ||
        (requiredIdentity.sourceSha256 !== undefined &&
          requiredIdentity.sourceSha256 !== staged.sourceSha256) ||
        (requiredIdentity.manifestSha256 !== undefined &&
          requiredIdentity.manifestSha256 !== expectedManifestSha256) ||
        (requiredIdentity.abiVersion !== undefined && requiredIdentity.abiVersion !== 1) ||
        requiredIdentity.sanitizerArtifactSha256 !== undefined;
      if (identityMismatch) {
        return failResult('R2 artifact identity does not match the registered R1 candidate', 'tool', 1);
      }
    }
    const verifyFlags = isSmoke ? ' --smoke-only --max-cases 2' : '';
    const verifyScript = [
      this.buildPythonRuntimePrelude({
        runtime,
        contract: req.contract,
        ...(req.languageOptions ? { languageOptions: req.languageOptions } : {}),
        remoteDir: staged.remoteRoot,
        deviceId,
      }),
      `${shellQuote(runtime.pythonBin)} ${shellQuote(staged.verifierPath)} --work-dir ${shellQuote(staged.remoteRoot)} --frozen-dir ${shellQuote(`${staged.remoteRoot}/frozen`)} --worker-script ${shellQuote(staged.workerPath)} --source-root ${shellQuote(staged.sourceRoot)} --entry-point ${shellQuote(entry.entryPoint)} --expect-source-sha256 ${shellQuote(staged.sourceSha256)} --expect-frozen-sha256 ${shellQuote(expectedManifestSha256)} --runtime-fingerprint ${shellQuote(runtime.runtimeFingerprint)} --cache-dir ${shellQuote(staged.cacheDir)} --isolation-command ${shellQuote(JSON.stringify(runtime.workerIsolationCommand))} --require-npu${verifyFlags}`,
    ].join(' && ');
    let pyRes: SshExecResult;
    try {
      pyRes = await this.runDeviceJob(deviceId, verifyScript, {
        cwd: req.workDir,
        remoteDir: this.getRemoteWorkDir(req.workDir),
        timeoutMs: req.timeoutMs,
        signal: req.signal,
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw err;
      return failResult(err instanceof Error ? err.message : String(err), 'tool', 127);
    }
    throwIfAborted(req.signal);

    let accuracy: AccuracyResult;
    let accuracyToolFailure = false;
    let accuracyFailureReason: string | undefined;
    let executedCaseIds = extractExecutedCaseIds(pyRes.stdout);
    let parsedAny = false;
    try {
      accuracy = parseDoubleGoldenJsonOutput(pyRes.stdout);
      parsedAny = true;
    } catch (err) {
      accuracyFailureReason = `python-callable verifier emitted no valid JSON: ${
        err instanceof Error ? err.message : String(err)
      }`;
      accuracy = { ...emptyAccuracyResult(accuracyFailureReason), executedCaseIds };
    }
    if (executedCaseIds.length === 0) {
      executedCaseIds = accuracy.executedCaseIds ?? accuracy.cases.map((c) => c.caseId);
    }
    if (pyRes.exitCode !== 0 && !parsedAny) {
      accuracyToolFailure = true;
      accuracyFailureReason =
        pyRes.stderr.trim() || `python-callable verifier exited with code ${pyRes.exitCode}`;
    } else if (accuracy.toolFailure === true) {
      accuracyToolFailure = true;
      accuracyFailureReason = accuracy.error ?? `python-callable verifier failed (exit ${pyRes.exitCode})`;
    }
    const identityMissing =
      accuracy.sourceSha256 === undefined ||
      accuracy.manifestSha256 === undefined ||
      accuracy.device === undefined;
    const identityMismatch =
      (accuracy.sourceSha256 !== undefined && accuracy.sourceSha256 !== staged.sourceSha256) ||
      (accuracy.manifestSha256 !== undefined &&
        accuracy.manifestSha256 !== expectedManifestSha256) ||
      accuracy.device === 'cpu' ||
      (accuracy.invocationAdapter !== undefined && accuracy.invocationAdapter !== 'python-callable') ||
      (accuracy.backendId !== undefined && accuracy.backendId !== backendId) ||
      (accuracy.runtimeFingerprint !== undefined &&
        accuracy.runtimeFingerprint !== runtime.runtimeFingerprint);
    const rowIds = accuracy.cases.map((c) => c.caseId);
    const rowDiff = diffExecutedCaseIds(executedCaseIds, rowIds);
    const caseDiff =
      !isSmoke && expectedCaseIds.length > 0
        ? diffExecutedCaseIds(expectedCaseIds, executedCaseIds)
        : { ok: true, missing: [], unexpected: [], duplicates: [] };
    let evidenceReason = accuracyFailureReason;
    if (!accuracyToolFailure && identityMissing) {
      accuracyToolFailure = true;
      evidenceReason = 'verifier did not report its source snapshot SHA-256, manifest SHA-256 and device';
    } else if (!accuracyToolFailure && identityMismatch) {
      accuracyToolFailure = true;
      evidenceReason = 'verifier reported a different source snapshot/manifest/device identity than the runner bound';
    } else if (!accuracyToolFailure && (!rowDiff.ok || rowIds.length === 0)) {
      accuracyToolFailure = true;
      evidenceReason = `accuracy result rows do not match executed case IDs (rows=${rowIds.length}, executed=${executedCaseIds.length})`;
    } else if (!accuracyToolFailure && !caseDiff.ok) {
      accuracyToolFailure = true;
      evidenceReason = [
        caseDiff.missing.length > 0 ? `missing cases [${caseDiff.missing.join(',')}]` : '',
        caseDiff.unexpected.length > 0 ? `unexpected cases [${caseDiff.unexpected.join(',')}]` : '',
        caseDiff.duplicates.length > 0 ? `duplicate cases [${caseDiff.duplicates.join(',')}]` : '',
        executedCaseIds.length === 0 ? 'no cases executed' : '',
      ]
        .filter((part) => part.length > 0)
        .join('; ');
    }
    if (accuracyToolFailure) {
      accuracy = {
        ...accuracy,
        passed: false,
        toolFailure: true,
        error: evidenceReason ?? accuracy.error,
        executedCaseIds,
      };
      accuracyFailureReason = evidenceReason;
    }

    let sanitizer: SanitizerResult;
    let sanitizerToolFailure = false;
    let sanitizerFailureReason: string | undefined;
    let sanExitCode = 0;
    if (sanitizerUnavailable) {
      sanitizer = {
        passed: true,
        zeroError: true,
        issueCount: 0,
        issues: [],
        rawSummary: `msSanitizer not applicable: ${plan?.sanitizer.reason ?? 'backend declares sanitizer unavailable'}`,
        completed: false,
        executedCaseIds: [],
        applicable: false,
      };
    } else if (skipSanitizer) {
      sanitizer = {
        passed: true,
        zeroError: true,
        issueCount: 0,
        issues: [],
        rawSummary: 'msSanitizer skipped by request',
        completed: false,
        executedCaseIds: [],
      };
    } else if (sanitizerRequired) {
      sanitizerToolFailure = true;
      sanitizerFailureReason =
        'python-callable execution has no msSanitizer adapter; the frozen plan requires a sanitizer run';
      sanitizer = emptySanitizer(sanitizerFailureReason);
    } else {
      sanitizerToolFailure = true;
      sanitizerFailureReason = 'execution plan did not declare a supported sanitizer mode';
      sanitizer = emptySanitizer(sanitizerFailureReason);
    }

    const sanitizerOk = req.contract.accuracyPolicy.requireSanitizerZeroError
      ? sanitizer.zeroError && sanitizer.passed
      : sanitizer.passed;
    const ok = accuracy.passed && sanitizerOk && !accuracyToolFailure && !sanitizerToolFailure;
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
        sourceSha256: staged.sourceSha256,
        manifestSha256: expectedManifestSha256,
        artifactKind: 'python-source',
        backendId,
        invocationAdapter: 'python-callable',
        runtimeFingerprint: runtime.runtimeFingerprint,
        measurementMethod: 'isolated_python_worker',
        toolFailure: accuracyToolFailure,
        ...(accuracyFailureReason !== undefined ? { failureReason: accuracyFailureReason } : {}),
      },
      sanitizer: {
        status: sanitizerUnavailable
          ? 'not_applicable'
          : skipSanitizer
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
        sourceSha256: staged.sourceSha256,
        manifestSha256: expectedManifestSha256,
        artifactKind: 'python-source',
        backendId,
        invocationAdapter: 'python-callable',
        runtimeFingerprint: runtime.runtimeFingerprint,
        applicability: sanitizerUnavailable ? 'unavailable' : 'required',
        toolFailure: sanitizerToolFailure,
        ...(sanitizerUnavailable
          ? {
              completedSummary: `not applicable: ${plan?.sanitizer.reason ?? 'backend declares sanitizer unavailable'}`,
            }
          : {}),
        ...(sanitizerFailureReason !== undefined ? { failureReason: sanitizerFailureReason } : {}),
      },
    };
    return {
      ok,
      accuracy,
      sanitizer,
      achievedRung,
      durationMs: Math.max(1, this.now() - startedMs),
      rawLog: [
        `[ssh-python-verify NPU=${deviceId} rung=${achievedRung} runtime=${runtime.runtimeFingerprint} exit=${pyRes.exitCode}]`,
        pyRes.stdout,
        pyRes.stderr,
      ]
        .filter((s) => s.length > 0)
        .join('\n'),
      verificationEvidence,
      failureSource: anyToolFailure ? 'tool' : ok ? undefined : 'candidate',
      ...(anyToolFailure
        ? { toolFailure: { reason: accuracyFailureReason ?? sanitizerFailureReason ?? 'verification tool failure' } }
        : {}),
    };
  }

  private async benchmarkPythonUnlocked(
    req: ProfileRequest,
    startedMs: number,
  ): Promise<ProfileResult> {
    const deviceId = req.deviceEnv?.ASCEND_RT_VISIBLE_DEVICES ?? this.defaultDeviceId;
    const warmupRuns = req.warmupRuns ?? 2;
    const repeatRuns = req.repeatRuns ?? 5;
    const localFrozen = req.frozenDirPath ?? path.join(req.workDir, 'frozen');
    const plan = req.contract.executionPlan;
    const backendId = plan?.language.id ?? 'python';
    const runtime = this.resolveLanguageRuntime(req.contract, req.runtimeProfileId, req.languageOptions);
    const fallbackProfile = (
      reason: string,
      exitCode: number,
      failureSource: 'candidate' | 'tool' = 'tool',
      failurePhase?: 'compile' | 'build' | 'verify' | 'profile',
      compileDiagnostics?: BuildDiagnostic[],
      failureExitCode?: number,
    ): ProfileResult => ({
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
      rawLog: `[python-profile] ${reason}`,
      failureSource,
      ...(failurePhase !== undefined ? { failurePhase } : {}),
      ...(compileDiagnostics !== undefined ? { compileDiagnostics } : {}),
      ...(failureExitCode !== undefined ? { failureExitCode } : {}),
      verificationEvidence: {
        schemaVersion: '1.0',
        profiling: {
          status: 'unavailable',
          expectedCaseIds: [],
          executedCaseIds: [],
          exitCode,
          device: deviceId,
          toolFailure: failureSource === 'tool',
          failureReason: reason,
          validMeasurements: false,
          measuredCaseIds: [],
        },
      },
      ...(failureSource === 'tool' ? { toolFailure: { reason } } : {}),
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
    const entry = resolvePythonEntryPoint(req.contract);
    const staged = await this.stagePythonInvocation({
      workDir: req.workDir,
      contract: req.contract,
      manifest,
      localFrozen,
      ...(req.timeoutMs ? { timeoutMs: req.timeoutMs } : {}),
      ...(req.signal ? { signal: req.signal } : {}),
      ...(req.runtimeProfileId ? { runtimeProfileId: req.runtimeProfileId } : {}),
    });
    if (!staged.ok) {
      return fallbackProfile(staged.reason, 1, staged.candidate ? 'candidate' : 'tool', 'build');
    }
    const expectedManifestSha256 =
      (await sha256OfFile(path.join(localFrozen, 'manifest.sha256'))) ??
      req.contract.frozenFiles.manifestSha256;
    const benchScript = [
      this.buildPythonRuntimePrelude({
        runtime,
        contract: req.contract,
        ...(req.languageOptions ? { languageOptions: req.languageOptions } : {}),
        remoteDir: staged.remoteRoot,
        deviceId,
      }),
      `${shellQuote(runtime.pythonBin)} ${shellQuote(staged.workerPath)} --mode bench --source-root ${shellQuote(staged.sourceRoot)} --entry-point ${shellQuote(entry.entryPoint)} --expect-source-sha256 ${shellQuote(staged.sourceSha256)} --cache-dir ${shellQuote(staged.cacheDir)} --require-npu --warmup ${warmupRuns} --repeat ${repeatRuns} --backend-id ${shellQuote(backendId)} --runtime-fingerprint ${shellQuote(runtime.runtimeFingerprint)} --manifest-sha256 ${shellQuote(expectedManifestSha256)}`,
    ].join(' && ');
    let benchRes: SshExecResult;
    try {
      benchRes = await this.runDeviceJob(deviceId, benchScript, {
        cwd: req.workDir,
        remoteDir: this.getRemoteWorkDir(req.workDir),
        timeoutMs: req.timeoutMs,
        signal: req.signal,
        isolate: true,
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw err;
      return fallbackProfile(err instanceof Error ? err.message : String(err), 127);
    }
    throwIfAborted(req.signal);

    let benchParsed: z.infer<typeof BenchmarkOutputSchema> | undefined;
    let benchFailureReason: string | undefined;
    let executedCaseIds = extractExecutedCaseIds(benchRes.stdout);
    if (benchRes.exitCode !== 0) {
      benchFailureReason = benchRes.stderr.includes('quarantined')
        ? benchRes.stderr.trim()
        : `python-callable benchmark exited with code ${benchRes.exitCode}`;
    } else {
      try {
        benchParsed = BenchmarkOutputSchema.parse(extractMarkedJsonPayload(benchRes.stdout));
        executedCaseIds =
          benchParsed.executedCaseIds ?? Object.keys(benchParsed.perCaseLatenciesUs ?? {});
        const missingIdentity =
          benchParsed.sourceSha256 === undefined ||
          benchParsed.manifestSha256 === undefined ||
          benchParsed.device === undefined ||
          benchParsed.invocationAdapter === undefined ||
          benchParsed.backendId === undefined ||
          benchParsed.runtimeFingerprint === undefined;
        const mismatchIdentity =
          (benchParsed.sourceSha256 !== undefined &&
            benchParsed.sourceSha256 !== staged.sourceSha256) ||
          (benchParsed.manifestSha256 !== undefined &&
            benchParsed.manifestSha256 !== expectedManifestSha256) ||
          (benchParsed.backendId !== undefined && benchParsed.backendId !== backendId) ||
          (benchParsed.runtimeFingerprint !== undefined &&
            benchParsed.runtimeFingerprint !== runtime.runtimeFingerprint) ||
          (benchParsed.invocationAdapter !== undefined &&
            benchParsed.invocationAdapter !== 'python-callable');
        const caseCoverage = diffExecutedCaseIds(expectedCaseIds, executedCaseIds);
        if (missingIdentity) {
          benchFailureReason =
            'benchmark did not report its source snapshot SHA-256, manifest, device, backend and runtime fingerprint';
        } else if (mismatchIdentity) {
          benchFailureReason =
            'benchmark reported a different source/manifest/backend/runtime identity than the runner bound';
        } else if (benchParsed.device === 'cpu') {
          benchFailureReason = 'benchmark fell back to CPU; real-device profiling requires NPU';
        } else if (benchParsed.timing?.protocolVersion !== 'python-callable-1') {
          benchFailureReason = 'benchmark timing protocol is not python-callable-1';
        } else if (benchParsed.timing?.method !== 'npu_event') {
          benchFailureReason = 'benchmark timing method is not an NPU device event';
        } else if (benchParsed.timing?.primaryCaseId !== manifest.primaryCaseId) {
          benchFailureReason = `benchmark primary case ${benchParsed.timing?.primaryCaseId ?? 'missing'} does not match manifest primary ${manifest.primaryCaseId}`;
        } else if (
          !Array.isArray(benchParsed.timing?.samplesUs) ||
          benchParsed.timing.samplesUs.length === 0 ||
          benchParsed.timing.samplesUs.some((sample) => !Number.isFinite(sample) || sample <= 0)
        ) {
          benchFailureReason = 'benchmark has no valid device-event samples for the manifest primary case';
        } else if (!caseCoverage.ok) {
          benchFailureReason = `benchmark did not measure every frozen case (measured=${executedCaseIds.join(',') || 'none'})`;
        }
      } catch (err) {
        benchFailureReason = `python-callable benchmark emitted no valid JSON: ${
          err instanceof Error ? err.message : String(err)
        }`;
      }
    }
    const ok = benchFailureReason === undefined && benchParsed !== undefined;
    const parsed = benchParsed;
    if (
      !ok ||
      parsed === undefined ||
      parsed.medianLatencyUs === undefined ||
      !Number.isFinite(parsed.medianLatencyUs) ||
      parsed.medianLatencyUs <= 0
    ) {
      return fallbackProfile(benchFailureReason ?? 'no valid device-event primary measurement', 1, 'candidate', 'profile');
    }
    const devicePrimaryUs = parsed.medianLatencyUs;
    let profiling = parseMsprofSummary('', devicePrimaryUs);
    profiling = { ...profiling, medianLatencyUs: devicePrimaryUs };
    const tBestUs = devicePrimaryUs;
    const tBaseUs = req.baselineLatencyUs ?? tBestUs;
    const tFirstUs = req.firstCandidateLatencyUs ?? tBestUs;
    const roofline = computeRooflineMetrics({
      ops: req.contract.theoreticalCost.ops,
      minBytes: req.contract.theoreticalCost.minBytes,
      tBaseUs,
      tFirstUs,
      tBestUs,
      pPeakOpsPerSec: req.pPeakOpsPerSec ?? this.defaultPPeakOpsPerSec,
      bPeakBytesPerSec: req.bPeakBytesPerSec ?? this.defaultBPeakBytesPerSec,
    });
    let baselineBenchmarks: BaselineBenchmarkResult[] | undefined;
    if ((req.competitorBaselines?.length ?? 0) > 0) {
      baselineBenchmarks = await this.measureCompetitorBaselines({
        req,
        manifest,
        localFrozen,
        deviceId,
        manifestSha256: expectedManifestSha256,
        candidateLatencyUs: devicePrimaryUs,
        candidate: {
          kind: 'python',
          sourceRootLocal: path.join(req.workDir, '.multiops-runner', 'python-driver', 'snapshot'),
          entryPoint: entry.entryPoint,
          sha256: staged.sourceSha256,
        },
        runtime,
      });
    }
    return {
      ok: true,
      profiling,
      roofline,
      samplesUs: parsed.samplesUs,
      ...(parsed.perCaseLatenciesUs !== undefined
        ? { perCaseLatenciesUs: parsed.perCaseLatenciesUs }
        : {}),
      ...(parsed.timing !== undefined ? { timing: parsed.timing } : {}),
      primaryShapeLatencyUs: parsed.primaryShapeLatencyUs ?? devicePrimaryUs,
      ...(parsed.geoMeanLatencyUs !== undefined
        ? { geoMeanLatencyUs: parsed.geoMeanLatencyUs }
        : {}),
      achievedRung: 'rung3_profile',
      warmupRuns: parsed.warmupRuns ?? warmupRuns,
      repeatRuns: parsed.repeatRuns ?? repeatRuns,
      durationMs: Math.max(1, this.now() - startedMs),
      rawLog: [
        `[ssh-python-bench NPU=${deviceId} runtime=${runtime.runtimeFingerprint} exit=${benchRes.exitCode}]`,
        benchRes.stdout,
        benchRes.stderr,
      ]
        .filter((s) => s.length > 0)
        .join('\n'),
      ...(baselineBenchmarks !== undefined ? { baselineBenchmarks } : {}),
      verificationEvidence: {
        schemaVersion: '1.0',
        profiling: {
          status: 'passed',
          expectedCaseIds,
          executedCaseIds,
          exitCode: benchRes.exitCode,
          device: deviceId,
          sourceSha256: staged.sourceSha256,
          manifestSha256: expectedManifestSha256,
          artifactKind: 'python-source',
          backendId,
          invocationAdapter: 'python-callable',
          runtimeFingerprint: runtime.runtimeFingerprint,
          measurementMethod: 'npu_event',
          toolFailure: false,
          validMeasurements: true,
          measuredCaseIds: executedCaseIds,
        },
      },
    };
  }

  private async measureCompetitorBaselines(params: {
    req: ProfileRequest;
    manifest: CaseManifest;
    localFrozen: string;
    deviceId: string;
    manifestSha256: string;
    candidateLatencyUs: number;
    candidate:
      | { kind: 'python'; sourceRootLocal: string; entryPoint: string; sha256: string }
      | { kind: 'abi-so'; remoteArtifactPath: string; sha256: string };
    runtime: ReturnType<SshRemoteCannToolchainRunner['resolveLanguageRuntime']>;
  }): Promise<BaselineBenchmarkResult[] | undefined> {
    const specs = params.req.competitorBaselines ?? [];
    if (specs.length === 0) {
      return undefined;
    }
    const cache = params.req.baselineAccuracyCache ?? {};
    const resultsById = new Map<string, BaselineBenchmarkResult>();
    const runnable: Array<{
      spec: RuntimeBaselineSpec;
      kind: 'python-callable' | 'abi-so';
      localRoot?: string;
      localArtifact?: string;
      remoteBase: string;
      entryPoint?: string;
      metadata: Record<string, unknown>;
    }> = [];
    const recordedFallback = (
      spec: RuntimeBaselineSpec,
      status: 'recorded' | 'error',
      extra: Partial<BaselineBenchmarkResult>,
    ): BaselineBenchmarkResult => {
      const revision = spec.revision;
      return {
        baselineId: revision.baselineId,
        revisionId: revision.revisionId,
        label: revision.label,
        kind: revision.kind,
        status,
        samplesUs: [],
        confirmed: false,
        evidenceKind: status === 'recorded' ? 'recorded' : 'paired',
        accuracyStatus: cache[revision.revisionId]?.status ?? 'unverified',
        ...(cache[revision.revisionId]?.note !== undefined
          ? { accuracyNote: cache[revision.revisionId]!.note }
          : {}),
        ...extra,
      };
    };
    for (const spec of specs) {
      const revision = spec.revision;
      if (revision.kind === 'recorded') {
        const recordedLatency = revision.recordedLatencyUs;
        if (recordedLatency === undefined || !(recordedLatency > 0)) {
          resultsById.set(
            revision.revisionId,
            recordedFallback(spec, 'error', { error: 'recorded baseline has no positive latencyUs' }),
          );
          continue;
        }
        resultsById.set(
          revision.revisionId,
          recordedFallback(spec, 'recorded', {
            latencyUs: recordedLatency,
            candidateLatencyUs: params.candidateLatencyUs,
            speedupVsBaseline: recordedLatency / params.candidateLatencyUs,
            measurementMethod: 'recorded',
          }),
        );
        continue;
      }
      const safeId = `${revision.baselineId.replace(/[^a-zA-Z0-9_.-]+/g, '_')}-${revision.revisionId.replace(/[^a-zA-Z0-9_.-]+/g, '_')}`;
      if (revision.kind === 'abi-so') {
        const artifactRel =
          revision.artifactRelPath ?? 'artifact/libmultiops_op.so';
        const localArtifact = path.resolve(spec.revisionDir, artifactRel);
        if (!localArtifact.startsWith(`${path.resolve(spec.revisionDir)}${path.sep}`)) {
          resultsById.set(
            revision.revisionId,
            recordedFallback(spec, 'error', { error: 'baseline artifact path escapes its revision directory' }),
          );
          continue;
        }
        const actualSha = await sha256OfFile(localArtifact);
        if (actualSha === undefined) {
          resultsById.set(
            revision.revisionId,
            recordedFallback(spec, 'error', { error: `baseline artifact not found: ${artifactRel}` }),
          );
          continue;
        }
        if (revision.artifactSha256 !== undefined && actualSha !== revision.artifactSha256) {
          resultsById.set(
            revision.revisionId,
            recordedFallback(spec, 'error', {
              error: `baseline artifact SHA-256 mismatch: expected ${revision.artifactSha256}, got ${actualSha}`,
            }),
          );
          continue;
        }
        runnable.push({
          spec,
          kind: 'abi-so',
          localArtifact,
          remoteBase: `.competitors/${safeId}`,
          metadata: {},
        });
        continue;
      }
      if (revision.kind === 'python-callable') {
        const sourceRel = revision.artifactRelPath ?? 'source';
        const localRoot = path.resolve(spec.revisionDir, sourceRel);
        if (!localRoot.startsWith(`${path.resolve(spec.revisionDir)}${path.sep}`)) {
          resultsById.set(
            revision.revisionId,
            recordedFallback(spec, 'error', { error: 'baseline source path escapes its revision directory' }),
          );
          continue;
        }
        const sourceSha = await computePythonSourceSha256(localRoot);
        if (sourceSha === undefined) {
          resultsById.set(
            revision.revisionId,
            recordedFallback(spec, 'error', { error: `baseline source not found under ${sourceRel}` }),
          );
          continue;
        }
        if (revision.artifactSha256 !== undefined && sourceSha !== revision.artifactSha256) {
          resultsById.set(
            revision.revisionId,
            recordedFallback(spec, 'error', {
              error: `baseline source SHA-256 mismatch: expected ${revision.artifactSha256}, got ${sourceSha}`,
            }),
          );
          continue;
        }
        runnable.push({
          spec,
          kind: 'python-callable',
          localRoot,
          remoteBase: `.competitors/${safeId}/source`,
          ...(revision.entryPoint !== undefined ? { entryPoint: revision.entryPoint } : {}),
          metadata: {},
        });
      }
    }
    if (runnable.length === 0) {
      return specs.map(
        (spec) =>
          resultsById.get(spec.revision.revisionId) ??
          recordedFallback(spec, 'error', { error: 'baseline was not staged' }),
      );
    }
    try {
      const key = createHash('sha256')
        .update(
          JSON.stringify({
            candidateSha: params.candidate.sha256,
            manifestSha: params.manifestSha256,
            baselines: runnable.map((entry) => entry.spec.revision.revisionId).sort(),
            v: PYTHON_RUNNER_VERSION,
          }),
        )
        .digest('hex')
        .slice(0, 16);
      const remoteRoot = `${this.remoteWorkRoot}/.competitors/${key}`;
      const stageDir = path.join(params.req.workDir, '.multiops-runner', 'competitor-driver');
      await fs.rm(stageDir, { recursive: true, force: true });
      await fs.mkdir(stageDir, { recursive: true });
      await fs.writeFile(
        path.join(stageDir, 'baseline_bench.py'),
        buildPythonBaselineBenchScript(params.req.contract, params.manifest),
        'utf8',
      );
      if (params.candidate.kind === 'python') {
        await this.syncDirectoryToRemote(params.candidate.sourceRootLocal, `${remoteRoot}/candidate`, {
          cleanRemote: true,
          ...(params.req.timeoutMs ? { timeoutMs: params.req.timeoutMs } : {}),
          ...(params.req.signal ? { signal: params.req.signal } : {}),
        });
      } else {
        await this.runRemoteBashSafe(`mkdir -p ${shellQuote(remoteRoot)}`, {
          cwd: params.req.workDir,
          timeoutMs: 30_000,
        });
      }
      const uploadText = async (rel: string, content: string): Promise<void> => {
        const res = await this.runRemoteBashSafe(
          `mkdir -p ${shellQuote(path.posix.dirname(`${remoteRoot}/${rel}`))} && cat > ${shellQuote(`${remoteRoot}/${rel}`)}`,
          { cwd: params.req.workDir, stdin: content, timeoutMs: 120_000 },
        );
        if (res.exitCode !== 0) {
          throw new Error(`failed to upload ${rel}: ${res.stderr.slice(0, 400)}`);
        }
      };
      await uploadText('baseline_bench.py', buildPythonBaselineBenchScript(params.req.contract, params.manifest));
      const baselineMetadata: Array<Record<string, unknown>> = [];
      for (const entry of runnable) {
        const revision = entry.spec.revision;
        const remoteBaseAbs = `${remoteRoot}/${entry.remoteBase}`;
        if (entry.kind === 'python-callable') {
          await this.syncDirectoryToRemote(entry.localRoot!, remoteBaseAbs, {
            cleanRemote: true,
            ...(params.req.timeoutMs ? { timeoutMs: params.req.timeoutMs } : {}),
            ...(params.req.signal ? { signal: params.req.signal } : {}),
          });
          baselineMetadata.push({
            baselineId: revision.baselineId,
            revisionId: revision.revisionId,
            label: revision.label,
            kind: 'python-callable',
            runtimeRoot: remoteBaseAbs,
            entryPoint:
              entry.entryPoint ??
              (revision.module !== undefined
                ? undefined
                : `op_kernel/${revision.baselineId.replace(/[^a-zA-Z0-9_]+/g, '_').toLowerCase()}_kernel.py::run`),
            ...(revision.module !== undefined ? { module: revision.module } : {}),
            ...(revision.callable !== undefined ? { callable: revision.callable } : {}),
          });
        } else {
          const bytes = await fs.readFile(entry.localArtifact!);
          await this.runRemoteBashSafe(
            `mkdir -p ${shellQuote(remoteBaseAbs)} && cat > ${shellQuote(`${remoteBaseAbs}/libmultiops_op.so`)} && chmod 444 ${shellQuote(`${remoteBaseAbs}/libmultiops_op.so`)}`,
            { cwd: params.req.workDir, stdin: bytes, timeoutMs: 180_000 },
          );
          baselineMetadata.push({
            baselineId: revision.baselineId,
            revisionId: revision.revisionId,
            label: revision.label,
            kind: 'abi-so',
            runtimeRoot: remoteBaseAbs,
            artifactRelPath: 'libmultiops_op.so',
          });
        }
      }
      const validationIds: string[] = [];
      if (params.req.validateBaselineAccuracy === true) {
        for (const entry of runnable) {
          const revisionId = entry.spec.revision.revisionId;
          if (cache[revisionId] === undefined) {
            validationIds.push(revisionId);
          }
        }
      }
      let goldenRel = '';
      if (validationIds.length > 0) {
        await this.syncDirectoryToRemote(params.localFrozen, `${remoteRoot}/frozen`, {
          cleanRemote: true,
          ...(params.req.timeoutMs ? { timeoutMs: params.req.timeoutMs } : {}),
          ...(params.req.signal ? { signal: params.req.signal } : {}),
        });
        goldenRel = `frozen/${params.req.contract.frozenFiles.goldenScriptRelPath}`;
      }
      await uploadText('baselines.json', JSON.stringify(baselineMetadata));
      const candidateArgs =
        params.candidate.kind === 'python'
          ? `--candidate-root candidate --candidate-kind python --candidate-sha ${shellQuote(params.candidate.sha256)} --entry-point ${shellQuote(params.candidate.entryPoint)}`
          : `--candidate-root ${shellQuote(path.posix.dirname(params.candidate.remoteArtifactPath))} --candidate-kind abi-so --candidate-sha ${shellQuote(params.candidate.sha256)} --entry-point ${shellQuote(path.posix.basename(params.candidate.remoteArtifactPath))}`;
      const command = [
        this.buildPythonRuntimePrelude({
          runtime: params.runtime,
          contract: params.req.contract,
          ...(params.req.languageOptions
            ? { languageOptions: params.req.languageOptions }
            : {}),
          remoteDir: remoteRoot,
          deviceId: params.deviceId,
        }),
        `${shellQuote(params.runtime.pythonBin)} ${shellQuote(`${remoteRoot}/baseline_bench.py`)} ${candidateArgs} --baselines-json ${shellQuote(`${remoteRoot}/baselines.json`)} --frozen-manifest-sha256 ${shellQuote(params.manifestSha256)} --candidate-latency-us ${params.candidateLatencyUs} --cache-dir ${shellQuote(`${remoteRoot}/jit_cache`)} --backend-id ${shellQuote(params.runtime.languageId)} --runtime-fingerprint ${shellQuote(params.runtime.runtimeFingerprint)} --warmup 2 --repeat 5 --require-npu${validationIds.length > 0 ? ` --golden-path ${shellQuote(goldenRel)} --validate-revision-ids ${shellQuote(validationIds.join(','))}` : ''}`,
      ].join(' && ');
      const res = await this.runDeviceJob(params.deviceId, command, {
        cwd: params.req.workDir,
        remoteDir: this.getRemoteWorkDir(params.req.workDir),
        timeoutMs: params.req.timeoutMs,
        signal: params.req.signal,
        isolate: true,
      });
      throwIfAborted(params.req.signal);
      let payload:
        | { results?: unknown[]; error?: string; frozenManifestSha256?: string; candidateSha256?: string }
        | undefined;
      try {
        payload = extractMarkedJsonPayload(res.stdout) as typeof payload;
      } catch {
        payload = undefined;
      }
      const rawResults = Array.isArray(payload?.results) ? payload.results : [];
      const resultById = new Map<string, BaselineBenchmarkResult>();
      for (const raw of rawResults) {
        const parsed = BaselineBenchmarkResultSchema.safeParse(raw);
        if (!parsed.success) {
          continue;
        }
        resultById.set(parsed.data.revisionId, parsed.data);
      }
      for (const entry of runnable) {
        const revision = entry.spec.revision;
        let result = resultById.get(revision.revisionId);
        if (result === undefined) {
          result = recordedFallback(entry.spec, 'error', {
            error:
              payload?.error ??
              `baseline benchmark produced no result (exit ${res.exitCode}): ${res.stderr.slice(0, 400)}`,
          });
        }
        const cached = cache[revision.revisionId];
        if (cached !== undefined) {
          result = {
            ...result,
            accuracyStatus: cached.status,
            ...(cached.note !== undefined ? { accuracyNote: cached.note } : {}),
          };
        }
        if (
          result.speedupVsBaseline === undefined &&
          result.latencyUs !== undefined &&
          result.candidateLatencyUs !== undefined &&
          result.candidateLatencyUs > 0
        ) {
          result = { ...result, speedupVsBaseline: result.latencyUs / result.candidateLatencyUs };
        }
        resultsById.set(revision.revisionId, result);
      }
      return specs.map(
        (spec) =>
          resultsById.get(spec.revision.revisionId) ??
          recordedFallback(spec, 'error', { error: 'baseline was not measured' }),
      );
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw err;
      const reason = err instanceof Error ? err.message : String(err);
      return specs.map(
        (spec) =>
          resultsById.get(spec.revision.revisionId) ??
          recordedFallback(spec, 'error', { error: `baseline benchmark failed: ${reason}` }),
      );
    }
  }

  async runCleanBuildVerification(req: CleanBuildVerifyRequest): Promise<CleanBuildVerifyResult> {
    throwIfAborted(req.signal);
    return this.withOperationDeadline(req.timeoutMs, () =>
      this.runCleanBuildVerificationUnlocked(req),
    );
  }

  private async runCleanBuildVerificationUnlocked(
    req: CleanBuildVerifyRequest,
  ): Promise<CleanBuildVerifyResult> {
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
    const isPython = isPythonCallableContract(req.contract);

    // Runner-owned build: candidate CMakeLists.txt and multiops_bench are never executed.
    let build: BuildResult;
    if (isPython) {
      build = await this.build({
        workDir: req.cleanDir,
        contract: req.contract,
        clean: true,
        useCcache: false,
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        ...(req.languageOptions !== undefined ? { languageOptions: req.languageOptions } : {}),
        ...(req.runtimeProfileId !== undefined ? { runtimeProfileId: req.runtimeProfileId } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
      });
      if (!build.ok) {
        failedGates.push('clean_build');
        return {
          passed: false,
          failedGates,
          cleanDir: req.cleanDir,
          manifestVerified,
          build,
          durationMs: Math.max(1, this.now() - startedMs),
          rawReport: `CleanBuildVerification failed at clean_build:\n${build.rawLog}`,
          ...(build.toolFailure !== undefined ? { toolFailure: { reason: build.toolFailure.reason } } : {}),
          failureSource: build.failureSource ?? 'candidate',
        };
      }
    } else {
      const built = await this.buildRunnerDriver({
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
        const failedBuild: BuildResult = {
          ok: false,
          exitCode: 1,
          durationMs: 0,
          diagnostics: [],
          rawLog: built.reason,
        };
        return {
          passed: false,
          failedGates,
          cleanDir: req.cleanDir,
          manifestVerified,
          build: failedBuild,
          durationMs: Math.max(1, this.now() - startedMs),
          rawReport: `CleanBuildVerification failed at clean_build:\n${built.reason}`,
          failureSource: built.source,
        };
      }
      build = {
        ok: true,
        exitCode: 0,
        durationMs: 0,
        artifactPath: path.join(req.cleanDir, built.layout.soRel),
        ccacheHitRate: 0,
        diagnostics: [],
        rawLog: `[runner-owned-build] abi=${built.abiVersion} so=${built.layout.soRel}`,
      };
    }

    const verify = await this.verifyAccuracyAndMemory({
      workDir: req.cleanDir,
      contract: req.contract,
      frozenDirPath: path.join(req.cleanDir, 'frozen'),
      timeoutMs: req.timeoutMs,
      deviceEnv: req.deviceEnv,
      ...(req.languageOptions !== undefined ? { languageOptions: req.languageOptions } : {}),
      ...(req.runtimeProfileId !== undefined ? { runtimeProfileId: req.runtimeProfileId } : {}),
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
          `CleanBuildVerification failed at [${failedGates.join(',')}]; short-circuiting benchmarkAndProfile`,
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
      ...(req.languageOptions !== undefined ? { languageOptions: req.languageOptions } : {}),
      ...(req.runtimeProfileId !== undefined ? { runtimeProfileId: req.runtimeProfileId } : {}),
      ...(req.competitorBaselines !== undefined
        ? { competitorBaselines: req.competitorBaselines }
        : {}),
      ...(req.validateBaselineAccuracy !== undefined
        ? { validateBaselineAccuracy: req.validateBaselineAccuracy }
        : {}),
      ...(req.baselineAccuracyCache !== undefined
        ? { baselineAccuracyCache: req.baselineAccuracyCache }
        : {}),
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
        // No valid measurement: never evaluate or report a target verdict; the profiling
        // gate below rejects the delivery.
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
