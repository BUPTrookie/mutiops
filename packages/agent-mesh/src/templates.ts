import path from 'node:path';
import type {
  MeshRoleProfile,
  MeshTemplateId,
  ProjectMemberPermissions,
  ReferenceMode,
} from '@multiops/contracts';

export interface MeshTemplateResolveInput {
  templateId?: MeshTemplateId;
  referenceMode?: ReferenceMode;
  frozenDir?: string;
  sealedDir?: string;
}

export interface ResolvedMeshTemplate {
  id: MeshTemplateId;
  referenceMode: ReferenceMode;
  /** Path/glob denials injected into dynamically spent isolated worker members. */
  isolatedWorkerDeniedReadPaths: string[];
  isolatedWorkerDeniedGlobs: string[];
  /** Additional denials applied to coordinator/spec under blackbox reference mode. */
  coordinatorDeniedReadPaths: string[];
  coordinatorDeniedGlobs: string[];
  /** Template-specific section appended to each member's static brief. */
  briefSection: string;
}

const FORGEKERNEL_DENIED_GLOBS = [
  '**/sealed/**',
  '**/frozen/golden_reference.py',
  '**/ref_bin/**',
];

const STANDARD_BRIEF_SECTION = [
  '## 权威算子门禁工具',
  '- 契约：`op_spec_get` 查看最新冻结契约摘要（全员可用）；具备 canFreezeSpec 的成员用 `op_spec_freeze` 冻结/升级规格（v1 → v2 自动归档旧版）。',
  '- 实现：`op_init_workspace` 初始化算子脚手架（coder/coordinator），`ascend_build` 构建，`ascend_verify` 跑反作弊扫描 + 双精度黄金验证 + msSanitizer（按计划豁免）并记录候选，`ascend_profile` 跑计时/Roofline/可选封存基线对比。',
  '- 交付：具备 canDeliver 的成员调用 `op_deliver` 执行最终门禁（必须命中最新冻结 Spec 版本、verifyOk 与 antiCheatClean 均为 true 且验证证据链通过）。',
  '- 参考与沉淀：`op_rag_query` 查询静态规范/重构案例/反模式/硬件机理；`op_rag_record` 显式沉淀重构经验或反模式（也可由验证失败/显著提速/交付自动沉淀）；coordinator/verifier/coder 可用 `op_hw_kb_submit` 提交硬件机理 draft。',
  '- 策略闭环：`op_leaderboard` 查看延迟排行/lineage/dead_end/停滞诊断，`op_experiment_annotate` 标注假设与死路，`op_candidate_diff` 对比候选指标与（standard 模板下）核心源码 diff；验证失败/瓶颈分析返回的 `ragHints` 给出对症 RAG 提示。',
  '- 多保真：`ascend_verify` / `ascend_profile` 支持 `fidelityTier=r0_smoke|r1_fast|r2_full`（默认 r2_full）；`op_deliver` 仅接受 `r2_full` 候选。',
].join('\n');

const FORGEKERNEL_BRIEF_SECTION = [
  '## ForgeKernel 黑盒协作（M0 架构优先）',
  '- 严禁读取 `frozen/` 黄金源码、`sealed/` 封存基线与 `ref_bin/`（隔离成员的 deniedReadPaths/deniedGlobs 已启用）；通过 `op_spec_get` / `op_rag_query` 获取规格摘要与经验。',
  '- 先做 M0 架构设计与切分（Cube/Vector/MTE 流水、tiling、同步），再编码并依次用 `ascend_build` / `ascend_verify` / `ascend_profile` 获取权威证据。',
  '- 禁止任何形式的源码转发或引用标记（golden_reference、sealed、ref_bin、closed_ref 等），反作弊扫描命中将直接拒判并播报。',
  '- 跨代基线：coordinator/verifier 用 `op_seal_baseline` 封存已验证候选（输出黑盒 SealedRef 与去源码指令画像），后续候选通过 `ascend_profile` 的 `compareSealed` 对比 ratioVsSealedRef。',
  '- 最终交付前请确认候选属于最新冻结 Spec 版本、`fidelityTier=r2_full` 并通过权威验证，再由具备 canDeliver 的成员调用 `op_deliver`。',
  '- 黑盒策略闭环：`op_leaderboard` 读取停滞诊断，`op_experiment_annotate` 标注 lineage 与 dead_end（自动沉淀 anti_pattern），`op_candidate_diff` 仅返回指标与无源码反汇编画像，严禁向隔离成员暴露任何源码；`ragHints` 提供对症反模式/静态规范/重构经验。',
].join('\n');

/**
 * Whether `agentId` is an implementation worker subject to template source isolation.
 * Coordinator/spec/verifier (and profiler) are trusted roles; every other member inherits
 * the template's deniedReadPaths / deniedGlobs.
 */
export function legacyIsolatedWorkerAgent(agentId: string): boolean {
  return !/^(coordinator|spec|verifier|profiler)(?:$|[-_])/.test(agentId);
}

function profileIsBlackbox(profile: MeshRoleProfile): boolean {
  return profile === 'coder';
}

export type IsolatedWorkerMemberLike = {
  agentId: string;
  roleProfile?: MeshRoleProfile;
  permissions?: Partial<ProjectMemberPermissions>;
};

/**
 * Prefer explicit `permissions.isolationLevel` and `roleProfile`; fall back to the legacy
 * `agentId` prefix rule for historical records that lack the M5 fields.
 */
export function isIsolatedWorkerAgent(member: IsolatedWorkerMemberLike): boolean;
export function isIsolatedWorkerAgent(agentId: string, roleProfile?: MeshRoleProfile): boolean;
export function isIsolatedWorkerAgent(
  agentIdOrMember: string | IsolatedWorkerMemberLike,
  roleProfile?: MeshRoleProfile,
): boolean {
  if (typeof agentIdOrMember === 'string') {
    if (roleProfile) return profileIsBlackbox(roleProfile);
    return legacyIsolatedWorkerAgent(agentIdOrMember);
  }
  const explicit = agentIdOrMember.permissions?.isolationLevel;
  if (explicit === 'blackbox') return true;
  if (agentIdOrMember.roleProfile) {
    if (profileIsBlackbox(agentIdOrMember.roleProfile)) return true;
    if (explicit === 'trusted') return false;
    return legacyIsolatedWorkerAgent(agentIdOrMember.agentId);
  }
  if (explicit) return false;
  return legacyIsolatedWorkerAgent(agentIdOrMember.agentId);
}

export function resolveMeshTemplate(input: MeshTemplateResolveInput = {}): ResolvedMeshTemplate {
  const id: MeshTemplateId = input.templateId ?? 'standard-operator';
  const referenceMode: ReferenceMode = input.referenceMode ?? 'source';
  if (id !== 'forgekernel-blackbox') {
    return {
      id,
      referenceMode,
      isolatedWorkerDeniedReadPaths: [],
      isolatedWorkerDeniedGlobs: [],
      coordinatorDeniedReadPaths: [],
      coordinatorDeniedGlobs: [],
      briefSection: STANDARD_BRIEF_SECTION,
    };
  }
  const deniedPaths = [
    input.frozenDir ? path.resolve(input.frozenDir) : 'frozen',
    input.sealedDir ? path.resolve(input.sealedDir) : path.join('stage2', 'sealed'),
  ];
  const coordinatorApply = referenceMode === 'blackbox';
  return {
    id,
    referenceMode,
    isolatedWorkerDeniedReadPaths: deniedPaths,
    isolatedWorkerDeniedGlobs: [...FORGEKERNEL_DENIED_GLOBS],
    coordinatorDeniedReadPaths: coordinatorApply ? [...deniedPaths] : [],
    coordinatorDeniedGlobs: coordinatorApply ? [...FORGEKERNEL_DENIED_GLOBS] : [],
    briefSection: FORGEKERNEL_BRIEF_SECTION,
  };
}

function mergeUnique(base: readonly string[] | undefined, extra: readonly string[]): string[] | undefined {
  const merged = Array.from(new Set([...(base ?? []), ...extra]));
  return merged.length > 0 ? merged : undefined;
}

/**
 * Merge template-mandated isolation into a member's permissions. Explicit permissions can
 * never strip template denials; isolated workers always inherit the blackbox boundaries.
 */
export function applyTemplateToPermissions(
  template: ResolvedMeshTemplate,
  agentId: string,
  base: ProjectMemberPermissions,
  options: { roleProfile?: MeshRoleProfile } = {},
): ProjectMemberPermissions {
  const worker = isIsolatedWorkerAgent(
    options.roleProfile
      ? { agentId, roleProfile: options.roleProfile, permissions: base }
      : { agentId, permissions: base },
  );
  const paths = mergeUnique(
    base.deniedReadPaths,
    worker ? template.isolatedWorkerDeniedReadPaths : template.coordinatorDeniedReadPaths,
  );
  const globs = mergeUnique(
    base.deniedGlobs,
    worker ? template.isolatedWorkerDeniedGlobs : template.coordinatorDeniedGlobs,
  );
  return {
    ...base,
    ...(paths ? { deniedReadPaths: paths } : {}),
    ...(globs ? { deniedGlobs: globs } : {}),
  };
}

export function templateSkeletonOnlyForAgent(
  template: ResolvedMeshTemplate,
  memberOrAgentId: string | IsolatedWorkerMemberLike,
): boolean {
  const isolated =
    typeof memberOrAgentId === 'string'
      ? isIsolatedWorkerAgent(memberOrAgentId)
      : isIsolatedWorkerAgent(memberOrAgentId);
  return template.id === 'forgekernel-blackbox' && isolated;
}
