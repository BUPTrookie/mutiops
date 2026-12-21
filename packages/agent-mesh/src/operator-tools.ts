import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  FrozenSpecContractSchema,
  type BinaryInspectionResult,
  type FrozenSpecContract,
  type HardwareMechanismDraft,
  type MeshCandidateRecord,
  type MeshSpecVersionSummary,
  type PairedBenchmarkResult,
  type ProjectMember,
  type TaskMeta,
  type VerificationEvidence,
} from '@multiops/contracts';
import {
  MeshNotFoundError,
  MeshStoreError,
  MeshUnavailableError,
  MeshValidationError,
  SealedArtifactStore,
  SPEC_CONTRACT_FILENAME,
  MANIFEST_FILENAME,
  freezeSpecDirectory,
  loadFrozenSpec,
  makeWritableRecursive,
  type MeshStore,
  type TaskWorkspaceLayout,
} from '@multiops/workspace-manager';
import {
  buildCaseManifest,
  detectSourceForwardingAntiCheat,
  type AscendToolchainPort,
  type NpuDeviceLeaseManager,
  type ProfileRequest,
  type ProfileResult,
  type VerifyResult,
} from '@multiops/ascend-toolchain';
import {
  buildExecutionPlanFromDescriptor,
  getKernelLanguage,
  hasKernelLanguage,
  validateKernelLanguageOptions,
} from '@multiops/kernel-language';
import {
  CorrectnessMonitor,
  VERIFICATION_REPORT_FILENAME,
  evaluateVerificationEvidence,
  type CorrectnessMonitorStatus,
  type CorrectnessObserver,
  type CorrectnessProfile,
} from '@multiops/stage3-verify';
import type {
  LocalHybridRagEngine,
  LlmMechanismReviewer,
  MechanismProbeRunner,
} from '@multiops/rag-engine';
import { ZodError } from 'zod';
import type { MeshToolDescriptor } from './types.js';
import { templateSkeletonOnlyForAgent, type ResolvedMeshTemplate } from './templates.js';

const PLACEHOLDER_SHA256 = '0'.repeat(64);

export interface OperatorRagEngine {
  readonly enabled?: boolean;
  queryStaticSpecs?: LocalHybridRagEngine['queryStaticSpecs'];
  queryRefactorCases?: LocalHybridRagEngine['queryRefactorCases'];
  queryAntiPatterns?: LocalHybridRagEngine['queryAntiPatterns'];
  queryMechanisms?: LocalHybridRagEngine['queryMechanisms'];
  submitHardwareMechanism?: LocalHybridRagEngine['submitHardwareMechanism'];
}

export interface OperatorRuntimeOptions {
  taskMeta: TaskMeta;
  layout: TaskWorkspaceLayout;
  toolchain: AscendToolchainPort;
  template?: ResolvedMeshTemplate;
  ragEngine?: OperatorRagEngine;
  leaseManager?: Pick<NpuDeviceLeaseManager, 'withLease'>;
  correctnessObserver?: CorrectnessObserver;
  correctnessProfiles?: readonly CorrectnessProfile[];
  hwProbeRunner?: MechanismProbeRunner;
  hwLlmReviewer?: LlmMechanismReviewer;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function positiveInt(value: unknown): number | undefined {
  const num = positiveNumber(value);
  return num === undefined ? undefined : Math.max(1, Math.trunc(num));
}

function truncateText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n...[truncated]`;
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

function isCoordinatorAgent(agentId: string): boolean {
  return /^coordinator(?:$|[-_])/.test(agentId);
}

function isSpecAgent(agentId: string): boolean {
  return /^spec(?:$|[-_])/.test(agentId);
}

function isVerifierAgent(agentId: string): boolean {
  return /^verifier(?:$|[-_])/.test(agentId);
}

function isCoderAgent(agentId: string): boolean {
  return /^coder(?:$|[-_])/.test(agentId);
}

const SCAN_SKIP_DIRS = new Set([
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
    excludeRel: (rel) => skip.has(rel.split('/')[0] ?? rel),
  });
}

const OPERATOR_TOOL_DESCRIPTORS: readonly MeshToolDescriptor[] = [
  {
    name: 'op_spec_get',
    description:
      '获取当前最新冻结规格契约摘要（数学规格、输入输出、用例数、容差、版本号、executionPlan）；黑盒隔离成员不会看到黄金源码路径。',
    inputSchema: { type: 'object', additionalProperties: true, properties: {} },
  },
  {
    name: 'op_spec_freeze',
    description:
      '校验并冻结/升级算子规格契约（写入 schemaVersion 1.1 与 executionPlan，归档旧版到 versions/vN，递增版本并播报）。需要 canFreezeSpec。',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        contract: { type: 'object', description: 'FrozenSpecContract 载荷（可省略 schemaVersion/taskId/executionPlan）' },
        goldenReference: { type: 'string', description: '黄金参考脚本内容' },
        testCases: { description: '测试用例 JSON（对象或字符串）' },
      },
    },
  },
  {
    name: 'op_init_workspace',
    description:
      '在成员自己的 worktree 初始化当前内核语言（Ascend C / TileLang）算子脚手架。黑盒模板下的隔离 coder 仅生成骨架。',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      properties: { overwrite: { type: 'boolean' } },
    },
  },
  {
    name: 'ascend_build',
    description: '在自己的 worktree 运行权威构建（Ascend C bisheng/CMake 或 TileLang python-callable 校验）。',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        clean: { type: 'boolean' },
        timeoutMs: { type: 'number' },
      },
    },
  },
  {
    name: 'ascend_verify',
    description:
      '先执行源码转发反作弊扫描，再借用 NPU 租约运行双精度黄金对齐 + msSanitizer（按计划豁免）与计划感知证据门禁，写入权威候选并播报。',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        candidateId: { type: 'string' },
        timeoutMs: { type: 'number' },
      },
    },
  },
  {
    name: 'ascend_profile',
    description:
      '借用 NPU 租约运行流同步计时 + msprof + Roofline；若存在最新封存基线可执行同 job 配对计时，更新候选延迟、加速比与 ratioVsSealedRef。',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        candidateId: { type: 'string' },
        compareSealed: { type: 'boolean' },
        warmupRuns: { type: 'number' },
        repeatRuns: { type: 'number' },
        timeoutMs: { type: 'number' },
      },
    },
  },
  {
    name: 'op_seal_baseline',
    description:
      '将已验证候选封存为不可变黑盒基线（buildSealedRelease + inspectArtifact 去源码 SASS 画像 + SealedArtifactStore），并在公共板播报指令画像。coordinator/verifier 可用。',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        candidateId: { type: 'string' },
        genId: { type: 'string' },
        referenceLatencyUs: { type: 'number' },
      },
    },
  },
  {
    name: 'op_rag_query',
    description:
      '查询本地混合 RAG 引擎：静态规范（static_specs）、重构案例（refactor_cases）、反模式（anti_patterns）、硬件机理（hw_mechanisms）或全部。',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        kind: { type: 'string' },
        query: { type: 'string' },
        topK: { type: 'number' },
      },
    },
  },
  {
    name: 'op_hw_kb_submit',
    description:
      '提交通用硬件机理 draft（走 lint + 可选 probe/独立 LLM 审核门禁，自动转正或隔离）。coordinator/verifier/coder 可用。',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      properties: { draft: { type: 'object' } },
    },
  },
  {
    name: 'op_deliver',
    description:
      '最终权威交付门禁：校验候选属于最新冻结 Spec 版本、verifyOk/antiCheatClean 为真、证据链与可选 CorrectnessMonitor 通过后写出 delivery/ 并可同步导出 workspaceDir。需要 canDeliver。',
    inputSchema: {
      type: 'object',
      additionalProperties: true,
      properties: { candidateId: { type: 'string' } },
    },
  },
];

const OPERATOR_TOOL_NAMES = new Set(OPERATOR_TOOL_DESCRIPTORS.map((descriptor) => descriptor.name));

export function isOperatorToolName(toolName: string): boolean {
  return OPERATOR_TOOL_NAMES.has(toolName);
}

export function listOperatorToolDescriptors(): readonly MeshToolDescriptor[] {
  return OPERATOR_TOOL_DESCRIPTORS;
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
    return OPERATOR_TOOL_NAMES.has(toolName);
  }

  listDescriptors(agentId: string): readonly MeshToolDescriptor[] {
    const member = this.store.getMember(agentId);
    if (!member) return [];
    return OPERATOR_TOOL_DESCRIPTORS.filter((descriptor) => this.allows(member, descriptor.name));
  }

  async invoke(
    agentId: string,
    member: ProjectMember,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    if (!OPERATOR_TOOL_NAMES.has(toolName)) {
      throw new MeshValidationError(`Unknown operator tool "${toolName}"`);
    }
    this.assertPermission(member, toolName);
    const input = isRecord(args) ? args : {};
    switch (toolName) {
      case 'op_spec_get':
        return this.specGet(member);
      case 'op_spec_freeze':
        return this.specFreeze(member, input);
      case 'op_init_workspace':
        return this.initWorkspace(member, input);
      case 'ascend_build':
        return this.build(member, input);
      case 'ascend_verify':
        return this.verify(member, input);
      case 'ascend_profile':
        return this.profile(member, input);
      case 'op_seal_baseline':
        return this.sealBaseline(member, input);
      case 'op_rag_query':
        return this.ragQuery(member, input);
      case 'op_hw_kb_submit':
        return this.hwKbSubmit(member, input);
      case 'op_deliver':
        return this.deliver(member, input);
      default:
        throw new MeshValidationError(`Unknown operator tool "${toolName}"`);
    }
  }

  // -------------------------------------------------------------------------
  // Permissions
  // -------------------------------------------------------------------------

  private allows(member: ProjectMember, toolName: string): boolean {
    const agentId = member.agentId;
    const perms = member.permissions;
    switch (toolName) {
      case 'op_spec_get':
      case 'op_rag_query':
        return true;
      case 'op_spec_freeze':
        return perms.canFreezeSpec;
      case 'op_deliver':
        return perms.canDeliver;
      case 'op_init_workspace':
        return isCoderAgent(agentId) || isCoordinatorAgent(agentId);
      case 'ascend_build':
      case 'ascend_verify':
      case 'ascend_profile':
        return isCoderAgent(agentId) || isVerifierAgent(agentId) || isCoordinatorAgent(agentId);
      case 'op_seal_baseline':
        return isCoordinatorAgent(agentId) || isVerifierAgent(agentId) || perms.canDeliver;
      case 'op_hw_kb_submit':
        return isCoordinatorAgent(agentId) || isVerifierAgent(agentId) || isCoderAgent(agentId);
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

  private candidateIdFor(agentId: string, specVersion: number, explicit?: unknown): string {
    const requested = nonEmptyString(explicit);
    if (requested) return requested;
    return `cand-${agentId}-v${specVersion}`;
  }

  private async runWithLease<T>(
    ownerTag: string,
    fn: (deviceEnv?: Readonly<Record<string, string>>) => Promise<T>,
  ): Promise<T> {
    const leaseManager = this.runtime.leaseManager;
    if (!leaseManager) return fn();
    return leaseManager.withLease(ownerTag, (lease) => fn(lease.env));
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
    const skeletonOnly = templateSkeletonOnlyForAgent(this.template, member.agentId);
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
    const candidateId = this.candidateIdFor(member.agentId, specVersion, args.candidateId);
    const branchId = member.branchId ?? `mesh/${this.store.projectId}/${member.agentId}`;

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
        createdAt: this.nowIso(),
      });
      this.postSystemBoard(
        `【反作弊拦截】候选 ${candidateId}（成员 ${member.agentId}）源码命中隔离标记：${antiCheat.violations.slice(0, 4).join('；')}`,
        '反作弊拦截',
      );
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
      };
    }

    const languageOptions = this.kernelLanguageOptions();
    const timeoutMs = positiveInt(args.timeoutMs);
    const runVerify = async (
      deviceEnv?: Readonly<Record<string, string>>,
    ): Promise<VerifyResult> =>
      this.runtime.toolchain.verifyAccuracyAndMemory({
        workDir: member.worktreePath,
        contract,
        frozenDirPath: layout.frozenDir,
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
        createdAt: this.nowIso(),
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
      result.ok &&
      result.accuracy.passed &&
      result.sanitizer.passed &&
      !result.toolFailure &&
      gateOutcome.additionalGates.length === 0 &&
      gateOutcome.toolFailureReason === undefined;
    const candidate = this.store.recordCandidate({
      candidateId,
      agentId: member.agentId,
      branchId,
      specVersion,
      kernelLanguage,
      buildOk,
      verifyOk,
      antiCheatClean: true,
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
    } else {
      this.postSystemBoard(
        `权威验证未通过：候选 ${candidateId}（成员 ${member.agentId}，规格 v${specVersion}，${kernelLanguage}，${buildOk ? '构建通过' : '构建失败'}）。`,
        '权威验证未通过',
      );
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
    const warmupRuns = positiveInt(args.warmupRuns);
    const repeatRuns = positiveInt(args.repeatRuns);
    const timeoutMs = positiveInt(args.timeoutMs);
    const request: ProfileRequest = {
      workDir,
      contract,
      frozenDirPath: layout.frozenDir,
      pPeakOpsPerSec: this.runtime.taskMeta.environment.pPeakOpsPerSec,
      bPeakBytesPerSec: this.runtime.taskMeta.environment.bPeakBytesPerSec,
      ...(warmupRuns !== undefined ? { warmupRuns } : {}),
      ...(repeatRuns !== undefined ? { repeatRuns } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(languageOptions !== undefined ? { languageOptions } : {}),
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
        rawLog: truncateText(profileResult.rawLog, 8000),
      };
    }

    const medianLatencyUs = profileResult.profiling.medianLatencyUs;
    const speedupVsBase = profileResult.roofline.speedup;
    const ratioVsSealedRef = profileResult.paired?.ratio;
    const updated = this.store.recordCandidate(
      {
        ...candidate,
        medianLatencyUs,
        speedupVsBase,
        ...(ratioVsSealedRef !== undefined ? { ratioVsSealedRef } : {}),
      },
      { emitEvent: false },
    );
    return {
      ok: true,
      candidateId: updated.candidateId,
      candidate: updated,
      medianLatencyUs,
      speedupVsBase,
      ...(ratioVsSealedRef !== undefined ? { ratioVsSealedRef } : {}),
      ...(profileResult.paired ? { paired: profileResult.paired } : {}),
      ...(latestSealed ? { sealedRefGenId: latestSealed.genId } : {}),
      profiling: profileResult.profiling,
      roofline: profileResult.roofline,
      samplesUs: profileResult.samplesUs,
      ...(profileResult.achievedRung ? { achievedRung: profileResult.achievedRung } : {}),
      ...(profileResult.verificationEvidence
        ? { verificationEvidence: profileResult.verificationEvidence }
        : {}),
      rawLog: truncateText(profileResult.rawLog, 8000),
    };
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
    const summaryText =
      `黑盒基线已封存 ${sealedRef.genId}（候选 ${candidate.candidateId}，verdict=${disasmVerdict}，` +
      `指令数=${inspection?.totalInstructions ?? 0}，cube=${isa?.cube ?? 0}，vector=${isa?.vector ?? 0}，` +
      `mte=${isa?.mte ?? 0}，scalar=${isa?.scalar ?? 0}，sync=${isa?.sync ?? 0}，` +
      `sourceLeakFree=${inspection?.sourceLeakFree ?? true}）。`;
    this.postSystemBoard(summaryText, '黑盒基线已封存');
    return {
      ok: true,
      genId: sealedRef.genId,
      sealedRef,
      candidate: updated,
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
    if (this.runtime.correctnessObserver) {
      const monitor = new CorrectnessMonitor({
        taskDir: layout.taskDir,
        observer: this.runtime.correctnessObserver,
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
      candidate,
      deliveredByAgentId: member.agentId,
      deliveredAt,
      evidenceGates: gateOutcome.additionalGates,
      verificationEvidence: evidence,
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
    const latencyText = candidate.medianLatencyUs
      ? `，medianLatencyUs=${candidate.medianLatencyUs}`
      : '';
    const speedupText = candidate.speedupVsBase
      ? `，speedupVsBase=${candidate.speedupVsBase}`
      : '';
    const ratioText = candidate.ratioVsSealedRef
      ? `，ratioVsSealedRef=${candidate.ratioVsSealedRef}`
      : '';
    this.postBoardAs(
      member.agentId,
      `@user 交付完成：${contract.operatorName} 候选 ${candidate.candidateId}（规格 v${latestVersion.version}，${kernelLanguage}${latencyText}${speedupText}${ratioText}）已通过权威门禁并写入 delivery/。`,
      '权威交付完成',
    );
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
      candidate,
      ...(correctnessStatus ? { correctness: correctnessStatus } : {}),
    };
  }
}
