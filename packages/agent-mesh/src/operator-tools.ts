import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  FrozenSpecContractSchema,
  MeshCandidateStatusTagSchema,
  MeshFidelityTierSchema,
  MeshIterationLayerSchema,
  PrimaryBottleneckSchema,
  computeRooflineMetrics,
  type BinaryInspectionResult,
  type FailureClass,
  type FinalAcceptanceTriadResult,
  type FrozenSpecContract,
  type HardwareMechanismDraft,
  type MeshCandidateRecord,
  type MeshSpecVersionSummary,
  type PairedBenchmarkResult,
  type PrimaryBottleneck,
  type ProjectMember,
  type SealedRef,
  type SimulatorProfileResult,
  type TaskLifecycleState,
  type TaskMeta,
  type VerificationEvidence,
} from '@multiops/contracts';
import {
  MeshNotFoundError,
  MeshStoreError,
  MeshUnavailableError,
  MeshValidationError,
  SealedArtifactStore,
  effectiveCandidateLatencyUs,
  SPEC_CONTRACT_FILENAME,
  MANIFEST_FILENAME,
  freezeSpecDirectory,
  loadFrozenSpec,
  makeWritableRecursive,
  type MeshCandidatePatch,
  type MeshStore,
  type TaskWorkspaceLayout,
} from '@multiops/workspace-manager';
import {
  buildCaseManifest,
  computePythonSourceSha256,
  computeSourceSetSha256,
  CorrectnessMonitor,
  detectSourceForwardingAntiCheat,
  evaluateVerificationEvidence,
  isPythonCallableContract,
  VERIFICATION_REPORT_FILENAME,
  type AscendToolchainPort,
  type CorrectnessMonitorStatus,
  type CorrectnessObserver,
  type CorrectnessProfile,
  type NpuDeviceLeaseManager,
  type ProfileRequest,
  type ProfileResult,
  type SimulateProfileRequest,
  type VerifyResult,
} from '@multiops/ascend-toolchain';
import {
  buildExecutionPlanFromDescriptor,
  getKernelLanguage,
  hasKernelLanguage,
  validateKernelLanguageOptions,
} from '@multiops/kernel-language';
import {
  evaluateAntiPatternQuality,
  evaluateRefactorExperienceQuality,
  type LocalHybridRagEngine,
  type LlmMechanismReviewer,
  type MechanismProbeRunner,
  type RagRefactorCaseHit,
  type RagSnippetHit,
} from '@multiops/rag-engine';
import { ZodError } from 'zod';
import type { MeshToolDescriptor } from './types.js';
import {
  isIsolatedWorkerAgent,
  templateSkeletonOnlyForAgent,
  type ResolvedMeshTemplate,
} from './templates.js';
import { resolveMemberCapabilities } from './defaults.js';

const PLACEHOLDER_SHA256 = '0'.repeat(64);

export interface OperatorRagEngine {
  readonly enabled?: boolean;
  queryStaticSpecs?: LocalHybridRagEngine['queryStaticSpecs'];
  queryRefactorCases?: LocalHybridRagEngine['queryRefactorCases'];
  queryAntiPatterns?: LocalHybridRagEngine['queryAntiPatterns'];
  queryMechanisms?: LocalHybridRagEngine['queryMechanisms'];
  submitHardwareMechanism?: LocalHybridRagEngine['submitHardwareMechanism'];
  recordRefactorExperience?: LocalHybridRagEngine['recordRefactorExperience'];
  recordAntiPattern?: LocalHybridRagEngine['recordAntiPattern'];
}

export interface OperatorLifecycleUpdate {
  state: TaskLifecycleState;
  frozenManifestSha256?: string;
  bestCandidate?: MeshCandidateRecord;
  updatedAt?: string;
}

export interface OperatorRuntimeOptions {
  taskMeta: TaskMeta;
  layout: TaskWorkspaceLayout;
  toolchain: AscendToolchainPort;
  template?: ResolvedMeshTemplate;
  ragEngine?: OperatorRagEngine;
  leaseManager?: Pick<NpuDeviceLeaseManager, 'withLease'>;
  correctnessObserver?: CorrectnessObserver;
  /** Candidate-aware observer factory; preferred over correctnessObserver during op_deliver. */
  correctnessObserverForCandidate?: (candidate: MeshCandidateRecord) => CorrectnessObserver;
  correctnessProfiles?: readonly CorrectnessProfile[];
  hwProbeRunner?: MechanismProbeRunner;
  hwLlmReviewer?: LlmMechanismReviewer;
  /** Called when a gate observes substantive progress; routers use it to reset auto-hop budgets. */
  onProgress?: (reason: string, agentId?: string) => void;
  /** Called when a gate advances the task lifecycle state (checkpoint sync). */
  onLifecycleChange?: (update: OperatorLifecycleUpdate) => void | Promise<void>;
  /** Called after a spec version is frozen; clears the post-delivery quiet guard. */
  onSpecFrozen?: (specVersion: number) => void;
  /** Called after op_deliver succeeds; enables the post-delivery quiet guard. */
  onDelivered?: (specVersion: number) => void;
  now?: () => string;
}

export interface OperatorToolProvider {
  listDescriptors(agentId: string): readonly MeshToolDescriptor[];
  hasTool(toolName: string): boolean;
  invoke(
    agentId: string,
    member: ProjectMember,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<unknown>;
}

export interface VerifyRagHints {
  querySummary: string;
  failureClass: FailureClass;
  antiPatterns: RagSnippetHit[];
  staticSpecs: RagSnippetHit[];
}

export interface ProfileRagHint {
  id: string;
  title: string;
  summary?: string;
  remediation?: string;
}

export interface ProfileRagHints {
  querySummary: string;
  bottleneck: PrimaryBottleneck;
  refactorCases: ProfileRagHint[];
  hwMechanisms: ProfileRagHint[];
}

export interface DeduplicatedProfileRagHints {
  deduplicated: true;
  bottleneck: PrimaryBottleneck;
  hintIds: string[];
}

export interface RecordedRagInfo {
  collection: 'refactor_experiences' | 'anti_patterns';
  docId: string;
  title: string;
  operationId: string;
  eventEmitted: boolean;
}

type CandidateLineage = Pick<
  MeshCandidateRecord,
  'parentCandidateId' | 'hypothesis' | 'iterationLayer'
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isFreezeAttributeScalar(value: unknown): boolean {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    isFiniteNumber(value)
  );
}

function freezeAttributeError(scopeLabel: string, key: string): MeshValidationError {
  return new MeshValidationError(
    `Invalid arguments for op_spec_freeze: ${scopeLabel}.${key} must be a scalar (finite number/string/boolean/null) or flat primitive array, not an object descriptor; pass the concrete value directly (e.g. {"eps": 1e-6} instead of {"eps": {"type": "float32", "default": 1e-6}}).`,
  );
}

export function validateFreezeAttributes(
  attributes: Record<string, unknown>,
  scopeLabel: string,
): void {
  for (const [key, value] of Object.entries(attributes)) {
    if (isFreezeAttributeScalar(value)) continue;
    if (Array.isArray(value)) {
      const flatPrimitive = value.every(
        (item) =>
          item !== null &&
          (isFiniteNumber(item) || typeof item === 'string' || typeof item === 'boolean'),
      );
      if (flatPrimitive) continue;
      throw freezeAttributeError(scopeLabel, key);
    }
    throw freezeAttributeError(scopeLabel, key);
  }
}

function validateTestCaseFreezeAttributes(testCases: unknown): void {
  let cases: unknown[] | undefined;
  if (Array.isArray(testCases)) {
    cases = testCases;
  } else if (isRecord(testCases) && Array.isArray(testCases.cases)) {
    cases = testCases.cases;
  }
  if (!cases) return;
  cases.forEach((testCase, index) => {
    if (!isRecord(testCase)) return;
    const rawAttributes = testCase.attributes;
    if (rawAttributes === undefined) return;
    const scopeLabel = `testCases[${index}].attributes`;
    if (!isRecord(rawAttributes)) {
      throw new MeshValidationError(
        `Invalid arguments for op_spec_freeze: ${scopeLabel} must be an object of scalar attributes; pass the concrete value directly (e.g. {"eps": 1e-6} instead of {"eps": {"type": "float32", "default": 1e-6}}).`,
      );
    }
    validateFreezeAttributes(rawAttributes, scopeLabel);
  });
}

function positiveInt(value: unknown): number | undefined {
  const num = positiveNumber(value);
  return num === undefined ? undefined : Math.max(1, Math.trunc(num));
}

function truncateText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n...[truncated]`;
}

function truncateHintField(text: string): string {
  const max = 220;
  return text.length <= max ? text : `${text.slice(0, max - 3)}...`;
}

function sha256Hex(data: Uint8Array | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function formatZodError(err: unknown): string {
  if (err instanceof ZodError) {
    return err.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
  }
  return err instanceof Error ? err.message : String(err);
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

function sanitizeTaskSlug(name: string): string {
  const cleaned = name
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return cleaned.length > 0 ? cleaned.slice(0, 24) : 'op';
}

function globPatternToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, '/');
  let out = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
          continue;
        }
        out += '.*';
        i += 2;
        continue;
      }
      out += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }
    out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    i += 1;
  }
  out += '$';
  return new RegExp(out);
}

function normalizeRelativeSourcePath(raw: string): string | undefined {
  const slashNormalized = raw.replace(/\\/g, '/').trim();
  if (slashNormalized.length === 0) return undefined;
  if (slashNormalized.startsWith('/') || /^[A-Za-z]:\//.test(slashNormalized)) {
    return undefined;
  }
  const segments: string[] = [];
  for (const segment of slashNormalized.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') return undefined;
    segments.push(segment);
  }
  return segments.length > 0 ? segments.join('/') : undefined;
}

const MANAGED_HARNESS_FILES = new Set(['claude.md', 'agents.md', 'gemini.md']);
const MANAGED_HARNESS_DIRS = new Set(['.claude', '.agents', '.qoder', '.codex']);

function isManagedHarnessName(name: string): boolean {
  const lower = name.toLowerCase();
  return MANAGED_HARNESS_DIRS.has(lower) || MANAGED_HARNESS_FILES.has(lower);
}

function isPromoteExcludedName(name: string): boolean {
  return (
    isManagedHarnessName(name) ||
    name === '.git' ||
    name === 'node_modules' ||
    name === 'build' ||
    name === 'dist' ||
    name === 'frozen' ||
    name === 'sealed' ||
    name === 'ref_bin' ||
    name === 'delivery' ||
    name === 'mesh' ||
    name.startsWith('stage') ||
    name.startsWith('.multiops-')
  );
}

function isPromoteExcludedRelPath(relPath: string): boolean {
  return relPath.split('/').some((segment) => isPromoteExcludedName(segment));
}

const SCAN_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'build',
  'dist',
  '.multiops-runner',
  '.multiops-mesh',
  '.venv',
  '.claude',
  '.agents',
  '__pycache__',
  'frozen',
  'sealed',
  'ref_bin',
  'stage1',
  'stage2',
  'stage3',
  'delivery',
  'mesh',
]);

/**
 * Files generated or managed by the host/agent harness rather than authored as candidate
 * kernel source. The managed brief legitimately mentions isolation paths, and the
 * toolchain-owned verifier/benchmark scripts legitimately reference the frozen golden file;
 * none of them are compiled into the authoritative candidate artifact (the runner driver
 * rewrites its own bench_main.cpp and verify_double_golden.py).
 */
const SCAN_SKIP_REL_PATHS = new Set([
  'CLAUDE.md',
  'AGENTS.md',
  'python/verify_double_golden.py',
  'op_host/bench_main.cpp',
]);

const SCAN_BINARY_EXTENSIONS = new Set([
  '.so',
  '.o',
  '.a',
  '.bin',
  '.elf',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.ico',
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
  '.pyc',
  '.whl',
  '.onnx',
  '.npy',
  '.npz',
  '.pt',
  '.pth',
  '.ttf',
  '.woff',
  '.woff2',
]);

const SCAN_MAX_FILE_BYTES = 512 * 1024;

async function collectWorktreeTextFiles(
  rootDir: string,
  relativePrefix = '',
  acc: Record<string, string> = {},
): Promise<Record<string, string>> {
  let entries;
  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    const relPath = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
    if (SCAN_SKIP_REL_PATHS.has(relPath)) continue;
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (SCAN_SKIP_DIRS.has(entry.name)) continue;
      await collectWorktreeTextFiles(fullPath, relPath, acc);
      continue;
    }
    if (!entry.isFile()) continue;
    if (SCAN_BINARY_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
    try {
      const stat = await fs.stat(fullPath);
      if (stat.size > SCAN_MAX_FILE_BYTES) continue;
      const content = await fs.readFile(fullPath, 'utf8');
      acc[relPath] = content;
    } catch {
      // Skip unreadable files; they cannot be scanned as source forwarding markers.
    }
  }
  return acc;
}

async function scanWorktreeAntiCheat(
  worktreePath: string,
): Promise<{ clean: boolean; violations: string[] }> {
  const files = await collectWorktreeTextFiles(worktreePath);
  return detectSourceForwardingAntiCheat(files);
}

async function readFrozenRelFile(
  frozenDir: string,
  relPath: string,
): Promise<string | undefined> {
  try {
    return await fs.readFile(path.join(frozenDir, ...relPath.split('/')), 'utf8');
  } catch {
    return undefined;
  }
}

async function loadCaseIdsFromFrozen(
  frozenDir: string,
  contract: FrozenSpecContract,
): Promise<string[]> {
  const raw = await readFrozenRelFile(frozenDir, contract.frozenFiles.testCasesRelPath);
  if (raw === undefined) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return buildCaseManifest(parsed, contract).cases.map((entry) => entry.caseId);
  } catch {
    return [];
  }
}

async function copyTreeFiltered(
  sourceDir: string,
  destDir: string,
  options: { excludeRel?: (relPath: string, isDirectory: boolean) => boolean } = {},
): Promise<string[]> {
  const written: string[] = [];
  const excludeRel = options.excludeRel;
  const walk = async (currentSrc: string, currentDest: string, relPrefix: string): Promise<void> => {
    await fs.mkdir(currentDest, { recursive: true });
    let entries;
    try {
      entries = await fs.readdir(currentSrc, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const srcPath = path.join(currentSrc, entry.name);
      const destPath = path.join(currentDest, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (excludeRel?.(rel, true)) continue;
        await walk(srcPath, destPath, rel);
      } else if (entry.isFile()) {
        if (excludeRel?.(rel, false)) continue;
        const content = await fs.readFile(srcPath);
        await fs.mkdir(path.dirname(destPath), { recursive: true });
        await fs.writeFile(destPath, content);
        written.push(destPath);
      }
    }
  };
  await walk(sourceDir, destDir, '');
  return written;
}

async function copyTopLevelFrozenToDelivery(frozenDir: string, destDir: string): Promise<string[]> {
  return copyTreeFiltered(frozenDir, destDir, {
    excludeRel: (rel, isDirectory) => {
      const top = rel.split('/')[0];
      return top === 'versions' && (isDirectory || rel === 'versions');
    },
  });
}

async function copyCandidateSourceToDelivery(
  candidateWorktree: string,
  destDir: string,
): Promise<string[]> {
  const skip = new Set([
    '.git',
    'node_modules',
    'build',
    'dist',
    '.multiops-runner',
    '.multiops-mesh',
    '.venv',
    '__pycache__',
    'frozen',
    'sealed',
    'ref_bin',
    'stage1',
    'stage2',
    'stage3',
    'delivery',
    'mesh',
  ]);
  return copyTreeFiltered(candidateWorktree, destDir, {
    excludeRel: (rel, isDirectory) => {
      const segments = rel.split('/');
      if (segments.some((segment) => MANAGED_HARNESS_DIRS.has(segment.toLowerCase()))) {
        return true;
      }
      const baseName = (segments[segments.length - 1] ?? '').toLowerCase();
      if (!isDirectory && MANAGED_HARNESS_FILES.has(baseName)) return true;
      return skip.has(segments[0] ?? rel);
    },
  });
}

const SOURCE_DIFF_EXTENSIONS = new Set([
  '.cpp',
  '.cc',
  '.cxx',
  '.c',
  '.h',
  '.hpp',
  '.hxx',
  '.py',
  '.cce',
  '.cl',
  '.tile',
  '.tl',
]);

function mergeTagList(raw: unknown, additions: readonly string[]): string[] {
  const base = Array.isArray(raw)
    ? raw.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    : [];
  return Array.from(new Set([...base.map((entry) => entry.trim()), ...additions.filter(Boolean)]));
}

function summarizeSourceDiff(
  pathLabel: string,
  oldText: string | undefined,
  newText: string | undefined,
): {
  path: string;
  change: 'added' | 'removed' | 'modified';
  linesAdded: number;
  linesRemoved: number;
  excerpt: string;
} {
  const oldLines = oldText !== undefined ? oldText.split(/\r?\n/) : [];
  const newLines = newText !== undefined ? newText.split(/\r?\n/) : [];
  const remainingOld = new Map<string, number>();
  for (const line of oldLines) {
    remainingOld.set(line, (remainingOld.get(line) ?? 0) + 1);
  }
  const addedLines: string[] = [];
  for (const line of newLines) {
    const count = remainingOld.get(line) ?? 0;
    if (count > 0) {
      remainingOld.set(line, count - 1);
    } else {
      addedLines.push(line);
    }
  }
  const removedLines: string[] = [];
  for (const [line, count] of remainingOld) {
    for (let i = 0; i < count; i += 1) removedLines.push(line);
  }
  const change =
    oldText === undefined ? 'added' : newText === undefined ? 'removed' : 'modified';
  const excerptLines = [
    ...removedLines.slice(0, 24).map((line) => `- ${line}`),
    ...addedLines.slice(0, 24).map((line) => `+ ${line}`),
  ];
  const excerpt = truncateText(
    excerptLines.length > 0 ? excerptLines.join('\n') : '(仅空白/换行差异)',
    1600,
  );
  return {
    path: pathLabel,
    change,
    linesAdded: addedLines.length,
    linesRemoved: removedLines.length,
    excerpt,
  };
}

const ITERATION_LAYER_ENUM = ['m0_arch', 'm1_tune', 'debug_fix'] as const;
const FIDELITY_TIER_ENUM = ['r0_smoke', 'r1_fast', 'r2_full'] as const;
const STATUS_TAG_ENUM = ['active', 'promising', 'dead_end', 'delivered'] as const;

const ALL_ASCEND_RUN_ACTIONS = [
  'init',
  'build',
  'verify',
  'profile',
  'sim_profile',
  'dual_profile',
  'seal_baseline',
  'promote',
] as const;

const ALL_OP_CONTEXT_ACTIONS = [
  'spec',
  'leaderboard',
  'diff',
  'rag_query',
  'sealed_source',
  'annotate',
  'rag_record',
  'hw_kb_submit',
] as const;

const OP_SPEC_FREEZE_DESCRIPTOR: MeshToolDescriptor = {
  name: 'op_spec_freeze',
  description:
    '校验并冻结/升级算子规格契约（写入 schemaVersion 1.1 与 executionPlan，归档旧版到 versions/vN，递增版本并播报）。需要 canFreezeSpec。contract.attributes（及用例 attributes）必须传具体标量或一维基本类型数组（如 {"eps": 1e-6}），禁止传 {type, default, description} 描述对象。',
  inputSchema: {
    type: 'object',
    additionalProperties: true,
    properties: {
      contract: {
        type: 'object',
        description: 'FrozenSpecContract 载荷（可省略 schemaVersion/taskId/executionPlan）',
      },
      goldenReference: { type: 'string', description: '黄金参考脚本内容' },
      testCases: { description: '测试用例 JSON（对象或字符串）' },
    },
  },
};

const OP_DELIVER_DESCRIPTOR: MeshToolDescriptor = {
  name: 'op_deliver',
  description:
    '最终权威交付门禁：校验候选属于最新冻结 Spec 版本、verifyOk/antiCheatClean 为真、证据链与可选 CorrectnessMonitor 通过，自动执行最终验收三板斧（GM 脏内存预填充 + mssanitizer 四件套 memcheck/initcheck/racecheck/synccheck + 5 次轮换脏 GM 逐字节确定性检测）后写出 delivery/ 并可同步导出 workspaceDir。需要 canDeliver。',
  inputSchema: {
    type: 'object',
    additionalProperties: true,
    properties: {
      candidateId: { type: 'string' },
      refactorSummary: {
        type: 'string',
        description:
          '可选：本次交付候选的核心优化技术结构化摘要（由 leader/executor 总结），优先写入 RAG refactor_experiences 的 refactorAction。',
      },
    },
  },
};

function buildAscendRunDescriptor(allowedActions: readonly string[]): MeshToolDescriptor {
  return {
    name: 'ascend_run',
    description:
      '算子工程与性能门禁（按成员权限裁剪 action）：action=init（在自己的 worktree 初始化内核脚手架）| build（权威构建）| verify（反作弊扫描 + 双精度黄金验证 + msSanitizer + 证据门禁，写入权威候选并播报）| profile（借用 NPU 租约运行流同步计时 + msprof + Roofline，可选封存基线对比）| sim_profile（纯 CPU 周期精确仿真，不占 NPU 租约）| dual_profile（并行执行真机 profile 与 CPU sim_profile 双轨采集）| seal_baseline（封存不可变基线与去源码指令画像）| promote（将封存代际或源候选的受控源码迁移到自己的 worktree）。',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [...allowedActions],
          description: '要执行的算子工程/性能动作。',
        },
        clean: { type: 'boolean' },
        overwrite: { type: 'boolean' },
        candidateId: { type: 'string' },
        fidelityTier: {
          type: 'string',
          enum: [...FIDELITY_TIER_ENUM],
          description: '多保真层级，默认 r2_full；r0_smoke/r1_fast 不能直接交付。',
        },
        compareVendorBaseline: {
          type: 'boolean',
          description: '可选：r2_full profile 时是否尝试官方标杆对拍（默认 true，无官方实现时自动省略）。',
        },
        hypothesis: { type: 'string' },
        parentCandidateId: { type: 'string' },
        iterationLayer: { type: 'string', enum: [...ITERATION_LAYER_ENUM] },
        compareSealed: { type: 'boolean' },
        baselineLatencyUs: {
          type: 'number',
          description:
            '可选：参考基线延迟（us），用于计算 speedupVsBase；省略时自动沿用同 Spec 首个已测基线候选或封存基线延迟。',
        },
        warmupRuns: { type: 'number' },
        repeatRuns: { type: 'number' },
        caseId: { type: 'string' },
        maxOuterRows: { type: 'number' },
        reduceOuterDim: { type: 'boolean' },
        coreId: { type: 'number' },
        socVersion: {
          type: 'string',
          description:
            '可选：仿真目标芯片型号；跨芯片评估（如在 A2/A3 宿主机评估 Ascend910B4）时显式传入，缺省沿用运行器默认芯片。',
        },
        withDebugSymbols: { type: 'boolean' },
        coldCache: {
          type: 'boolean',
          description:
            '可选重型开关（默认 false）：r2_full 真机 profile 使用冷缓存口径（msprof op --warm-up=0 --replay-mode=application），适用于大张量超过 L2 的冷启动命中评估。',
        },
        collectSource: {
          type: 'boolean',
          description:
            '可选重型开关（默认 false）：真机 profile 追加 Source PC 采样（隔离 -g 构建，仅返回 Top 8 脱敏源码行热点）。',
        },
        collectOverhead: {
          type: 'boolean',
          description:
            '可选重型开关（默认 false）：sim_profile 追加 PMSampling,Overhead 指标并汇总 cache/ccu 时间开销。',
        },
        genId: { type: 'string' },
        referenceLatencyUs: { type: 'number' },
        sourceGenId: { type: 'string', description: '封存代际 ID（从 sealed/<genId>/src/ 拉取上一代源码热启动；forgekernel-blackbox 隔离成员禁用）。' },
        sourceCandidateId: { type: 'string', description: '源候选 ID（优先按其归属成员定位源工作区）。' },
        sourceAgentId: { type: 'string', description: '源成员 agentId（未提供 sourceCandidateId 时使用）。' },
        files: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: '可选：仅迁移这些相对路径（缺省迁移受控源码全集）。',
        },
        reason: { type: 'string' },
        timeoutMs: {
          type: 'number',
          description:
            '可选：动作整体超时（毫秒）；sim_profile 会据此推导仿真器 --timeout 分钟级上限（默认约 90s，约束在 15–300s）防挂死。',
        },
      },
    },
  };
}

function buildOpContextDescriptor(allowedActions: readonly string[]): MeshToolDescriptor {
  return {
    name: 'op_context',
    description:
      '上下文与经验门禁（按权限裁剪 action）：action=spec（获取最新冻结规格契约摘要）| leaderboard（候选延迟排行/lineage/dead_end/停滞诊断）| diff（对比两候选延迟/加速比/瓶颈/反汇编画像/受控源码 diff）| rag_query（查询本地混合 RAG）| sealed_source（列出/读取封存基线源码，黑盒隔离成员禁止）| annotate（标注候选谱系与 dead_end）| rag_record（显式沉淀 RAG 经验）| hw_kb_submit（提交硬件机理 draft）。',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [...allowedActions],
          description: '要执行的上下文/经验动作。',
        },
        specVersion: { type: 'number' },
        stagnationWindowW: { type: 'number' },
        windowW: { type: 'number' },
        minGainThreshold: { type: 'number' },
        candidateA: { type: 'string' },
        candidateIdA: { type: 'string' },
        candidateB: { type: 'string' },
        candidateIdB: { type: 'string' },
        kind: { type: 'string' },
        query: { type: 'string' },
        topK: { type: 'number' },
        kernelLanguage: { type: 'string' },
        genId: { type: 'string', description: '封存代际 ID；省略时读取最新封存代际。' },
        filePath: { type: 'string', description: '可选：仅读取指定相对路径源码文件。' },
        listOnly: { type: 'boolean', description: '为 true 时仅返回源码文件列表。' },
        candidateId: { type: 'string' },
        parentCandidateId: { type: 'string' },
        hypothesis: { type: 'string' },
        iterationLayer: { type: 'string', enum: [...ITERATION_LAYER_ENUM] },
        statusTag: { type: 'string', enum: [...STATUS_TAG_ENUM] },
        notes: { type: 'string' },
        draft: { type: 'object' },
        operationId: { type: 'string' },
        reason: { type: 'string' },
      },
    },
  };
}

const LEGACY_OPERATOR_TOOL_NAMES = new Set([
  'op_spec_get',
  'op_spec_freeze',
  'op_init_workspace',
  'ascend_build',
  'ascend_verify',
  'ascend_profile',
  'ascend_sim_profile',
  'op_seal_baseline',
  'op_sealed_source_read',
  'op_rag_query',
  'op_rag_record',
  'op_leaderboard',
  'op_experiment_annotate',
  'op_candidate_diff',
  'op_hw_kb_submit',
  'op_deliver',
  'op_branch_promote',
]);

export const CONSOLIDATED_OPERATOR_TOOL_NAMES = new Set([
  'op_spec_freeze',
  'op_deliver',
  'ascend_run',
  'op_context',
]);

const ALL_OPERATOR_TOOL_NAMES = new Set([
  ...CONSOLIDATED_OPERATOR_TOOL_NAMES,
  ...LEGACY_OPERATOR_TOOL_NAMES,
]);

export function isOperatorToolName(toolName: string): boolean {
  return ALL_OPERATOR_TOOL_NAMES.has(toolName);
}

export function listOperatorToolDescriptors(): readonly MeshToolDescriptor[] {
  return [
    OP_SPEC_FREEZE_DESCRIPTOR,
    OP_DELIVER_DESCRIPTOR,
    buildAscendRunDescriptor(ALL_ASCEND_RUN_ACTIONS),
    buildOpContextDescriptor(ALL_OP_CONTEXT_ACTIONS),
  ];
}

function allowedAscendRunActions(
  capabilities: ReturnType<typeof resolveMemberCapabilities>,
): string[] {
  const writable = capabilities.workspaceWrite !== false;
  const actions: string[] = [];
  if (capabilities.canInitWorkspace && writable) actions.push('init');
  if (capabilities.canBuildVerify && writable) actions.push('build');
  if (capabilities.canBuildVerify) actions.push('verify', 'profile', 'sim_profile', 'dual_profile');
  if (capabilities.canSealBaseline || capabilities.canDeliver) actions.push('seal_baseline');
  if ((capabilities.canInitWorkspace || capabilities.canBuildVerify) && writable) {
    actions.push('promote');
  }
  return actions;
}

/**
 * Authoritative operator engineering gates exposed as native per-role-tool-permissioned tools.
 * The gates never trust agent claims: they read the immutable frozen spec, run the real
 * toolchain under an NPU lease, re-check the evidence chain, and write delivery artifacts.
 */
export class OperatorToolService implements OperatorToolProvider {
  private readonly store: MeshStore;
  private readonly runtime: OperatorRuntimeOptions;
  private readonly template: ResolvedMeshTemplate;
  private readonly lastBuilds = new Map<string, { ok: boolean; artifactPath?: string }>();
  private readonly profileRagHintSignatures = new Map<string, string>();
  private readonly candidateDeviceMetrics = new Map<
    string,
    {
      deviceTaskDurationUs?: number;
      deviceEtaHw?: number;
      speedupVsVendor?: number;
      hardwareSummary?: string;
    }
  >();

  constructor(options: {
    store: MeshStore;
    runtime: OperatorRuntimeOptions;
    template: ResolvedMeshTemplate;
  }) {
    this.store = options.store;
    this.runtime = options.runtime;
    this.template = options.template;
  }

  hasTool(toolName: string): boolean {
    return ALL_OPERATOR_TOOL_NAMES.has(toolName);
  }

  listDescriptors(agentId: string): readonly MeshToolDescriptor[] {
    const member = this.store.getMember(agentId);
    if (!member) return [];
    const capabilities = resolveMemberCapabilities(member);
    const descriptors: MeshToolDescriptor[] = [];
    if (capabilities.canFreezeSpec) descriptors.push(OP_SPEC_FREEZE_DESCRIPTOR);
    if (capabilities.canDeliver) descriptors.push(OP_DELIVER_DESCRIPTOR);
    const ascendActions = allowedAscendRunActions(capabilities);
    if (ascendActions.length > 0) {
      descriptors.push(buildAscendRunDescriptor(ascendActions));
    }
    descriptors.push(
      buildOpContextDescriptor(this.allowedContextActions(member, capabilities)),
    );
    return descriptors;
  }

  private allowedContextActions(
    member: ProjectMember,
    capabilities: ReturnType<typeof resolveMemberCapabilities>,
  ): string[] {
    const actions: string[] = ['spec', 'leaderboard', 'diff', 'rag_query'];
    const blackboxIsolated =
      this.template.id === 'forgekernel-blackbox' && isIsolatedWorkerAgent(member);
    if (!blackboxIsolated) actions.push('sealed_source');
    if (capabilities.canRecordRag) actions.push('annotate', 'rag_record', 'hw_kb_submit');
    return actions;
  }

  async invoke(
    agentId: string,
    member: ProjectMember,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    if (!ALL_OPERATOR_TOOL_NAMES.has(toolName)) {
      throw new MeshValidationError(`Unknown operator tool "${toolName}"`);
    }
    const input = isRecord(args) ? args : {};
    switch (toolName) {
      case 'ascend_run':
        return this.invokeAscendRun(member, input);
      case 'op_context':
        return this.invokeOpContext(member, input);
      case 'op_spec_get':
        this.assertPermission(member, toolName);
        return this.specGet(member);
      case 'op_spec_freeze':
        this.assertPermission(member, toolName);
        return this.specFreeze(member, input);
      case 'op_init_workspace':
        this.assertPermission(member, toolName);
        return this.initWorkspace(member, input);
      case 'ascend_build':
        this.assertPermission(member, toolName);
        return this.build(member, input);
      case 'ascend_verify':
        this.assertPermission(member, toolName);
        return this.verify(member, input);
      case 'ascend_profile':
        this.assertPermission(member, toolName);
        return this.profile(member, input);
      case 'ascend_sim_profile':
        this.assertPermission(member, toolName);
        return this.simulateProfile(member, input);
      case 'op_seal_baseline':
        this.assertPermission(member, toolName);
        return this.sealBaseline(member, input);
      case 'op_sealed_source_read':
        this.assertPermission(member, toolName);
        return this.sealedSourceRead(member, input);
      case 'op_rag_query':
        this.assertPermission(member, toolName);
        return this.ragQuery(member, input);
      case 'op_rag_record':
        this.assertPermission(member, toolName);
        return this.ragRecord(member, input);
      case 'op_leaderboard':
        this.assertPermission(member, toolName);
        return this.leaderboard(member, input);
      case 'op_experiment_annotate':
        this.assertPermission(member, toolName);
        return this.experimentAnnotate(member, input);
      case 'op_candidate_diff':
        this.assertPermission(member, toolName);
        return this.candidateDiff(member, input);
      case 'op_hw_kb_submit':
        this.assertPermission(member, toolName);
        return this.hwKbSubmit(member, input);
      case 'op_deliver':
        this.assertPermission(member, toolName);
        return this.deliver(member, input);
      case 'op_branch_promote':
        this.assertPermission(member, toolName);
        return this.branchPromote(member, input);
      default:
        throw new MeshValidationError(`Unknown operator tool "${toolName}"`);
    }
  }

  private async invokeAscendRun(
    member: ProjectMember,
    input: Record<string, unknown>,
  ): Promise<unknown> {
    const action = nonEmptyString(input.action) ?? '';
    switch (action) {
      case 'init':
        this.assertPermission(member, 'op_init_workspace');
        return this.initWorkspace(member, input);
      case 'build':
        this.assertPermission(member, 'ascend_build');
        return this.build(member, input);
      case 'verify':
        this.assertPermission(member, 'ascend_verify');
        return this.verify(member, input);
      case 'profile':
        this.assertPermission(member, 'ascend_profile');
        return this.profile(member, input);
      case 'sim_profile':
        this.assertPermission(member, 'ascend_sim_profile');
        return this.simulateProfile(member, input);
      case 'dual_profile': {
        if (!resolveMemberCapabilities(member).canBuildVerify) {
          throw new MeshStoreError(
            'FORBIDDEN',
            `FORBIDDEN: member "@${member.agentId}" lacks canBuildVerify permission for ascend_run(action="dual_profile")`,
          );
        }
        return this.dualProfile(member, input);
      }
      case 'seal_baseline':
        this.assertPermission(member, 'op_seal_baseline');
        return this.sealBaseline(member, input);
      case 'promote':
        this.assertPermission(member, 'op_branch_promote');
        return this.branchPromote(member, input);
      default:
        throw new MeshValidationError(
          `Unknown ascend_run action "${action}". Expected ${ALL_ASCEND_RUN_ACTIONS.join('|')}.`,
        );
    }
  }

  private async invokeOpContext(
    member: ProjectMember,
    input: Record<string, unknown>,
  ): Promise<unknown> {
    const action = nonEmptyString(input.action) ?? '';
    switch (action) {
      case 'spec':
        this.assertPermission(member, 'op_spec_get');
        return this.specGet(member);
      case 'leaderboard':
        this.assertPermission(member, 'op_leaderboard');
        return this.leaderboard(member, input);
      case 'diff':
        this.assertPermission(member, 'op_candidate_diff');
        return this.candidateDiff(member, input);
      case 'rag_query':
        this.assertPermission(member, 'op_rag_query');
        return this.ragQuery(member, input);
      case 'sealed_source':
        this.assertPermission(member, 'op_sealed_source_read');
        return this.sealedSourceRead(member, input);
      case 'annotate':
        this.assertPermission(member, 'op_experiment_annotate');
        return this.experimentAnnotate(member, input);
      case 'rag_record':
        this.assertPermission(member, 'op_rag_record');
        return this.ragRecord(member, input);
      case 'hw_kb_submit':
        this.assertPermission(member, 'op_hw_kb_submit');
        return this.hwKbSubmit(member, input);
      default:
        throw new MeshValidationError(
          `Unknown op_context action "${action}". Expected ${ALL_OP_CONTEXT_ACTIONS.join('|')}.`,
        );
    }
  }

  private async dualProfile(
    member: ProjectMember,
    input: Record<string, unknown>,
  ): Promise<unknown> {
    const startedMs = Date.now();
    const dualInput = { ...input, fidelityTier: input.fidelityTier ?? 'r2_full' };
    const [deviceResult, simulatorResult] = await Promise.all([
      this.profile(member, dualInput),
      this.simulateProfile(member, dualInput),
    ]);
    const devObj = isRecord(deviceResult) ? deviceResult : {};
    const simObj = isRecord(simulatorResult) ? simulatorResult : {};
    return {
      ok: Boolean(devObj.ok),
      candidateId: devObj.candidateId ?? simObj.candidateId,
      device: deviceResult,
      simulator: simulatorResult,
      wallDurationMs: Date.now() - startedMs,
    };
  }

  // -------------------------------------------------------------------------
  // Permissions
  // -------------------------------------------------------------------------

  private allows(member: ProjectMember, toolName: string): boolean {
    const capabilities = resolveMemberCapabilities(member);
    switch (toolName) {
      case 'op_spec_get':
      case 'op_sealed_source_read':
      case 'op_rag_query':
      case 'op_leaderboard':
      case 'op_candidate_diff':
        return true;
      case 'op_spec_freeze':
        return capabilities.canFreezeSpec;
      case 'op_deliver':
        return capabilities.canDeliver;
      case 'op_init_workspace':
        return capabilities.canInitWorkspace;
      case 'ascend_build':
        return capabilities.canBuildVerify && capabilities.workspaceWrite !== false;
      case 'ascend_verify':
      case 'ascend_profile':
      case 'ascend_sim_profile':
        return capabilities.canBuildVerify;
      case 'op_seal_baseline':
        return capabilities.canSealBaseline || capabilities.canDeliver;
      case 'op_hw_kb_submit':
      case 'op_rag_record':
      case 'op_experiment_annotate':
        return capabilities.canRecordRag;
      case 'op_branch_promote':
        return (
          (capabilities.canInitWorkspace || capabilities.canBuildVerify) &&
          capabilities.workspaceWrite !== false
        );
      default:
        return false;
    }
  }

  private assertPermission(member: ProjectMember, toolName: string): void {
    const agentId = member.agentId;
    if (this.allows(member, toolName)) return;
    if (toolName === 'op_spec_freeze') {
      throw new MeshStoreError(
        'FORBIDDEN',
        `FORBIDDEN: member "@${agentId}" lacks canFreezeSpec permission for ${toolName}`,
      );
    }
    if (toolName === 'op_deliver') {
      throw new MeshStoreError(
        'FORBIDDEN',
        `FORBIDDEN: member "@${agentId}" lacks canDeliver permission for ${toolName}`,
      );
    }
    throw new MeshStoreError(
      'FORBIDDEN',
      `FORBIDDEN: member "@${agentId}" lacks permission for tool ${toolName}`,
    );
  }

  // -------------------------------------------------------------------------
  // Shared helpers
  // -------------------------------------------------------------------------

  private nowIso(): string {
    return this.runtime.now ? this.runtime.now() : new Date().toISOString();
  }

  private postSystemBoard(body: string, subject: string): void {
    this.store.postMessage({
      fromAgentId: 'system',
      channel: 'board',
      subject,
      body,
    });
  }

  private postBoardAs(agentId: string, body: string, subject?: string): void {
    this.store.postMessage({
      fromAgentId: agentId,
      channel: 'board',
      ...(subject ? { subject } : {}),
      body,
    });
  }

  private kernelLanguageOptions(): Record<string, unknown> | undefined {
    return this.runtime.taskMeta.config.kernelLanguageOptions;
  }

  private kernelLanguageOf(contract?: FrozenSpecContract): string {
    return (
      contract?.executionPlan?.language.id ??
      this.runtime.taskMeta.config.kernelLanguage ??
      'ascendc'
    );
  }

  private targetSoc(): string | undefined {
    return nonEmptyString(this.runtime.taskMeta.environment.npuDeviceName);
  }

  private cannVersion(): string | undefined {
    return nonEmptyString(this.runtime.taskMeta.environment.cannVersion);
  }

  private noteProgress(reason: string, agentId?: string): void {
    try {
      this.runtime.onProgress?.(reason, agentId);
    } catch {
      // Progress signaling is best-effort and never affects gate outcomes.
    }
  }

  private async notifyLifecycle(update: OperatorLifecycleUpdate): Promise<void> {
    try {
      await this.runtime.onLifecycleChange?.(update);
    } catch {
      // Lifecycle sync is best-effort and never affects gate outcomes.
    }
  }

  private parseFidelityTier(
    raw: unknown,
    toolName: string,
    fallback: MeshCandidateRecord['fidelityTier'],
  ): MeshCandidateRecord['fidelityTier'] {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const parsed = MeshFidelityTierSchema.safeParse(raw);
    if (!parsed.success) {
      throw new MeshValidationError(
        `Invalid arguments for ${toolName}: fidelityTier must be one of r0_smoke|r1_fast|r2_full`,
      );
    }
    return parsed.data;
  }

  private parseIterationLayerValue(
    raw: unknown,
    toolName: string,
  ): MeshCandidateRecord['iterationLayer'] {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const parsed = MeshIterationLayerSchema.safeParse(raw);
    if (!parsed.success) {
      throw new MeshValidationError(
        `Invalid arguments for ${toolName}: iterationLayer must be one of m0_arch|m1_tune|debug_fix`,
      );
    }
    return parsed.data;
  }

  private resolveCandidateLineage(
    args: Record<string, unknown>,
    existing: MeshCandidateRecord | undefined,
    toolName: string,
  ): CandidateLineage {
    const parentCandidateId =
      args.parentCandidateId === undefined
        ? existing?.parentCandidateId
        : nonEmptyString(args.parentCandidateId);
    const hypothesis =
      args.hypothesis === undefined ? existing?.hypothesis : nonEmptyString(args.hypothesis);
    const iterationLayer =
      args.iterationLayer === undefined
        ? existing?.iterationLayer
        : this.parseIterationLayerValue(args.iterationLayer, toolName);
    return {
      ...(parentCandidateId ? { parentCandidateId } : {}),
      ...(hypothesis ? { hypothesis } : {}),
      ...(iterationLayer ? { iterationLayer } : {}),
    };
  }

  private ragAvailable(): boolean {
    const engine = this.runtime.ragEngine;
    if (!engine) return false;
    if (engine.enabled === false) return false;
    if (this.runtime.taskMeta.config.enableRag === false) return false;
    return true;
  }

  private recordRagEvent(input: {
    collection: 'refactor_experiences' | 'anti_patterns';
    docId: string;
    title: string;
    reason: string;
    agentId: string;
    candidateId?: string;
  }): boolean {
    try {
      const recent = this.store.listRecentRagEvents({ limit: 100 });
      const duplicate = recent.some(
        (entry) =>
          entry.collection === input.collection &&
          entry.docId === input.docId &&
          (entry.candidateId ?? '') === (input.candidateId ?? ''),
      );
      if (duplicate) return false;
      this.store.appendEvent({
        kind: 'gate.rag_recorded',
        collection: input.collection,
        docId: input.docId,
        title: input.title,
        reason: input.reason,
        agentId: input.agentId,
        ...(input.candidateId ? { candidateId: input.candidateId } : {}),
      });
      return true;
    } catch {
      return false;
    }
  }

  private async buildVerifyRagHints(input: {
    failureClass: FailureClass;
    queryText: string;
    kernelLanguage: string;
    operatorCategory?: string;
  }): Promise<VerifyRagHints | undefined> {
    const engine = this.runtime.ragEngine;
    if (!engine || !this.ragAvailable()) return undefined;
    const targetSoc = this.targetSoc();
    const cannVersion = this.cannVersion();
    const querySummary =
      `failureClass=${input.failureClass}; kernelLanguage=${input.kernelLanguage}; ` +
      `targetSoc=${targetSoc ?? 'unknown'}; cannVersion=${cannVersion ?? 'unknown'}; topK=3`;
    const baseQuery = {
      queryText: input.queryText,
      operatorName: this.runtime.taskMeta.operatorName,
      ...(input.operatorCategory ? { operatorCategory: input.operatorCategory } : {}),
      ...(targetSoc ? { targetSoc } : {}),
      ...(cannVersion ? { cannVersion } : {}),
      kernelLanguage: input.kernelLanguage,
      topK: 3,
    };
    let antiPatterns: RagSnippetHit[] = [];
    let staticSpecs: RagSnippetHit[] = [];
    if (engine.enabled !== false && typeof engine.queryAntiPatterns === 'function') {
      try {
        antiPatterns = (
          await engine.queryAntiPatterns({
            ...baseQuery,
            failureClass: input.failureClass,
            includeAntiPatterns: true,
          })
        ).slice(0, 3);
      } catch {
        antiPatterns = [];
      }
    }
    if (engine.enabled !== false && typeof engine.queryStaticSpecs === 'function') {
      try {
        staticSpecs = (
          await engine.queryStaticSpecs({
            queryText: input.queryText,
            ...(input.operatorCategory ? { operatorCategory: input.operatorCategory } : {}),
            ...(targetSoc ? { targetSoc } : {}),
            ...(cannVersion ? { cannVersion } : {}),
            kernelLanguage: input.kernelLanguage,
            topK: 3,
          })
        ).slice(0, 3);
      } catch {
        staticSpecs = [];
      }
    }
    return {
      querySummary,
      failureClass: input.failureClass,
      antiPatterns,
      staticSpecs,
    };
  }

  private describeInputShapes(contract: FrozenSpecContract): string {
    const shapes = contract.inputs
      .map((input) => {
        const shape = input.targetShapes[0];
        return `${input.name}:${input.dtype}[${shape ? shape.join(',') : '?'}]`;
      })
      .join(' ');
    return truncateText(shapes.length > 0 ? shapes : this.runtime.taskMeta.operatorName, 240);
  }

  private async recordRefactorForCandidate(input: {
    candidate: MeshCandidateRecord;
    contract: FrozenSpecContract;
    kernelLanguage: string;
    trigger: string;
    reason: string;
    agentId: string;
    bottleneck: PrimaryBottleneck;
    speedupVsBase?: number;
    gainOpt?: number;
    etaHw?: number;
    summary?: string;
    refactorAction?: string;
    architectureSummary?: string;
  }): Promise<RecordedRagInfo | undefined> {
    const engine = this.runtime.ragEngine;
    if (!this.ragAvailable() || !engine?.recordRefactorExperience) return undefined;
    const operationId = `mesh|refactor|${this.store.projectId}|${input.candidate.candidateId}|${input.trigger}`;
    const targetSoc = this.targetSoc();
    const cannVersion = this.cannVersion();
    const candidate = input.candidate;
    const refactorAction =
      nonEmptyString(input.refactorAction) ??
      candidate.hypothesis ??
      `针对 ${input.bottleneck} 优化（${candidate.iterationLayer ?? 'm1_tune'}，候选 ${candidate.candidateId}）`;
    const architectureSummary =
      nonEmptyString(input.architectureSummary) ??
      input.summary ??
      [
        `Agent Mesh 自动沉淀候选 ${candidate.candidateId}（成员 ${candidate.agentId}，层 ${candidate.iterationLayer ?? 'm1_tune'}）`,
        candidate.medianLatencyUs !== undefined ? `medianLatencyUs=${candidate.medianLatencyUs}` : undefined,
        input.speedupVsBase !== undefined ? `speedupVsBase=${input.speedupVsBase}` : undefined,
        candidate.parentCandidateId ? `parent=${candidate.parentCandidateId}` : undefined,
      ]
        .filter((part): part is string => typeof part === 'string' && part.length > 0)
        .join('；');
    const speedupVsBase = positiveNumber(input.speedupVsBase);
    const gainOpt = positiveNumber(input.gainOpt);
    const etaHwAfter =
      input.etaHw !== undefined && Number.isFinite(input.etaHw) && input.etaHw >= 0
        ? input.etaHw
        : undefined;
    try {
      const doc = await engine.recordRefactorExperience({
        taskId: this.runtime.taskMeta.taskId,
        operatorName: input.contract.operatorName,
        operatorCategory: input.contract.operatorCategory ?? 'general',
        inputShapeSummary: this.describeInputShapes(input.contract),
        initialBottleneck: input.bottleneck,
        refactorAction: truncateText(refactorAction, 600),
        architectureSummary: truncateText(
          architectureSummary.length > 0 ? architectureSummary : 'Agent Mesh 权威验证候选经验',
          800,
        ),
        ...(speedupVsBase !== undefined ? { speedupVsBase } : {}),
        ...(gainOpt !== undefined ? { gainOpt } : {}),
        ...(etaHwAfter !== undefined ? { etaHwAfter } : {}),
        ...(targetSoc ? { targetSoc } : {}),
        ...(cannVersion ? { cannVersion } : {}),
        kernelLanguage: input.kernelLanguage,
        tags: [
          'mesh',
          'auto',
          input.kernelLanguage,
          input.bottleneck,
          input.trigger,
        ],
        operationId,
        originStage: 'stage2',
        candidateRef: candidate.candidateId,
      });
      const eventEmitted = this.recordRagEvent({
        collection: 'refactor_experiences',
        docId: doc.id,
        title: doc.title,
        reason: input.reason,
        agentId: input.agentId,
        candidateId: candidate.candidateId,
      });
      return {
        collection: 'refactor_experiences',
        docId: doc.id,
        title: doc.title,
        operationId,
        eventEmitted,
      };
    } catch {
      return undefined;
    }
  }

  private async buildProfileRagHints(input: {
    bottleneck: PrimaryBottleneck;
    kernelLanguage: string;
    contract: FrozenSpecContract;
  }): Promise<ProfileRagHints | undefined> {
    const engine = this.runtime.ragEngine;
    if (!engine || !this.ragAvailable()) return undefined;
    const targetSoc = this.targetSoc();
    const cannVersion = this.cannVersion();
    const operatorCategory = input.contract.operatorCategory;
    const querySummary =
      `bottleneck=${input.bottleneck}; kernelLanguage=${input.kernelLanguage}; ` +
      `operator=${input.contract.operatorName}; targetSoc=${targetSoc ?? 'unknown'}; topK=2`;
    let refactorHits: RagRefactorCaseHit[] = [];
    let hwMechanisms: ProfileRagHint[] = [];
    if (engine.enabled !== false && typeof engine.queryRefactorCases === 'function') {
      try {
        refactorHits = (
          await engine.queryRefactorCases({
            queryText: `${input.contract.operatorName} ${input.bottleneck}`,
            ...(operatorCategory ? { operatorCategory } : {}),
            dominantUnit: input.contract.theoreticalCost.dominantUnit,
            bottleneckType: input.bottleneck,
            includeAntiPatterns: false,
            ...(targetSoc ? { targetSoc } : {}),
            ...(cannVersion ? { cannVersion } : {}),
            kernelLanguage: input.kernelLanguage,
            topK: 2,
          })
        ).slice(0, 2);
      } catch {
        refactorHits = [];
      }
    }
    if (engine.enabled !== false && typeof engine.queryMechanisms === 'function') {
      const symptom = `${input.bottleneck} ${input.contract.operatorName}`;
      const mechanismQueries: Array<{
        soc?: string;
        cannVersion?: string;
        symptom?: string;
        topK: number;
      }> = [
        {
          ...(targetSoc ? { soc: targetSoc } : {}),
          ...(cannVersion ? { cannVersion } : {}),
          symptom,
          topK: 2,
        },
        { symptom, topK: 2 },
        { topK: 2 },
      ];
      for (const query of mechanismQueries) {
        try {
          const hits = await engine.queryMechanisms(query);
          if (hits.length > 0) {
            hwMechanisms = hits.slice(0, 2).map((hit) => ({
              id: hit.id,
              title: hit.title,
              summary: truncateHintField(hit.mechanism),
            }));
            break;
          }
        } catch {
          // Try the next, less restrictive hardware mechanism query.
        }
      }
    }
    const refactorCases: ProfileRagHint[] = refactorHits.slice(0, 2).map((hit) => ({
      id: hit.id,
      title: hit.title,
      summary: truncateHintField(hit.content),
      remediation: truncateHintField(hit.refactorAction),
    }));
    return {
      querySummary,
      bottleneck: input.bottleneck,
      refactorCases,
      hwMechanisms,
    };
  }

  private dedupeProfileRagHints(
    agentId: string,
    hints: ProfileRagHints,
  ): ProfileRagHints | DeduplicatedProfileRagHints {
    const hintIds = Array.from(
      new Set([
        ...hints.refactorCases.map((hint) => hint.id),
        ...hints.hwMechanisms.map((hint) => hint.id),
      ]),
    );
    if (hintIds.length === 0) {
      return hints;
    }
    const key = `${agentId}\u0000${hints.bottleneck}`;
    const signature = [...hintIds].sort().join('\u0000');
    if (this.profileRagHintSignatures.get(key) === signature) {
      return {
        deduplicated: true,
        bottleneck: hints.bottleneck,
        hintIds,
      };
    }
    this.profileRagHintSignatures.set(key, signature);
    return hints;
  }

  private async loadEffectiveContract(): Promise<{
    contract: FrozenSpecContract;
    manifestSha256: string;
    summary?: MeshSpecVersionSummary;
  }> {
    const frozenDir = this.runtime.layout.frozenDir;
    let loaded: FrozenSpecContract;
    try {
      loaded = await loadFrozenSpec(frozenDir);
    } catch (err) {
      throw new MeshValidationError(
        `No usable frozen spec available: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    let manifestSha256: string;
    try {
      const manifestRaw = await fs.readFile(path.join(frozenDir, MANIFEST_FILENAME));
      manifestSha256 = sha256Hex(manifestRaw);
    } catch (err) {
      throw new MeshValidationError(
        `Frozen manifest is unreadable: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const contract: FrozenSpecContract = {
      ...loaded,
      frozenFiles: { ...loaded.frozenFiles, manifestSha256 },
    };
    const summary = this.store.getLatestSpecVersion();
    return {
      contract,
      manifestSha256,
      ...(summary ? { summary } : {}),
    };
  }

  private specVersionOf(summary: MeshSpecVersionSummary | undefined): number {
    return summary?.version ?? 1;
  }

  private async resolveVerifyCandidateId(
    member: ProjectMember,
    specVersion: number,
    fidelityTier: NonNullable<MeshCandidateRecord['fidelityTier']>,
    contract: FrozenSpecContract,
    explicit?: unknown,
  ): Promise<{ candidateId: string; autoParentCandidateId?: string }> {
    const requested = nonEmptyString(explicit);
    if (requested) return { candidateId: requested };

    const baseId = `cand-${member.agentId}-v${specVersion}`;
    const familyPattern = new RegExp(
      `^${baseId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:-r\\d+)?$`,
    );
    const latest = this.store
      .listCandidates({ specVersion, agentId: member.agentId })
      .filter((entry) => familyPattern.test(entry.candidateId))
      .at(-1);
    if (latest === undefined) {
      return { candidateId: baseId };
    }

    let currentSourceSha: string | undefined;
    try {
      currentSourceSha = isPythonCallableContract(contract)
        ? await computePythonSourceSha256(member.worktreePath)
        : await computeSourceSetSha256(member.worktreePath);
    } catch {
      currentSourceSha = undefined;
    }
    const latestSourceSha = (
      latest.verificationEvidence as unknown as VerificationEvidence | undefined
    )?.accuracy?.sourceSha256;
    const tierRank = (tier: MeshCandidateRecord['fidelityTier']): number =>
      tier === 'r0_smoke' ? 0 : tier === 'r1_fast' ? 1 : 2;
    const sourceUnchanged =
      currentSourceSha === undefined ||
      latestSourceSha === undefined ||
      currentSourceSha === latestSourceSha;
    if (
      tierRank(fidelityTier) > tierRank(latest.fidelityTier ?? 'r2_full') &&
      latest.verifyOk === true &&
      latest.medianLatencyUs === undefined &&
      sourceUnchanged
    ) {
      return { candidateId: latest.candidateId };
    }

    let nextNum = 2;
    while (this.store.getCandidate(`${baseId}-r${nextNum}`) !== undefined) {
      nextNum += 1;
    }
    return {
      candidateId: `${baseId}-r${nextNum}`,
      autoParentCandidateId: latest.candidateId,
    };
  }

  private async runWithLease<T>(
    ownerTag: string,
    fn: (deviceEnv?: Readonly<Record<string, string>>) => Promise<T>,
  ): Promise<T> {
    const leaseManager = this.runtime.leaseManager;
    if (!leaseManager) return fn();
    return leaseManager.withLease(ownerTag, (lease) => fn(lease.env));
  }

  private classifyVerifyFailure(input: {
    buildOk: boolean;
    result: VerifyResult;
    gateFailureReason?: string;
  }): FailureClass {
    const { buildOk, result } = input;
    const evidenceText = [
      result.toolFailure?.reason ?? '',
      input.gateFailureReason ?? '',
      result.rawLog.slice(0, 4000),
    ].join(' ');
    if (/timeout|timed out|超时/i.test(evidenceText)) return 'timeout';
    if (
      !buildOk ||
      result.failurePhase === 'compile' ||
      result.failurePhase === 'build' ||
      (result.compileDiagnostics?.length ?? 0) > 0
    ) {
      return 'compile_error';
    }
    if (!result.sanitizer.passed) return 'memory_violation';
    if (!result.accuracy.passed) {
      const passedCases = result.accuracy.cases.filter((entry) => entry.passed).length;
      return passedCases === 0 ? 'systematic_accuracy' : 'near_miss_accuracy';
    }
    return 'near_miss_accuracy';
  }

  // -------------------------------------------------------------------------
  // op_spec_get
  // -------------------------------------------------------------------------

  private async specGet(member: ProjectMember): Promise<unknown> {
    const layout = this.runtime.layout;
    const latest = this.store.getLatestSpecVersion();
    const specPath = path.join(layout.frozenDir, SPEC_CONTRACT_FILENAME);
    if (!(await pathExists(specPath))) {
      return {
        available: false,
        version: latest?.version ?? 0,
        operatorName: this.runtime.taskMeta.operatorName,
        kernelLanguage: this.runtime.taskMeta.config.kernelLanguage ?? 'ascendc',
        caseCount: latest?.caseCount ?? 0,
        message: '尚未冻结规格，请由具备 canFreezeSpec 的成员调用 op_spec_freeze。',
      };
    }
    const { contract, manifestSha256 } = await this.loadEffectiveContract();
    let caseCount = latest?.caseCount ?? 0;
    let caseIds: string[] | undefined;
    try {
      const raw = await readFrozenRelFile(layout.frozenDir, contract.frozenFiles.testCasesRelPath);
      if (raw !== undefined) {
        const manifest = buildCaseManifest(JSON.parse(raw) as unknown, contract);
        caseCount = manifest.cases.length;
        caseIds = manifest.cases.map((entry) => entry.caseId);
      }
    } catch {
      // Keep recorded case count if test case payload is not parseable.
    }
    const isolated =
      (member.permissions.deniedReadPaths?.length ?? 0) > 0 ||
      (member.permissions.deniedGlobs?.length ?? 0) > 0;
    return {
      available: true,
      version: latest?.version ?? 1,
      operatorName: contract.operatorName,
      ...(contract.operatorCategory ? { operatorCategory: contract.operatorCategory } : {}),
      kernelLanguage:
        contract.executionPlan?.language.id ?? this.runtime.taskMeta.config.kernelLanguage ?? 'ascendc',
      mathSpec: contract.mathSpec,
      inputs: contract.inputs,
      outputs: contract.outputs,
      attributes: contract.attributes,
      theoreticalCost: contract.theoreticalCost,
      accuracyPolicy: contract.accuracyPolicy,
      deliveryMode: contract.deliveryMode,
      ...(contract.executionPlan ? { executionPlan: contract.executionPlan } : {}),
      caseCount,
      ...(latest ? { specVersion: latest } : {}),
      manifestSha256,
      ...(isolated
        ? { hiddenFiles: true, note: '隔离成员不可见 frozen/sealed 路径；请仅依赖本规格摘要实现算子。' }
        : {
            frozenFiles: contract.frozenFiles,
            ...(caseIds ? { caseIds } : {}),
          }),
    };
  }

  // -------------------------------------------------------------------------
  // op_spec_freeze
  // -------------------------------------------------------------------------

  private async specFreeze(
    member: ProjectMember,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const layout = this.runtime.layout;
    const meta = this.runtime.taskMeta;
    const nestedContract = isRecord(args.contract)
      ? args.contract
      : isRecord(args.specContract)
        ? args.specContract
        : isRecord(args.spec)
          ? args.spec
          : undefined;
    const rawContract: Record<string, unknown> = nestedContract ?? args;
    const frozenFilesIn = isRecord(rawContract.frozenFiles) ? rawContract.frozenFiles : {};
    const goldenScriptRelPath =
      nonEmptyString(frozenFilesIn.goldenScriptRelPath) ??
      nonEmptyString(args.goldenScriptRelPath) ??
      'golden_reference.py';
    const testCasesRelPath =
      nonEmptyString(frozenFilesIn.testCasesRelPath) ??
      nonEmptyString(args.testCasesRelPath) ??
      'test_cases.json';

    let goldenScriptContent: string | undefined;
    for (const candidate of [
      args.goldenScriptContent,
      args.goldenReferenceContent,
      args.goldenReference,
      args.goldenScript,
      args.goldenSource,
      args.golden_reference,
      args.golden,
    ]) {
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        goldenScriptContent = candidate;
        break;
      }
      if (isRecord(candidate)) {
        const nested = nonEmptyString(candidate.content) ?? nonEmptyString(candidate.source);
        if (nested) {
          goldenScriptContent = nested;
          break;
        }
      }
    }
    if (goldenScriptContent === undefined) {
      goldenScriptContent = await readFrozenRelFile(layout.frozenDir, goldenScriptRelPath);
    }
    if (!goldenScriptContent || goldenScriptContent.trim().length === 0) {
      throw new MeshValidationError(
        'Invalid arguments for op_spec_freeze: non-empty goldenReference content is required',
      );
    }

    let testCasesRaw: unknown =
      args.testCasesContent ??
      args.testCases ??
      args.testCasesJson ??
      args.test_cases ??
      args.cases;
    if (isRecord(testCasesRaw) && typeof testCasesRaw.content === 'string') {
      testCasesRaw = testCasesRaw.content;
    }
    if (testCasesRaw === undefined) {
      const existing = await readFrozenRelFile(layout.frozenDir, testCasesRelPath);
      if (existing !== undefined) {
        try {
          testCasesRaw = JSON.parse(existing) as unknown;
        } catch {
          testCasesRaw = existing;
        }
      }
    }
    if (testCasesRaw === undefined) {
      throw new MeshValidationError(
        'Invalid arguments for op_spec_freeze: non-empty testCases payload is required',
      );
    }
    let testCasesForManifest: unknown = testCasesRaw;
    if (typeof testCasesRaw === 'string') {
      try {
        testCasesForManifest = JSON.parse(testCasesRaw) as unknown;
      } catch (err) {
        throw new MeshValidationError(
          `Invalid arguments for op_spec_freeze: testCases JSON is invalid (${err instanceof Error ? err.message : String(err)})`,
        );
      }
    }

    const operatorName = nonEmptyString(rawContract.operatorName) ?? meta.operatorName;
    const configuredLanguage = meta.config.kernelLanguage ?? 'ascendc';
    const languageId = hasKernelLanguage(configuredLanguage) ? configuredLanguage : 'ascendc';
    validateKernelLanguageOptions(languageId, meta.config.kernelLanguageOptions);
    const descriptor = getKernelLanguage(languageId);
    const executionPlan = buildExecutionPlanFromDescriptor(descriptor, operatorName);

    const contractCandidate = {
      ...rawContract,
      schemaVersion: '1.1',
      taskId: meta.taskId,
      operatorName,
      frozenFiles: {
        ...frozenFilesIn,
        goldenScriptRelPath,
        testCasesRelPath,
        manifestSha256:
          nonEmptyString(frozenFilesIn.manifestSha256) ?? PLACEHOLDER_SHA256,
      },
      executionPlan,
    };
    let parsed: FrozenSpecContract;
    try {
      parsed = FrozenSpecContractSchema.parse(contractCandidate);
    } catch (err) {
      throw new MeshValidationError(
        `Invalid arguments for op_spec_freeze: ${formatZodError(err)}`,
      );
    }
    validateFreezeAttributes(parsed.attributes, 'contract.attributes');
    validateTestCaseFreezeAttributes(testCasesForManifest);
    let caseCount: number;
    try {
      caseCount = buildCaseManifest(testCasesForManifest, parsed).cases.length;
    } catch (err) {
      throw new MeshValidationError(
        `Invalid arguments for op_spec_freeze: invalid test cases (${err instanceof Error ? err.message : String(err)})`,
      );
    }

    const previous = this.store.getLatestSpecVersion();
    const frozenDir = layout.frozenDir;
    const frozenExists = await pathExists(path.join(frozenDir, SPEC_CONTRACT_FILENAME));
    const version = previous ? previous.version + 1 : frozenExists ? 2 : 1;
    const archiveVersion = previous?.version ?? (frozenExists ? 1 : 0);
    let archivedTo: string | undefined;
    if (frozenExists) {
      if (archiveVersion >= 1) {
        await makeWritableRecursive(frozenDir);
        const archiveDir = path.join(frozenDir, 'versions', `v${archiveVersion}`);
        if (!(await pathExists(archiveDir))) {
          await copyTreeFiltered(frozenDir, archiveDir, {
            excludeRel: (rel) =>
              rel === MANIFEST_FILENAME || rel === 'versions' || rel.startsWith('versions/'),
          });
        }
        archivedTo = path.posix.join('versions', `v${archiveVersion}`);
      }
    } else {
      await fs.mkdir(frozenDir, { recursive: true });
    }

    let freezeResult;
    try {
      freezeResult = await freezeSpecDirectory(frozenDir, {
        specContract: parsed,
        goldenScriptContent,
        testCasesContent: testCasesRaw as string | unknown,
      });
    } catch (err) {
      throw new MeshValidationError(
        `op_spec_freeze failed to freeze specification: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const frozenAt = this.nowIso();
    const contractSha256 =
      freezeResult.entries.find((entry) => entry.relPath === SPEC_CONTRACT_FILENAME)?.sha256 ??
      freezeResult.manifestSha256;
    const summary = this.store.recordSpecVersion({
      version,
      operatorName: parsed.operatorName,
      kernelLanguage: languageId,
      frozenAt,
      frozenByAgentId: member.agentId,
      contractSha256,
      caseCount,
    });
    this.postSystemBoard(
      `规格已冻结 v${version}：operator=${parsed.operatorName}，language=${languageId}，cases=${caseCount}，冻结成员=${member.agentId}，manifestSha256=${freezeResult.manifestSha256}。`,
      `规格冻结 v${version}`,
    );
    this.noteProgress(`spec_freeze:v${version}`, member.agentId);
    await this.notifyLifecycle({
      state: 'S2_SPEC_FROZEN',
      frozenManifestSha256: freezeResult.manifestSha256,
      updatedAt: frozenAt,
    });
    this.runtime.onSpecFrozen?.(version);
    return {
      ok: true,
      version,
      specVersion: summary,
      schemaVersion: freezeResult.specContract.schemaVersion,
      operatorName: parsed.operatorName,
      kernelLanguage: languageId,
      executionPlan,
      caseCount,
      manifestSha256: freezeResult.manifestSha256,
      contractSha256,
      frozenDir,
      ...(archivedTo ? { archivedTo } : {}),
      files: freezeResult.entries.map((entry) => entry.relPath),
    };
  }

  // -------------------------------------------------------------------------
  // op_init_workspace
  // -------------------------------------------------------------------------

  private async initWorkspace(
    member: ProjectMember,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const { contract } = await this.loadEffectiveContract();
    const skeletonOnly = templateSkeletonOnlyForAgent(this.template, member);
    const result = await this.runtime.toolchain.initOperatorProject({
      workDir: member.worktreePath,
      contract,
      overwrite: args.overwrite !== false,
      skeletonOnly,
    });
    return { ...result, skeletonOnly, kernelLanguage: contract.executionPlan?.language.id };
  }

  // -------------------------------------------------------------------------
  // ascend_build
  // -------------------------------------------------------------------------

  private async build(member: ProjectMember, args: Record<string, unknown>): Promise<unknown> {
    const { contract, manifestSha256, summary } = await this.loadEffectiveContract();
    const specVersion = this.specVersionOf(summary);
    const languageOptions = this.kernelLanguageOptions();
    const timeoutMs = positiveInt(args.timeoutMs);
    const clean = args.clean === true;
    const result = await this.runtime.toolchain.build({
      workDir: member.worktreePath,
      operatorName: contract.operatorName,
      ...(clean ? { clean: true, useCcache: false } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      contract,
      ...(languageOptions !== undefined ? { languageOptions } : {}),
    });
    this.lastBuilds.set(member.agentId, {
      ok: result.ok,
      ...(result.artifactPath ? { artifactPath: result.artifactPath } : {}),
    });
    return {
      ok: result.ok,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      ...(result.artifactPath ? { artifactPath: result.artifactPath } : {}),
      ...(result.artifactKind ? { artifactKind: result.artifactKind } : {}),
      ...(result.sourceSha256 ? { sourceSha256: result.sourceSha256 } : {}),
      diagnostics: result.diagnostics,
      rawLog: truncateText(result.rawLog, 12000),
      ...(result.failureSource ? { failureSource: result.failureSource } : {}),
      ...(result.toolFailure ? { toolFailure: result.toolFailure } : {}),
      specVersion,
      manifestSha256,
    };
  }

  // -------------------------------------------------------------------------
  // ascend_verify
  // -------------------------------------------------------------------------

  private async verify(member: ProjectMember, args: Record<string, unknown>): Promise<unknown> {
    const layout = this.runtime.layout;
    const { contract, manifestSha256, summary } = await this.loadEffectiveContract();
    const specVersion = this.specVersionOf(summary);
    const kernelLanguage =
      contract.executionPlan?.language.id ?? this.runtime.taskMeta.config.kernelLanguage ?? 'ascendc';
    const fidelityTier =
      this.parseFidelityTier(args.fidelityTier, 'ascend_verify', 'r2_full') ?? 'r2_full';
    const resolvedCandidate = await this.resolveVerifyCandidateId(
      member,
      specVersion,
      fidelityTier,
      contract,
      args.candidateId,
    );
    const candidateId = resolvedCandidate.candidateId;
    const branchId = member.branchId ?? `mesh/${this.store.projectId}/${member.agentId}`;
    const existingCandidate = this.store.getCandidate(candidateId);
    const lineage = this.resolveCandidateLineage(args, existingCandidate, 'ascend_verify');
    if (
      resolvedCandidate.autoParentCandidateId !== undefined &&
      nonEmptyString(args.parentCandidateId) === undefined
    ) {
      lineage.parentCandidateId = resolvedCandidate.autoParentCandidateId;
    }
    const operatorCategory = contract.operatorCategory;
    const inheritedCandidateFields: Partial<MeshCandidateRecord> = existingCandidate
      ? {
          ...(existingCandidate.bottleneckType
            ? { bottleneckType: existingCandidate.bottleneckType }
            : {}),
          ...(existingCandidate.statusTag ? { statusTag: existingCandidate.statusTag } : {}),
          ...(existingCandidate.notes ? { notes: existingCandidate.notes } : {}),
        }
      : {};

    const antiCheat = await scanWorktreeAntiCheat(member.worktreePath);
    if (!antiCheat.clean) {
      const candidate = this.store.recordCandidate({
        candidateId,
        agentId: member.agentId,
        branchId,
        specVersion,
        kernelLanguage,
        buildOk: false,
        verifyOk: false,
        antiCheatClean: false,
        fidelityTier,
        ...lineage,
        ...inheritedCandidateFields,
        createdAt: this.nowIso(),
      });
      this.postSystemBoard(
        `【反作弊拦截】候选 ${candidateId}（成员 ${member.agentId}）源码命中隔离标记：${antiCheat.violations.slice(0, 4).join('；')}`,
        '反作弊拦截',
      );
      const failureClass: FailureClass = 'audit_rejected';
      const symptom = `反作弊拦截：${antiCheat.violations.slice(0, 4).join('；')}`;
      const ragHints = await this.buildVerifyRagHints({
        failureClass,
        queryText: `${failureClass} ${symptom} ${kernelLanguage} ${member.agentId}`,
        kernelLanguage,
        ...(operatorCategory ? { operatorCategory } : {}),
      });
      return {
        ok: false,
        verifyOk: false,
        antiCheatClean: false,
        verdict: 'rejected',
        candidateId,
        candidate,
        violations: antiCheat.violations,
        specVersion,
        kernelLanguage,
        failureClass,
        ...(ragHints ? { ragHints } : {}),
      };
    }

    const languageOptions = this.kernelLanguageOptions();
    const timeoutMs = positiveInt(args.timeoutMs);
    const verifyFidelityFlags =
      fidelityTier === 'r0_smoke'
        ? ({ smokeOnly: true, maxRung: 'rung1_smoke', skipSanitizer: true } as const)
        : fidelityTier === 'r1_fast'
          ? ({ smokeOnly: false, maxRung: 'rung2_full_verify', skipSanitizer: true } as const)
          : ({ smokeOnly: false, maxRung: 'rung2_full_verify', skipSanitizer: false } as const);
    const runVerify = async (
      deviceEnv?: Readonly<Record<string, string>>,
    ): Promise<VerifyResult> =>
      this.runtime.toolchain.verifyAccuracyAndMemory({
        workDir: member.worktreePath,
        contract,
        frozenDirPath: layout.frozenDir,
        ...verifyFidelityFlags,
        ...(deviceEnv ? { deviceEnv } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(languageOptions !== undefined ? { languageOptions } : {}),
      });

    let result: VerifyResult;
    try {
      result = await this.runWithLease(
        `mesh:${this.store.projectId}:${member.agentId}:verify`,
        runVerify,
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const candidate = this.store.recordCandidate({
        candidateId,
        agentId: member.agentId,
        branchId,
        specVersion,
        kernelLanguage,
        buildOk: this.lastBuilds.get(member.agentId)?.ok ?? false,
        verifyOk: false,
        antiCheatClean: true,
        fidelityTier,
        ...lineage,
        ...inheritedCandidateFields,
        createdAt: this.nowIso(),
      });
      const failureClass: FailureClass = /timeout|timed out|超时/i.test(reason)
        ? 'timeout'
        : 'compile_error';
      const ragHints = await this.buildVerifyRagHints({
        failureClass,
        queryText: `${failureClass} ${reason} ${kernelLanguage} ${this.runtime.taskMeta.operatorName}`,
        kernelLanguage,
        ...(operatorCategory ? { operatorCategory } : {}),
      });
      return {
        ok: false,
        verifyOk: false,
        antiCheatClean: true,
        candidateId,
        candidate,
        error: reason,
        specVersion,
        kernelLanguage,
        failureClass,
        ...(ragHints ? { ragHints } : {}),
      };
    }

    const manifestCaseIds = await loadCaseIdsFromFrozen(layout.frozenDir, contract);
    const expectedCaseIds =
      manifestCaseIds.length > 0
        ? manifestCaseIds
        : (result.accuracy.executedCaseIds ?? result.accuracy.cases.map((entry) => entry.caseId));
    const accuracyRows = result.accuracy.cases.map((entry) => ({
      caseId: entry.caseId,
      passed: entry.passed,
    }));
    const lastBuild = this.lastBuilds.get(member.agentId);
    const buildOk = lastBuild?.ok ?? result.ok;
    const gateOutcome = await evaluateVerificationEvidence({
      evidence: result.verificationEvidence,
      expectedCaseIds,
      accuracyRows,
      nestedAccuracyPassed: result.accuracy.passed,
      nestedFailedCaseIds: result.accuracy.failedCaseIds,
      artifactPath: lastBuild?.artifactPath,
      cleanDir: member.worktreePath,
      cleanSourceDir: member.worktreePath,
      manifestSha256,
      requireRealEvidence: false,
      buildOk,
      verifyRan: true,
      verifyFailed: !result.accuracy.passed,
      sanitizerFailed: !result.sanitizer.passed,
      plan: contract.executionPlan,
    });
    const verifyOk =
      fidelityTier === 'r0_smoke'
        ? result.ok &&
          result.accuracy.passed &&
          !result.toolFailure &&
          result.accuracy.cases.length > 0
        : fidelityTier === 'r1_fast'
          ? result.ok &&
            result.accuracy.passed &&
            !result.toolFailure &&
            result.accuracy.cases.length >= expectedCaseIds.length
          : result.ok &&
            result.accuracy.passed &&
            result.sanitizer.passed &&
            !result.toolFailure &&
            gateOutcome.additionalGates.length === 0 &&
            gateOutcome.toolFailureReason === undefined;
    const hadVerifiedBefore = this.store
      .listCandidates({ specVersion })
      .some((entry) => entry.verifyOk && entry.antiCheatClean);
    const candidate = this.store.recordCandidate({
      candidateId,
      agentId: member.agentId,
      branchId,
      specVersion,
      kernelLanguage,
      buildOk,
      verifyOk,
      antiCheatClean: true,
      fidelityTier,
      ...lineage,
      ...inheritedCandidateFields,
      ...(result.verificationEvidence
        ? { verificationEvidence: result.verificationEvidence as unknown as Record<string, unknown> }
        : {}),
      createdAt: this.nowIso(),
    });
    const passedCases = result.accuracy.cases.filter((entry) => entry.passed).length;
    if (verifyOk) {
      this.postSystemBoard(
        `权威验证绿灯：候选 ${candidateId}（成员 ${member.agentId}，规格 v${specVersion}，${kernelLanguage}，用例 ${passedCases}/${result.accuracy.cases.length} 通过，反作弊清洁）。`,
        '权威验证通过',
      );
      if (!hadVerifiedBefore) {
        this.noteProgress(`verify_first_valid:${candidateId}`, member.agentId);
      }
      await this.notifyLifecycle({
        state: 'S3_SELF_ITERATING',
        frozenManifestSha256: manifestSha256,
        bestCandidate: this.store.getBestCandidate(specVersion),
        updatedAt: this.nowIso(),
      });
    } else {
      this.postSystemBoard(
        `权威验证未通过：候选 ${candidateId}（成员 ${member.agentId}，规格 v${specVersion}，${kernelLanguage}，${buildOk ? '构建通过' : '构建失败'}）。`,
        '权威验证未通过',
      );
    }

    let failureClass: FailureClass | undefined;
    let ragHints: VerifyRagHints | undefined;
    if (!verifyOk) {
      failureClass = this.classifyVerifyFailure({
        buildOk,
        result,
        gateFailureReason: gateOutcome.toolFailureReason,
      });
      const diagnosticText =
        result.compileDiagnostics
          ?.slice(0, 3)
          .map((entry) => entry.message)
          .join('；') ??
        gateOutcome.toolFailureReason ??
        result.toolFailure?.reason ??
        '';
      const sanitizerIssues = result.sanitizer.issues.slice(0, 4).join('；');
      const failedIds = result.accuracy.failedCaseIds.join(', ');
      const symptom =
        failureClass === 'compile_error'
          ? `编译/构建失败：${truncateText(diagnosticText || truncateText(result.rawLog, 260), 400)}`
          : failureClass === 'memory_violation'
            ? `msSanitizer 报告 ${result.sanitizer.issueCount} 个问题：${truncateText(sanitizerIssues || '内存/同步错误', 400)}`
            : failureClass === 'timeout'
              ? `权威验证超时：${truncateText(diagnosticText || truncateText(result.rawLog, 260), 400)}`
              : `精度验证未通过（通过 ${passedCases}/${result.accuracy.cases.length}）：失败用例 ${failedIds || '未知'}，worstMaxRelError=${result.accuracy.worstMaxRelError}${
                  result.accuracy.error ? `，原因：${truncateText(result.accuracy.error, 240)}` : ''
                }`;
      ragHints = await this.buildVerifyRagHints({
        failureClass,
        queryText: `${failureClass} ${symptom} ${kernelLanguage} ${this.runtime.taskMeta.operatorName}`,
        kernelLanguage,
        ...(operatorCategory ? { operatorCategory } : {}),
      });
    }
    return {
      ok: verifyOk,
      verifyOk,
      antiCheatClean: true,
      candidateId,
      candidate,
      specVersion,
      kernelLanguage,
      buildOk,
      ...(failureClass ? { failureClass } : {}),
      ...(ragHints ? { ragHints } : {}),
      accuracy: {
        passed: result.accuracy.passed,
        cases: result.accuracy.cases,
        failedCaseIds: result.accuracy.failedCaseIds,
        worstMaxRelError: result.accuracy.worstMaxRelError,
        worstMaxAbsError: result.accuracy.worstMaxAbsError,
        worstRmse: result.accuracy.worstRmse,
        worstAbsErrorBalance: result.accuracy.worstAbsErrorBalance,
      },
      sanitizer: {
        passed: result.sanitizer.passed,
        zeroError: result.sanitizer.zeroError,
        issueCount: result.sanitizer.issueCount,
        issues: result.sanitizer.issues,
        completedSummary: result.sanitizer.completedSummary ?? result.sanitizer.rawSummary,
        ...(result.sanitizer.applicable !== undefined
          ? { applicable: result.sanitizer.applicable }
          : {}),
      },
      evidenceGates: gateOutcome.additionalGates,
      ...(gateOutcome.toolFailureReason !== undefined
        ? { toolFailureReason: gateOutcome.toolFailureReason }
        : {}),
      ...(result.verificationEvidence
        ? { verificationEvidence: result.verificationEvidence }
        : {}),
      ...(result.toolFailure ? { toolFailure: result.toolFailure } : {}),
      rawLog: truncateText(result.rawLog, 12000),
    };
  }

  // -------------------------------------------------------------------------
  // ascend_profile
  // -------------------------------------------------------------------------

  private async profile(member: ProjectMember, args: Record<string, unknown>): Promise<unknown> {
    const layout = this.runtime.layout;
    const { contract, summary } = await this.loadEffectiveContract();
    const specVersion = this.specVersionOf(summary);
    const kernelLanguage = this.kernelLanguageOf(contract);
    const explicitCandidateId = nonEmptyString(args.candidateId);
    let candidate: MeshCandidateRecord | undefined;
    if (explicitCandidateId) {
      candidate = this.store.getCandidate(explicitCandidateId);
      if (!candidate) {
        throw new MeshValidationError(
          `ascend_profile rejected: candidate "${explicitCandidateId}" not found`,
        );
      }
    } else {
      const candidates = this.store
        .listCandidates({ specVersion, agentId: member.agentId })
        .filter((entry) => entry.verifyOk);
      candidate = candidates.at(-1) ?? this.store.getBestCandidate(specVersion);
    }
    if (!candidate) {
      throw new MeshValidationError(
        `ascend_profile requires a verified candidate for spec v${specVersion}; run ascend_verify first`,
      );
    }
    if (candidate.specVersion !== specVersion) {
      throw new MeshValidationError(
        `ascend_profile rejected: candidate "${candidate.candidateId}" targets spec v${candidate.specVersion}, but latest frozen spec is v${specVersion}`,
      );
    }
    if (!candidate.verifyOk) {
      throw new MeshValidationError(
        `ascend_profile rejected: candidate "${candidate.candidateId}" has not passed ascend_verify (verifyOk=false)`,
      );
    }
    const lineage = this.resolveCandidateLineage(args, candidate, 'ascend_profile');
    const fidelityTier = this.parseFidelityTier(
      args.fidelityTier,
      'ascend_profile',
      candidate.fidelityTier ?? 'r2_full',
    );
    const verifiedBefore = this.store
      .listCandidates({ specVersion })
      .filter((entry) => entry.verifyOk && entry.antiCheatClean);
    const deviceMeasuredBefore = verifiedBefore.filter(
      (entry) => entry.deviceLatencyUs !== undefined,
    );
    const bestLatencyBefore = (deviceMeasuredBefore.length > 0
      ? deviceMeasuredBefore
      : verifiedBefore
    ).reduce<number | undefined>((best, entry) => {
      const latency =
        deviceMeasuredBefore.length > 0 ? entry.deviceLatencyUs : entry.medianLatencyUs;
      if (latency === undefined) return best;
      return best === undefined || latency < best ? latency : best;
    }, undefined);

    const ownerMember = this.store.getMember(candidate.agentId);
    const workDir = ownerMember?.worktreePath ?? member.worktreePath;
    const languageOptions = this.kernelLanguageOptions();
    const sealedStore = new SealedArtifactStore(layout.stage2Dir);
    let latestSealed;
    try {
      latestSealed = await sealedStore.getLatestSealed();
    } catch {
      latestSealed = undefined;
    }
    const benchSealed =
      args.compareSealed !== false &&
      latestSealed !== undefined &&
      typeof this.runtime.toolchain.benchmarkAgainstSealed === 'function';
    const baselineLatencyUs = this.resolveBaselineLatencyUs(
      args,
      candidate,
      specVersion,
      latestSealed,
    );
    const warmupRuns = positiveInt(args.warmupRuns);
    const repeatRuns = positiveInt(args.repeatRuns);
    const timeoutMs = positiveInt(args.timeoutMs);
    const isFastTier = fidelityTier === 'r0_smoke' || fidelityTier === 'r1_fast';
    const request: ProfileRequest = {
      workDir,
      contract,
      frozenDirPath: layout.frozenDir,
      pPeakOpsPerSec: this.runtime.taskMeta.environment.pPeakOpsPerSec,
      bPeakBytesPerSec: this.runtime.taskMeta.environment.bPeakBytesPerSec,
      ...(baselineLatencyUs !== undefined ? { baselineLatencyUs } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(languageOptions !== undefined ? { languageOptions } : {}),
      ...(isFastTier
        ? {
            smokeOnly: true,
            maxRung: 'rung1_smoke' as const,
            collectDetailedHardware: false,
            compareVendorBaseline: false,
            warmupRuns: warmupRuns ?? 1,
            repeatRuns: repeatRuns ?? 3,
          }
        : {
            collectDetailedHardware: true,
            compareVendorBaseline: args.compareVendorBaseline !== false,
            ...(args.coldCache === true ? { coldCache: true } : {}),
            ...(args.collectSource === true ? { collectSource: true } : {}),
            ...(warmupRuns !== undefined ? { warmupRuns } : {}),
            ...(repeatRuns !== undefined ? { repeatRuns } : {}),
          }),
    };
    type ProfileOutcome = ProfileResult & { paired?: PairedBenchmarkResult };
    const runProfile = async (
      deviceEnv?: Readonly<Record<string, string>>,
    ): Promise<ProfileOutcome> => {
      const req = deviceEnv ? { ...request, deviceEnv } : request;
      if (benchSealed && latestSealed) {
        return this.runtime.toolchain.benchmarkAgainstSealed!(req, latestSealed, {
          refInJob: true,
        });
      }
      return this.runtime.toolchain.benchmarkAndProfile(req);
    };

    let profileResult: ProfileOutcome;
    try {
      profileResult = await this.runWithLease(
        `mesh:${this.store.projectId}:${member.agentId}:profile`,
        runProfile,
      );
    } catch (err) {
      return {
        ok: false,
        candidateId: candidate.candidateId,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    if (!profileResult.ok || profileResult.toolFailure) {
      return {
        ok: false,
        candidateId: candidate.candidateId,
        ...(profileResult.toolFailure ? { toolFailure: profileResult.toolFailure } : {}),
        ...(profileResult.failureSource ? { failureSource: profileResult.failureSource } : {}),
        rawLog: truncateText(profileResult.rawLog, 4000),
      };
    }

    const medianLatencyUs = profileResult.profiling.medianLatencyUs;
    const speedupVsBase = profileResult.roofline.speedup;
    const ratioVsSealedRef = profileResult.paired?.ratio;
    const primaryBottleneck = profileResult.profiling.primaryBottleneck;
    const deviceTaskDurationUs = positiveNumber(
      profileResult.hardwareDetails?.deviceTaskDurationUs,
    );
    let deviceEtaHw: number | undefined;
    if (deviceTaskDurationUs !== undefined) {
      try {
        deviceEtaHw = computeRooflineMetrics({
          ops: contract.theoreticalCost.ops,
          minBytes: contract.theoreticalCost.minBytes,
          tBaseUs:
            baselineLatencyUs !== undefined && baselineLatencyUs > 0
              ? baselineLatencyUs
              : medianLatencyUs,
          tFirstUs: medianLatencyUs,
          tBestUs: deviceTaskDurationUs,
          pPeakOpsPerSec: this.runtime.taskMeta.environment.pPeakOpsPerSec,
          bPeakBytesPerSec: this.runtime.taskMeta.environment.bPeakBytesPerSec,
        }).etaHw;
      } catch {
        deviceEtaHw = profileResult.roofline.etaHw;
      }
    } else {
      deviceEtaHw = profileResult.roofline.etaHw;
    }
    const updated = this.store.recordCandidate(
      {
        ...candidate,
        ...lineage,
        // Only ascend_verify may set/upgrade fidelityTier; profiling never promotes a tier.
        fidelityTier: candidate.fidelityTier,
        bottleneckType: primaryBottleneck,
        medianLatencyUs,
        ...(deviceTaskDurationUs !== undefined
          ? { deviceLatencyUs: deviceTaskDurationUs }
          : {}),
        speedupVsBase,
        ...(ratioVsSealedRef !== undefined ? { ratioVsSealedRef } : {}),
      },
      { emitEvent: false },
    );
    const speedupVsVendor =
      profileResult.vendorBaseline?.available === true
        ? positiveNumber(profileResult.vendorBaseline.speedupVsVendor)
        : undefined;
    const visibleHardwareDetails = profileResult.hardwareDetails
      ? this.sanitizeHardwareDetailsForMember(member, profileResult.hardwareDetails)
      : undefined;
    const memoryAmplification =
      profileResult.hardwareDetails?.memoryDetails?.memoryAmplification ??
      profileResult.profiling.memoryAmplification;
    const hardwareSummaryParts: string[] = [];
    if (deviceTaskDurationUs !== undefined) {
      hardwareSummaryParts.push(`deviceTask=${deviceTaskDurationUs.toFixed(2)}us`);
    }
    if (deviceEtaHw !== undefined && Number.isFinite(deviceEtaHw) && deviceEtaHw >= 0) {
      const utilizationLabel =
        contract.theoreticalCost.dominantUnit === 'cube' ? 'MFU' : 'MBU';
      hardwareSummaryParts.push(
        `${utilizationLabel}=${(deviceEtaHw * 100).toFixed(1)}%`,
      );
    }
    if (speedupVsVendor !== undefined) {
      hardwareSummaryParts.push(`speedupVsVendor=${speedupVsVendor.toFixed(2)}x`);
    }
    if (
      typeof memoryAmplification === 'number' &&
      Number.isFinite(memoryAmplification) &&
      memoryAmplification >= 0
    ) {
      hardwareSummaryParts.push(`memAmp=${memoryAmplification.toFixed(3)}`);
    }
    this.candidateDeviceMetrics.set(updated.candidateId, {
      ...(deviceTaskDurationUs !== undefined ? { deviceTaskDurationUs } : {}),
      ...(deviceEtaHw !== undefined && Number.isFinite(deviceEtaHw)
        ? { deviceEtaHw }
        : {}),
      ...(speedupVsVendor !== undefined ? { speedupVsVendor } : {}),
      ...(hardwareSummaryParts.length > 0
        ? { hardwareSummary: hardwareSummaryParts.join(', ') }
        : {}),
    });

    const latencyForBest =
      deviceMeasuredBefore.length > 0
        ? deviceTaskDurationUs ?? medianLatencyUs
        : deviceTaskDurationUs ?? effectiveCandidateLatencyUs(updated) ?? medianLatencyUs;
    const gainOverBestBefore =
      bestLatencyBefore !== undefined && bestLatencyBefore > 0
        ? (bestLatencyBefore - latencyForBest) / bestLatencyBefore
        : undefined;
    if (
      bestLatencyBefore === undefined ||
      (latencyForBest < bestLatencyBefore &&
        gainOverBestBefore !== undefined &&
        gainOverBestBefore + 1e-12 >= 0.03)
    ) {
      this.noteProgress(`profile_new_best:${updated.candidateId}`, member.agentId);
    }

    let ragHints: ProfileRagHints | DeduplicatedProfileRagHints | undefined;
    if (this.ragAvailable()) {
      const hints = await this.buildProfileRagHints({
        bottleneck: primaryBottleneck,
        kernelLanguage,
        contract,
      });
      ragHints = hints ? this.dedupeProfileRagHints(member.agentId, hints) : undefined;
    }
    await this.notifyLifecycle({
      state: 'S3_SELF_ITERATING',
      bestCandidate: this.store.getBestCandidate(specVersion) ?? updated,
      updatedAt: this.nowIso(),
    });
    const verifiedFidelityTier = updated.fidelityTier ?? 'r2_full';
    const requestedTierUnverified =
      fidelityTier === 'r2_full' && verifiedFidelityTier !== 'r2_full';
    return {
      ok: true,
      candidateId: updated.candidateId,
      candidate: {
        candidateId: updated.candidateId,
        agentId: updated.agentId,
        specVersion: updated.specVersion,
        fidelityTier: verifiedFidelityTier,
        ...(updated.statusTag ? { statusTag: updated.statusTag } : {}),
        ...(updated.iterationLayer ? { iterationLayer: updated.iterationLayer } : {}),
        ...(updated.parentCandidateId ? { parentCandidateId: updated.parentCandidateId } : {}),
      },
      medianLatencyUs,
      ...(deviceTaskDurationUs !== undefined
        ? { deviceLatencyUs: deviceTaskDurationUs }
        : {}),
      ...(requestedTierUnverified
        ? {
            requestedProfileFidelityTier: fidelityTier,
            verifyRequiredForDelivery: true,
            fidelityHint: `候选验证层级仍为 ${verifiedFidelityTier}；本次仅按 r2_full 采集了完整 profiling 指标，未升级验证层级。交付前请调用 ascend_run(action="verify", fidelityTier="r2_full") 完成权威验证。`,
          }
        : {}),
      speedupVsBase,
      bottleneckType: primaryBottleneck,
      ...(ratioVsSealedRef !== undefined ? { ratioVsSealedRef } : {}),
      ...(ragHints ? { ragHints } : {}),
      ...(profileResult.paired ? { paired: profileResult.paired } : {}),
      ...(visibleHardwareDetails
        ? { hardwareDetails: visibleHardwareDetails }
        : {}),
      ...(profileResult.vendorBaseline?.available === true
        ? { vendorBaseline: profileResult.vendorBaseline }
        : {}),
      ...(latestSealed ? { sealedRefGenId: latestSealed.genId } : {}),
      profiling: profileResult.profiling,
      roofline: profileResult.roofline,
      samplesUs: profileResult.samplesUs,
      ...(profileResult.achievedRung ? { achievedRung: profileResult.achievedRung } : {}),
    };
  }

  private sanitizeHardwareDetailsForMember(
    member: ProjectMember,
    details: NonNullable<ProfileResult['hardwareDetails']>,
  ): NonNullable<ProfileResult['hardwareDetails']> {
    const blackboxIsolated =
      this.template.id === 'forgekernel-blackbox' && isIsolatedWorkerAgent(member);
    if (!blackboxIsolated || !Array.isArray(details.deviceSourceHotspots)) {
      return details;
    }
    return {
      ...details,
      deviceSourceHotspots: details.deviceSourceHotspots.slice(0, 8).map((entry) => {
        const normalized = entry.location.replace(/\\/g, '/');
        const base = normalized.split('/').filter((part) => part.length > 0).pop();
        return {
          ...entry,
          location: base !== undefined && base.length > 0 ? base : 'source',
        };
      }),
    };
  }

  private async simulateProfile(member: ProjectMember, args: Record<string, unknown>): Promise<unknown> {
    const toolchain = this.runtime.toolchain;
    if (typeof toolchain.simulateProfile !== 'function') {
      return { ok: false, reason: '当前工具链不支持 ascend_sim_profile' };
    }
    const { contract, summary } = await this.loadEffectiveContract();
    const specVersion = this.specVersionOf(summary);
    const explicitCandidateId = nonEmptyString(args.candidateId);
    let candidate: MeshCandidateRecord | undefined;
    if (explicitCandidateId) {
      candidate = this.store.getCandidate(explicitCandidateId);
      if (!candidate) {
        throw new MeshValidationError(
          `ascend_sim_profile rejected: candidate "${explicitCandidateId}" not found`,
        );
      }
      if (candidate.specVersion !== specVersion) {
        throw new MeshValidationError(
          `ascend_sim_profile rejected: candidate "${candidate.candidateId}" targets spec v${candidate.specVersion}, but latest frozen spec is v${specVersion}`,
        );
      }
    } else {
      const verifiedForSpec = this.store
        .listCandidates({ specVersion })
        .filter((entry) => entry.verifyOk);
      candidate =
        verifiedForSpec.filter((entry) => entry.agentId === member.agentId).at(-1) ??
        verifiedForSpec.at(-1) ??
        this.store.getBestCandidate(specVersion);
    }
    const ownerMember = candidate ? this.store.getMember(candidate.agentId) : undefined;
    const workDir = ownerMember?.worktreePath ?? member.worktreePath;
    const layout = this.runtime.layout;
    const languageOptions = this.kernelLanguageOptions();
    const caseId = nonEmptyString(args.caseId);
    const maxOuterRows = positiveInt(args.maxOuterRows);
    const timeoutMs = positiveInt(args.timeoutMs);
    const socVersion = nonEmptyString(args.socVersion);
    let coreId: number | undefined;
    if (args.coreId !== undefined) {
      if (!isFiniteNumber(args.coreId) || args.coreId < 0) {
        throw new MeshValidationError(
          'Invalid arguments for ascend_sim_profile: coreId must be a non-negative finite number',
        );
      }
      coreId = Math.trunc(args.coreId);
    }
    const request: SimulateProfileRequest = {
      workDir,
      contract,
      frozenDirPath: layout.frozenDir,
      ...(caseId !== undefined ? { caseId } : {}),
      ...(maxOuterRows !== undefined ? { maxOuterRows } : {}),
      ...(typeof args.reduceOuterDim === 'boolean' ? { reduceOuterDim: args.reduceOuterDim } : {}),
      ...(coreId !== undefined ? { coreId } : {}),
      ...(socVersion !== undefined ? { socVersion } : {}),
      ...(typeof args.withDebugSymbols === 'boolean'
        ? { withDebugSymbols: args.withDebugSymbols }
        : {}),
      ...(args.collectOverhead === true ? { collectOverhead: true } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(languageOptions !== undefined ? { languageOptions } : {}),
    };
    let result: SimulatorProfileResult;
    try {
      result = await toolchain.simulateProfile(request);
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
        ...(candidate ? { candidateId: candidate.candidateId } : {}),
      };
    }
    const sanitized =
      this.template.id === 'forgekernel-blackbox' &&
      isIsolatedWorkerAgent(member) &&
      Array.isArray(result.topSourceLines)
        ? {
            ...result,
            topSourceLines: result.topSourceLines.map((entry) => ({
              ...entry,
              file: path.posix.basename(entry.file.replace(/\\/g, '/')),
            })),
          }
        : result;
    return {
      ...sanitized,
      ...(candidate ? { candidateId: candidate.candidateId } : {}),
    };
  }

  private resolveBaselineLatencyUs(
    args: Record<string, unknown>,
    candidate: MeshCandidateRecord,
    specVersion: number,
    latestSealed: SealedRef | undefined,
  ): number | undefined {
    const explicit = positiveNumber(args.baselineLatencyUs);
    if (explicit !== undefined) return explicit;
    const earliest = this.store
      .listCandidates({ specVersion })
      .filter(
        (entry) =>
          entry.verifyOk &&
          entry.antiCheatClean &&
          entry.medianLatencyUs !== undefined &&
          entry.medianLatencyUs > 0 &&
          entry.candidateId !== candidate.candidateId,
      )
      .sort((a, b) => {
        if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
        if (a.candidateId === b.candidateId) return 0;
        return a.candidateId < b.candidateId ? -1 : 1;
      })[0];
    if (earliest?.medianLatencyUs !== undefined && earliest.medianLatencyUs > 0) {
      return earliest.medianLatencyUs;
    }
    if (
      latestSealed?.referenceLatencyUs !== undefined &&
      latestSealed.referenceLatencyUs > 0 &&
      latestSealed.sourceCandidateRef !== candidate.candidateId
    ) {
      return latestSealed.referenceLatencyUs;
    }
    return undefined;
  }

  // -------------------------------------------------------------------------
  // op_seal_baseline
  // -------------------------------------------------------------------------

  private async sealBaseline(
    member: ProjectMember,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const layout = this.runtime.layout;
    const { contract, manifestSha256, summary } = await this.loadEffectiveContract();
    const specVersion = this.specVersionOf(summary);
    const explicitCandidateId = nonEmptyString(args.candidateId);
    let candidate: MeshCandidateRecord | undefined;
    if (explicitCandidateId) {
      candidate = this.store.getCandidate(explicitCandidateId);
      if (!candidate) {
        throw new MeshValidationError(
          `op_seal_baseline rejected: candidate "${explicitCandidateId}" not found`,
        );
      }
    } else {
      candidate = this.store.getBestCandidate(specVersion);
      if (!candidate) {
        throw new MeshValidationError(
          `op_seal_baseline rejected: no verified candidate found for spec v${specVersion}`,
        );
      }
    }
    if (candidate.specVersion !== specVersion) {
      throw new MeshValidationError(
        `op_seal_baseline rejected: candidate "${candidate.candidateId}" targets spec v${candidate.specVersion}, but latest frozen spec is v${specVersion}`,
      );
    }
    if (!candidate.verifyOk || !candidate.antiCheatClean) {
      throw new MeshValidationError(
        `op_seal_baseline rejected: candidate "${candidate.candidateId}" must pass ascend_verify with antiCheatClean=true before sealing`,
      );
    }
    if (typeof this.runtime.toolchain.buildSealedRelease !== 'function') {
      throw new MeshUnavailableError('Toolchain does not support buildSealedRelease');
    }
    const ownerMember = this.store.getMember(candidate.agentId);
    const workDir = ownerMember?.worktreePath ?? member.worktreePath;
    const languageOptions = this.kernelLanguageOptions();
    let sealedBuild;
    try {
      sealedBuild = await this.runtime.toolchain.buildSealedRelease(
        {
          workDir,
          operatorName: contract.operatorName,
          contract,
          ...(languageOptions !== undefined ? { languageOptions } : {}),
        },
        { stripDebug: true },
      );
    } catch (err) {
      throw new MeshValidationError(
        `op_seal_baseline failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!sealedBuild.ok || !sealedBuild.soPath) {
      throw new MeshValidationError(
        `op_seal_baseline failed: ${sealedBuild.reason ?? sealedBuild.buildLog ?? 'sealed build failed'}`,
      );
    }
    let inspection: BinaryInspectionResult | undefined;
    if (typeof this.runtime.toolchain.inspectArtifact === 'function') {
      try {
        inspection = await this.runtime.toolchain.inspectArtifact(sealedBuild.soPath, {
          allowDisasm: true,
        });
      } catch {
        inspection = undefined;
      }
    }
    const pythonSealing =
      sealedBuild.sealKind === 'source-bundle' ||
      contract.executionPlan?.sealing.mode === 'source-bundle';
    const disasmVerdict = inspection?.verdict ?? (pythonSealing ? 'ASM-WAIVED' : 'ASM-OK');
    let baseGenId =
      nonEmptyString(args.genId) ?? `gen-${candidate.candidateId}`;
    baseGenId = baseGenId
      .replace(/[^a-zA-Z0-9._-]/g, '-')
      .replace(/^[^a-zA-Z0-9]+/g, '');
    if (baseGenId.length === 0) baseGenId = `gen-${Date.now()}`;
    const sealedStore = new SealedArtifactStore(layout.stage2Dir);
    const existing = await sealedStore.listGenerations();
    let genId = baseGenId;
    let suffix = 2;
    while (existing.some((entry) => entry.genId === genId)) {
      genId = `${baseGenId}-${suffix}`;
      suffix += 1;
    }
    const referenceLatencyUs =
      positiveNumber(args.referenceLatencyUs) ?? candidate.medianLatencyUs;
    const sourceFiles = await collectWorktreeTextFiles(workDir);
    const sealedRef = await sealedStore.writeSealedGeneration({
      genId,
      soPath: sealedBuild.soPath,
      ...(sealedBuild.sealKind ? { sealKind: sealedBuild.sealKind } : {}),
      ...(sealedBuild.backendId ? { backendId: sealedBuild.backendId } : {}),
      ...(contract.executionPlan ? { executionPlan: contract.executionPlan } : {}),
      abiVersion: sealedBuild.abiVersion ?? '2',
      entryPoint:
        sealedBuild.entryPoint ??
        contract.executionPlan?.invocation.entryPoint ??
        `${contract.operatorName}_kernel`,
      socVersion: this.runtime.taskMeta.environment.npuDeviceName,
      npuArch: 'dav-3510',
      cannVersion: this.runtime.taskMeta.environment.cannVersion,
      sourceCandidateRef: candidate.candidateId,
      frozenManifestSha256: manifestSha256,
      ...(referenceLatencyUs !== undefined ? { referenceLatencyUs } : {}),
      disasmStatus: disasmVerdict,
      ...(inspection ? { inspection } : {}),
      sourceFiles,
      provenance: {
        candidateId: candidate.candidateId,
        sourceBranchId: candidate.branchId,
        specVersion: candidate.specVersion,
        sealedByAgentId: member.agentId,
        kernelLanguage:
          contract.executionPlan?.language.id ?? this.runtime.taskMeta.config.kernelLanguage,
        ...(sealedBuild.sourceManifestSha256
          ? { sourceManifestSha256: sealedBuild.sourceManifestSha256 }
          : {}),
      },
    });
    const updated = this.store.markCandidateSealed(candidate.candidateId, {
      sealedGenId: sealedRef.genId,
      ...(disasmVerdict ? { disasmVerdict } : {}),
    });
    const isa = inspection?.isaCategoryCounts;
    const deviceLatencyUs =
      positiveNumber(updated.deviceLatencyUs) ??
      positiveNumber(this.candidateDeviceMetrics.get(updated.candidateId)?.deviceTaskDurationUs);
    const summaryText =
      `黑盒基线已封存 ${sealedRef.genId}（候选 ${candidate.candidateId}，verdict=${disasmVerdict}，` +
      `指令数=${inspection?.totalInstructions ?? 0}，cube=${isa?.cube ?? 0}，vector=${isa?.vector ?? 0}，` +
      `mte=${isa?.mte ?? 0}，scalar=${isa?.scalar ?? 0}，sync=${isa?.sync ?? 0}，` +
      (deviceLatencyUs !== undefined ? `deviceLatencyUs=${deviceLatencyUs}，` : '') +
      `sourceLeakFree=${inspection?.sourceLeakFree ?? true}）。`;
    this.postSystemBoard(summaryText, '黑盒基线已封存');
    this.noteProgress(`seal_baseline:${sealedRef.genId}`, member.agentId);
    let blackboxNextGenGuide: Record<string, unknown> | undefined;
    if (this.template.id === 'forgekernel-blackbox') {
      const previousExecutorAgentId = candidate.agentId;
      const existingAgentIds = new Set(this.store.listMembers().map((entry) => entry.agentId));
      const baseAgentId = previousExecutorAgentId.replace(/-gen\d+$/, '') || 'executor';
      let genCounter = 1;
      let suggestedNextAgentId = `${baseAgentId}-gen${genCounter}`;
      while (
        existingAgentIds.has(suggestedNextAgentId) ||
        suggestedNextAgentId === previousExecutorAgentId
      ) {
        genCounter += 1;
        suggestedNextAgentId = `${baseAgentId}-gen${genCounter}`;
      }
      const strippedArchProfile = {
        totalInstructions: inspection?.totalInstructions ?? 0,
        cube: isa?.cube ?? 0,
        vector: isa?.vector ?? 0,
        scalar: isa?.scalar ?? 0,
        memory: isa?.memory ?? 0,
        sync: isa?.sync ?? 0,
        mte: isa?.mte ?? 0,
        other: isa?.other ?? 0,
        sourceLeakFree: inspection?.sourceLeakFree ?? true,
      };
      const targetMetrics = {
        ...(deviceLatencyUs !== undefined ? { deviceLatencyUs } : {}),
        ...(updated.medianLatencyUs !== undefined
          ? { medianLatencyUs: updated.medianLatencyUs }
          : {}),
        ...(updated.bottleneckType !== undefined
          ? { bottleneckType: updated.bottleneckType }
          : {}),
      };
      blackboxNextGenGuide = {
        sealedGenId: sealedRef.genId,
        previousExecutorAgentId,
        suggestedNextAgentId,
        strippedArchProfile,
        targetMetrics,
        handoffInstructions:
          `真黑盒跨代闭环：@leader 先调用 team_manage(action="stop", agentId="${previousExecutorAgentId}") 停止旧执行者并切断其上下文锚定；` +
          `再调用 team_manage(action="spawn", agentId="${suggestedNextAgentId}", roleProfile="coder", workspaceMode="isolated", ...) 启动全新一代黑盒执行者（独立空 worktree，零上一代源码与记忆）。` +
          `派发 brief 严禁包含上一代源码或实现细节，只提供：规格摘要、去源码指令画像（strippedArchProfile）、硬件瓶颈与要超越的目标（targetMetrics）；` +
          `新一代通过 ascend_run(action="profile", compareSealed=true) 对 ${sealedRef.genId} 发起挑战。`,
      };
    }
    return {
      ok: true,
      genId: sealedRef.genId,
      sealedRef,
      candidate: updated,
      ...(deviceLatencyUs !== undefined ? { deviceLatencyUs } : {}),
      ...(blackboxNextGenGuide ? { blackboxNextGenGuide } : {}),
      sourceFiles: Object.keys(sourceFiles).sort(),
      disasmVerdict,
      sourceLeakFree: inspection?.sourceLeakFree ?? true,
      inspection: inspection
        ? {
            tool: inspection.tool,
            verdict: inspection.verdict,
            ...(inspection.reason ? { reason: inspection.reason } : {}),
            totalInstructions: inspection.totalInstructions,
            isaCategoryCounts: inspection.isaCategoryCounts,
            syncFlags: inspection.syncFlags,
            sourceLeakFree: inspection.sourceLeakFree,
            kernelSymbols: inspection.kernelSymbols,
          }
        : {
            tool: 'none',
            verdict: disasmVerdict,
            totalInstructions: 0,
            sourceLeakFree: true,
          },
      summary: summaryText,
    };
  }

  // -------------------------------------------------------------------------
  // op_sealed_source_read
  // -------------------------------------------------------------------------

  private async sealedSourceRead(
    member: ProjectMember,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    if (this.template.id === 'forgekernel-blackbox' && isIsolatedWorkerAgent(member)) {
      throw new MeshStoreError(
        'FORBIDDEN',
        `FORBIDDEN: op_sealed_source_read rejected: isolated member "@${member.agentId}" cannot read previous-generation sealed source under forgekernel-blackbox`,
      );
    }
    const sealedStore = new SealedArtifactStore(this.runtime.layout.stage2Dir);
    const requestedGenId = nonEmptyString(args.genId);
    let genId: string;
    let sealedRef: SealedRef | undefined;
    if (requestedGenId) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(requestedGenId)) {
        throw new MeshValidationError(
          `Invalid arguments for op_sealed_source_read: invalid genId "${requestedGenId}"`,
        );
      }
      const manifest = await sealedStore.loadManifest(requestedGenId).catch(() => undefined);
      if (!manifest) {
        throw new MeshNotFoundError(
          `op_sealed_source_read rejected: sealed generation "${requestedGenId}" not found`,
        );
      }
      genId = requestedGenId;
      sealedRef = manifest.sealedRef;
    } else {
      sealedRef = await sealedStore.getLatestSealed();
      if (!sealedRef) {
        throw new MeshValidationError(
          'op_sealed_source_read rejected: no sealed generation is available yet',
        );
      }
      genId = sealedRef.genId;
    }
    const rawFilePath = nonEmptyString(args.filePath);
    let paths: string[] | undefined;
    if (rawFilePath) {
      const normalized = normalizeRelativeSourcePath(rawFilePath);
      if (!normalized) {
        throw new MeshValidationError(
          `Invalid arguments for op_sealed_source_read: filePath "${rawFilePath}" must stay inside sealed source`,
        );
      }
      paths = [normalized];
    }
    let snapshot;
    try {
      snapshot = await sealedStore.readSealedSourceFiles(genId, paths ? { paths } : {});
    } catch (err) {
      throw new MeshValidationError(
        `op_sealed_source_read rejected: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (paths && snapshot.files.length === 0) {
      throw new MeshValidationError(
        `op_sealed_source_read rejected: source file "${paths[0]}" not found in sealed generation "${genId}"`,
      );
    }
    const listOnly = args.listOnly === true;
    return {
      ok: true,
      genId,
      referenceLatencyUs: sealedRef.referenceLatencyUs ?? null,
      disasmStatus: sealedRef.disasmStatus,
      listOnly,
      files: snapshot.files,
      contents: listOnly ? {} : snapshot.contents,
      truncated: listOnly ? false : snapshot.truncated,
    };
  }

  // -------------------------------------------------------------------------
  // op_rag_query
  // -------------------------------------------------------------------------

  private normalizeRagKind(kind: unknown): 'static_specs' | 'refactor_cases' | 'anti_patterns' | 'hw_mechanisms' | 'all' {
    const raw = nonEmptyString(kind)?.toLowerCase();
    if (!raw || raw === 'all') return 'all';
    if (raw === 'static_specs' || raw === 'static-specs' || raw === 'specs' || raw === 'spec') {
      return 'static_specs';
    }
    if (
      raw === 'refactor_cases' ||
      raw === 'refactor-cases' ||
      raw === 'refactor' ||
      raw === 'cases'
    ) {
      return 'refactor_cases';
    }
    if (raw === 'anti_patterns' || raw === 'anti-patterns' || raw === 'antipatterns') {
      return 'anti_patterns';
    }
    if (
      raw === 'hw_mechanisms' ||
      raw === 'hw-mechanisms' ||
      raw === 'mechanisms' ||
      raw === 'hw_kb' ||
      raw === 'hw-kb'
    ) {
      return 'hw_mechanisms';
    }
    throw new MeshValidationError(
      `Invalid arguments for op_rag_query: unknown kind "${String(kind)}" (expected static_specs|refactor_cases|anti_patterns|hw_mechanisms|all)`,
    );
  }

  private async ragQuery(member: ProjectMember, args: Record<string, unknown>): Promise<unknown> {
    const engine = this.runtime.ragEngine;
    if (!engine) {
      throw new MeshUnavailableError('RAG engine is not configured in the mesh operator runtime');
    }
    const kinds = Array.isArray(args.kind)
      ? args.kind.map((entry) => this.normalizeRagKind(entry))
      : [this.normalizeRagKind(args.kind)];
    const queryText = nonEmptyString(args.query) ?? nonEmptyString(args.queryText) ?? '';
    const topK = positiveInt(args.topK);
    const operatorCategory = nonEmptyString(args.operatorCategory);
    const targetSoc = nonEmptyString(args.targetSoc) ?? this.runtime.taskMeta.environment.npuDeviceName;
    const cannVersion = nonEmptyString(args.cannVersion) ?? this.runtime.taskMeta.environment.cannVersion;
    const operatorName = nonEmptyString(args.operatorName) ?? this.runtime.taskMeta.operatorName;
    const dominantUnit =
      args.dominantUnit === 'cube' || args.dominantUnit === 'vector' ? args.dominantUnit : undefined;
    const bottleneckType = nonEmptyString(args.bottleneckType);
    const kernelLanguage = nonEmptyString(args.kernelLanguage);
    const needsQueryText = kinds.some((kind) => kind !== 'hw_mechanisms');
    if (needsQueryText && queryText.trim().length === 0) {
      throw new MeshValidationError(
        'Invalid arguments for op_rag_query: non-empty query is required',
      );
    }
    const results: Record<string, unknown> = {};
    const requested = new Set(
      kinds.includes('all')
        ? (['static_specs', 'refactor_cases', 'anti_patterns', 'hw_mechanisms'] as const)
        : kinds,
    );
    if (requested.has('static_specs')) {
      if (typeof engine.queryStaticSpecs !== 'function') {
        throw new MeshUnavailableError('RAG engine does not support queryStaticSpecs');
      }
      results.staticSpecs = await engine.queryStaticSpecs({
        queryText: queryText || operatorName,
        ...(operatorCategory ? { operatorCategory } : {}),
        ...(Array.isArray(args.dtypes) ? { dtypes: args.dtypes as never } : {}),
        ...(topK !== undefined ? { topK } : {}),
        ...(targetSoc ? { targetSoc } : {}),
        ...(cannVersion ? { cannVersion } : {}),
        ...(kernelLanguage ? { kernelLanguage } : {}),
      });
    }
    if (requested.has('refactor_cases')) {
      if (typeof engine.queryRefactorCases !== 'function') {
        throw new MeshUnavailableError('RAG engine does not support queryRefactorCases');
      }
      results.refactorCases = await engine.queryRefactorCases({
        queryText: queryText || operatorName,
        ...(operatorCategory ? { operatorCategory } : {}),
        ...(dominantUnit ? { dominantUnit } : {}),
        ...(bottleneckType ? { bottleneckType: bottleneckType as never } : {}),
        ...(topK !== undefined ? { topK } : {}),
        ...(typeof args.includeAntiPatterns === 'boolean'
          ? { includeAntiPatterns: args.includeAntiPatterns }
          : {}),
        ...(targetSoc ? { targetSoc } : {}),
        ...(cannVersion ? { cannVersion } : {}),
        ...(kernelLanguage ? { kernelLanguage } : {}),
      });
    }
    if (requested.has('anti_patterns')) {
      if (typeof engine.queryAntiPatterns !== 'function') {
        throw new MeshUnavailableError('RAG engine does not support queryAntiPatterns');
      }
      results.antiPatterns = await engine.queryAntiPatterns({
        queryText: queryText || operatorName,
        operatorName,
        ...(operatorCategory ? { operatorCategory } : {}),
        ...(dominantUnit ? { dominantUnit } : {}),
        ...(bottleneckType ? { bottleneckType: bottleneckType as never } : {}),
        ...(nonEmptyString(args.failureClass)
          ? { failureClass: nonEmptyString(args.failureClass) as never }
          : {}),
        ...(topK !== undefined ? { topK } : {}),
        ...(targetSoc ? { targetSoc } : {}),
        ...(cannVersion ? { cannVersion } : {}),
        ...(kernelLanguage ? { kernelLanguage } : {}),
      });
    }
    if (requested.has('hw_mechanisms')) {
      if (typeof engine.queryMechanisms !== 'function') {
        throw new MeshUnavailableError('RAG engine does not support queryMechanisms');
      }
      results.hwMechanisms = await engine.queryMechanisms({
        ...(nonEmptyString(args.arch) ? { arch: nonEmptyString(args.arch) } : {}),
        ...(nonEmptyString(args.soc) ? { soc: nonEmptyString(args.soc) } : {}),
        ...(nonEmptyString(args.cannVersion) ? { cannVersion: nonEmptyString(args.cannVersion) } : {}),
        ...(nonEmptyString(args.symptom) ? { symptom: nonEmptyString(args.symptom) } : {}),
        ...(topK !== undefined ? { topK } : {}),
      });
    }
    const singleKind = kinds.length === 1 && kinds[0] !== 'all' ? kinds[0] : undefined;
    if (singleKind) {
      const key =
        singleKind === 'static_specs'
          ? 'staticSpecs'
          : singleKind === 'refactor_cases'
            ? 'refactorCases'
            : singleKind === 'anti_patterns'
              ? 'antiPatterns'
              : 'hwMechanisms';
      const hits = results[key];
      return {
        enabled: engine.enabled ?? true,
        kind: singleKind,
        hits,
        count: Array.isArray(hits) ? hits.length : 0,
      };
    }
    return {
      enabled: engine.enabled ?? true,
      kind: 'all',
      results,
      member: member.agentId,
    };
  }

  // -------------------------------------------------------------------------
  // op_rag_record
  // -------------------------------------------------------------------------

  private normalizeRagRecordKind(
    kind: unknown,
    draft: Record<string, unknown>,
  ): 'refactor_experience' | 'anti_pattern' {
    const raw = nonEmptyString(kind)?.toLowerCase().replace(/-/g, '_');
    if (!raw) {
      if ('symptom' in draft || 'attemptedChange' in draft || 'rootCause' in draft) {
        return 'anti_pattern';
      }
      return 'refactor_experience';
    }
    if (
      ['refactor_experience', 'refactor_experiences', 'refactor', 'experience', 'refactor_case'].includes(
        raw,
      )
    ) {
      return 'refactor_experience';
    }
    if (['anti_pattern', 'anti_patterns', 'antipattern', 'antipatterns', 'anti'].includes(raw)) {
      return 'anti_pattern';
    }
    throw new MeshValidationError(
      `Invalid arguments for op_rag_record: unknown kind "${String(kind)}" (expected refactor_experience|anti_pattern)`,
    );
  }

  private async ragRecord(
    member: ProjectMember,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const engine = this.runtime.ragEngine;
    if (!engine) {
      throw new MeshUnavailableError('RAG engine is not configured in the mesh operator runtime');
    }
    const rawDraft = isRecord(args.draft)
      ? args.draft
      : isRecord(args.experience)
        ? args.experience
        : isRecord(args.antiPattern)
          ? args.antiPattern
          : args;
    const kind = this.normalizeRagRecordKind(args.kind, rawDraft);
    const meta = this.runtime.taskMeta;
    let contract: FrozenSpecContract | undefined;
    try {
      contract = (await this.loadEffectiveContract()).contract;
    } catch {
      contract = undefined;
    }
    const kernelLanguage =
      nonEmptyString(rawDraft.kernelLanguage) ??
      nonEmptyString(args.kernelLanguage) ??
      this.kernelLanguageOf(contract);
    const targetSoc =
      nonEmptyString(rawDraft.targetSoc) ??
      nonEmptyString(args.targetSoc) ??
      this.targetSoc();
    const cannVersion =
      nonEmptyString(rawDraft.cannVersion) ??
      nonEmptyString(args.cannVersion) ??
      this.cannVersion();
    const candidateId =
      nonEmptyString(rawDraft.candidateId) ??
      nonEmptyString(rawDraft.candidateRef) ??
      nonEmptyString(args.candidateId) ??
      nonEmptyString(args.candidateRef);
    const candidate = candidateId ? this.store.getCandidate(candidateId) : undefined;
    const taskId = nonEmptyString(rawDraft.taskId) ?? meta.taskId;
    const operatorName =
      nonEmptyString(rawDraft.operatorName) ?? nonEmptyString(args.operatorName) ?? meta.operatorName;
    const operatorCategory =
      nonEmptyString(rawDraft.operatorCategory) ??
      nonEmptyString(args.operatorCategory) ??
      contract?.operatorCategory;
    const operationIdOverride =
      nonEmptyString(args.operationId) ?? nonEmptyString(rawDraft.operationId);
    const reason = nonEmptyString(args.reason) ?? 'manual_record';
    const base: Record<string, unknown> = { ...rawDraft };
    delete base.kind;
    delete base.draft;
    delete base.reason;
    delete base.candidateId;
    delete base.candidateRef;

    if (kind === 'refactor_experience') {
      const refactorAction =
        nonEmptyString(base.refactorAction) ??
        nonEmptyString(base.hypothesis) ??
        nonEmptyString(base.notes) ??
        nonEmptyString(base.title) ??
        `优化 ${operatorName} 的 ${nonEmptyString(base.initialBottleneck) ?? candidate?.bottleneckType ?? 'balanced'} 瓶颈`;
      const architectureSummary =
        nonEmptyString(base.architectureSummary) ??
        nonEmptyString(base.notes) ??
        refactorAction;
      const operationId =
        operationIdOverride ??
        (() => {
          const core = [
            taskId,
            operatorName,
            refactorAction,
            nonEmptyString(base.inputShapeSummary) ?? '',
            architectureSummary,
            nonEmptyString(base.initialBottleneck) ?? '',
            candidateId ?? '',
          ].join('|');
          return `mesh|manual|${this.store.projectId}|${kind}|${sha256Hex(core).slice(0, 16)}`;
        })();
      const payload: Record<string, unknown> = {
        ...base,
        taskId,
        operatorName,
        operatorCategory: operatorCategory ?? 'general',
        inputShapeSummary:
          nonEmptyString(base.inputShapeSummary) ??
          (contract ? this.describeInputShapes(contract) : `${operatorName} input`),
        initialBottleneck:
          nonEmptyString(base.initialBottleneck) ?? candidate?.bottleneckType ?? 'balanced',
        refactorAction,
        architectureSummary,
        kernelLanguage,
        tags: mergeTagList(base.tags, ['manual', kernelLanguage]),
        operationId,
        ...(targetSoc ? { targetSoc } : {}),
        ...(cannVersion ? { cannVersion } : {}),
        ...(candidateId ? { candidateRef: candidateId } : {}),
      };
      if (engine.enabled === false || meta.config.enableRag === false) {
        return {
          ok: false,
          recorded: false,
          disabled: true,
          kind,
          collection: 'refactor_experiences',
          operationId,
          reason: 'rag_disabled',
        };
      }
      if (!engine.recordRefactorExperience) {
        throw new MeshUnavailableError('RAG engine does not support recordRefactorExperience');
      }
      const etaHwAfter = nonNegativeNumber(base.etaHwAfter);
      const speedupVsVendor = positiveNumber(base.speedupVsVendor);
      const deviceSpeedupVsBase = positiveNumber(base.deviceSpeedupVsBase);
      const gainOpt = positiveNumber(base.gainOpt);
      const speedupVsBase = positiveNumber(base.speedupVsBase);
      const qualityVerdict = evaluateRefactorExperienceQuality({
        refactorAction,
        architectureSummary,
        ...(etaHwAfter !== undefined ? { etaHwAfter } : {}),
        ...(speedupVsVendor !== undefined ? { speedupVsVendor } : {}),
        ...(deviceSpeedupVsBase !== undefined ? { deviceSpeedupVsBase } : {}),
        ...(gainOpt !== undefined ? { gainOpt } : {}),
        ...(speedupVsBase !== undefined ? { speedupVsBase } : {}),
      });
      if (!qualityVerdict.accepted) {
        return {
          ok: false,
          recorded: false,
          rejectedByQualityGate: true,
          kind,
          code: qualityVerdict.code ?? 'low_information',
          reason: qualityVerdict.reason ?? 'RAG quality gate rejected this entry',
        };
      }
      const doc = await engine.recordRefactorExperience(payload as never);
      const eventEmitted = this.recordRagEvent({
        collection: 'refactor_experiences',
        docId: doc.id,
        title: doc.title,
        reason,
        agentId: member.agentId,
        ...(candidateId ? { candidateId } : {}),
      });
      return {
        ok: true,
        recorded: true,
        kind,
        collection: 'refactor_experiences',
        doc,
        document: doc,
        docId: doc.id,
        title: doc.title,
        operationId,
        eventEmitted,
        ...(candidateId ? { candidateId } : {}),
      };
    }

    const symptom =
      nonEmptyString(base.symptom) ??
      nonEmptyString(base.title) ??
      nonEmptyString(base.notes) ??
      `实验失败/负优化（${operatorName}）`;
    const attemptedChange =
      nonEmptyString(base.attemptedChange) ??
      nonEmptyString(base.hypothesis) ??
      nonEmptyString(base.attempt) ??
      symptom;
    const rootCause =
      nonEmptyString(base.rootCause) ??
      nonEmptyString(base.notes) ??
      nonEmptyString(base.hypothesis) ??
      `未明确的失败根因：${symptom}`;
    const branchId =
      nonEmptyString(base.branchId) ??
      candidate?.branchId ??
      `mesh/${this.store.projectId}/${member.agentId}`;
    const operationId =
      operationIdOverride ??
      (() => {
        const core = [taskId, branchId, symptom, attemptedChange, rootCause, candidateId ?? ''].join('|');
        return `mesh|manual|${this.store.projectId}|${kind}|${sha256Hex(core).slice(0, 16)}`;
      })();
    const payload: Record<string, unknown> = {
      ...base,
      taskId,
      branchId,
      symptom,
      attemptedChange,
      rootCause,
      operatorName,
      kernelLanguage,
      tags: mergeTagList(base.tags, ['manual', kernelLanguage]),
      operationId,
      ...(operatorCategory ? { operatorCategory } : {}),
      ...(nonEmptyString(base.bottleneckType) || candidate?.bottleneckType
        ? { bottleneckType: nonEmptyString(base.bottleneckType) ?? candidate?.bottleneckType }
        : {}),
      ...(targetSoc ? { targetSoc } : {}),
      ...(cannVersion ? { cannVersion } : {}),
      ...(candidateId ? { candidateRef: candidateId } : {}),
    };
    if (engine.enabled === false || meta.config.enableRag === false) {
      return {
        ok: false,
        recorded: false,
        disabled: true,
        kind,
        collection: 'anti_patterns',
        operationId,
        reason: 'rag_disabled',
      };
    }
    if (!engine.recordAntiPattern) {
      throw new MeshUnavailableError('RAG engine does not support recordAntiPattern');
    }
    const explicitRemediation = nonEmptyString(base.remediation);
    const antiQualityVerdict = evaluateAntiPatternQuality({
      symptom,
      attemptedChange,
      rootCause,
      ...(explicitRemediation !== undefined ? { remediation: explicitRemediation } : {}),
      ...(base.failureSource === 'candidate' || base.failureSource === 'tool'
        ? { failureSource: base.failureSource }
        : {}),
    });
    if (!antiQualityVerdict.accepted) {
      return {
        ok: false,
        recorded: false,
        rejectedByQualityGate: true,
        kind,
        code: antiQualityVerdict.code ?? 'low_information',
        reason: antiQualityVerdict.reason ?? 'RAG quality gate rejected this entry',
      };
    }
    const doc = await engine.recordAntiPattern(payload as never);
    const eventEmitted = this.recordRagEvent({
      collection: 'anti_patterns',
      docId: doc.id,
      title: doc.title,
      reason,
      agentId: member.agentId,
      ...(candidateId ? { candidateId } : {}),
    });
    return {
      ok: true,
      recorded: true,
      kind,
      collection: 'anti_patterns',
      doc,
      document: doc,
      docId: doc.id,
      title: doc.title,
      operationId,
      eventEmitted,
      ...(candidateId ? { candidateId } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // op_leaderboard
  // -------------------------------------------------------------------------

  private async leaderboard(
    _member: ProjectMember,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const requestedSpec = positiveInt(args.specVersion);
    const latestSpec = this.store.getLatestSpecVersion();
    const specVersion = requestedSpec ?? latestSpec?.version;
    const list = this.store.listCandidates(
      specVersion !== undefined ? { specVersion } : {},
    );
    const hasDeviceLatency = list.some((candidate) => candidate.deviceLatencyUs !== undefined);
    const sorted = [...list].sort((a, b) => {
      if (hasDeviceLatency) {
        const aDevice = a.deviceLatencyUs;
        const bDevice = b.deviceLatencyUs;
        if (aDevice !== undefined && bDevice !== undefined) {
          if (aDevice !== bDevice) return aDevice - bDevice;
          return a.candidateId.localeCompare(b.candidateId);
        }
        if (aDevice !== undefined) return -1;
        if (bDevice !== undefined) return 1;
      }
      if (a.medianLatencyUs !== undefined && b.medianLatencyUs !== undefined) {
        if (a.medianLatencyUs !== b.medianLatencyUs) {
          return a.medianLatencyUs - b.medianLatencyUs;
        }
        return a.candidateId.localeCompare(b.candidateId);
      }
      if (a.medianLatencyUs !== undefined) return -1;
      if (b.medianLatencyUs !== undefined) return 1;
      return a.createdAt.localeCompare(b.createdAt) || a.candidateId.localeCompare(b.candidateId);
    });
    const withLineage = (candidate: MeshCandidateRecord) => ({
      ...candidate,
      hostEventMedianUs: candidate.medianLatencyUs,
      latencyMetricLabel:
        candidate.deviceLatencyUs !== undefined
          ? 'device_task_duration_us'
          : 'host_event_median_us',
      lineage: {
        ...(candidate.parentCandidateId ? { parentCandidateId: candidate.parentCandidateId } : {}),
        ...(candidate.hypothesis ? { hypothesis: candidate.hypothesis } : {}),
        ...(candidate.iterationLayer ? { iterationLayer: candidate.iterationLayer } : {}),
      },
    });
    const leaderboard = sorted.map((candidate, index) => ({
      rank: index + 1,
      isBest:
        index === 0 &&
        (hasDeviceLatency
          ? candidate.deviceLatencyUs !== undefined
          : candidate.medianLatencyUs !== undefined),
      ...withLineage(candidate),
    }));
    const deadEnds = list.filter((candidate) => candidate.statusTag === 'dead_end').map(withLineage);
    const windowW =
      positiveInt(args.stagnationWindowW) ??
      positiveInt(args.windowW) ??
      positiveInt(this.runtime.taskMeta.config.stagnationWindowW) ??
      3;
    const rawThreshold = args.minGainThreshold;
    const minGainThreshold =
      typeof rawThreshold === 'number' && Number.isFinite(rawThreshold) && rawThreshold >= 0
        ? rawThreshold
        : 0.03;
    const stagnation = this.store.getStagnationSummary({
      ...(specVersion !== undefined ? { specVersion } : {}),
      windowW,
      minGainThreshold,
    });
    const verifiedCount = list.filter(
      (candidate) => candidate.verifyOk && candidate.antiCheatClean,
    ).length;
    return {
      ok: true,
      ...(specVersion !== undefined ? { specVersion } : {}),
      latencyBasis: hasDeviceLatency ? 'device' : 'host',
      leaderboard,
      candidates: leaderboard,
      falsified: deadEnds,
      deadEnds,
      stagnation,
      counts: {
        total: list.length,
        verified: verifiedCount,
        falsified: deadEnds.length,
        deadEnd: deadEnds.length,
      },
    };
  }

  // -------------------------------------------------------------------------
  // op_experiment_annotate
  // -------------------------------------------------------------------------

  private async experimentAnnotate(
    member: ProjectMember,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const candidateId =
      nonEmptyString(args.candidateId) ?? nonEmptyString(args.candidate);
    if (!candidateId) {
      throw new MeshValidationError(
        'Invalid arguments for op_experiment_annotate: non-empty candidateId is required',
      );
    }
    const existing = this.store.getCandidate(candidateId);
    if (!existing) {
      throw new MeshValidationError(
        `op_experiment_annotate rejected: candidate "${candidateId}" not found`,
      );
    }
    const patch: MeshCandidatePatch = {};
    if ('parentCandidateId' in args) {
      const raw = args.parentCandidateId;
      patch.parentCandidateId =
        raw === null || raw === '' ? undefined : nonEmptyString(raw);
    }
    if ('hypothesis' in args) {
      const raw = args.hypothesis;
      patch.hypothesis = raw === null || raw === '' ? undefined : nonEmptyString(raw);
    }
    if ('iterationLayer' in args) {
      const raw = args.iterationLayer;
      patch.iterationLayer =
        raw === null || raw === undefined || raw === ''
          ? undefined
          : this.parseIterationLayerValue(raw, 'op_experiment_annotate');
    }
    if ('statusTag' in args) {
      const raw = args.statusTag;
      if (raw === null || raw === undefined || raw === '') {
        patch.statusTag = undefined;
      } else {
        const parsed = MeshCandidateStatusTagSchema.safeParse(raw);
        if (!parsed.success) {
          throw new MeshValidationError(
            'Invalid arguments for op_experiment_annotate: statusTag must be one of active|promising|dead_end|delivered',
          );
        }
        patch.statusTag = parsed.data;
      }
    }
    if ('notes' in args) {
      const raw = args.notes;
      patch.notes = raw === null || raw === '' ? undefined : nonEmptyString(raw);
    }
    if (Object.keys(patch).length === 0) {
      throw new MeshValidationError(
        'Invalid arguments for op_experiment_annotate: provide at least one of parentCandidateId|hypothesis|iterationLayer|statusTag|notes',
      );
    }
    const updated = this.store.updateCandidate(candidateId, patch);
    let ragRecorded: RecordedRagInfo | undefined;
    let ragDocument: unknown;
    let ragSkipped: { code: string; reason: string } | undefined;
    const deadEndReason = nonEmptyString(updated.notes) ?? nonEmptyString(updated.hypothesis);
    if (
      updated.statusTag === 'dead_end' &&
      deadEndReason !== undefined &&
      this.ragAvailable() &&
      this.runtime.ragEngine?.recordAntiPattern
    ) {
      const operationId = `mesh|anti-deadend|${this.store.projectId}|${candidateId}`;
      const targetSoc = this.targetSoc();
      const cannVersion = this.cannVersion();
      const hypothesisText = nonEmptyString(updated.hypothesis) ?? deadEndReason;
      const symptom = truncateText(`死路候选 ${candidateId}：${hypothesisText}`, 500);
      const attemptedChange = truncateText(hypothesisText, 600);
      const rootCause = truncateText(deadEndReason, 600);
      const qualityVerdict = evaluateAntiPatternQuality({
        symptom,
        attemptedChange,
        rootCause,
      });
      if (!qualityVerdict.accepted) {
        ragSkipped = {
          code: qualityVerdict.code ?? 'low_information',
          reason: qualityVerdict.reason ?? 'RAG quality gate rejected dead_end entry',
        };
      } else {
        try {
          const doc = await this.runtime.ragEngine.recordAntiPattern({
            taskId: this.runtime.taskMeta.taskId,
            branchId: updated.branchId,
            ...(this.runtime.taskMeta.config.kernelLanguage
              ? { kernelLanguage: updated.kernelLanguage }
              : {}),
            failureClass: 'perf_regression',
            symptom,
            attemptedChange,
            rootCause,
            remediation: truncateText(`避免重复死路方向：${deadEndReason}`, 500),
            tags: mergeTagList(['mesh', 'auto', 'dead_end', 'experiment_annotate'], [
              updated.kernelLanguage,
            ]),
            operatorName: this.runtime.taskMeta.operatorName,
            operatorCategory: undefined,
            ...(updated.bottleneckType ? { bottleneckType: updated.bottleneckType } : {}),
            ...(targetSoc ? { targetSoc } : {}),
            ...(cannVersion ? { cannVersion } : {}),
            operationId,
            originStage: 'stage2',
            candidateRef: candidateId,
          } as never);
          ragDocument = doc;
          const eventEmitted = this.recordRagEvent({
            collection: 'anti_patterns',
            docId: doc.id,
            title: doc.title,
            reason: 'dead_end',
            agentId: member.agentId,
            candidateId,
          });
          ragRecorded = {
            collection: 'anti_patterns',
            docId: doc.id,
            title: doc.title,
            operationId,
            eventEmitted,
          };
        } catch {
          ragRecorded = undefined;
        }
      }
    }
    return {
      ok: true,
      candidate: updated,
      ...(ragRecorded ? { ragRecorded } : {}),
      ...(ragDocument ? { ragDocument } : {}),
      ...(ragSkipped ? { ragSkipped } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // op_candidate_diff
  // -------------------------------------------------------------------------

  private summarizeCandidateForDiff(candidate: MeshCandidateRecord, includeLineage: boolean) {
    return {
      candidateId: candidate.candidateId,
      agentId: candidate.agentId,
      specVersion: candidate.specVersion,
      kernelLanguage: candidate.kernelLanguage,
      buildOk: candidate.buildOk,
      verifyOk: candidate.verifyOk,
      antiCheatClean: candidate.antiCheatClean,
      ...(candidate.medianLatencyUs !== undefined
        ? { medianLatencyUs: candidate.medianLatencyUs, hostEventMedianUs: candidate.medianLatencyUs }
        : {}),
      ...(candidate.deviceLatencyUs !== undefined
        ? { deviceLatencyUs: candidate.deviceLatencyUs }
        : {}),
      latencyMetricLabel:
        candidate.deviceLatencyUs !== undefined
          ? 'device_task_duration_us'
          : 'host_event_median_us',
      ...(candidate.speedupVsBase !== undefined ? { speedupVsBase: candidate.speedupVsBase } : {}),
      ...(candidate.ratioVsSealedRef !== undefined
        ? { ratioVsSealedRef: candidate.ratioVsSealedRef }
        : {}),
      ...(candidate.bottleneckType ? { bottleneckType: candidate.bottleneckType } : {}),
      ...(candidate.disasmVerdict ? { disasmVerdict: candidate.disasmVerdict } : {}),
      ...(candidate.sealedGenId ? { sealedGenId: candidate.sealedGenId } : {}),
      ...(includeLineage
        ? {
            fidelityTier: candidate.fidelityTier,
            iterationLayer: candidate.iterationLayer,
            statusTag: candidate.statusTag,
            parentCandidateId: candidate.parentCandidateId,
            hypothesis: candidate.hypothesis,
          }
        : {}),
    };
  }

  private async buildSourceDiff(
    candidateA: MeshCandidateRecord,
    candidateB: MeshCandidateRecord,
  ): Promise<{
    included: boolean;
    templateId: string;
    files: Array<{
      path: string;
      change: 'added' | 'removed' | 'modified';
      linesAdded: number;
      linesRemoved: number;
      excerpt: string;
    }>;
    summary: string;
    truncated?: boolean;
    reason?: string;
  }> {
    if (this.template.id === 'forgekernel-blackbox') {
      return {
        included: false,
        templateId: this.template.id,
        files: [],
        summary: 'forgekernel-blackbox 隔离：仅返回指标与无源码反汇编画像对比，不返回源码 diff。',
        reason: 'isolated_member_blackbox',
      };
    }
    const memberA = this.store.getMember(candidateA.agentId);
    const memberB = this.store.getMember(candidateB.agentId);
    const worktreeA = memberA?.worktreePath;
    const worktreeB = memberB?.worktreePath;
    if (!worktreeA || !worktreeB) {
      return {
        included: true,
        templateId: this.template.id,
        files: [],
        summary: '候选工作区路径不可用，未能生成源码 diff 摘要。',
      };
    }
    const allA = await collectWorktreeTextFiles(worktreeA);
    const allB = await collectWorktreeTextFiles(worktreeB);
    const isCoreSource = (rel: string): boolean => {
      const base = path.posix.basename(rel);
      if (base === 'golden_reference.py' || base === 'test_cases.json') return false;
      return SOURCE_DIFF_EXTENSIONS.has(path.posix.extname(rel).toLowerCase());
    };
    const paths = Array.from(new Set([...Object.keys(allA), ...Object.keys(allB)]))
      .filter(isCoreSource)
      .sort();
    const files = [];
    let truncated = false;
    for (const rel of paths) {
      const a = allA[rel];
      const b = allB[rel];
      if (a === b) continue;
      if (files.length >= 12) {
        truncated = true;
        break;
      }
      files.push(summarizeSourceDiff(rel, a, b));
    }
    const added = files.filter((entry) => entry.change === 'added').length;
    const removed = files.filter((entry) => entry.change === 'removed').length;
    const modified = files.filter((entry) => entry.change === 'modified').length;
    const summary =
      files.length === 0
        ? '两候选核心源码文件无差异。'
        : `${files.length} 个核心源码文件有差异（新增 ${added} / 删除 ${removed} / 修改 ${modified}）${truncated ? '，已截断' : ''}。`;
    return {
      included: true,
      templateId: this.template.id,
      files,
      summary,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  private async candidateDiff(
    _member: ProjectMember,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const idA =
      nonEmptyString(args.candidateA) ??
      nonEmptyString(args.candidateIdA) ??
      nonEmptyString(args.a) ??
      nonEmptyString(args.baseCandidateId);
    if (!idA) {
      throw new MeshValidationError(
        'Invalid arguments for op_candidate_diff: non-empty candidateA is required',
      );
    }
    const candidateA = this.store.getCandidate(idA);
    if (!candidateA) {
      throw new MeshValidationError(
        `op_candidate_diff rejected: candidate "${idA}" not found`,
      );
    }
    const idB =
      nonEmptyString(args.candidateB) ??
      nonEmptyString(args.candidateIdB) ??
      nonEmptyString(args.b) ??
      nonEmptyString(args.targetCandidateId);
    let candidateB: MeshCandidateRecord | undefined;
    if (idB) {
      candidateB = this.store.getCandidate(idB);
      if (!candidateB) {
        throw new MeshValidationError(
          `op_candidate_diff rejected: candidate "${idB}" not found`,
        );
      }
    } else {
      const sameSpec = this.store
        .listCandidates({ specVersion: candidateA.specVersion })
        .filter((entry) => entry.candidateId !== candidateA.candidateId);
      const best = this.store.getBestCandidate(candidateA.specVersion);
      candidateB =
        best && best.candidateId !== candidateA.candidateId
          ? best
          : [...sameSpec]
              .filter((entry) => entry.medianLatencyUs !== undefined)
              .sort(
                (x, y) =>
                  (x.medianLatencyUs ?? Number.POSITIVE_INFINITY) -
                  (y.medianLatencyUs ?? Number.POSITIVE_INFINITY),
              )[0] ?? sameSpec.at(-1);
    }
    if (!candidateB) {
      throw new MeshValidationError(
        'op_candidate_diff rejected: candidateB omitted but no other candidate is available as current best',
      );
    }
    const useDeviceDelta =
      candidateA.deviceLatencyUs !== undefined && candidateB.deviceLatencyUs !== undefined;
    const latencyBasis: 'device' | 'host' | undefined = useDeviceDelta
      ? 'device'
      : candidateA.medianLatencyUs !== undefined && candidateB.medianLatencyUs !== undefined
        ? 'host'
        : undefined;
    const deltaLatencyA = useDeviceDelta
      ? candidateA.deviceLatencyUs
      : candidateA.medianLatencyUs;
    const deltaLatencyB = useDeviceDelta
      ? candidateB.deviceLatencyUs
      : candidateB.medianLatencyUs;
    const latencyDeltaUs =
      deltaLatencyA !== undefined && deltaLatencyB !== undefined
        ? deltaLatencyB - deltaLatencyA
        : undefined;
    const speedupRatio =
      deltaLatencyA !== undefined && deltaLatencyB !== undefined && deltaLatencyB > 0
        ? deltaLatencyA / deltaLatencyB
        : undefined;
    const bottleneck = {
      a: candidateA.bottleneckType,
      b: candidateB.bottleneckType,
      candidateA: candidateA.bottleneckType,
      candidateB: candidateB.bottleneckType,
      changed: candidateA.bottleneckType !== candidateB.bottleneckType,
    };
    const disasmVerdict = {
      a: candidateA.disasmVerdict,
      b: candidateB.disasmVerdict,
      candidateA: candidateA.disasmVerdict,
      candidateB: candidateB.disasmVerdict,
      changed: candidateA.disasmVerdict !== candidateB.disasmVerdict,
    };
    const blackbox = this.template.id === 'forgekernel-blackbox';
    const isolated = blackbox && isIsolatedWorkerAgent(_member);
    const includeLineage = !blackbox;
    const sourceDiff = await this.buildSourceDiff(candidateA, candidateB);
    const summaryA = this.summarizeCandidateForDiff(candidateA, includeLineage);
    const summaryB = this.summarizeCandidateForDiff(candidateB, includeLineage);
    const metrics = {
      latencyDeltaUs,
      speedupRatio,
      bottleneck,
      disasmVerdict,
      latencyBasis,
      medianLatencyUs: {
        a: candidateA.medianLatencyUs,
        b: candidateB.medianLatencyUs,
      },
      deviceLatencyUs: {
        a: candidateA.deviceLatencyUs,
        b: candidateB.deviceLatencyUs,
      },
      speedupVsBase: {
        a: candidateA.speedupVsBase,
        b: candidateB.speedupVsBase,
      },
    };
    return {
      ok: true,
      candidateA: summaryA,
      candidateB: summaryB,
      a: summaryA,
      b: summaryB,
      latencyDeltaUs,
      speedupRatio,
      ...(latencyBasis ? { latencyBasis } : {}),
      bottleneck,
      disasmVerdict,
      metrics,
      diffScope: blackbox ? 'metrics_and_disasm_only' : 'metrics_disasm_source',
      ...(blackbox ? { isolated } : {}),
      sourceDiff,
    };
  }

  // -------------------------------------------------------------------------
  // op_branch_promote
  // -------------------------------------------------------------------------

  private async branchPromote(
    member: ProjectMember,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const sourceGenIdInput = nonEmptyString(args.sourceGenId);
    const blackbox = this.template.id === 'forgekernel-blackbox';
    const callerCaps = resolveMemberCapabilities(member);
    const callerIsolated =
      blackbox && (isIsolatedWorkerAgent(member) || callerCaps.isolationLevel === 'blackbox');
    if (sourceGenIdInput) {
      if (blackbox && callerIsolated) {
        throw new MeshStoreError(
          'FORBIDDEN',
          `FORBIDDEN: op_branch_promote rejected: isolated member "@${member.agentId}" cannot pull sealed source from generation "${sourceGenIdInput}" under forgekernel-blackbox`,
        );
      }
      return this.branchPromoteFromSealedGeneration(member, sourceGenIdInput, args);
    }
    const sourceCandidateId = nonEmptyString(args.sourceCandidateId);
    const sourceAgentInput = nonEmptyString(args.sourceAgentId);
    if (!sourceCandidateId && !sourceAgentInput) {
      throw new MeshValidationError(
        'op_branch_promote rejected: sourceCandidateId or sourceAgentId is required',
      );
    }
    let sourceCandidate: MeshCandidateRecord | undefined;
    if (sourceCandidateId) {
      sourceCandidate = this.store.getCandidate(sourceCandidateId);
      if (!sourceCandidate) {
        throw new MeshValidationError(
          `op_branch_promote rejected: candidate "${sourceCandidateId}" not found`,
        );
      }
    }
    const sourceAgentId = sourceCandidate?.agentId ?? sourceAgentInput!;
    if (blackbox && callerIsolated && sourceAgentId !== member.agentId) {
      throw new MeshStoreError(
        'FORBIDDEN',
        `FORBIDDEN: op_branch_promote rejected: isolated member "@${member.agentId}" cannot pull source from another member "@${sourceAgentId}" under forgekernel-blackbox`,
      );
    }
    const sourceMember = this.store.getMember(sourceAgentId);
    if (!sourceMember) {
      throw new MeshNotFoundError(
        `op_branch_promote rejected: source member "@${sourceAgentId}" not found`,
      );
    }
    if (blackbox && callerIsolated && sourceCandidate && sourceCandidate.antiCheatClean !== true) {
      throw new MeshStoreError(
        'FORBIDDEN',
        `FORBIDDEN: op_branch_promote rejected: source candidate "${sourceCandidate.candidateId}" did not pass anti-cheat scan (antiCheatClean !== true)`,
      );
    }
    let sourceRoot: string;
    try {
      sourceRoot = await fs.realpath(sourceMember.worktreePath);
    } catch {
      throw new MeshValidationError(
        `op_branch_promote rejected: source workspace for "@${sourceAgentId}" is unavailable`,
      );
    }
    await fs.mkdir(member.worktreePath, { recursive: true });
    const targetRoot = await fs.realpath(member.worktreePath);

    const deniedEntries = (member.permissions.deniedReadPaths ?? []).map((entry) =>
      entry.replace(/\\/g, '/').replace(/\/+$/, ''),
    );
    const deniedGlobRegexes = (member.permissions.deniedGlobs ?? []).map((glob) =>
      globPatternToRegExp(glob),
    );
    const hitsIsolationBoundary = (relPath: string, absPath: string): boolean => {
      const segments = relPath.split('/');
      if (
        segments.some(
          (segment) => segment === 'frozen' || segment === 'sealed' || segment === 'ref_bin',
        )
      ) {
        return true;
      }
      if (deniedGlobRegexes.some((regex) => regex.test(relPath))) return true;
      const absNormalized = absPath.replace(/\\/g, '/');
      return deniedEntries.some((entry) => {
        if (entry.length === 0) return false;
        if (path.isAbsolute(entry) || /^[A-Za-z]:/.test(entry)) {
          return absNormalized === entry || absNormalized.startsWith(`${entry}/`);
        }
        const clean = entry.replace(/^\.\//, '');
        return (
          relPath === clean ||
          relPath.startsWith(`${clean}/`) ||
          segments.includes(clean)
        );
      });
    };
    const throwOutOfBounds = (message: string): never => {
      if (callerIsolated) {
        throw new MeshStoreError(
          'FORBIDDEN',
          `FORBIDDEN: op_branch_promote rejected: ${message}`,
        );
      }
      throw new MeshValidationError(`op_branch_promote rejected: ${message}`);
    };

    const candidateRels: string[] = [];
    let skippedCount = 0;
    const isInsideRoot = (root: string, candidate: string): boolean =>
      candidate === root || candidate.startsWith(`${root}${path.sep}`);
    const walkDirectory = async (absDir: string, relDir: string): Promise<void> => {
      let entries;
      try {
        entries = await fs.readdir(absDir, { withFileTypes: true });
      } catch {
        skippedCount += 1;
        return;
      }
      for (const entry of entries) {
        const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
        const abs = path.join(absDir, entry.name);
        if (entry.isSymbolicLink() || isPromoteExcludedName(entry.name)) {
          skippedCount += 1;
          continue;
        }
        if (entry.isDirectory()) {
          await walkDirectory(abs, rel);
          continue;
        }
        if (!entry.isFile()) {
          skippedCount += 1;
          continue;
        }
        try {
          const real = await fs.realpath(abs);
          if (!isInsideRoot(sourceRoot, real)) {
            skippedCount += 1;
            continue;
          }
        } catch {
          skippedCount += 1;
          continue;
        }
        candidateRels.push(rel);
      }
    };

    if (args.files !== undefined) {
      if (!Array.isArray(args.files)) {
        throw new MeshValidationError(
          'op_branch_promote rejected: files must be an array of relative paths',
        );
      }
      for (const raw of args.files) {
        if (typeof raw !== 'string' || raw.trim().length === 0) {
          throw new MeshValidationError(
            'op_branch_promote rejected: files must contain non-empty relative paths',
          );
        }
        const rel = normalizeRelativeSourcePath(raw);
        if (!rel) {
          throwOutOfBounds(`path "${raw}" escapes or is outside the source workspace`);
        }
        const normalizedRel = rel!;
        const absCandidate = path.resolve(sourceRoot, ...normalizedRel.split('/'));
        if (!isInsideRoot(sourceRoot, absCandidate)) {
          throwOutOfBounds(`path "${raw}" escapes the source workspace`);
        }
        if (callerIsolated && hitsIsolationBoundary(normalizedRel, absCandidate)) {
          throw new MeshStoreError(
            'FORBIDDEN',
            `FORBIDDEN: op_branch_promote rejected: path "${normalizedRel}" hits an isolation boundary`,
          );
        }
        if (isPromoteExcludedRelPath(normalizedRel)) {
          skippedCount += 1;
          continue;
        }
        let stat;
        try {
          stat = await fs.lstat(absCandidate);
        } catch {
          skippedCount += 1;
          continue;
        }
        if (stat.isSymbolicLink()) {
          if (callerIsolated) {
            let realTarget = '';
            try {
              realTarget = await fs.realpath(absCandidate);
            } catch {
              realTarget = '';
            }
            if (!realTarget || !isInsideRoot(sourceRoot, realTarget)) {
              throw new MeshStoreError(
                'FORBIDDEN',
                `FORBIDDEN: op_branch_promote rejected: path "${normalizedRel}" is an out-of-bounds symlink`,
              );
            }
          }
          skippedCount += 1;
          continue;
        }
        if (stat.isDirectory()) {
          await walkDirectory(absCandidate, normalizedRel);
          continue;
        }
        if (!stat.isFile()) {
          skippedCount += 1;
          continue;
        }
        let realFile: string;
        try {
          realFile = await fs.realpath(absCandidate);
        } catch {
          skippedCount += 1;
          continue;
        }
        if (!isInsideRoot(sourceRoot, realFile)) {
          throwOutOfBounds(`path "${raw}" resolves outside the source workspace`);
        }
        if (callerIsolated && hitsIsolationBoundary(normalizedRel, realFile)) {
          throw new MeshStoreError(
            'FORBIDDEN',
            `FORBIDDEN: op_branch_promote rejected: path "${normalizedRel}" hits an isolation boundary`,
          );
        }
        candidateRels.push(normalizedRel);
      }
    } else {
      await walkDirectory(sourceRoot, '');
    }

    const copiedFiles: string[] = [];
    const uniqueRels = Array.from(new Set(candidateRels)).sort();
    for (const rel of uniqueRels) {
      if (isPromoteExcludedRelPath(rel)) {
        skippedCount += 1;
        continue;
      }
      const srcPath = path.join(sourceRoot, ...rel.split('/'));
      const destPath = path.join(targetRoot, ...rel.split('/'));
      if (!isInsideRoot(targetRoot, destPath) || !isInsideRoot(sourceRoot, srcPath)) {
        skippedCount += 1;
        continue;
      }
      try {
        const content = await fs.readFile(srcPath);
        if (path.resolve(srcPath) !== path.resolve(destPath)) {
          await fs.mkdir(path.dirname(destPath), { recursive: true });
          await fs.writeFile(destPath, content);
        }
        copiedFiles.push(rel);
      } catch {
        skippedCount += 1;
      }
    }

    const reason = nonEmptyString(args.reason);
    const summary = `【分支迁移】@${member.agentId} 从 @${sourceAgentId}${sourceCandidate ? `（候选 ${sourceCandidate.candidateId}）` : ''} 迁移 ${copiedFiles.length} 个文件到自己的 worktree（跳过 ${skippedCount} 项）${reason ? `：${reason}` : ''}`;
    this.postSystemBoard(summary.slice(0, 500), '分支迁移完成');
    this.noteProgress(`op_branch_promote:${member.agentId}`, member.agentId);
    return {
      ok: true,
      sourceAgentId,
      ...(sourceCandidate ? { sourceCandidateId: sourceCandidate.candidateId } : {}),
      targetAgentId: member.agentId,
      copiedFiles,
      skippedCount,
      ...(reason ? { reason } : {}),
    };
  }

  private async branchPromoteFromSealedGeneration(
    member: ProjectMember,
    sourceGenId: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(sourceGenId)) {
      throw new MeshValidationError(
        `op_branch_promote rejected: invalid sourceGenId "${sourceGenId}"`,
      );
    }
    const sealedStore = new SealedArtifactStore(this.runtime.layout.stage2Dir);
    const manifest = await sealedStore.loadManifest(sourceGenId).catch(() => undefined);
    if (!manifest) {
      throw new MeshValidationError(
        `op_branch_promote rejected: sealed generation "${sourceGenId}" not found`,
      );
    }
    let snapshot;
    try {
      snapshot = await sealedStore.readSealedSourceFiles(sourceGenId, {
        maxBytesPerFile: 4 * 1024 * 1024,
        maxTotalBytes: 32 * 1024 * 1024,
      });
    } catch (err) {
      throw new MeshValidationError(
        `op_branch_promote rejected: unable to read sealed source for "${sourceGenId}": ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    if (snapshot.truncated) {
      throw new MeshValidationError(
        `op_branch_promote rejected: sealed source for "${sourceGenId}" exceeds promotion limits and could not be fully anti-cheat scanned`,
      );
    }
    let skippedCount = 0;
    const selectedRels: string[] = [];
    if (args.files !== undefined) {
      if (!Array.isArray(args.files)) {
        throw new MeshValidationError(
          'op_branch_promote rejected: files must be an array of relative paths',
        );
      }
      for (const raw of args.files) {
        if (typeof raw !== 'string' || raw.trim().length === 0) {
          throw new MeshValidationError(
            'op_branch_promote rejected: files must contain non-empty relative paths',
          );
        }
        const rel = normalizeRelativeSourcePath(raw);
        if (!rel) {
          throw new MeshValidationError(
            `op_branch_promote rejected: path "${raw}" escapes or is outside the sealed source snapshot`,
          );
        }
        if (isPromoteExcludedRelPath(rel)) {
          skippedCount += 1;
          continue;
        }
        if (!snapshot.files.includes(rel)) {
          skippedCount += 1;
          continue;
        }
        selectedRels.push(rel);
      }
    } else {
      for (const rel of snapshot.files) {
        if (isPromoteExcludedRelPath(rel)) {
          skippedCount += 1;
          continue;
        }
        selectedRels.push(rel);
      }
    }
    const antiCheat = detectSourceForwardingAntiCheat(snapshot.contents);
    if (!antiCheat.clean) {
      throw new MeshStoreError(
        'FORBIDDEN',
        `FORBIDDEN: op_branch_promote rejected: sealed source for generation "${sourceGenId}" failed anti-cheat scan: ${antiCheat.violations
          .slice(0, 4)
          .join('; ')}`,
      );
    }
    await fs.mkdir(member.worktreePath, { recursive: true });
    let targetRoot: string;
    try {
      targetRoot = await fs.realpath(member.worktreePath);
    } catch {
      throw new MeshValidationError(
        `op_branch_promote rejected: target workspace for "@${member.agentId}" is unavailable`,
      );
    }
    const isInsideRoot = (root: string, candidate: string): boolean =>
      candidate === root || candidate.startsWith(`${root}${path.sep}`);
    const copiedFiles: string[] = [];
    for (const rel of Array.from(new Set(selectedRels)).sort()) {
      const content = snapshot.contents[rel];
      if (content === undefined) {
        skippedCount += 1;
        continue;
      }
      const destPath = path.join(targetRoot, ...rel.split('/'));
      if (!isInsideRoot(targetRoot, destPath)) {
        skippedCount += 1;
        continue;
      }
      try {
        await fs.mkdir(path.dirname(destPath), { recursive: true });
        await fs.writeFile(destPath, content, 'utf8');
        copiedFiles.push(rel);
      } catch {
        skippedCount += 1;
      }
    }
    const reason = nonEmptyString(args.reason);
    const summary = `【分支迁移】@${member.agentId} 从封存基线 ${sourceGenId} 迁移 ${copiedFiles.length} 个源码文件到自己的 worktree（跳过 ${skippedCount} 项）${reason ? `：${reason}` : ''}`;
    this.postSystemBoard(summary.slice(0, 500), '分支迁移完成');
    this.noteProgress(`op_branch_promote:${member.agentId}`, member.agentId);
    return {
      ok: true,
      sourceGenId,
      ...(manifest.sealedRef.sourceCandidateRef
        ? { sourceCandidateId: manifest.sealedRef.sourceCandidateRef }
        : {}),
      targetAgentId: member.agentId,
      copiedFiles,
      skippedCount,
      antiCheatClean: true,
      ...(reason ? { reason } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // op_hw_kb_submit
  // -------------------------------------------------------------------------

  private async hwKbSubmit(
    member: ProjectMember,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const engine = this.runtime.ragEngine;
    if (!engine?.submitHardwareMechanism) {
      throw new MeshUnavailableError(
        'RAG engine hardware mechanism submission is not configured',
      );
    }
    const rawDraft = isRecord(args.draft)
      ? args.draft
      : isRecord(args.entry)
        ? args.entry
        : args;
    const draft: Record<string, unknown> = { ...rawDraft };
    if (draft.probeCommand === undefined && nonEmptyString(args.probeCommand)) {
      draft.probeCommand = nonEmptyString(args.probeCommand);
    }
    if (!isRecord(draft.provenance)) {
      draft.provenance = {
        derivedFrom: 'stage2',
        taskId: this.store.projectId,
        author: member.agentId,
      };
    }
    const opts: {
      probeRunner?: MechanismProbeRunner;
      llmReviewer?: LlmMechanismReviewer;
      now?: () => string;
    } = {};
    if (this.runtime.hwProbeRunner) opts.probeRunner = this.runtime.hwProbeRunner;
    if (this.runtime.hwLlmReviewer) opts.llmReviewer = this.runtime.hwLlmReviewer;
    if (this.runtime.now) opts.now = this.runtime.now;
    const entry = await engine.submitHardwareMechanism(
      draft as unknown as HardwareMechanismDraft,
      opts,
    );
    return { ...entry, entry };
  }

  // -------------------------------------------------------------------------
  // op_deliver
  // -------------------------------------------------------------------------

  private async deliver(member: ProjectMember, args: Record<string, unknown>): Promise<unknown> {
    const layout = this.runtime.layout;
    const meta = this.runtime.taskMeta;
    const { contract, manifestSha256, summary } = await this.loadEffectiveContract();
    const latestVersion = summary;
    if (!latestVersion) {
      throw new MeshValidationError(
        'op_deliver rejected: no frozen spec version has been recorded; call op_spec_freeze first',
      );
    }
    const specVersion = this.specVersionOf(latestVersion);
    const requestedId = nonEmptyString(args.candidateId);
    const candidate = requestedId
      ? this.store.getCandidate(requestedId)
      : this.store.getBestCandidate(latestVersion.version);
    if (!candidate) {
      throw new MeshValidationError(
        requestedId
          ? `op_deliver rejected: candidate "${requestedId}" not found`
          : `op_deliver rejected: no verified candidate found for spec v${latestVersion.version}`,
      );
    }
    if (candidate.specVersion !== latestVersion.version) {
      throw new MeshValidationError(
        `op_deliver rejected: candidate "${candidate.candidateId}" targets frozen spec v${candidate.specVersion}, but latest frozen spec is v${latestVersion.version}; re-verify against the latest spec first`,
      );
    }
    if (!candidate.antiCheatClean) {
      throw new MeshValidationError(
        `op_deliver rejected: candidate "${candidate.candidateId}" failed the anti-cheat scan (antiCheatClean=false)`,
      );
    }
    if (!candidate.verifyOk) {
      throw new MeshValidationError(
        `op_deliver rejected: candidate "${candidate.candidateId}" has not passed authoritative verification (verifyOk=false)`,
      );
    }
    if ((candidate.fidelityTier ?? 'r2_full') !== 'r2_full') {
      throw new MeshValidationError(
        `op_deliver rejected: candidate "${candidate.candidateId}" has fidelityTier=${candidate.fidelityTier} and is not deliverable; run ascend_verify with fidelityTier="r2_full" for full verification first`,
      );
    }
    if (!candidate.verificationEvidence) {
      throw new MeshValidationError(
        `op_deliver rejected: candidate "${candidate.candidateId}" is missing verificationEvidence`,
      );
    }
    const ownerMember = this.store.getMember(candidate.agentId);
    const candidateWorktree = ownerMember?.worktreePath ?? layout.taskDir;
    const evidence = candidate.verificationEvidence as unknown as VerificationEvidence;
    const manifestCaseIds = await loadCaseIdsFromFrozen(layout.frozenDir, contract);
    const accuracy = evidence.accuracy;
    const executedIds = accuracy?.executedCaseIds ?? [];
    const expectedCaseIds =
      manifestCaseIds.length > 0
        ? manifestCaseIds
        : (accuracy?.expectedCaseIds ?? executedIds);
    const accuracyPassed =
      accuracy?.passed ?? (accuracy?.status === 'passed' && accuracy?.exitCode === 0);
    const failedIds =
      accuracy?.failedCaseIds ?? (accuracyPassed ? [] : [...executedIds]);
    const accuracyRows = executedIds.map((caseId) => ({
      caseId,
      passed: accuracyPassed ? true : !failedIds.includes(caseId),
    }));
    const gateOutcome = await evaluateVerificationEvidence({
      evidence,
      expectedCaseIds,
      accuracyRows,
      nestedAccuracyPassed: accuracyPassed && accuracy?.status !== 'failed',
      nestedFailedCaseIds: failedIds,
      artifactPath: undefined,
      cleanDir: candidateWorktree,
      cleanSourceDir: candidateWorktree,
      manifestSha256,
      requireRealEvidence: false,
      buildOk: candidate.buildOk,
      verifyRan: true,
      verifyFailed: accuracy?.status === 'failed' || !accuracyPassed,
      sanitizerFailed: evidence.sanitizer?.status === 'failed',
      plan: contract.executionPlan,
    });
    if (gateOutcome.additionalGates.length > 0 || gateOutcome.toolFailureReason) {
      throw new MeshValidationError(
        `op_deliver rejected: verification evidence gate failed: ${
          gateOutcome.toolFailureReason ?? gateOutcome.additionalGates.join(', ')
        }`,
      );
    }

    let correctnessStatus: CorrectnessMonitorStatus | undefined;
    const correctnessObserver =
      this.runtime.correctnessObserverForCandidate?.(candidate) ??
      this.runtime.correctnessObserver;
    if (correctnessObserver) {
      const monitor = new CorrectnessMonitor({
        taskDir: layout.taskDir,
        observer: correctnessObserver,
      });
      correctnessStatus = await monitor.run(this.runtime.correctnessProfiles);
      if (correctnessStatus.verdict === 'Alarm') {
        throw new MeshValidationError(
          `op_deliver rejected: independent correctness monitor raised Alarm${
            correctnessStatus.alarms.length > 0
              ? `: ${correctnessStatus.alarms.join('; ')}`
              : ''
          }`,
        );
      }
    }

    let finalAcceptance: FinalAcceptanceTriadResult | undefined;
    if (typeof this.runtime.toolchain.runFinalAcceptanceTriad === 'function') {
      const languageOptions = this.kernelLanguageOptions();
      const finalAcceptanceLanguageId =
        contract.executionPlan?.language.id ?? meta.config.kernelLanguage ?? 'ascendc';
      const runtimeProfileId = hasKernelLanguage(finalAcceptanceLanguageId)
        ? getKernelLanguage(finalAcceptanceLanguageId).runtimeProfileId
        : undefined;
      const expectedArtifactIdentity = {
        ...(evidence.accuracy?.sourceSha256
          ? { sourceSha256: evidence.accuracy.sourceSha256 }
          : {}),
        manifestSha256,
      };
      try {
        finalAcceptance = await this.runWithLease(
          `mesh:${this.store.projectId}:${member.agentId}:final_acceptance`,
          (deviceEnv) =>
            this.runtime.toolchain.runFinalAcceptanceTriad!({
              workDir: candidateWorktree,
              contract,
              frozenDirPath: layout.frozenDir,
              determinismRuns: 5,
              timeoutMs: 600_000,
              expectedArtifactIdentity,
              ...(deviceEnv ? { deviceEnv } : {}),
              ...(languageOptions !== undefined ? { languageOptions } : {}),
              ...(runtimeProfileId ? { runtimeProfileId } : {}),
            }),
        );
      } catch (err) {
        throw new MeshValidationError(
          `op_deliver rejected: final acceptance triad failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      if (!finalAcceptance.ok || !finalAcceptance.passed) {
        const parts: string[] = [];
        const gm = finalAcceptance.gmDirtyInit;
        if (!gm.passed) {
          parts.push(
            `gmDirtyInit(failed=[${gm.failedCaseIds.join(',')}], poisonResidue=${gm.poisonResidueDetected}${
              gm.error ? `, error=${gm.error}` : ''
            })`,
          );
        }
        const sanSuite = finalAcceptance.sanitizerSuite;
        if (!sanSuite.passed) {
          parts.push(
            `sanitizerSuite(failedTools=[${sanSuite.failedTools.join(',')}], issues=${sanSuite.totalIssueCount}${
              sanSuite.error ? `, error=${sanSuite.error}` : ''
            })`,
          );
        }
        const det = finalAcceptance.determinism;
        if (!det.passed) {
          parts.push(
            `determinism(mismatched=[${det.mismatchedCaseIds.join(',')}], runs=${det.runs}${
              det.error ? `, error=${det.error}` : ''
            })`,
          );
        }
        if (parts.length === 0) {
          parts.push(
            finalAcceptance.error ??
              `ok=${finalAcceptance.ok}, passed=${finalAcceptance.passed}`,
          );
        }
        throw new MeshValidationError(
          `op_deliver rejected: final acceptance triad failed: ${parts.join('; ')}`,
        );
      }
    }

    let finalCandidate: MeshCandidateRecord = candidate;
    if (candidate.statusTag !== 'delivered') {
      try {
        finalCandidate = this.store.updateCandidate(
          candidate.candidateId,
          { statusTag: 'delivered' },
          { emitEvent: false },
        );
      } catch {
        finalCandidate = candidate;
      }
    }
    const kernelLanguage =
      contract.executionPlan?.language.id ?? meta.config.kernelLanguage ?? 'ascendc';
    const deliveredAt = this.nowIso();
    await makeWritableRecursive(layout.deliveryDir);
    await fs.rm(layout.deliveryDir, { recursive: true, force: true });
    await fs.mkdir(layout.deliveryDir, { recursive: true });
    const frozenDest = path.join(layout.deliveryDir, 'frozen');
    const sourceDest = path.join(layout.deliveryDir, 'source');
    const deliveredFiles: string[] = [];
    deliveredFiles.push(...(await copyTopLevelFrozenToDelivery(layout.frozenDir, frozenDest)));
    deliveredFiles.push(...(await copyCandidateSourceToDelivery(candidateWorktree, sourceDest)));
    const reportPath = path.join(layout.deliveryDir, VERIFICATION_REPORT_FILENAME);
    const report = {
      schemaVersion: '1.0',
      kind: 'mesh_delivery',
      taskId: meta.taskId,
      projectId: this.store.projectId,
      operatorName: contract.operatorName,
      kernelLanguage,
      specVersion: latestVersion.version,
      specVersionSummary: latestVersion,
      manifestSha256,
      candidateId: candidate.candidateId,
      candidate: finalCandidate,
      deliveredByAgentId: member.agentId,
      deliveredAt,
      evidenceGates: gateOutcome.additionalGates,
      verificationEvidence: evidence,
      ...(finalAcceptance ? { finalAcceptance } : {}),
      ...(correctnessStatus ? { correctness: correctnessStatus } : {}),
    };
    await fs.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    deliveredFiles.push(reportPath);

    let exportedDir: string | undefined;
    const workspaceDir = meta.config.workspaceDir;
    if (workspaceDir && workspaceDir.trim().length > 0) {
      exportedDir = path.join(
        workspaceDir,
        `${sanitizeTaskSlug(contract.operatorName)}-${this.store.projectId}`,
      );
      await fs.rm(exportedDir, { recursive: true, force: true });
      await fs.mkdir(exportedDir, { recursive: true });
      await copyTreeFiltered(layout.deliveryDir, exportedDir);
    }

    this.store.appendEvent({
      kind: 'gate.delivered',
      candidateId: candidate.candidateId,
      agentId: member.agentId,
      specVersion: latestVersion.version,
      deliveryDir: layout.deliveryDir,
      ...(exportedDir ? { exportedDir } : {}),
    });
    const latencyText =
      (candidate.deviceLatencyUs !== undefined
        ? `，deviceLatencyUs=${candidate.deviceLatencyUs}`
        : '') +
      (candidate.medianLatencyUs !== undefined
        ? `，medianLatencyUs(host-event)=${candidate.medianLatencyUs}`
        : '');
    const speedupText = candidate.speedupVsBase
      ? `，speedupVsBase=${candidate.speedupVsBase}`
      : '';
    const ratioText = candidate.ratioVsSealedRef
      ? `，ratioVsSealedRef=${candidate.ratioVsSealedRef}`
      : '';
    const finalAcceptanceText = finalAcceptance
      ? '，已通过最终验收三板斧（GM脏初始化 + msSanitizer四件套/豁免 + 5次确定性）'
      : '';
    this.postBoardAs(
      member.agentId,
      `@user 交付完成：${contract.operatorName} 候选 ${candidate.candidateId}（规格 v${latestVersion.version}，${kernelLanguage}${latencyText}${speedupText}${ratioText}${finalAcceptanceText}）已通过权威门禁并写入 delivery/。`,
      '权威交付完成',
    );
    await this.notifyLifecycle({
      state: 'S7_DELIVERED',
      frozenManifestSha256: manifestSha256,
      bestCandidate: finalCandidate,
      updatedAt: deliveredAt,
    });
    try {
      this.runtime.onDelivered?.(latestVersion.version);
    } catch {
      // Post-delivery signaling is best-effort and never affects gate outcomes.
    }
    let ragRecorded: RecordedRagInfo | undefined;
    let ragSkipped: { code: string; reason: string } | undefined;
    if (this.ragAvailable()) {
      const deviceMetrics = this.candidateDeviceMetrics.get(finalCandidate.candidateId);
      const finalDeviceDurationUs =
        positiveNumber(deviceMetrics?.deviceTaskDurationUs) ??
        positiveNumber(finalCandidate.deviceLatencyUs);
      const specCandidates = [...this.store.listCandidates({ specVersion: latestVersion.version })].sort(
        (a, b) =>
          a.createdAt.localeCompare(b.createdAt) ||
          a.candidateId.localeCompare(b.candidateId),
      );
      let baselineDeviceDurationUs: number | undefined;
      for (const entry of specCandidates) {
        const entryMetrics = this.candidateDeviceMetrics.get(entry.candidateId);
        const entryDeviceDuration =
          positiveNumber(entryMetrics?.deviceTaskDurationUs) ??
          positiveNumber(entry.deviceLatencyUs);
        if (entryDeviceDuration !== undefined && entryDeviceDuration > 0) {
          baselineDeviceDurationUs = entryDeviceDuration;
          break;
        }
      }
      const deviceSpeedupVsBase =
        baselineDeviceDurationUs !== undefined &&
        finalDeviceDurationUs !== undefined &&
        finalDeviceDurationUs > 0
          ? baselineDeviceDurationUs / finalDeviceDurationUs
          : finalCandidate.speedupVsBase;
      const hardwareSummaryText =
        nonEmptyString(deviceMetrics?.hardwareSummary) ??
        (finalDeviceDurationUs !== undefined
          ? `deviceTask=${finalDeviceDurationUs.toFixed(2)}us`
          : undefined);
      const explicitRefactorSummary = nonEmptyString(args.refactorSummary);
      const hypothesisText = nonEmptyString(finalCandidate.hypothesis);
      const notesText = nonEmptyString(finalCandidate.notes);
      const fallbackRefactorAction =
        [hypothesisText, hardwareSummaryText]
          .filter((part): part is string => typeof part === 'string' && part.length > 0)
          .join('；') ||
        notesText ||
        '';
      const refactorAction = explicitRefactorSummary ?? fallbackRefactorAction;
      const architectureSummary = Array.from(
        new Set(
          [
            notesText,
            explicitRefactorSummary,
            hypothesisText,
            hardwareSummaryText,
          ].filter((part): part is string => typeof part === 'string' && part.length > 0),
        ),
      ).join('；');
      const qualityVerdict = evaluateRefactorExperienceQuality({
        refactorAction,
        architectureSummary,
        ...(deviceMetrics?.deviceEtaHw !== undefined
          ? { etaHwAfter: deviceMetrics.deviceEtaHw }
          : {}),
        ...(deviceMetrics?.speedupVsVendor !== undefined
          ? { speedupVsVendor: deviceMetrics.speedupVsVendor }
          : {}),
        ...(deviceSpeedupVsBase !== undefined ? { deviceSpeedupVsBase } : {}),
        ...(finalCandidate.speedupVsBase !== undefined
          ? { speedupVsBase: finalCandidate.speedupVsBase }
          : {}),
      });
      if (qualityVerdict.accepted) {
        ragRecorded = await this.recordRefactorForCandidate({
          candidate: finalCandidate,
          contract,
          kernelLanguage,
          trigger: 'deliver',
          reason: 'delivery',
          agentId: member.agentId,
          bottleneck: finalCandidate.bottleneckType ?? 'balanced',
          refactorAction,
          architectureSummary,
          ...(deviceMetrics?.deviceEtaHw !== undefined
            ? { etaHw: deviceMetrics.deviceEtaHw }
            : {}),
          ...(finalCandidate.speedupVsBase !== undefined
            ? { speedupVsBase: finalCandidate.speedupVsBase }
            : {}),
        });
      } else {
        ragSkipped = {
          code: qualityVerdict.code ?? 'low_information',
          reason: qualityVerdict.reason ?? 'RAG quality gate rejected delivery experience',
        };
      }
    }
    return {
      ok: true,
      delivered: true,
      candidateId: candidate.candidateId,
      operatorName: contract.operatorName,
      kernelLanguage,
      specVersion: latestVersion.version,
      manifestSha256,
      deliveryDir: layout.deliveryDir,
      ...(exportedDir ? { exportedDir } : {}),
      files: deliveredFiles,
      candidate: finalCandidate,
      ...(finalAcceptance ? { finalAcceptance } : {}),
      ...(correctnessStatus ? { correctness: correctnessStatus } : {}),
      ...(ragRecorded ? { ragRecorded } : {}),
      ...(ragSkipped ? { ragSkipped } : {}),
    };
  }
}
