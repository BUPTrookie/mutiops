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
  '- 契约：`op_context(action="spec")` 查看最新冻结契约摘要（全员可用）；具备 canFreezeSpec 的成员用 `op_spec_freeze` 冻结/升级规格（v1 → v2 自动归档旧版）。',
  '- 实现：`ascend_run(action="init")` 初始化算子脚手架（coder/coordinator），`ascend_run(action="build")` 构建，`ascend_run(action="verify")` 跑反作弊扫描 + 双精度黄金验证 + msSanitizer（按计划豁免）并记录候选，`ascend_run(action="profile")` 跑计时/Roofline/可选封存基线对比，`ascend_run(action="sim_profile")` 纯 CPU 周期仿真，`ascend_run(action="dual_profile")` 并行采集真机指标与 CPU 流水排布。',
  '- 交付：具备 canDeliver 的成员调用 `op_deliver` 执行最终门禁（必须命中最新冻结 Spec 版本、verifyOk 与 antiCheatClean 均为 true 且验证证据链通过）。',
  '- 参考与沉淀：`op_context(action="rag_query")` 查询静态规范/重构案例/反模式/硬件机理；`op_context(action="rag_record")` 按「宁缺毋滥」显式沉淀带具体改动、量化指标与真实根因的重构经验或反模式（日常 verify 失败与中间 profile 波动不再自动灌库，仅高价值交付由 `op_deliver` 过质量门禁后沉淀）；coordinator/spec/leader/coder 可用 `op_context(action="hw_kb_submit")` 提交硬件机理 draft。',
  '- 策略闭环：`op_context(action="leaderboard")` 查看延迟排行/lineage/dead_end/停滞诊断，`op_context(action="annotate")` 标注假设与死路，`op_context(action="diff")` 对比候选指标与（standard 模板下）核心源码 diff；验证失败/瓶颈分析返回的 `ragHints` 给出对症 RAG 提示。',
  '- 多保真：`ascend_run(action="verify")` / `ascend_run(action="profile")` 支持 `fidelityTier=r0_smoke|r1_fast|r2_full`（默认 r2_full）；`op_deliver` 仅接受 `r2_full` 候选。',
].join('\n');

const FORGEKERNEL_BRIEF_SECTION = [
  '## ForgeKernel 黑盒协作（M0 架构优先 + 真黑盒跨代）',
  '- 严禁读取 `frozen/` 黄金源码、`sealed/` 封存基线与 `ref_bin/`（隔离成员的 deniedReadPaths/deniedGlobs 已启用，且相互禁止读取其他隔离成员的 worktree）；通过 `op_context(action="spec")` / `op_context(action="rag_query")` 获取规格摘要与经验。',
  '- 先做 M0 架构设计与切分（Cube/Vector/MTE 流水、tiling、同步），再编码并依次用 `ascend_run(action="build")` / `ascend_run(action="verify")` / `ascend_run(action="profile")` 获取权威证据。',
  '- 禁止任何形式的源码转发或引用标记（golden_reference、sealed、ref_bin、closed_ref 等），反作弊扫描命中将直接拒判并播报；隔离成员严禁通过 `op_branch_promote` 拉取其他成员或封存代际源码。',
  '- 跨代封存：coordinator/spec 用 `ascend_run(action="seal_baseline")` 封存已验证候选（输出黑盒 SealedRef、去源码指令画像与 `blackboxNextGenGuide`），后续候选通过 `ascend_run(action="profile", compareSealed=true)` 的 ratioVsSealedRef 对比。',
  '- 真黑盒跨代闭环（停旧启新）：Gen 0 封存为 `gen0` 后，`@leader` 按 `blackboxNextGenGuide` 先 `team_manage(action="stop", agentId="<旧执行者>")` 停掉旧执行者并切断上下文锚定，再 `team_manage(action="spawn", agentId="<新一代执行者>", roleProfile="coder", workspaceMode="isolated", ...)` 启动全新一代执行者；新执行者在独立空 worktree 中零上一代源码与历史记忆白页重构，只依据规格摘要、去源码指令画像、硬件瓶颈与要超越的目标，再通过 `compareSealed=true` 向旧代际发起挑战。白盒可同一执行者增量演进或 `promote(sourceGenId)` 热启动，黑盒必须“停旧启新”破锚定。',
  '- 最终交付前请确认候选属于最新冻结 Spec 版本、`fidelityTier=r2_full` 并通过权威验证，再由具备 canDeliver 的成员调用 `op_deliver`。',
  '- 黑盒策略闭环：`op_context(action="leaderboard")` 优先按真机 `deviceLatencyUs` 读取排行与停滞诊断，`op_context(action="annotate")` 标注 lineage 与 dead_end（仅高信息量实测根因会过质量门禁自动沉淀 anti_pattern），`op_context(action="diff")` 仅返回指标与无源码反汇编画像（同时展示 deviceLatencyUs 与 host-event medianLatencyUs），严禁向隔离成员暴露任何源码；`ragHints` 提供对症反模式/静态规范/重构经验。',
].join('\n');

export const FORGEKERNEL_WHITEBOX_BRIEF_SECTION = [
  '## ForgeKernel 明盒协作（M0 架构优先 + 跨代源码可读）',
  '- 明盒团队保留 M0 架构优先与跨代封存基线：先做 M0 架构设计与切分（Cube/Vector/MTE 流水、tiling、同步），再用 `ascend_run(action="profile", compareSealed=true)` 对齐上一代封存基线的 `ratioVsSealedRef` 与 `ARCH_REF` 反汇编画像。',
  '- 上一代封存源码可读：用 `op_context(action="sealed_source")` 列出/读取 `sealed/<genId>/src/` 源码（省略 genId 默认最新代际，`listOnly=true` 仅列文件）；用 `op_context(action="diff")` 查看指标、反汇编画像与核心源码 diff 摘要；可用 `ascend_run(action="promote", sourceGenId=...)` 将上一代封存源码拉入自己的独立 worktree 热启动演进。',
  '- 仍须遵守黄金参考隔离与反作弊门禁：严禁读取或抄袭 `frozen/golden_reference.py`（deniedGlobs 已隔离），严禁源码转发标记，也严禁调用 `aclnn`/`torch_npu` 等外部算子；反作弊扫描命中将直接拒判并播报。',
  '- 跨代封存：coordinator/spec 用 `ascend_run(action="seal_baseline")` 封存已验证候选（归档当前源码快照到 `sealed/<genId>/src/` 并输出指令画像），后续候选通过 `ascend_run(action="profile", compareSealed=true)` 对比 `ratioVsSealedRef`；停滞时按 `op_context(action="leaderboard")` 的停滞诊断执行外循环重构（`outer_loop_refactor`）。',
  '- 最终交付前请确认候选属于最新冻结 Spec 版本、`fidelityTier=r2_full` 并通过权威验证，再由具备 canDeliver 的成员调用 `op_deliver`。',
].join('\n');

/**
 * Whether `agentId` is an implementation worker subject to template source isolation.
 * Coordinator/spec/leader (and profiler/historical verifier) are trusted roles; every other
 * member inherits the template's deniedReadPaths / deniedGlobs.
 */
export function legacyIsolatedWorkerAgent(agentId: string): boolean {
  return !/^(coordinator|spec|leader|verifier|profiler)(?:$|[-_])/.test(agentId);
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
    return profileIsBlackbox(agentIdOrMember.roleProfile);
  }
  if (explicit === 'trusted') return false;
  return legacyIsolatedWorkerAgent(agentIdOrMember.agentId);
}

export function resolveMeshTemplate(input: MeshTemplateResolveInput = {}): ResolvedMeshTemplate {
  const id: MeshTemplateId = input.templateId ?? 'standard-operator';
  const referenceMode: ReferenceMode = input.referenceMode ?? 'source';
  if (id === 'forgekernel-whitebox') {
    return {
      id,
      referenceMode: 'source',
      isolatedWorkerDeniedReadPaths: [],
      isolatedWorkerDeniedGlobs: ['**/frozen/golden_reference.py'],
      coordinatorDeniedReadPaths: [],
      coordinatorDeniedGlobs: [],
      briefSection: FORGEKERNEL_WHITEBOX_BRIEF_SECTION,
    };
  }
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
