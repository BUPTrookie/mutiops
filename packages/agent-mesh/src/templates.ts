import path from 'node:path';
import type {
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
  '- 参考与沉淀：`op_rag_query` 查询静态规范/重构案例/反模式/硬件机理；coordinator/verifier/coder 可用 `op_hw_kb_submit` 提交硬件机理 draft。',
].join('\n');

const FORGEKERNEL_BRIEF_SECTION = [
  '## ForgeKernel 黑盒协作（M0 架构优先）',
  '- 严禁读取 `frozen/` 黄金源码、`sealed/` 封存基线与 `ref_bin/`（隔离成员的 deniedReadPaths/deniedGlobs 已启用）；通过 `op_spec_get` / `op_rag_query` 获取规格摘要与经验。',
  '- 先做 M0 架构设计与切分（Cube/Vector/MTE 流水、tiling、同步），再编码并依次用 `ascend_build` / `ascend_verify` / `ascend_profile` 获取权威证据。',
  '- 禁止任何形式的源码转发或引用标记（golden_reference、sealed、ref_bin、closed_ref 等），反作弊扫描命中将直接拒判并播报。',
  '- 跨代基线：coordinator/verifier 用 `op_seal_baseline` 封存已验证候选（输出黑盒 SealedRef 与去源码指令画像），后续候选通过 `ascend_profile` 的 `compareSealed` 对比 ratioVsSealedRef。',
  '- 最终交付前请确认候选属于最新冻结 Spec 版本并通过权威验证，再由具备 canDeliver 的成员调用 `op_deliver`。',
].join('\n');

/**
 * Whether `agentId` is an implementation worker subject to template source isolation.
 * Coordinator/spec/verifier are trusted roles; every other member (coder-*, spawned helpers)
 * inherits the template's deniedReadPaths / deniedGlobs.
 */
export function isIsolatedWorkerAgent(agentId: string): boolean {
  return !/^(coordinator|spec|verifier)(?:$|[-_])/.test(agentId);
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
): ProjectMemberPermissions {
  const worker = isIsolatedWorkerAgent(agentId);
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

export function templateSkeletonOnlyForAgent(template: ResolvedMeshTemplate, agentId: string): boolean {
  return template.id === 'forgekernel-blackbox' && isIsolatedWorkerAgent(agentId);
}
