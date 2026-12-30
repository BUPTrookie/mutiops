import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  computeRooflineMetrics,
  evaluateDoubleGolden,
  SanitizerIssueKindSchema,
  type AccuracyCaseResult,
  type AccuracyPolicy,
  type AccuracyResult,
  type BaselineAccuracyStatus,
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
  type PrimaryBottleneck,
  type ProfilingBottleneckSummary,
  type SanitizerIssue,
  type SanitizerIssueKind,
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
  buildWaivedBinaryInspection,
  parseAscendSassDisassembly,
} from './artifact-inspector.js';
import { buildCaseManifest, type ManifestCase } from './case-manifest.js';
import { buildPythonSealedBundleFromDir } from './python-baseline-harness.js';
import {
  computePythonSourceSha256,
  isPythonCallableContract,
  resolvePythonEntryPoint,
} from './python-invocation.js';
import { buildReducedSimCasesPayload } from './msprof-op-parsers.js';
import { computeSourceSetSha256 } from './runner-driver.js';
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

export const DEFAULT_ASCEND_910B_PPEAK_OPS_PER_SEC = 3.2e14;
export const DEFAULT_ASCEND_910B_BPEAK_BYTES_PER_SEC = 1.6e12;

export interface MockAscendToolchainRunnerOptions {
  defaultPPeakOpsPerSec?: number;
  defaultBPeakBytesPerSec?: number;
  now?: () => number;
}

interface SourceFileEntry {
  relPath: string;
  content: string;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) {
    return;
  }
  const reason = signal.reason;
  if (reason instanceof Error) {
    throw reason;
  }
  const err = new Error(typeof reason === 'string' && reason.length > 0 ? reason : 'Operation aborted');
  err.name = 'AbortError';
  throw err;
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
  const pascal = parts
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join('');
  return pascal.startsWith('Kernel') ? pascal : `Kernel${pascal}`;
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function loadMockFrozenCases(req: {
  workDir: string;
  contract: FrozenSpecContract;
  frozenDirPath?: string;
}): Promise<ManifestCase[] | undefined> {
  const frozenDir = req.frozenDirPath ?? path.join(req.workDir, 'frozen');
  const casesPath = path.join(frozenDir, req.contract.frozenFiles.testCasesRelPath);
  try {
    const raw = JSON.parse(await fs.readFile(casesPath, 'utf8')) as unknown;
    const manifest = buildCaseManifest(raw, req.contract);
    return manifest.cases;
  } catch {
    return undefined;
  }
}

async function computeMockArtifactSha256(workDir: string): Promise<string | undefined> {
  const buildDir = path.join(workDir, 'build');
  try {
    const entries = await fs.readdir(buildDir, { withFileTypes: true });
    const file = entries.find((entry) => entry.isFile());
    if (file === undefined) {
      return undefined;
    }
    const content = await fs.readFile(path.join(buildDir, file.name));
    return createHash('sha256').update(content).digest('hex');
  } catch {
    return undefined;
  }
}

async function collectDirFiles(
  rootDir: string,
  subDir: string,
  extensions: readonly string[],
): Promise<SourceFileEntry[]> {
  const targetDir = path.join(rootDir, subDir);
  if (!(await fileExists(targetDir))) {
    return [];
  }

  const entries: SourceFileEntry[] = [];
  const walk = async (currentDir: string): Promise<void> => {
    const dirEntries = await fs.readdir(currentDir, { withFileTypes: true });
    dirEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of dirEntries) {
      const absPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(absPath);
      } else if (
        entry.isFile() &&
        extensions.some((ext) => entry.name.toLowerCase().endsWith(ext))
      ) {
        const content = await fs.readFile(absPath, 'utf8');
        const relPath = path.relative(rootDir, absPath).replace(/\\/g, '/');
        entries.push({ relPath, content });
      }
    }
  };

  await walk(targetDir);
  return entries;
}

async function copyWorkspaceCleanly(srcDir: string, destDir: string): Promise<void> {
  await fs.rm(destDir, { recursive: true, force: true });
  await fs.mkdir(destDir, { recursive: true });

  const skipDirs = new Set(['.git', 'build', 'dist', 'node_modules', '.ccache']);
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

function buildSkeletonOnlyKernelSource(operatorName: string, snakeName: string): string {
  const className = toKernelClassName(operatorName);
  return `#include "kernel_operator.h"
#include "../op_host/${snakeName}_tiling.h"

using namespace AscendC;

// [PLACEHOLDER: m0_kernel_architecture]
// Clean-slate mode intentionally omits a working baseline computation body.
class ${className} {
public:
  __aicore__ inline ${className}() {}
  __aicore__ inline void Init(GM_ADDR, GM_ADDR, GM_ADDR, uint32_t, uint32_t) {}
  __aicore__ inline void Process() {}
};

extern "C" __global__ __aicore__ void ${snakeName}_custom(
    GM_ADDR x, GM_ADDR y, GM_ADDR z, GM_ADDR workspace, GM_ADDR tiling) {
  (void)x; (void)y; (void)z; (void)workspace; (void)tiling;
  ${className} op;
  op.Process();
}
`;
}

function buildSkeletonKernelSource(operatorName: string, snakeName: string): string {
  const className = toKernelClassName(operatorName);
  return `#include "kernel_operator.h"
#include "../op_host/${snakeName}_tiling.h"

using namespace AscendC;

constexpr int32_t BUFFER_NUM = 1;

class ${className} {
public:
  __aicore__ inline ${className}() {}

  __aicore__ inline void Init(GM_ADDR x, GM_ADDR y, GM_ADDR z, uint32_t totalLength, uint32_t tileNum) {
    this->blockLength = totalLength / GetBlockNum();
    this->tileNum = tileNum;
    this->tileLength = this->blockLength / tileNum / BUFFER_NUM;
    xGm.SetGlobalBuffer((__gm__ half*)x + this->blockLength * GetBlockIdx(), this->blockLength);
    yGm.SetGlobalBuffer((__gm__ half*)y + this->blockLength * GetBlockIdx(), this->blockLength);
    zGm.SetGlobalBuffer((__gm__ half*)z + this->blockLength * GetBlockIdx(), this->blockLength);
    pipe.InitBuffer(inQueueX, BUFFER_NUM, this->tileLength * sizeof(half));
    pipe.InitBuffer(inQueueY, BUFFER_NUM, this->tileLength * sizeof(half));
    pipe.InitBuffer(outQueueZ, BUFFER_NUM, this->tileLength * sizeof(half));
  }

  __aicore__ inline void Process() {
    int32_t loopCount = this->tileNum * BUFFER_NUM;
    for (int32_t i = 0; i < loopCount; i++) {
      CopyIn(i);
      Compute(i);
      CopyOut(i);
    }
  }

private:
  __aicore__ inline void CopyIn(int32_t progress) {
    LocalTensor<half> xLocal = inQueueX.AllocTensor<half>();
    LocalTensor<half> yLocal = inQueueY.AllocTensor<half>();
    DataCopy(xLocal, xGm[progress * this->tileLength], this->tileLength);
    DataCopy(yLocal, yGm[progress * this->tileLength], this->tileLength);
    inQueueX.EnQue(xLocal);
    inQueueY.EnQue(yLocal);
  }

  __aicore__ inline void Compute(int32_t progress) {
    LocalTensor<half> xLocal = inQueueX.DeQue<half>();
    LocalTensor<half> yLocal = inQueueY.DeQue<half>();
    LocalTensor<half> zLocal = outQueueZ.AllocTensor<half>();
    Add(zLocal, xLocal, yLocal, this->tileLength);
    outQueueZ.EnQue<half>(zLocal);
    inQueueX.FreeTensor(xLocal);
    inQueueY.FreeTensor(yLocal);
  }

  __aicore__ inline void CopyOut(int32_t progress) {
    LocalTensor<half> zLocal = outQueueZ.DeQue<half>();
    DataCopy(zGm[progress * this->tileLength], zLocal, this->tileLength);
    outQueueZ.FreeTensor(zLocal);
  }

private:
  TPipe pipe;
  TQue<QuePosition::VECIN, BUFFER_NUM> inQueueX, inQueueY;
  TQue<QuePosition::VECOUT, BUFFER_NUM> outQueueZ;
  GlobalTensor<half> xGm, yGm, zGm;
  uint32_t blockLength = 0;
  uint32_t tileNum = 0;
  uint32_t tileLength = 0;
};

extern "C" __global__ __aicore__ void ${snakeName}_custom(
    GM_ADDR x, GM_ADDR y, GM_ADDR z, GM_ADDR workspace, GM_ADDR tiling) {
  GET_TILING_DATA(tilingData, tiling);
  ${className} op;
  op.Init(x, y, z, tilingData.totalLength, tilingData.tileNum);
  op.Process();
}
`;
}

function buildSkeletonTilingHeader(operatorName: string, snakeName: string): string {
  const guard = `${snakeName.toUpperCase()}_TILING_H`;
  const structName = `${toKernelClassName(operatorName).replace(/^Kernel/, '')}TilingData`;
  return `#ifndef ${guard}
#define ${guard}

#include <cstdint>

struct ${structName} {
  uint32_t totalLength;
  uint32_t tileNum;
  uint32_t blockDim;
  uint32_t alignedBytes;
};

#ifndef GET_TILING_DATA
#define GET_TILING_DATA(data, ptr) \\
  const ${structName}& data = *reinterpret_cast<const ${structName}*>(ptr)
#endif

#endif  // ${guard}
`;
}

function buildSkeletonCMake(snakeName: string): string {
  return `cmake_minimum_required(VERSION 3.16)
project(${snakeName}_ascendc LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

file(GLOB KERNEL_SOURCES CONFIGURE_DEPENDS "\${CMAKE_CURRENT_SOURCE_DIR}/op_kernel/*.cpp")
add_library(${snakeName}_kernel OBJECT \${KERNEL_SOURCES})
target_include_directories(${snakeName}_kernel PRIVATE "\${CMAKE_CURRENT_SOURCE_DIR}/op_host")
`;
}

function parseBuildErrors(files: readonly SourceFileEntry[]): BuildDiagnostic[] {
  const diagnostics: BuildDiagnostic[] = [];
  const pattern = /\/\/\s*MOCK_BUILD_ERROR(?:\s*:\s*(.+))?/;

  for (const file of files) {
    const lines = file.content.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx] ?? '';
      const match = pattern.exec(line);
      if (match) {
        const msg = match[1]?.trim();
        diagnostics.push({
          severity: 'error',
          file: file.relPath,
          line: idx + 1,
          column: Math.max(1, line.indexOf('//') + 1),
          code: 'BISHENG-E001',
          message: msg && msg.length > 0 ? msg : 'Simulated bisheng compilation error',
        });
      }
    }
  }

  return diagnostics;
}

function parseSanitizerResult(files: readonly SourceFileEntry[]): SanitizerResult {
  const issues: SanitizerIssue[] = [];
  const pattern = /\/\/\s*MOCK_SANITIZER_FAIL(?:\s*:\s*(.+))?/;

  for (const file of files) {
    const lines = file.content.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx] ?? '';
      const match = pattern.exec(line);
      if (match) {
        const detail = match[1]?.trim();
        let kind: SanitizerIssueKind = 'out_of_bounds';
        let message = 'Simulated msSanitizer out-of-bounds UB/GM access violation';
        if (detail && detail.length > 0) {
          const maybeKind = SanitizerIssueKindSchema.safeParse(detail);
          if (maybeKind.success) {
            kind = maybeKind.data;
            message = `Simulated msSanitizer ${kind} violation`;
          } else {
            message = detail;
          }
        }
        issues.push({
          kind,
          message,
          address: '0x124000800',
          kernelName: path.basename(file.relPath, path.extname(file.relPath)),
          sourceLocation: `${file.relPath}:${idx + 1}`,
        });
      }
    }
  }

  const zeroError = issues.length === 0;
  return {
    passed: zeroError,
    zeroError,
    issueCount: issues.length,
    issues,
    rawSummary: zeroError
      ? 'msSanitizer: 0 error(s) detected across GM/UB/L1 accesses'
      : `msSanitizer: ${issues.length} memory/race error(s) detected`,
  };
}

interface AccuracyInjectionMode {
  fail: boolean;
  injectNan: boolean;
}

function parseAccuracyMode(files: readonly SourceFileEntry[]): AccuracyInjectionMode {
  const pattern = /\/\/\s*MOCK_ACCURACY_FAIL(?:\s*:\s*(.+))?/;
  for (const file of files) {
    const match = pattern.exec(file.content);
    if (match) {
      const arg = match[1]?.trim().toLowerCase() ?? '';
      return {
        fail: true,
        injectNan: arg.includes('nan') || arg.includes('inf'),
      };
    }
  }
  return { fail: false, injectNan: false };
}

function buildDoubleGoldenVectors(
  caseId: string,
  count: number,
  policy: AccuracyPolicy,
  injection: AccuracyInjectionMode,
): { golden: number[]; baseline: number[]; actual: number[] } {
  const golden: number[] = [];
  const baseline: number[] = [];
  const actual: number[] = [];

  for (let i = 0; i < count; i += 1) {
    let g: number;
    if (caseId === 'small_domain_near_zero') {
      const sign = i % 2 === 0 ? 1 : -1;
      g = sign * policy.tau * (0.15 + ((i % 7) * 0.1));
    } else if (caseId === 'non_divisible_tail') {
      g = i % 5 === 0 ? policy.tau * 0.25 : 0.75 + ((i * 0.37) % 9.5);
    } else {
      g = (i % 2 === 0 ? 1 : -1) * (1.0 + ((i * 0.61) % 15.0));
    }

    const absG = Math.abs(g);
    const sign = i % 2 === 0 ? 1 : -1;
    const baseErr =
      absG >= policy.tau
        ? sign * Math.max(policy.eta * 0.25, 1e-7) * absG
        : sign * Math.min(policy.delta * 0.25, policy.epsRmse * 0.25);

    let actualErr: number;
    if (!injection.fail) {
      actualErr = baseErr * 0.8;
    } else if (injection.injectNan && i === 0) {
      actualErr = Number.NaN;
    } else {
      actualErr =
        absG >= policy.tau
          ? Math.max(policy.eta * 25, policy.k * Math.abs(baseErr / absG) * 10, 0.05) * absG
          : Math.max(policy.delta * 25, policy.epsRmse * 25, 0.05);
    }

    golden.push(g);
    baseline.push(g + baseErr);
    actual.push(Number.isNaN(actualErr) ? Number.NaN : g + actualErr);
  }

  return { golden, baseline, actual };
}

function evaluateCasesWithDoubleGolden(
  policy: AccuracyPolicy,
  injection: AccuracyInjectionMode,
  smokeOnly = false,
  manifestCases?: readonly ManifestCase[],
): { accuracy: AccuracyResult; executedCaseIds: string[] } {
  const defaultSpecs = [
    { caseId: 'normal_domain', kind: 'normal' as const, count: 64 },
    { caseId: 'small_domain_near_zero', kind: 'boundary' as const, count: 32 },
    { caseId: 'non_divisible_tail', kind: 'tail' as const, count: 37 },
  ];
  const caseSpecs =
    manifestCases !== undefined && manifestCases.length > 0
      ? manifestCases.map((c) => ({
          caseId: c.caseId,
          kind: c.category,
          count: c.category === 'tail' ? 37 : c.category === 'boundary' ? 32 : 64,
        }))
      : defaultSpecs;
  const selectedSpecs = smokeOnly
    ? [caseSpecs[0]!, caseSpecs[caseSpecs.length - 1]!]
    : caseSpecs;

  const cases: AccuracyCaseResult[] = [];
  const executedCaseIds: string[] = [];
  const failedCaseIds: string[] = [];
  let worstMaxRelError = 0;
  let worstMaxAbsError = 0;
  let worstRmse = 0;
  let worstAbsErrorBalance = 0;

  for (const spec of selectedSpecs) {
    // Reuse the mock's distribution-shaped vectors for stable synthetic evidence while
    // binding results to the real frozen case IDs.
    const vectorKey =
      spec.kind === 'boundary'
        ? 'small_domain_near_zero'
        : spec.kind === 'tail'
          ? 'non_divisible_tail'
          : 'normal_domain';
    const { golden, baseline, actual } = buildDoubleGoldenVectors(
      vectorKey,
      spec.count,
      policy,
      injection,
    );
    const ev = evaluateDoubleGolden(golden, baseline, actual, policy);
    executedCaseIds.push(spec.caseId);

    cases.push({
      caseId: spec.caseId,
      passed: ev.passed,
      totalElements: ev.totalElements,
      hasNanOrInf: ev.hasNanOrInf,
      elementwiseFailCount: ev.elementwiseFailCount,
      maxRelError: ev.maxRelError,
      maxAbsError: ev.maxAbsError,
      rmse: ev.rmseActual,
      rmseBaseline: ev.rmseBaseline,
      errorBalance: ev.errorBalance,
    });

    if (!ev.passed) {
      failedCaseIds.push(spec.caseId);
    }
    if (ev.maxRelError > worstMaxRelError) {
      worstMaxRelError = ev.maxRelError;
    }
    if (ev.maxAbsError > worstMaxAbsError) {
      worstMaxAbsError = ev.maxAbsError;
    }
    if (ev.rmseActual > worstRmse) {
      worstRmse = ev.rmseActual;
    }
    if (ev.absErrorBalance > worstAbsErrorBalance) {
      worstAbsErrorBalance = ev.absErrorBalance;
    }
  }

  return {
    accuracy: {
      passed: failedCaseIds.length === 0,
      cases,
      worstMaxRelError,
      worstMaxAbsError,
      worstRmse,
      worstAbsErrorBalance,
      failedCaseIds,
      executedCaseIds,
    },
    executedCaseIds,
  };
}

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value));
}
function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}
function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

const MOCK_SIM_UNSUPPORTED_REASON =
  'ascend_sim_profile 仅支持编译型 abi-so 内核（如 ascendc）；python-callable 内核请使用真机 ascend_profile。';

function computeMockFastHardwareDetails(
  profiling: ProfilingBottleneckSummary,
  contract: FrozenSpecContract,
): HardwareDiagnosticDetails {
  const full = computeMockHardwareDetails(profiling, contract);
  const pipeDetails: NonNullable<HardwareDiagnosticDetails['pipeDetails']> = {};
  if (full.pipeDetails?.vecRatio !== undefined && full.pipeDetails.vecRatio > 0) {
    pipeDetails.vecRatio = full.pipeDetails.vecRatio;
  }
  if (full.pipeDetails?.cubeRatio !== undefined && full.pipeDetails.cubeRatio > 0) {
    pipeDetails.cubeRatio = full.pipeDetails.cubeRatio;
  }
  if (full.pipeDetails?.scalarRatio !== undefined && full.pipeDetails.scalarRatio > 0) {
    pipeDetails.scalarRatio = full.pipeDetails.scalarRatio;
  }
  if (full.pipeDetails?.mte2Ratio !== undefined && full.pipeDetails.mte2Ratio > 0) {
    pipeDetails.mte2Ratio = full.pipeDetails.mte2Ratio;
  }
  return {
    ...(full.deviceTaskDurationUs !== undefined
      ? { deviceTaskDurationUs: full.deviceTaskDurationUs }
      : {}),
    ...(full.hostEventMedianUs !== undefined
      ? { hostEventMedianUs: full.hostEventMedianUs }
      : {}),
    ...(full.launchOverheadUs !== undefined
      ? { launchOverheadUs: full.launchOverheadUs }
      : {}),
    ...(Object.keys(pipeDetails).length > 0 ? { pipeDetails } : {}),
  };
}

function computeMockHardwareDetails(
  profiling: ProfilingBottleneckSummary,
  contract: FrozenSpecContract,
  options: { coldCache?: boolean; collectSource?: boolean } = {},
): HardwareDiagnosticDetails {
  const median = profiling.medianLatencyUs;
  const deviceDuration = Math.max(0.1, round4(median * 0.82));
  const hostMedian = round4(median);
  const isCube = contract.theoreticalCost.dominantUnit === 'cube';
  const slowest = round4(deviceDuration * (1 + 0.1 + profiling.bubbleRatio * 0.25));
  const minCore = round4(deviceDuration * 0.76);
  const medianCore = round4(deviceDuration * 0.94);
  const imbalanceRatio = round4(slowest / Math.max(minCore, 0.0001));
  const vecWait = round4(Math.min(1, profiling.bubbleRatio * 0.8));
  const mteWait = round4(Math.min(1, profiling.mteRatio * 0.45 + profiling.bubbleRatio * 0.25));
  const bankConflict = round4(Math.min(0.5, profiling.bubbleRatio * 0.12));
  const coldCache = options.coldCache === true;
  const coldFactor = coldCache ? 0.35 : 1;
  const l2ReadHit = round4(
    Math.min(100, (68 + (1 - profiling.memoryAmplification / 3) * 24) * coldFactor),
  );
  const l2WriteHit = round4(
    Math.min(100, (52 + (1 - profiling.memoryAmplification / 3) * 18) * coldFactor),
  );
  const minBytes = Math.max(1, contract.theoreticalCost.minBytes);
  const totalBytes = Math.round(minBytes * profiling.memoryAmplification);
  const readBytes = Math.round(totalBytes * 0.58);
  const writeBytes = Math.max(0, totalBytes - readBytes);
  return {
    opName: `${toSnakeCase(contract.operatorName)}_kernel`,
    opType: isCube ? 'AI_CORE' : 'AI_VECTOR_CORE',
    blockDim: 32,
    currentFreqMhz: 1650,
    ratedFreqMhz: 1800,
    deviceTaskDurationUs: deviceDuration,
    hostEventMedianUs: hostMedian,
    launchOverheadUs: round4(Math.max(0, hostMedian - deviceDuration)),
    coreImbalance: {
      activeBlocks: 32,
      minCoreTimeUs: minCore,
      medianCoreTimeUs: medianCore,
      maxCoreTimeUs: slowest,
      imbalanceRatio,
      slowestBlockId: 31,
    },
    resourceConflict: {
      vecTotalConflictRatio: round4(bankConflict + 0.01),
      vecBankgroupConflictRatio: bankConflict,
      vecBankConflictRatio: round4(bankConflict * 0.6),
      vecRescConflictRatio: round4(bankConflict * 0.25),
      vecMteConflictRatio: round4(bankConflict * 0.15),
      vecWaitRatio: vecWait,
      mte2WaitRatio: mteWait,
      mte3WaitRatio: round4(mteWait * 0.6),
      cubeWaitRatio: isCube ? round4(mteWait * 0.8) : 0.02,
      mte1WaitRatio: isCube ? round4(mteWait * 0.35) : 0.01,
    },
    pipeDetails: {
      mte1ActiveBwGBs: round3(18 + profiling.mteRatio * 40),
      mte2ActiveBwGBs: round3(42 + profiling.mteRatio * 120),
      mte3ActiveBwGBs: round3(28 + profiling.mteRatio * 70),
      fixpipeActiveBwGBs: round3(12 + profiling.cubeUtil * 36),
      fixpipeRatio: round3(isCube ? 0.18 + profiling.cubeUtil * 0.2 : 0.06),
      vecRatio: round3(isCube ? 0.08 + profiling.vectorUtil * 0.1 : profiling.vectorUtil),
      cubeRatio: round3(isCube ? profiling.cubeUtil : 0.04 + profiling.vectorUtil * 0.05),
      scalarRatio: round3(0.05 + profiling.scalarRatio * 0.2),
      mte2Ratio: round3(profiling.mteRatio),
      mte3Ratio: round3(Math.max(0.02, profiling.mteRatio * 0.6)),
      scalarMte2StallUs: round4(deviceDuration * vecWait * 0.35),
      scalarMte3StallUs: round4(deviceDuration * vecWait * 0.2),
      scalarUbStallUs: round4(deviceDuration * bankConflict * 0.4),
      scalarVectorStallUs: round4(deviceDuration * vecWait * 0.3),
      scalarWaitUs: round4(deviceDuration * profiling.scalarRatio * 0.5),
    },
    memoryDetails: {
      ubReadBwVectorGBs: round3(86 + profiling.vectorUtil * 190),
      ubWriteBwVectorGBs: round3(64 + profiling.vectorUtil * 140),
      ubReadBwScalarGBs: 12.5,
      ubWriteBwScalarGBs: 8.25,
      l1ReadBwGBs: round3(64 + profiling.vectorUtil * 90),
      l1WriteBwGBs: round3(48 + profiling.vectorUtil * 70),
      l0aReadBwGBs: round3(40 + profiling.cubeUtil * 110),
      l0bReadBwGBs: round3(36 + profiling.cubeUtil * 95),
      l0cReadBwGBs: round3(22 + profiling.cubeUtil * 48),
      l0cWriteBwGBs: round3(28 + profiling.cubeUtil * 56),
      l2ReadHitRatePct: l2ReadHit,
      l2WriteHitRatePct: l2WriteHit,
      l2TotalHitRatePct: round4((l2ReadHit + l2WriteHit) / 2),
      actualGmReadBytes: readBytes,
      actualGmWriteBytes: writeBytes,
      actualGmTotalBytes: totalBytes,
      memoryAmplification: profiling.memoryAmplification,
    },
    arithmeticDetails: {
      cubeMacRatio: isCube ? round3(profiling.cubeUtil * 0.9) : 0.02,
      vecFp16Ratio: isCube ? 0.03 : round3(profiling.vectorUtil * 0.62),
      vecFp32Ratio: isCube ? 0.01 : round3(profiling.vectorUtil * 0.28),
      vecInt32Ratio: isCube ? 0.0 : round3(profiling.vectorUtil * 0.1),
    },
    rooflineSummary: `AI bottleneck=${profiling.primaryBottleneck}; MBU=${round3(profiling.mteRatio * 100)}%; MemoryAmp=${profiling.memoryAmplification}x`,
    performanceAdvice: [
      profiling.mteRatio >= 0.48
        ? '优先优化 GM/UB 搬运与内存放大，合并重复 pass。'
        : '优先优化核内流水重叠与同步空泡。',
      imbalanceRatio > 1.15
        ? '多核存在尾核长尾，检查 blockDim 与分块均衡。'
        : '多核负载较均衡，可聚焦单核内流水排布。',
    ],
    replayMode: coldCache ? 'application_cold' : 'kernel_warm',
    ...(options.collectSource === true
      ? {
          deviceSourceHotspots: [
            {
              location: `${toSnakeCase(contract.operatorName)}_kernel.cpp:60`,
              cycles: Math.round(deviceDuration * 0.31 * 18) / 10,
              sharePct: 31.2,
              instruction: `${contract.operatorName}::Process()`,
            },
            {
              location: `${toSnakeCase(contract.operatorName)}_kernel.cpp:42`,
              cycles: Math.round(deviceDuration * 0.22 * 18) / 10,
              sharePct: 22.4,
              instruction: `${contract.operatorName}::Init()`,
            },
            {
              location: `${toSnakeCase(contract.operatorName)}_kernel.cpp:128`,
              cycles: Math.round(deviceDuration * 0.13 * 18) / 10,
              sharePct: 12.6,
              instruction: `${contract.operatorName}::Process()`,
            },
          ],
        }
      : {}),
  };
}

function mockGanttRow(pipe: string, spans: ReadonlyArray<readonly [number, number, string]>): string {
  const cells = Array.from({ length: 48 }, () => '·');
  for (const [start, end, glyph] of spans) {
    for (let i = Math.max(0, start); i < Math.min(48, end); i += 1) {
      cells[i] = glyph;
    }
  }
  return `${pipe.padEnd(10, ' ')} |${cells.join('')}|`;
}

interface OptimizationSignals {
  doubleBuffer: boolean;
  tilingAlign: boolean;
  pipelineOverlap: boolean;
  archRefactor: boolean;
  explicitLatencyUs?: number;
}

function parseOptimizationSignals(
  files: readonly SourceFileEntry[],
  comment: '//' | '#' = '//',
): OptimizationSignals {
  const mark = comment === '//' ? '\\/\\/' : '#';
  const combined = files.map((f) => f.content).join('\n');
  const latencyMatch = new RegExp(
    `${mark}\\s*MOCK_LATENCY_US\\s*:\\s*([0-9]+(?:\\.[0-9]+)?)`,
  ).exec(combined);
  const parsedLatency = latencyMatch?.[1] ? Number(latencyMatch[1]) : undefined;

  return {
    doubleBuffer: new RegExp(`${mark}\\s*OPT:\\s*DOUBLE_BUFFER\\b`).test(combined),
    tilingAlign: new RegExp(`${mark}\\s*OPT:\\s*TILING_ALIGN\\b`).test(combined),
    pipelineOverlap: new RegExp(`${mark}\\s*OPT:\\s*PIPELINE_OVERLAP\\b`).test(combined),
    archRefactor: new RegExp(`${mark}\\s*OPT:\\s*ARCH_REFACTOR\\b`).test(combined),
    explicitLatencyUs:
      parsedLatency !== undefined && Number.isFinite(parsedLatency) && parsedLatency > 0
        ? parsedLatency
        : undefined,
  };
}

function computeMockProfiling(
  signals: OptimizationSignals,
  dominantUnit: 'cube' | 'vector',
  defaultBaseUs: number,
): ProfilingBottleneckSummary {
  let latencyFactor = 1.0;
  let mteRatio = 0.65;
  let bubbleRatio = 0.28;
  let scalarRatio = 0.12;
  let cubeUtil = dominantUnit === 'cube' ? 0.24 : 0.08;
  let vectorUtil = dominantUnit === 'vector' ? 0.26 : 0.14;
  let memoryAmplification = 2.4;

  if (signals.doubleBuffer) {
    latencyFactor *= 0.78;
    bubbleRatio -= 0.09;
    mteRatio -= 0.06;
    memoryAmplification -= 0.2;
    cubeUtil += dominantUnit === 'cube' ? 0.12 : 0.02;
    vectorUtil += dominantUnit === 'vector' ? 0.12 : 0.03;
  }
  if (signals.tilingAlign) {
    latencyFactor *= 0.72;
    mteRatio -= 0.18;
    memoryAmplification -= 0.75;
    cubeUtil += dominantUnit === 'cube' ? 0.14 : 0.02;
    vectorUtil += dominantUnit === 'vector' ? 0.16 : 0.04;
  }
  if (signals.pipelineOverlap) {
    latencyFactor *= 0.75;
    bubbleRatio -= 0.1;
    scalarRatio -= 0.04;
    cubeUtil += dominantUnit === 'cube' ? 0.14 : 0.03;
    vectorUtil += dominantUnit === 'vector' ? 0.14 : 0.04;
  }
  if (signals.archRefactor) {
    latencyFactor *= 0.65;
    mteRatio -= 0.12;
    bubbleRatio -= 0.04;
    scalarRatio -= 0.03;
    memoryAmplification -= 0.35;
    cubeUtil += dominantUnit === 'cube' ? 0.18 : 0.03;
    vectorUtil += dominantUnit === 'vector' ? 0.18 : 0.05;
  }

  const medianLatencyUs =
    signals.explicitLatencyUs ?? Math.max(0.5, Math.round(defaultBaseUs * latencyFactor * 1000) / 1000);

  mteRatio = round3(clampUnit(mteRatio));
  bubbleRatio = round3(clampUnit(bubbleRatio));
  scalarRatio = round3(clampUnit(scalarRatio));
  cubeUtil = round3(clampUnit(cubeUtil));
  vectorUtil = round3(clampUnit(vectorUtil));
  memoryAmplification = Math.max(1.0, round3(memoryAmplification));

  let primaryBottleneck: PrimaryBottleneck;
  if (mteRatio >= 0.48) {
    primaryBottleneck = 'memory_gm_ub';
  } else if (bubbleRatio >= 0.18) {
    primaryBottleneck = 'pipeline_bubble';
  } else if (signals.archRefactor && mteRatio <= 0.35 && bubbleRatio <= 0.12) {
    primaryBottleneck = 'balanced';
  } else {
    primaryBottleneck = dominantUnit === 'cube' ? 'compute_cube' : 'compute_vector';
  }

  return {
    medianLatencyUs,
    cubeUtil,
    vectorUtil,
    scalarRatio,
    mteRatio,
    bubbleRatio,
    memoryAmplification,
    primaryBottleneck,
  };
}

function mockRevisionLatencyUs(revision: BaselineRevision, candidateLatencyUs: number): number {
  const seed = Number.parseInt(createHash('sha256').update(revision.revisionId).digest('hex').slice(0, 8), 16);
  const factor = 0.8 + (seed % 1201) / 1000;
  return Math.round(candidateLatencyUs * factor * 1000) / 1000;
}

/**
 * Deterministic mock implementation of AscendToolchainPort for Windows/macOS/CI development
 * without physical Ascend NPU hardware. Reuses real `evaluateDoubleGolden` and
 * `computeRooflineMetrics` contracts to keep numerical and profiling gates realistic.
 */
export class MockAscendToolchainRunner implements AscendToolchainPort {
  readonly kind = 'mock' as const;

  private readonly defaultPPeakOpsPerSec: number;
  private readonly defaultBPeakBytesPerSec: number;
  private readonly now: () => number;
  private readonly ccacheWarmDirs = new Set<string>();

  constructor(options: MockAscendToolchainRunnerOptions = {}) {
    this.defaultPPeakOpsPerSec =
      options.defaultPPeakOpsPerSec ?? DEFAULT_ASCEND_910B_PPEAK_OPS_PER_SEC;
    this.defaultBPeakBytesPerSec =
      options.defaultBPeakBytesPerSec ?? DEFAULT_ASCEND_910B_BPEAK_BYTES_PER_SEC;
    this.now = options.now ?? Date.now;
  }

  async initOperatorProject(req: InitProjectRequest): Promise<InitProjectResult> {
    throwIfAborted(req.signal);
    const startedMs = this.now();

    const snakeName = toSnakeCase(req.contract.operatorName);
    if (isPythonCallableContract(req.contract)) {
      const entry = resolvePythonEntryPoint(req.contract);
      const backendId = req.contract.executionPlan?.language.id ?? 'python';
      const kernelRelPath = entry.sourceRelPath;
      const filesToWrite: Array<{ relPath: string; content: string }> = [
        {
          relPath: kernelRelPath,
          content: `"""${req.contract.operatorName} ${backendId} kernel (mock workspace)."""\n\n# [PLACEHOLDER: m0_kernel_architecture]\ndef ${entry.symbol}(inputs, outputs, attrs, *, stream=None):\n    raise NotImplementedError("mock ${backendId} kernel skeleton")\n`,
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
        entryPoint: entry.entryPoint,
        durationMs: Math.max(1, this.now() - startedMs),
        message: `Initialized ${backendId} (python-callable) mock project for ${req.contract.operatorName}`,
      };
    }

    const kernelRelPath = `op_kernel/${snakeName}.cpp`;
    const tilingRelPath = `op_host/${snakeName}_tiling.h`;
    const cmakeRelPath = 'CMakeLists.txt';

    const overwrite = req.overwrite ?? true;
    const filesToWrite: Array<{ relPath: string; content: string }> = [
      {
        relPath: kernelRelPath,
        content: req.skeletonOnly
          ? buildSkeletonOnlyKernelSource(req.contract.operatorName, snakeName)
          : buildSkeletonKernelSource(req.contract.operatorName, snakeName),
      },
      {
        relPath: tilingRelPath,
        content: buildSkeletonTilingHeader(req.contract.operatorName, snakeName),
      },
      {
        relPath: cmakeRelPath,
        content: buildSkeletonCMake(snakeName),
      },
    ];

    await fs.mkdir(path.join(req.workDir, 'op_kernel'), { recursive: true });
    await fs.mkdir(path.join(req.workDir, 'op_host'), { recursive: true });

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
      message: `Initialized Ascend C operator skeleton for ${req.contract.operatorName}`,
    };
  }

  async build(req: BuildRequest): Promise<BuildResult> {
    throwIfAborted(req.signal);
    const startedMs = this.now();
    if (req.contract && isPythonCallableContract(req.contract)) {
      return this.buildPythonMock(req, startedMs);
    }

    const kernelFiles = await collectDirFiles(req.workDir, 'op_kernel', ['.cpp', '.cc', '.c']);
    const hostFiles = await collectDirFiles(req.workDir, 'op_host', ['.h', '.hpp', '.cpp']);
    const allFiles = [...kernelFiles, ...hostFiles];

    if (kernelFiles.length === 0) {
      const diag: BuildDiagnostic = {
        severity: 'error',
        file: 'op_kernel',
        code: 'BISHENG-E000',
        message: `No Ascend C kernel sources found under ${path.join(req.workDir, 'op_kernel')}`,
      };
      return {
        ok: false,
        exitCode: 1,
        durationMs: Math.max(1, this.now() - startedMs),
        diagnostics: [diag],
        rawLog: `[mock-bisheng] ERROR: ${diag.message}`,
      };
    }

    const diagnostics = parseBuildErrors(allFiles);
    if (diagnostics.length > 0) {
      const logLines = diagnostics.map(
        (d) => `${d.file}:${d.line ?? 1}:${d.column ?? 1}: error [${d.code ?? 'ERR'}]: ${d.message}`,
      );
      return {
        ok: false,
        exitCode: 1,
        durationMs: Math.max(1, this.now() - startedMs),
        ccacheHitRate: 0,
        diagnostics,
        rawLog: `[mock-bisheng] Build failed:\n${logLines.join('\n')}`,
      };
    }

    const useCcache = req.useCcache !== false && req.clean !== true;
    const resolvedDir = path.resolve(req.workDir);
    const isWarm = useCcache && this.ccacheWarmDirs.has(resolvedDir);
    const ccacheHitRate = !useCcache ? 0 : isWarm ? 0.92 : 0.15;
    if (useCcache) {
      this.ccacheWarmDirs.add(resolvedDir);
    }

    const buildOutDir = path.join(req.workDir, 'build');
    await fs.mkdir(buildOutDir, { recursive: true });
    const artifactName = `${toSnakeCase(req.operatorName ?? 'operator')}_kernel.o`;
    const artifactPath = path.join(buildOutDir, artifactName);
    await fs.writeFile(
      artifactPath,
      `MOCK_ASCEND_ARTIFACT files=${kernelFiles.map((f) => f.relPath).join(',')}\n`,
      'utf8',
    );

    return {
      ok: true,
      exitCode: 0,
      durationMs: Math.max(1, this.now() - startedMs),
      ccacheHitRate,
      artifactPath,
      diagnostics: [],
      rawLog: `[mock-bisheng] Build succeeded (${kernelFiles.length} kernel file(s), ccacheHitRate=${ccacheHitRate.toFixed(2)})`,
    };
  }

  private async buildPythonMock(req: BuildRequest, startedMs: number): Promise<BuildResult> {
    const entry = resolvePythonEntryPoint(req.contract!);
    const sourceSha256 = await computePythonSourceSha256(req.workDir);
    const files = await collectDirFiles(req.workDir, 'op_kernel', ['.py']);
    const diagnostics: BuildDiagnostic[] = [];
    if (sourceSha256 === undefined) {
      diagnostics.push({
        severity: 'error',
        file: entry.sourceRelPath,
        code: 'PYTHON_SOURCE_NOT_FOUND',
        message: `No Python kernel sources found under ${path.join(req.workDir, 'op_kernel')}`,
      });
      return {
        ok: false,
        exitCode: 1,
        durationMs: Math.max(1, this.now() - startedMs),
        artifactKind: 'python-source',
        diagnostics,
        rawLog: `[mock-python-build] ERROR: ${diagnostics[0]!.message}`,
        failureSource: 'candidate',
      };
    }
    const combined = files.map((f) => f.content).join('\n');
    const buildError = /#\s*MOCK_BUILD_ERROR(?:\s*:\s*(.+))?/.exec(combined);
    if (buildError) {
      diagnostics.push({
        severity: 'error',
        file: entry.sourceRelPath,
        code: 'PYTHON_BUILD_ERROR',
        message: buildError[1]?.trim() || 'Simulated python source build error',
      });
    } else if (!new RegExp(`def\\s+${entry.symbol}\\s*\\(`).test(combined)) {
      diagnostics.push({
        severity: 'error',
        file: entry.sourceRelPath,
        code: 'PYTHON_ENTRY_POINT_MISSING',
        message: `Python entry point ${entry.symbol} is not defined`,
      });
    }
    if (diagnostics.length > 0) {
      return {
        ok: false,
        exitCode: 1,
        durationMs: Math.max(1, this.now() - startedMs),
        artifactKind: 'python-source',
        diagnostics,
        rawLog: `[mock-python-build] Build failed:\n${diagnostics.map((d) => `${d.file}: error [${d.code}]: ${d.message}`).join('\n')}`,
        failureSource: 'candidate',
      };
    }
    const buildOutDir = path.join(req.workDir, 'build');
    await fs.mkdir(buildOutDir, { recursive: true });
    const artifactPath = path.join(buildOutDir, 'multiops_python_manifest.json');
    const manifest = {
      kind: 'python-source',
      backendId: req.contract!.executionPlan?.language.id ?? 'python',
      entryPoint: entry.entryPoint,
      sourceSha256,
      files: files.map((f) => ({ path: f.relPath, sha256: createHash('sha256').update(f.content).digest('hex') })),
    };
    await fs.writeFile(artifactPath, JSON.stringify(manifest, null, 2), 'utf8');
    return {
      ok: true,
      exitCode: 0,
      durationMs: Math.max(1, this.now() - startedMs),
      ccacheHitRate: 0,
      artifactKind: 'python-source',
      sourceSha256,
      artifactPath,
      diagnostics: [],
      rawLog: `[mock-python-build] Build succeeded (${files.length} python file(s), sourceSha256=${sourceSha256.slice(0, 16)})`,
    };
  }

  async buildSealedRelease(
    req: BuildRequest,
    _opts?: { stripDebug?: boolean },
  ): Promise<SealedBuildResult> {
    const build = await this.build(req);
    if (!build.ok) {
      return { ok: false, buildLog: build.rawLog, reason: 'Mock build failed' };
    }
    if (req.contract && isPythonCallableContract(req.contract)) {
      const bundle = await buildPythonSealedBundleFromDir({
        sourceDir: req.workDir,
        contract: req.contract,
        manifestSha256: req.contract.frozenFiles.manifestSha256,
      });
      if (!bundle.ok) {
        return {
          ok: false,
          sealKind: 'source-bundle',
          backendId: req.contract.executionPlan?.language.id ?? 'python',
          buildLog: build.rawLog,
          reason: bundle.reason,
        };
      }
      const bundlePath = path.join(req.workDir, 'build', 'multiops_sealed_source_bundle.json');
      await fs.mkdir(path.dirname(bundlePath), { recursive: true });
      await fs.writeFile(bundlePath, bundle.bytes);
      const entry = resolvePythonEntryPoint(req.contract);
      return {
        ok: true,
        sealKind: 'source-bundle',
        backendId: req.contract.executionPlan?.language.id ?? 'python',
        sourceManifestSha256: bundle.bundle.frozenManifestSha256,
        soPath: bundlePath,
        soSha256: bundle.sha256,
        soBytes: bundle.bytes.byteLength,
        abiVersion: 'python-callable-1',
        entryPoint: entry.entryPoint,
        buildLog: `${build.rawLog}\n[mock-sealed] kind=source-bundle sourceSha256=${bundle.bundle.sourceSha256}`,
      };
    }
    const soPath = path.join(req.workDir, 'build', 'libmultiops_op.so');
    await fs.mkdir(path.dirname(soPath), { recursive: true });
    const bytes = Buffer.from(
      `MOCK_ELF64_HIIPU\noperator=${req.operatorName ?? 'operator'}\n`,
      'utf8',
    );
    await fs.writeFile(soPath, bytes);
    return {
      ok: true,
      soPath,
      soSha256: createHash('sha256').update(bytes).digest('hex'),
      soBytes: bytes.byteLength,
      abiVersion: '2',
      entryPoint: `${toSnakeCase(req.operatorName ?? 'operator')}_kernel`,
      buildLog: `${build.rawLog}\n[mock-sealed] -O2 -g0 ENABLE_SANITIZER=OFF`,
    };
  }

  async inspectArtifact(
    soPath: string,
    opts?: { allowDisasm?: boolean },
  ): Promise<BinaryInspectionResult> {
    const ext = path.extname(soPath).toLowerCase();
    if (ext === '.py' || path.basename(soPath).includes('source_bundle')) {
      return buildWaivedBinaryInspection('Python source artifact has no binary disassembly', 'none');
    }
    if (opts?.allowDisasm === false) {
      return buildWaivedBinaryInspection('Disassembly disabled by caller', 'none');
    }
    try {
      await fs.access(soPath);
    } catch {
      return buildWaivedBinaryInspection(`Artifact not found: ${soPath}`, 'none');
    }
    return parseAscendSassDisassembly(
      [
        `${path.basename(soPath)}:\tfile format elf64-hiipu`,
        '',
        'Disassembly of section .text:',
        '',
        '0000000000000000 <mock_kernel>:',
        '       0:\t02004880\tMOV\tX0, PARA_BASE',
        '       4:\t08c00000\tDC_PRELOADI\t[X0], #0',
        '       8:\t0cca0520\tLDP.b64\tX5, X10, [X0], #16',
        '       c:\t15c00033\tMOVEMASK\tMASK[1], X0 <mock_kernel+0x1>',
        '      10:\t003bd781\tSET_FLAG\tPIPE_MTE2, PIPE_V',
        '      14:\t003bd782\tWAIT_FLAG\tPIPE_MTE2, PIPE_V',
        '      18:\t02e00900\tMOV\tLOOP_SIZE_UBTOOUT, X0',
      ].join('\n'),
    );
  }

  async benchmarkAgainstSealed(
    req: ProfileRequest,
    sealed: SealedRef,
    opts?: { refInJob?: boolean; order?: Array<'ref' | 'candidate'> },
  ): Promise<ProfileResult & { paired: PairedBenchmarkResult }> {
    const profile = await this.benchmarkAndProfile(req);
    const candidateLatencyUs = profile.profiling.medianLatencyUs;
    const refLatencyUs = sealed.referenceLatencyUs ?? candidateLatencyUs * 1.05;
    const order = opts?.order ?? ['ref', 'candidate', 'candidate', 'ref'];
    const refSamplesUs = order
      .filter((entry) => entry === 'ref')
      .map((_entry, index) => refLatencyUs * (1 + (index === 0 ? -0.01 : 0.01)));
    const candidateSamplesUs = order
      .filter((entry) => entry === 'candidate')
      .map((_entry, index) => candidateLatencyUs * (1 + (index === 0 ? -0.005 : 0.005)));
    const spreadPct =
      refSamplesUs.length > 1
        ? ((Math.max(...refSamplesUs) - Math.min(...refSamplesUs)) /
            Math.min(...refSamplesUs)) *
          100
        : 0;
    const paired: PairedBenchmarkResult = {
      refLatencyUs,
      candidateLatencyUs,
      ratio: refLatencyUs / candidateLatencyUs,
      spreadPct,
      order,
      refSamplesUs,
      candidateSamplesUs,
      confirmed: order.length === 4 && order[0] === 'ref' && order.at(-1) === 'ref',
    };
    return { ...profile, paired };
  }

  async verifyAccuracyAndMemory(req: VerifyRequest): Promise<VerifyResult> {
    throwIfAborted(req.signal);
    const startedMs = this.now();
    if (isPythonCallableContract(req.contract)) {
      return this.verifyPythonMock(req, startedMs);
    }

    const kernelFiles = await collectDirFiles(req.workDir, 'op_kernel', ['.cpp', '.cc', '.c']);
    if (kernelFiles.length === 0) {
      throw new Error(`Cannot verify accuracy: no kernel sources found in ${req.workDir}/op_kernel`);
    }

    const isSmoke = req.smokeOnly === true || req.maxRung === 'rung1_smoke';
    const skipSanitizer = isSmoke || req.skipSanitizer === true || req.runSanitizer === false;
    const achievedRung: FidelityRung = isSmoke ? 'rung1_smoke' : 'rung2_full_verify';

    const accuracyInjection = parseAccuracyMode(kernelFiles);
    const manifestCases = await loadMockFrozenCases(req);
    const { accuracy, executedCaseIds } = evaluateCasesWithDoubleGolden(
      req.contract.accuracyPolicy,
      accuracyInjection,
      isSmoke,
      manifestCases,
    );
    const artifactSha256 = await computeMockArtifactSha256(req.workDir);
    const sanitizer: SanitizerResult = skipSanitizer
      ? {
          passed: true,
          zeroError: true,
          issueCount: 0,
          issues: [],
          rawSummary: isSmoke
            ? 'msSanitizer skipped in rung1_smoke mode'
            : 'msSanitizer skipped by request',
          completed: false,
          executedCaseIds: [],
        }
      : {
          ...parseSanitizerResult(kernelFiles),
          completed: true,
          completedSummary: 'Mock msSanitizer finished. No error detected.',
          executedCaseIds: [...executedCaseIds],
        };

    const sanitizerOk = req.contract.accuracyPolicy.requireSanitizerZeroError
      ? sanitizer.zeroError && sanitizer.passed
      : sanitizer.passed;
    const ok = accuracy.passed && sanitizerOk;

    const expectedCaseIds = manifestCases?.map((c) => c.caseId) ?? executedCaseIds;
    const sourceSha256 = await computeSourceSetSha256(req.workDir);
    const verificationEvidence: VerificationEvidence = {
      schemaVersion: '1.0',
      accuracy: {
        status: accuracy.passed ? 'passed' : 'failed',
        expectedCaseIds,
        executedCaseIds,
        exitCode: 0,
        device: 'mock',
        abiVersion: 2,
        ...(artifactSha256 !== undefined ? { artifactSha256 } : {}),
        ...(sourceSha256 !== undefined ? { sourceSha256 } : {}),
        manifestSha256: req.contract.frozenFiles.manifestSha256,
        toolFailure: false,
      },
      sanitizer: {
        status: skipSanitizer ? 'skipped' : sanitizer.zeroError ? 'passed' : 'failed',
        expectedCaseIds,
        executedCaseIds: sanitizer.executedCaseIds ?? [],
        exitCode: 0,
        device: 'mock',
        abiVersion: 2,
        ...(artifactSha256 !== undefined ? { artifactSha256 } : {}),
        toolFailure: false,
        ...(sanitizer.completedSummary !== undefined
          ? { completedSummary: sanitizer.completedSummary }
          : {}),
      },
    };

    const deviceTag = req.deviceEnv?.ASCEND_RT_VISIBLE_DEVICES ?? 'mock';
    const rawLog =
      `[mock-verify][NPU=${deviceTag}][rung=${achievedRung}] doubleGoldenPassed=${accuracy.passed} ` +
      `(worstRel=${accuracy.worstMaxRelError.toExponential(2)}, worstRmse=${accuracy.worstRmse.toExponential(2)}), ` +
      `sanitizerZeroError=${sanitizer.zeroError}`;

    return {
      ok,
      accuracy,
      sanitizer,
      achievedRung,
      durationMs: Math.max(1, this.now() - startedMs),
      rawLog,
      verificationEvidence,
      failureSource: ok ? undefined : 'candidate',
    };
  }

  async runFinalAcceptanceTriad(req: FinalAcceptanceRequest): Promise<FinalAcceptanceTriadResult> {
    throwIfAborted(req.signal);
    const startedMs = this.now();
    const pythonCallable = isPythonCallableContract(req.contract);
    const files = pythonCallable
      ? await collectDirFiles(req.workDir, 'op_kernel', ['.py'])
      : await collectDirFiles(req.workDir, 'op_kernel', ['.cpp', '.cc', '.c']);
    const combined = files.map((entry) => entry.content).join('\n');
    const hasMarker = (name: string): boolean =>
      new RegExp(`(?://|#)\\s*${name}\\b`).test(combined);
    const determinismRuns = Math.max(2, Math.trunc(req.determinismRuns ?? 5));
    const defaultPatterns = ['zero', 'dirty_nan', 'dirty_magic', 'dirty_nan', 'zero'];
    const resetPatterns = Array.from(
      { length: determinismRuns },
      (_, idx) => defaultPatterns[idx % defaultPatterns.length] ?? 'zero',
    );
    const manifestCases = await loadMockFrozenCases(req);
    const caseIds = manifestCases?.map((entry) => entry.caseId) ?? ['case_0'];
    const primaryCaseId =
      manifestCases?.find((entry) => entry.category === 'normal')?.caseId ??
      manifestCases?.[0]?.caseId ??
      'case_0';
    const baseHash = (caseId: string): string =>
      createHash('sha256')
        .update(`mock-final-acceptance:${req.contract.operatorName}:${caseId}`)
        .digest('hex');
    const perCaseHashes: Record<string, string[]> = {};
    for (const caseId of caseIds) {
      perCaseHashes[caseId] = resetPatterns.map(() => baseHash(caseId));
    }
    const dirtyFail = hasMarker('MOCK_DIRTY_GM_FAIL');
    const determinismFail = hasMarker('MOCK_DETERMINISM_FAIL');
    if (determinismFail) {
      perCaseHashes[primaryCaseId] = resetPatterns.map((_, idx) =>
        createHash('sha256')
          .update(`mock-final-acceptance-nondeterministic:${primaryCaseId}:${idx}`)
          .digest('hex'),
      );
    }
    const gmDirtyInit: FinalAcceptanceGmDirtyInitResult = dirtyFail
      ? {
          passed: false,
          patternsTested: resetPatterns,
          casesChecked: caseIds.length,
          casesPassed: Math.max(0, caseIds.length - 1),
          failedCaseIds: [primaryCaseId],
          poisonResidueDetected: true,
        }
      : {
          passed: true,
          patternsTested: resetPatterns,
          casesChecked: caseIds.length,
          casesPassed: caseIds.length,
          failedCaseIds: [],
          poisonResidueDetected: false,
        };
    const waived = pythonCallable && req.contract.executionPlan?.sanitizer.mode === 'unavailable';
    let sanitizerSuite: FinalAcceptanceSanitizerSuiteResult;
    if (waived) {
      sanitizerSuite = {
        passed: true,
        waived: true,
        waivedReason: 'msSanitizer unavailable for python-callable backend',
        toolsRun: [],
        results: {},
        totalIssueCount: 0,
        failedTools: [],
      };
    } else {
      const tools: SanitizerToolName[] = ['memcheck', 'initcheck', 'racecheck', 'synccheck'];
      const failMap: Record<SanitizerToolName, { marker: string; kind: SanitizerIssueKind }> = {
        memcheck: { marker: 'MOCK_SANITIZER_FAIL', kind: 'out_of_bounds' },
        initcheck: { marker: 'MOCK_SANITIZER_INITCHECK_FAIL', kind: 'uninitialized_read' },
        racecheck: { marker: 'MOCK_SANITIZER_RACECHECK_FAIL', kind: 'race_or_core_overwrite' },
        synccheck: { marker: 'MOCK_SANITIZER_SYNCCHECK_FAIL', kind: 'sync_error' },
      };
      const results: Record<string, SanitizerToolRunResult> = {};
      const failedTools: SanitizerToolName[] = [];
      let totalIssueCount = 0;
      for (const tool of tools) {
        const spec = failMap[tool];
        const failed = hasMarker(spec.marker);
        const issues: SanitizerIssue[] = failed
          ? [{ kind: spec.kind, message: `Simulated mssanitizer ${tool} failure` }]
          : [];
        const toolResult: SanitizerToolRunResult = {
          tool,
          passed: !failed,
          zeroError: !failed,
          issueCount: issues.length,
          issues,
          completed: true,
          exitCode: 0,
          completedSummary: failed
            ? `Mock mssanitizer ${tool} finished with errors.`
            : 'Sanitizer finished. No error detected.',
          rawSummary: failed
            ? `msSanitizer: ${issues.length} error(s) detected`
            : 'msSanitizer: 0 error(s) detected',
          executedCaseIds: [...caseIds],
        };
        results[tool] = toolResult;
        totalIssueCount += issues.length;
        if (failed) {
          failedTools.push(tool);
        }
      }
      sanitizerSuite = {
        passed: failedTools.length === 0,
        toolsRun: tools,
        results,
        totalIssueCount,
        failedTools,
      };
    }
    const mismatchedCaseIds = determinismFail ? [primaryCaseId] : [];
    const determinism: FinalAcceptanceDeterminismResult = {
      passed: mismatchedCaseIds.length === 0,
      runs: resetPatterns.length,
      resetPatterns,
      casesChecked: caseIds.length,
      mismatchedCaseIds,
      perCaseHashes,
    };
    const passed = gmDirtyInit.passed && sanitizerSuite.passed && determinism.passed;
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

  private async verifyPythonMock(req: VerifyRequest, startedMs: number): Promise<VerifyResult> {
    const files = await collectDirFiles(req.workDir, 'op_kernel', ['.py']);
    const sourceSha256 = await computePythonSourceSha256(req.workDir);
    const backendId = req.contract.executionPlan?.language.id ?? 'python';
    const entry = resolvePythonEntryPoint(req.contract);
    const isSmoke = req.smokeOnly === true || req.maxRung === 'rung1_smoke';
    const achievedRung: FidelityRung = isSmoke ? 'rung1_smoke' : 'rung2_full_verify';
    const manifestCases = await loadMockFrozenCases(req);
    const expectedCaseIds = manifestCases?.map((c) => c.caseId) ?? [];
    if (sourceSha256 === undefined) {
      const reason = `No Python kernel sources found under ${path.join(req.workDir, 'op_kernel')}`;
      const accuracy: AccuracyResult = {
        passed: false,
        cases: [],
        worstMaxRelError: 0,
        worstMaxAbsError: 0,
        worstRmse: 0,
        worstAbsErrorBalance: 0,
        failedCaseIds: [],
        executedCaseIds: [],
        toolFailure: false,
        error: reason,
      };
      return {
        ok: false,
        accuracy,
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
        rawLog: `[mock-python-verify] ${reason}`,
        failureSource: 'candidate',
        failurePhase: 'verify',
        verificationEvidence: {
          schemaVersion: '1.0',
          accuracy: {
            status: 'failed',
            expectedCaseIds,
            executedCaseIds: [],
            exitCode: 1,
            device: 'mock',
            backendId,
            invocationAdapter: 'python-callable',
            artifactKind: 'python-source',
            manifestSha256: req.contract.frozenFiles.manifestSha256,
            toolFailure: false,
            failureReason: reason,
          },
        },
      };
    }
    const combined = files.map((f) => f.content).join('\n');
    const hasError = /#\s*MOCK_ACCURACY_FAIL(?:\s*:\s*(.+))?/.exec(combined);
    const injection: AccuracyInjectionMode = {
      fail: hasError !== null || !new RegExp(`def\\s+${entry.symbol}\\s*\\(`).test(combined),
      injectNan: hasError?.[1]?.toLowerCase().includes('nan') === true,
    };
    const { accuracy: accuracy0, executedCaseIds } = evaluateCasesWithDoubleGolden(
      req.contract.accuracyPolicy,
      injection,
      isSmoke,
      manifestCases,
    );
    const accuracy: AccuracyResult = {
      ...accuracy0,
      sourceSha256,
      invocationAdapter: 'python-callable',
      backendId,
      runtimeFingerprint: `mock:${backendId}`,
    };
    const sanitizerUnavailable = req.contract.executionPlan?.sanitizer.mode === 'unavailable';
    const skipSanitizer = isSmoke || req.skipSanitizer === true || req.runSanitizer === false || sanitizerUnavailable;
    const sanitizer: SanitizerResult = sanitizerUnavailable
      ? {
          passed: true,
          zeroError: true,
          issueCount: 0,
          issues: [],
          rawSummary: `msSanitizer not applicable: ${req.contract.executionPlan?.sanitizer.reason ?? backendId}`,
          completed: false,
          executedCaseIds: [],
          applicable: false,
        }
      : skipSanitizer
        ? {
            passed: true,
            zeroError: true,
            issueCount: 0,
            issues: [],
            rawSummary: 'msSanitizer skipped by request',
            completed: false,
            executedCaseIds: [],
          }
        : {
            ...parseSanitizerResult(files),
            completed: true,
            completedSummary: 'Mock python sanitizer unavailable (plan required)',
            executedCaseIds: [...executedCaseIds],
            passed: false,
            zeroError: false,
          };
    const sanitizerOk = req.contract.accuracyPolicy.requireSanitizerZeroError
      ? sanitizer.zeroError && sanitizer.passed
      : sanitizer.passed;
    const ok = accuracy.passed && sanitizerOk;
    const verificationEvidence: VerificationEvidence = {
      schemaVersion: '1.0',
      accuracy: {
        status: accuracy.passed ? 'passed' : 'failed',
        expectedCaseIds,
        executedCaseIds,
        exitCode: 0,
        device: 'mock',
        sourceSha256,
        manifestSha256: req.contract.frozenFiles.manifestSha256,
        backendId,
        invocationAdapter: 'python-callable',
        artifactKind: 'python-source',
        runtimeFingerprint: `mock:${backendId}`,
        measurementMethod: 'isolated_python_worker',
        toolFailure: false,
      },
      sanitizer: {
        status: sanitizerUnavailable
          ? 'not_applicable'
          : skipSanitizer
            ? 'skipped'
            : sanitizer.zeroError
              ? 'passed'
              : 'failed',
        expectedCaseIds,
        executedCaseIds: sanitizer.executedCaseIds ?? [],
        exitCode: 0,
        device: 'mock',
        sourceSha256,
        manifestSha256: req.contract.frozenFiles.manifestSha256,
        backendId,
        invocationAdapter: 'python-callable',
        artifactKind: 'python-source',
        runtimeFingerprint: `mock:${backendId}`,
        applicability: sanitizerUnavailable ? 'unavailable' : 'required',
        toolFailure: false,
        ...(sanitizerUnavailable
          ? { completedSummary: `not applicable: ${req.contract.executionPlan?.sanitizer.reason ?? backendId}` }
          : {}),
      },
    };
    const deviceTag = req.deviceEnv?.ASCEND_RT_VISIBLE_DEVICES ?? 'mock';
    return {
      ok,
      accuracy,
      sanitizer,
      achievedRung,
      durationMs: Math.max(1, this.now() - startedMs),
      rawLog:
        `[mock-python-verify][NPU=${deviceTag}][rung=${achievedRung}][backend=${backendId}] ` +
        `sourceSha256=${sourceSha256.slice(0, 16)} passed=${accuracy.passed} sanitizer=${sanitizerUnavailable ? 'not_applicable' : skipSanitizer ? 'skipped' : sanitizer.zeroError ? 'passed' : 'failed'}`,
      verificationEvidence,
      failureSource: ok ? undefined : 'candidate',
    };
  }

  private mockBaselineBenchmarks(
    req: ProfileRequest,
    backendId: string,
    candidateLatencyUs: number,
  ): BaselineBenchmarkResult[] | undefined {
    const specs = req.competitorBaselines ?? [];
    if (specs.length === 0) {
      return undefined;
    }
    const cache = req.baselineAccuracyCache ?? {};
    const repeatRuns = Math.max(1, req.repeatRuns ?? 5);
    const jitterPattern = [-0.012, -0.004, 0, 0.006, 0.014];
    return specs.map((spec): BaselineBenchmarkResult => {
      const revision = spec.revision;
      const cached = cache[revision.revisionId];
      const accuracyStatus: BaselineAccuracyStatus = cached?.status ?? 'unverified';
      const common = {
        baselineId: revision.baselineId,
        revisionId: revision.revisionId,
        label: revision.label,
        kind: revision.kind,
        candidateLatencyUs,
        accuracyStatus,
        ...(cached?.note !== undefined ? { accuracyNote: cached.note } : {}),
      };
      if (revision.kind === 'recorded') {
        const recorded = revision.recordedLatencyUs;
        if (recorded === undefined || !(recorded > 0)) {
          return {
            ...common,
            status: 'error',
            samplesUs: [],
            confirmed: false,
            evidenceKind: 'paired',
            error: 'recorded baseline has no positive latencyUs',
          };
        }
        return {
          ...common,
          status: 'recorded',
          samplesUs: [],
          confirmed: false,
          evidenceKind: 'recorded',
          latencyUs: recorded,
          speedupVsBaseline: recorded / candidateLatencyUs,
          measurementMethod: 'recorded',
        };
      }
      const latencyUs = revision.recordedLatencyUs ?? mockRevisionLatencyUs(revision, candidateLatencyUs);
      const samplesUs = Array.from({ length: repeatRuns }, (_unused, i) => {
        const jitter = jitterPattern[i % jitterPattern.length] ?? 0;
        return Math.round(latencyUs * (1 + jitter) * 1000) / 1000;
      });
      return {
        ...common,
        status: 'measured',
        samplesUs,
        confirmed: true,
        evidenceKind: 'paired',
        latencyUs,
        speedupVsBaseline: latencyUs / candidateLatencyUs,
        order: ['candidate', 'baseline'],
        measurementMethod: 'mock_paired_worker',
        runtimeFingerprint: `mock:${backendId}`,
        baselineRuntimeFingerprint: `mock:${revision.runtimeProfileId ?? revision.baselineId}`,
      };
    });
  }

  private async benchmarkPythonMock(req: ProfileRequest, startedMs: number): Promise<ProfileResult> {
    const files = await collectDirFiles(req.workDir, 'op_kernel', ['.py']);
    const sourceSha256 = await computePythonSourceSha256(req.workDir);
    if (files.length === 0 || sourceSha256 === undefined) {
      throw new Error(`Cannot profile: no python sources found in ${path.join(req.workDir, 'op_kernel')}`);
    }

    const backendId = req.contract.executionPlan?.language.id ?? 'python';
    const entry = resolvePythonEntryPoint(req.contract);
    const pPeak = req.pPeakOpsPerSec ?? this.defaultPPeakOpsPerSec;
    const bPeak = req.bPeakBytesPerSec ?? this.defaultBPeakBytesPerSec;
    const theoreticalFloorUs = Math.max(
      1.0,
      Math.max(
        req.contract.theoreticalCost.ops / pPeak,
        req.contract.theoreticalCost.minBytes / bPeak,
      ) * 1e6,
    );
    const defaultBaseUs = Math.round(theoreticalFloorUs * 5.0 * 1000) / 1000;

    const optSignals = parseOptimizationSignals(files, '#');
    const profiling = computeMockProfiling(
      optSignals,
      req.contract.theoreticalCost.dominantUnit,
      defaultBaseUs,
    );

    const tBaseUs = req.baselineLatencyUs ?? defaultBaseUs;
    const tFirstUs = req.firstCandidateLatencyUs ?? defaultBaseUs;
    const roofline = computeRooflineMetrics({
      ops: req.contract.theoreticalCost.ops,
      minBytes: req.contract.theoreticalCost.minBytes,
      tBaseUs,
      tFirstUs,
      tBestUs: profiling.medianLatencyUs,
      pPeakOpsPerSec: pPeak,
      bPeakBytesPerSec: bPeak,
    });

    const warmupRuns = req.warmupRuns ?? 2;
    const repeatRuns = req.repeatRuns ?? 5;
    const jitterPattern = [-0.015, -0.005, 0, 0.008, 0.02];
    const samplesUs: number[] = [];
    for (let i = 0; i < repeatRuns; i += 1) {
      const jitter = jitterPattern[i % jitterPattern.length] ?? 0;
      samplesUs.push(Math.round(profiling.medianLatencyUs * (1 + jitter) * 1000) / 1000);
    }

    const manifestCases = await loadMockFrozenCases(req);
    const expectedCaseIds = manifestCases?.map((c) => c.caseId) ?? [];
    const primaryCaseId =
      manifestCases?.find((c) => c.category === 'normal')?.caseId ??
      manifestCases?.[0]?.caseId;
    const caseMediansUs = Object.fromEntries(
      expectedCaseIds.map((id) => [id, profiling.medianLatencyUs]),
    );
    const baselineBenchmarks = this.mockBaselineBenchmarks(
      req,
      backendId,
      profiling.medianLatencyUs,
    );
    const deviceTag = req.deviceEnv?.ASCEND_RT_VISIBLE_DEVICES ?? 'mock';

    return {
      ok: true,
      profiling,
      roofline,
      samplesUs,
      timing: {
        protocolVersion: 'python-callable-1',
        method: 'mock_host_sync',
        ...(primaryCaseId !== undefined ? { primaryCaseId } : {}),
        samplesUs,
        caseMediansUs,
        warmupRuns,
        repeatRuns,
      },
      perCaseLatenciesUs: caseMediansUs,
      primaryShapeLatencyUs: profiling.medianLatencyUs,
      achievedRung: 'rung3_profile',
      warmupRuns,
      repeatRuns,
      durationMs: Math.max(1, this.now() - startedMs),
      rawLog:
        `[mock-python-msprof][NPU=${deviceTag}][backend=${backendId}][entry=${entry.entryPoint}] ` +
        `median=${profiling.medianLatencyUs}us speedup=${roofline.speedup.toFixed(3)}x ` +
        `etaHw=${roofline.etaHw.toFixed(3)} bottleneck=${profiling.primaryBottleneck}`,
      ...(baselineBenchmarks !== undefined ? { baselineBenchmarks } : {}),
      verificationEvidence: {
        schemaVersion: '1.0',
        profiling: {
          status: 'passed',
          expectedCaseIds,
          executedCaseIds: expectedCaseIds,
          exitCode: 0,
          device: 'mock',
          sourceSha256,
          manifestSha256: req.contract.frozenFiles.manifestSha256,
          artifactKind: 'python-source',
          backendId,
          invocationAdapter: 'python-callable',
          runtimeFingerprint: `mock:${backendId}`,
          measurementMethod: 'mock_host_sync',
          toolFailure: false,
          validMeasurements: true,
          measuredCaseIds: expectedCaseIds,
        },
      },
    };
  }

  async benchmarkAndProfile(req: ProfileRequest): Promise<ProfileResult> {
    throwIfAborted(req.signal);
    const startedMs = this.now();
    if (isPythonCallableContract(req.contract)) {
      return this.benchmarkPythonMock(req, startedMs);
    }

    const kernelFiles = await collectDirFiles(req.workDir, 'op_kernel', ['.cpp', '.cc', '.c']);
    if (kernelFiles.length === 0) {
      throw new Error(`Cannot profile: no kernel sources found in ${req.workDir}/op_kernel`);
    }

    const pPeak = req.pPeakOpsPerSec ?? this.defaultPPeakOpsPerSec;
    const bPeak = req.bPeakBytesPerSec ?? this.defaultBPeakBytesPerSec;
    const theoreticalFloorUs = Math.max(
      1.0,
      Math.max(
        req.contract.theoreticalCost.ops / pPeak,
        req.contract.theoreticalCost.minBytes / bPeak,
      ) * 1e6,
    );
    const defaultBaseUs = Math.round(theoreticalFloorUs * 5.0 * 1000) / 1000;

    const optSignals = parseOptimizationSignals(kernelFiles);
    const profiling = computeMockProfiling(
      optSignals,
      req.contract.theoreticalCost.dominantUnit,
      defaultBaseUs,
    );

    const tBaseUs = req.baselineLatencyUs ?? defaultBaseUs;
    const tFirstUs = req.firstCandidateLatencyUs ?? defaultBaseUs;
    const roofline = computeRooflineMetrics({
      ops: req.contract.theoreticalCost.ops,
      minBytes: req.contract.theoreticalCost.minBytes,
      tBaseUs,
      tFirstUs,
      tBestUs: profiling.medianLatencyUs,
      pPeakOpsPerSec: pPeak,
      bPeakBytesPerSec: bPeak,
    });

    const isFastScreen = req.smokeOnly === true || req.maxRung === 'rung1_smoke';
    const warmupRuns = req.warmupRuns ?? (isFastScreen ? 1 : 2);
    const repeatRuns = req.repeatRuns ?? (isFastScreen ? 3 : 5);
    const jitterPattern = [-0.015, -0.005, 0, 0.008, 0.02];
    const samplesUs: number[] = [];
    for (let i = 0; i < repeatRuns; i += 1) {
      const jitter = jitterPattern[i % jitterPattern.length] ?? 0;
      samplesUs.push(Math.round(profiling.medianLatencyUs * (1 + jitter) * 1000) / 1000);
    }

    const deviceTag = req.deviceEnv?.ASCEND_RT_VISIBLE_DEVICES ?? 'mock';
    const rawLog =
      `[mock-msprof][NPU=${deviceTag}] median=${profiling.medianLatencyUs}us ` +
      `speedup=${roofline.speedup.toFixed(3)}x etaHw=${roofline.etaHw.toFixed(3)} ` +
      `bottleneck=${profiling.primaryBottleneck}`;

    const manifestCases = await loadMockFrozenCases(req);
    const expectedCaseIds = manifestCases?.map((c) => c.caseId) ?? [];
    const artifactSha256 = await computeMockArtifactSha256(req.workDir);

    const primaryCaseId =
      manifestCases?.find((c) => c.category === 'normal')?.caseId ??
      manifestCases?.[0]?.caseId;
    const baselineBenchmarks = this.mockBaselineBenchmarks(
      req,
      req.contract.executionPlan?.language.id ?? 'ascendc',
      profiling.medianLatencyUs,
    );
    let vendorBaseline: VendorBaselineComparison | undefined;
    if (!isFastScreen && req.compareVendorBaseline !== false) {
      const frozenDir = req.frozenDirPath ?? path.join(req.workDir, 'frozen');
      const goldenRel =
        req.contract.frozenFiles.goldenScriptRelPath ?? 'golden_reference.py';
      let goldenText = '';
      try {
        goldenText = await fs.readFile(path.join(frozenDir, goldenRel), 'utf8');
      } catch {
        goldenText = '';
      }
      const hasVendorBaseline = /(?:^|\n)\s*def\s+(?:compute_vendor_baseline|vendor_baseline)\s*\(/.test(
        goldenText,
      );
      const caseId = primaryCaseId ?? 'case_0';
      if (hasVendorBaseline) {
        const labelMatch = /VENDOR_BASELINE_LABEL\s*=\s*['"]([^'"]+)['"]/.exec(goldenText);
        const label = labelMatch?.[1] ?? 'compute_vendor_baseline';
        const candidateLatencyUs = profiling.medianLatencyUs;
        const vendorLatencyUs = Math.max(
          0.001,
          Math.round(candidateLatencyUs * 1.25 * 1000) / 1000,
        );
        const speedupVsVendor = Math.max(
          0.0001,
          Math.round((vendorLatencyUs / candidateLatencyUs) * 10000) / 10000,
        );
        const samplesUs = Array.from({ length: repeatRuns }, () => vendorLatencyUs);
        vendorBaseline = {
          available: true,
          label,
          caseId,
          vendorLatencyUs,
          candidateLatencyUs,
          speedupVsVendor,
          samplesUs,
          measurementMethod: 'mock_npu_event',
        };
      } else {
        vendorBaseline = {
          available: false,
          reason: 'compute_vendor_baseline not defined in golden_reference.py',
        };
      }
    }
    return {
      ok: true,
      profiling,
      roofline,
      samplesUs,
      timing: {
        protocolVersion: '2',
        method: 'mock_host_sync',
        ...(primaryCaseId !== undefined ? { primaryCaseId } : {}),
        samplesUs,
        caseMediansUs: Object.fromEntries(
          expectedCaseIds.map((id) => [id, profiling.medianLatencyUs]),
        ),
        warmupRuns,
        repeatRuns,
      },
      achievedRung: isFastScreen ? 'rung1_smoke' : 'rung3_profile',
      warmupRuns,
      repeatRuns,
      durationMs: Math.max(1, this.now() - startedMs),
      rawLog,
      ...(isFastScreen
        ? { hardwareDetails: computeMockFastHardwareDetails(profiling, req.contract) }
        : req.collectDetailedHardware !== false
          ? {
              hardwareDetails: computeMockHardwareDetails(profiling, req.contract, {
                coldCache: req.coldCache === true,
                collectSource: req.collectSource === true,
              }),
            }
          : {}),
      ...(vendorBaseline !== undefined ? { vendorBaseline } : {}),
      ...(baselineBenchmarks !== undefined ? { baselineBenchmarks } : {}),
      verificationEvidence: {
        schemaVersion: '1.0',
        profiling: {
          status: 'passed',
          expectedCaseIds,
          executedCaseIds: expectedCaseIds,
          exitCode: 0,
          device: 'mock',
          abiVersion: 2,
          ...(artifactSha256 !== undefined ? { artifactSha256 } : {}),
          toolFailure: false,
          validMeasurements: true,
          measuredCaseIds: expectedCaseIds,
        },
      },
    };
  }

  async simulateProfile(req: SimulateProfileRequest): Promise<SimulatorProfileResult> {
    throwIfAborted(req.signal);
    const adapter = req.contract.executionPlan?.invocation.adapter;
    const languageId = (req.contract.executionPlan?.language.id ?? 'ascendc').trim().toLowerCase();
    const supported =
      !isPythonCallableContract(req.contract) &&
      (adapter !== undefined ? adapter === 'abi-so' : languageId === 'ascendc');
    if (!supported) {
      return { ok: false, reason: MOCK_SIM_UNSUPPORTED_REASON };
    }
    const frozenDir = req.frozenDirPath ?? path.join(req.workDir, 'frozen');
    let caseId = req.caseId ?? 'case_0';
    let simulatedShapeSummary = [
      ...req.contract.inputs.map(
        (input) => `${input.name}[${(input.targetShapes[0] ?? []).join(',')}]`,
      ),
      ...req.contract.outputs.map(
        (output) => `${output.name}[${(output.targetShapes[0] ?? []).join(',')}]`,
      ),
    ].join(', ');
    let outerDimReduced = false;
    for (const candidate of [
      path.join(frozenDir, req.contract.frozenFiles.testCasesRelPath),
      path.join(frozenDir, 'test_cases.json'),
    ]) {
      try {
        const raw = JSON.parse(await fs.readFile(candidate, 'utf8')) as unknown;
        const payload = buildReducedSimCasesPayload(raw, req.contract, {
          ...(req.caseId !== undefined ? { caseId: req.caseId } : {}),
          ...(req.maxOuterRows !== undefined ? { maxOuterRows: req.maxOuterRows } : {}),
          ...(req.reduceOuterDim !== undefined ? { reduceOuterDim: req.reduceOuterDim } : {}),
        });
        caseId = payload.caseId;
        simulatedShapeSummary = payload.simulatedShapeSummary;
        outerDimReduced = payload.outerDimReduced;
        break;
      } catch {
        // Try the next candidate; fall back to contract shapes.
      }
    }

    const coreId = Math.max(0, Math.trunc(req.coreId ?? 0));
    const socVersion = req.socVersion ?? 'Ascend950DT_9582';
    const debugSymbolsAvailable = req.withDebugSymbols !== false;
    const seed = Number.parseInt(
      createHash('sha256').update(req.contract.operatorName).digest('hex').slice(0, 8),
      16,
    );
    const wall = 18000 + (seed % 4000);
    const prologue = Math.round(wall * 0.2);
    const steady = Math.round(wall * 0.6);
    const epilogue = Math.max(0, wall - prologue - steady);
    const vectorCycles = Math.round(wall * 0.52);
    const mte2Cycles = Math.round(wall * 0.44);
    const mte3Cycles = Math.round(wall * 0.22);
    const scalarCycles = Math.round(wall * 0.18);
    const sumActive = vectorCycles + mte2Cycles + mte3Cycles + scalarCycles;
    const unionActive = Math.round(wall * 0.84);
    const bubble = Math.max(0, wall - unionActive);
    const overlapRatio = round3(sumActive / Math.max(unionActive, 1));
    const steadyUnion = Math.round(steady * 0.88);
    const steadySpan = steady;
    const steadyBubble = Math.max(0, steadySpan - steadyUnion);
    const asciiTimeline = [
      `Steady-State Pipe Timeline (${prologue.toFixed(1)}..${(prologue + steady).toFixed(1)} ns | █>=65% ▓>=25% ░>0% ·=idle)`,
      mockGanttRow('SCALAR', [
        [2, 8, '█'],
        [18, 23, '▓'],
        [34, 40, '░'],
      ]),
      mockGanttRow('VECTOR', [
        [6, 14, '█'],
        [18, 28, '█'],
        [32, 42, '▓'],
      ]),
      mockGanttRow('MTE2', [
        [0, 10, '▓'],
        [14, 24, '█'],
        [28, 38, '▓'],
        [42, 47, '░'],
      ]),
      mockGanttRow('MTE3', [
        [8, 14, '░'],
        [24, 30, '▓'],
        [38, 45, '░'],
      ]),
    ].join('\n');
    const snakeName = toSnakeCase(req.contract.operatorName);
    const topInstructions = [
      {
        instr: 'WAIT_FLAG(MTE2->V)',
        pipe: 'SCALAR',
        callCount: Math.max(1, Math.round(seed % 5) + 2),
        cycles: Math.round(wall * 0.18 * 10) / 10,
        cycleSharePct: 18.0,
        runningUs: round4(wall * 0.18 / 1650),
        detail: 'sync stall on MTE2->V double buffer',
      },
      {
        instr: 'VMUL',
        pipe: 'VECTOR',
        callCount: 48,
        cycles: Math.round(wall * 0.16 * 10) / 10,
        cycleSharePct: 16.0,
        runningUs: round4(wall * 0.16 / 1650),
        detail: 'vector fp16 compute',
      },
      {
        instr: 'COPY_GM_TO_UB',
        pipe: 'MTE2',
        callCount: 24,
        cycles: Math.round(wall * 0.15 * 10) / 10,
        cycleSharePct: 15.0,
        runningUs: round4(wall * 0.15 / 1650),
        detail: 'DataCopy tile load',
      },
      {
        instr: 'PIPE_BARRIER',
        pipe: 'SCALAR',
        callCount: 8,
        cycles: Math.round(wall * 0.08 * 10) / 10,
        cycleSharePct: 8.0,
        runningUs: round4(wall * 0.08 / 1650),
        detail: 'barrier between passes',
      },
    ];
    return {
      ok: true,
      socVersion,
      coreId,
      caseId,
      simulatedShapeSummary,
      outerDimReduced,
      debugSymbolsAvailable,
      durationUs: round4(wall / 1650),
      runningUs: round4((wall - prologue - epilogue * 0.5) / 1650),
      totalCycles: wall,
      pipes: [
        { pipe: 'VECTOR', activeCycles: vectorCycles, activeRatio: round3(vectorCycles / wall), instrCount: 48 },
        { pipe: 'MTE2', activeCycles: mte2Cycles, activeRatio: round3(mte2Cycles / wall), instrCount: 24 },
        { pipe: 'MTE3', activeCycles: mte3Cycles, activeRatio: round3(mte3Cycles / wall), instrCount: 24 },
        { pipe: 'SCALAR', activeCycles: scalarCycles, activeRatio: round3(scalarCycles / wall), instrCount: 32 },
      ],
      overlap: {
        totalWallCycles: wall,
        unionActiveCycles: unionActive,
        sumPipeActiveCycles: sumActive,
        concurrencyRatio: overlapRatio,
        bubbleCycles: bubble,
        bubbleRatio: round4(bubble / wall),
        theoreticalNoBubbleCycles: unionActive,
        potentialSpeedupRatio: round3(wall / Math.max(unionActive, 1)),
      },
      segments: {
        prologueCycles: prologue,
        steadyStateCycles: steady,
        epilogueCycles: epilogue,
        steadyStateOverlapRatio: overlapRatio,
        steadyStateBubbleRatio: round4(steadyBubble / Math.max(steadySpan, 1)),
        steadyStatePipeShares: {
          VECTOR: round4(vectorCycles / Math.max(steadySpan, 1)),
          MTE2: round4(mte2Cycles / Math.max(steadySpan, 1)),
          MTE3: round4(mte3Cycles / Math.max(steadySpan, 1)),
          SCALAR: round4(scalarCycles / Math.max(steadySpan, 1)),
        },
      },
      topInstructions,
      syncBreakdown: [
        {
          instr: 'WAIT_FLAG(MTE2->V)',
          pipe: 'SCALAR',
          direction: 'MTE2->V',
          callCount: Math.max(1, Math.round(seed % 5) + 2),
          cycles: Math.round(wall * 0.18 * 10) / 10,
          cycleSharePct: 18.0,
        },
        {
          instr: 'PIPE_BARRIER',
          pipe: 'SCALAR',
          callCount: 8,
          cycles: Math.round(wall * 0.08 * 10) / 10,
          cycleSharePct: 8.0,
        },
      ],
      ...(debugSymbolsAvailable
        ? {
            topSourceLines: [
              { file: `op_kernel/${snakeName}_kernel.cpp`, line: 128, cycles: round4(wall * 0.22), cycleSharePct: 22.0, pipe: 'VECTOR' },
              { file: `op_kernel/${snakeName}_kernel.cpp`, line: 96, cycles: round4(wall * 0.17), cycleSharePct: 17.0, pipe: 'MTE2' },
              { file: `op_kernel/${snakeName}_kernel.cpp`, line: 211, cycles: round4(wall * 0.1), cycleSharePct: 10.0, pipe: 'SCALAR' },
            ],
          }
        : {}),
      asciiTimeline,
      ...(req.collectOverhead === true
        ? {
            overheadSummary: {
              cacheTimeTotalUs: round4((wall * 0.18) / 1650),
              ccuTimeTotalUs: round4((wall * 0.04) / 1650),
              cacheTimeEvents: 24,
              ccuTimeEvents: 12,
              cacheTimeSharePct: 14.2,
              ccuTimeSharePct: 3.1,
            },
          }
        : {}),
    };
  }

  async runCleanBuildVerification(req: CleanBuildVerifyRequest): Promise<CleanBuildVerifyResult> {
    throwIfAborted(req.signal);
    const startedMs = this.now();
    const failedGates: CleanBuildGate[] = [];

    const manifestVerified = await this.verifyManifest(req);

    await copyWorkspaceCleanly(req.sourceDir, req.cleanDir);
    const build = await this.build({
      workDir: req.cleanDir,
      operatorName: req.contract.operatorName,
      contract: req.contract,
      clean: true,
      useCcache: false,
      timeoutMs: req.timeoutMs,
      signal: req.signal,
    });

    if (!build.ok) {
      failedGates.push('clean_build');
      return {
        passed: false,
        failedGates,
        cleanDir: req.cleanDir,
        manifestVerified,
        durationMs: Math.max(1, this.now() - startedMs),
        rawReport: `CleanBuildVerification failed at clean_build:\n${build.rawLog}`,
        build: { ...build, failureSource: 'candidate' },
        failureSource: 'candidate',
      };
    }

    const verify = await this.verifyAccuracyAndMemory({
      workDir: req.cleanDir,
      contract: req.contract,
      frozenDirPath: req.frozenDirPath,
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
        build: { ...build, failureSource: 'candidate' },
        verify,
        failureSource: 'candidate',
        durationMs: Math.max(1, this.now() - startedMs),
        rawReport: [
          `CleanBuildVerification failed at [${failedGates.join(',')}]; skipping benchmarkAndProfile`,
          build.rawLog,
          verify.rawLog,
        ].join('\n'),
        verificationEvidence: verify.verificationEvidence,
        ...(verify.toolFailure !== undefined ? { toolFailure: verify.toolFailure } : {}),
      };
    }

    const profile = await this.benchmarkAndProfile({
      workDir: req.cleanDir,
      contract: req.contract,
      ...(req.frozenDirPath !== undefined ? { frozenDirPath: req.frozenDirPath } : {}),
      baselineLatencyUs: req.baselineLatencyUs,
      firstCandidateLatencyUs: req.firstCandidateLatencyUs,
      pPeakOpsPerSec: req.pPeakOpsPerSec,
      bPeakBytesPerSec: req.bPeakBytesPerSec,
      warmupRuns: req.warmupRuns,
      repeatRuns: req.repeatRuns,
      timeoutMs: req.timeoutMs,
      deviceEnv: req.deviceEnv,
      ...(req.competitorBaselines !== undefined
        ? { competitorBaselines: req.competitorBaselines }
        : {}),
      ...(req.baselineAccuracyCache !== undefined
        ? { baselineAccuracyCache: req.baselineAccuracyCache }
        : {}),
      signal: req.signal,
    });

    let perfTargetMet = true;
    if (req.contract.deliveryMode.kind === 'explicit_target') {
      const { targetSpeedup, targetLatencyUs } = req.contract.deliveryMode;
      const speedupOk =
        targetSpeedup === undefined || profile.roofline.speedup >= targetSpeedup;
      const latencyOk =
        targetLatencyUs === undefined || profile.profiling.medianLatencyUs <= targetLatencyUs;
      perfTargetMet = speedupOk && latencyOk;
      if (!perfTargetMet) {
        failedGates.push('perf_target');
      }
    }
    if (!profile.ok) {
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
