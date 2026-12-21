import type { ProjectMemberInput } from '@multiops/contracts';
import {
  applyTemplateToPermissions,
  type ResolvedMeshTemplate,
} from './templates.js';

export interface DefaultMeshMemberSpec {
  agentId: string;
  displayName: string;
  roleSummary: string;
  permissions: {
    canSpawn: boolean;
    canFreezeSpec: boolean;
    canDeliver: boolean;
  };
}

/** Default 4-member roster seeded into every new mesh-mode project. */
export const DEFAULT_MESH_MEMBERS: readonly DefaultMeshMemberSpec[] = [
  {
    agentId: 'coordinator',
    displayName: '总控',
    roleSummary: '总控与汇报：拆解目标、协调成员分工、汇总进展并向用户汇报',
    permissions: { canSpawn: true, canFreezeSpec: true, canDeliver: true },
  },
  {
    agentId: 'spec',
    displayName: '规格设计',
    roleSummary: '规格设计与黄金用例：撰写并冻结数学契约、黄金测试用例与执行计划',
    permissions: { canSpawn: false, canFreezeSpec: true, canDeliver: false },
  },
  {
    agentId: 'coder-1',
    displayName: '算子实现',
    roleSummary: '算子实现与性能优化：在独立 worktree 中实现并优化 Ascend C / TileLang 算子',
    permissions: { canSpawn: false, canFreezeSpec: false, canDeliver: false },
  },
  {
    agentId: 'verifier',
    displayName: '验收审计',
    roleSummary: '验收与反作弊审计：执行权威验证、核对证据链并决定是否具备交付条件',
    permissions: { canSpawn: false, canFreezeSpec: false, canDeliver: true },
  },
];

export interface CreateDefaultMeshMembersOptions {
  worktreePath: string;
  /** Preset used when no per-agent preset is supplied. */
  harnessPresetId?: string;
  presetByAgent?: Partial<Record<string, string>>;
  modelByAgent?: Partial<Record<string, string>>;
  reasoningEffortByAgent?: Partial<Record<string, string>>;
  /** When present, template isolation (deniedReadPaths/deniedGlobs) is merged into permissions. */
  template?: ResolvedMeshTemplate;
  overrides?: Partial<Record<string, Partial<ProjectMemberInput>>>;
}

/** Build the default 4 member records ready for `MeshStore.upsertMember`. */
export function createDefaultMeshMembers(
  options: CreateDefaultMeshMembersOptions,
): ProjectMemberInput[] {
  const defaultPreset = options.harnessPresetId ?? 'claude-code';
  return DEFAULT_MESH_MEMBERS.map((spec) => {
    const override = options.overrides?.[spec.agentId] ?? {};
    const basePermissions = {
      ...spec.permissions,
      ...(override.permissions ?? {}),
    };
    const permissions = options.template
      ? applyTemplateToPermissions(options.template, spec.agentId, basePermissions)
      : basePermissions;
    const model = override.model ?? options.modelByAgent?.[spec.agentId];
    const reasoningEffort =
      override.reasoningEffort ?? options.reasoningEffortByAgent?.[spec.agentId];
    return {
      agentId: spec.agentId,
      displayName: spec.displayName,
      roleSummary: spec.roleSummary,
      harnessPresetId:
        override.harnessPresetId ?? options.presetByAgent?.[spec.agentId] ?? defaultPreset,
      worktreePath: options.worktreePath,
      state: 'waiting',
      statusLine: '待命中',
      ...override,
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      permissions,
    } as ProjectMemberInput;
  });
}
