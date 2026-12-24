import type {
  MeshIsolationLevel,
  MeshRoleProfile,
  MeshWorkspaceMode,
  ProjectMember,
  ProjectMemberInput,
  ProjectMemberPermissions,
} from '@multiops/contracts';
import {
  applyTemplateToPermissions,
  isIsolatedWorkerAgent,
  type ResolvedMeshTemplate,
} from './templates.js';

export interface DefaultMeshMemberSpec {
  agentId: string;
  displayName: string;
  roleSummary: string;
  roleProfile: MeshRoleProfile;
  workspaceMode: MeshWorkspaceMode;
  permissions: {
    canSpawn: boolean;
    canFreezeSpec: boolean;
    canDeliver: boolean;
  };
}

export interface ResolvedMemberCapabilities {
  roleProfile: MeshRoleProfile;
  workspaceMode: MeshWorkspaceMode;
  isolationLevel: MeshIsolationLevel;
  canSpawn: boolean;
  canFreezeSpec: boolean;
  canDeliver: boolean;
  canInitWorkspace: boolean;
  canBuildVerify: boolean;
  canSealBaseline: boolean;
  canRecordRag: boolean;
  workspaceWrite: boolean;
}

/**
 * Built-in role profile defaults. Explicit `member.permissions` bits always win over these
 * defaults; legacy members missing the newer bits inherit them through `resolveMemberCapabilities`.
 */
export const ROLE_PROFILE_DEFAULTS: Record<MeshRoleProfile, ResolvedMemberCapabilities> = {
  coordinator: {
    roleProfile: 'coordinator',
    workspaceMode: 'inherit',
    isolationLevel: 'trusted',
    canSpawn: true,
    canFreezeSpec: true,
    canDeliver: true,
    canInitWorkspace: true,
    canBuildVerify: true,
    canSealBaseline: true,
    canRecordRag: true,
    workspaceWrite: false,
  },
  spec: {
    roleProfile: 'spec',
    workspaceMode: 'inherit',
    isolationLevel: 'trusted',
    canSpawn: false,
    canFreezeSpec: true,
    canDeliver: false,
    canInitWorkspace: false,
    canBuildVerify: false,
    canSealBaseline: false,
    canRecordRag: true,
    workspaceWrite: true,
  },
  leader: {
    roleProfile: 'leader',
    workspaceMode: 'inherit',
    isolationLevel: 'trusted',
    canSpawn: true,
    canFreezeSpec: false,
    canDeliver: false,
    canInitWorkspace: false,
    canBuildVerify: true,
    canSealBaseline: true,
    canRecordRag: true,
    workspaceWrite: false,
  },
  coder: {
    roleProfile: 'coder',
    workspaceMode: 'isolated',
    isolationLevel: 'blackbox',
    canSpawn: false,
    canFreezeSpec: false,
    canDeliver: false,
    canInitWorkspace: true,
    canBuildVerify: true,
    canSealBaseline: false,
    canRecordRag: true,
    workspaceWrite: true,
  },
  verifier: {
    roleProfile: 'verifier',
    workspaceMode: 'inherit',
    isolationLevel: 'trusted',
    canSpawn: false,
    canFreezeSpec: false,
    canDeliver: true,
    canInitWorkspace: false,
    canBuildVerify: true,
    canSealBaseline: true,
    canRecordRag: true,
    workspaceWrite: false,
  },
  profiler: {
    roleProfile: 'profiler',
    workspaceMode: 'inherit',
    isolationLevel: 'trusted',
    canSpawn: false,
    canFreezeSpec: false,
    canDeliver: false,
    canInitWorkspace: false,
    canBuildVerify: true,
    canSealBaseline: true,
    canRecordRag: true,
    workspaceWrite: false,
  },
  custom: {
    roleProfile: 'custom',
    workspaceMode: 'inherit',
    isolationLevel: 'trusted',
    canSpawn: false,
    canFreezeSpec: false,
    canDeliver: false,
    canInitWorkspace: false,
    canBuildVerify: false,
    canSealBaseline: false,
    canRecordRag: true,
    workspaceWrite: false,
  },
};

export type MemberCapabilityInput = Pick<ProjectMember, 'agentId' | 'permissions'> & {
  roleProfile?: MeshRoleProfile;
  workspaceMode?: MeshWorkspaceMode;
};

/** Infer a role profile from the legacy `agentId` prefix when no explicit profile is stored. */
export function inferRoleProfileFromAgentId(agentId: string): MeshRoleProfile {
  if (/^coordinator(?:$|[-_])/.test(agentId)) return 'coordinator';
  if (/^spec(?:$|[-_])/.test(agentId)) return 'spec';
  if (/^leader(?:$|[-_])/.test(agentId)) return 'leader';
  if (/^verifier(?:$|[-_])/.test(agentId)) return 'verifier';
  if (/^profiler(?:$|[-_])/.test(agentId)) return 'profiler';
  if (/^coder(?:$|[-_])/.test(agentId)) return 'coder';
  if (/^executor(?:$|[-_])/.test(agentId)) return 'coder';
  return 'custom';
}

export function resolveRoleProfile(member: {
  agentId: string;
  roleProfile?: MeshRoleProfile;
}): MeshRoleProfile {
  return member.roleProfile ?? inferRoleProfileFromAgentId(member.agentId);
}

/**
 * Resolve effective capabilities for a member, filling the M5 permission bits from the
 * member's role profile (or legacy agentId prefix) when historical records omit them.
 */
export function resolveMemberCapabilities(member: MemberCapabilityInput): ResolvedMemberCapabilities {
  const roleProfile = resolveRoleProfile(member);
  const defaults = ROLE_PROFILE_DEFAULTS[roleProfile];
  const perms = member.permissions;
  const legacyUnknownWorker =
    member.roleProfile === undefined &&
    roleProfile === 'custom' &&
    isIsolatedWorkerAgent(member.agentId);
  const isolationLevel: MeshIsolationLevel =
    perms.isolationLevel ?? (legacyUnknownWorker ? 'blackbox' : defaults.isolationLevel);
  const workspaceWrite =
    perms.workspaceWrite ?? (legacyUnknownWorker ? true : defaults.workspaceWrite);
  const workspaceMode: MeshWorkspaceMode =
    member.workspaceMode ??
    (legacyUnknownWorker || (roleProfile === 'coder' && isolationLevel === 'blackbox')
      ? 'isolated'
      : defaults.workspaceMode);
  return {
    roleProfile,
    workspaceMode,
    isolationLevel,
    canSpawn: perms.canSpawn ?? defaults.canSpawn,
    canFreezeSpec: perms.canFreezeSpec ?? defaults.canFreezeSpec,
    canDeliver: perms.canDeliver ?? defaults.canDeliver,
    canInitWorkspace: perms.canInitWorkspace ?? defaults.canInitWorkspace,
    canBuildVerify: perms.canBuildVerify ?? defaults.canBuildVerify,
    canSealBaseline: perms.canSealBaseline ?? defaults.canSealBaseline,
    canRecordRag: perms.canRecordRag ?? defaults.canRecordRag,
    workspaceWrite,
  };
}

export function resolveWorkspaceModeForProfile(
  roleProfile: MeshRoleProfile,
  explicit?: MeshWorkspaceMode,
): MeshWorkspaceMode {
  return explicit ?? ROLE_PROFILE_DEFAULTS[roleProfile].workspaceMode;
}

/**
 * Build concrete permissions for a member from a role profile plus explicit overrides.
 * When a template is supplied its isolation boundaries are merged non-strippably.
 */
export function buildMemberPermissions(input: {
  agentId: string;
  roleProfile?: MeshRoleProfile;
  permissions?: Partial<ProjectMemberPermissions>;
  template?: ResolvedMeshTemplate;
}): { roleProfile: MeshRoleProfile; permissions: ProjectMemberPermissions } {
  const roleProfile = input.roleProfile ?? inferRoleProfileFromAgentId(input.agentId);
  const defaults = ROLE_PROFILE_DEFAULTS[roleProfile];
  const explicit = input.permissions;
  const legacyUnknownWorker =
    input.roleProfile === undefined &&
    roleProfile === 'custom' &&
    isIsolatedWorkerAgent(input.agentId);
  const isolationLevel: MeshIsolationLevel =
    explicit?.isolationLevel ?? (legacyUnknownWorker ? 'blackbox' : defaults.isolationLevel);
  const workspaceWrite =
    explicit?.workspaceWrite ?? (legacyUnknownWorker ? true : defaults.workspaceWrite);
  const base: ProjectMemberPermissions = {
    canSpawn: explicit?.canSpawn ?? defaults.canSpawn,
    canFreezeSpec: explicit?.canFreezeSpec ?? defaults.canFreezeSpec,
    canDeliver: explicit?.canDeliver ?? defaults.canDeliver,
    canInitWorkspace: explicit?.canInitWorkspace ?? defaults.canInitWorkspace,
    canBuildVerify: explicit?.canBuildVerify ?? defaults.canBuildVerify,
    canSealBaseline: explicit?.canSealBaseline ?? defaults.canSealBaseline,
    canRecordRag: explicit?.canRecordRag ?? defaults.canRecordRag,
    workspaceWrite,
    isolationLevel,
    ...(explicit?.deniedReadPaths && explicit.deniedReadPaths.length > 0
      ? { deniedReadPaths: [...explicit.deniedReadPaths] }
      : {}),
    ...(explicit?.deniedGlobs && explicit.deniedGlobs.length > 0
      ? { deniedGlobs: [...explicit.deniedGlobs] }
      : {}),
  };
  const permissions = input.template
    ? applyTemplateToPermissions(input.template, input.agentId, base, { roleProfile })
    : base;
  return { roleProfile, permissions };
}

/** Default 5-member roster seeded into every new mesh-mode project. */
export const DEFAULT_MESH_MEMBERS: readonly DefaultMeshMemberSpec[] = [
  {
    agentId: 'coordinator',
    displayName: '总控',
    roleSummary: '总控与汇报：对接用户、拆解全局目标、协调规格/优化/验收节奏并汇总进展',
    roleProfile: 'coordinator',
    workspaceMode: 'inherit',
    permissions: { canSpawn: true, canFreezeSpec: true, canDeliver: true },
  },
  {
    agentId: 'spec',
    displayName: '规格设计',
    roleSummary: '规格设计与黄金用例：撰写并冻结数学契约、黄金测试用例与执行计划',
    roleProfile: 'spec',
    workspaceMode: 'inherit',
    permissions: { canSpawn: false, canFreezeSpec: true, canDeliver: false },
  },
  {
    agentId: 'leader',
    displayName: '优化主控',
    roleSummary:
      '优化主控：核算 MFU/MBU Roofline 上限、解读 msprof 与停滞信号、决策 M1 微调与 M0 重构/跨代封存，并向执行算子派发优化指令',
    roleProfile: 'leader',
    workspaceMode: 'inherit',
    permissions: { canSpawn: true, canFreezeSpec: false, canDeliver: false },
  },
  {
    agentId: 'executor',
    displayName: '算子执行',
    roleSummary: '算子执行与实现：在独立 worktree 中编写 Ascend C / TileLang 算子并执行构建、验证与性能剖析',
    roleProfile: 'coder',
    workspaceMode: 'isolated',
    permissions: { canSpawn: false, canFreezeSpec: false, canDeliver: false },
  },
  {
    agentId: 'verifier',
    displayName: '验收审计',
    roleSummary: '验收与反作弊审计：执行权威验证、核对证据链并决定是否具备交付条件',
    roleProfile: 'verifier',
    workspaceMode: 'inherit',
    permissions: { canSpawn: false, canFreezeSpec: false, canDeliver: true },
  },
];

export interface IsolatedWorktreeAllocation {
  worktreePath: string;
  branchId?: string;
}

export interface CreateDefaultMeshMembersOptions {
  worktreePath: string;
  /** Preset used when no per-agent preset is supplied. */
  harnessPresetId?: string;
  presetByAgent?: Partial<Record<string, string>>;
  modelByAgent?: Partial<Record<string, string>>;
  reasoningEffortByAgent?: Partial<Record<string, string>>;
  /** When present, template isolation (deniedReadPaths/deniedGlobs) is merged into permissions. */
  template?: ResolvedMeshTemplate;
  /** Dedicated worktrees allocated for members whose workspaceMode resolves to `isolated`. */
  isolatedWorktreeByAgent?: Partial<Record<string, IsolatedWorktreeAllocation>>;
  overrides?: Partial<Record<string, Partial<ProjectMemberInput>>>;
}

/** Build the default 5 member records ready for `MeshStore.upsertMember`. */
export function createDefaultMeshMembers(
  options: CreateDefaultMeshMembersOptions,
): ProjectMemberInput[] {
  const defaultPreset = options.harnessPresetId ?? 'claude-code';
  return DEFAULT_MESH_MEMBERS.map((spec) => {
    const override = options.overrides?.[spec.agentId] ?? {};
    const roleProfile = override.roleProfile ?? spec.roleProfile;
    const workspaceMode =
      override.workspaceMode ??
      resolveWorkspaceModeForProfile(roleProfile, spec.workspaceMode);
    const { permissions } = buildMemberPermissions({
      agentId: spec.agentId,
      roleProfile,
      permissions: {
        ...spec.permissions,
        ...(override.permissions ?? {}),
      },
      ...(options.template ? { template: options.template } : {}),
    });
    const isolated = options.isolatedWorktreeByAgent?.[spec.agentId];
    const useIsolated = workspaceMode === 'isolated' && isolated !== undefined;
    const worktreePath = useIsolated ? isolated.worktreePath : options.worktreePath;
    const branchId = useIsolated ? isolated.branchId : undefined;
    const model = override.model ?? options.modelByAgent?.[spec.agentId];
    const reasoningEffort =
      override.reasoningEffort ?? options.reasoningEffortByAgent?.[spec.agentId];
    return {
      agentId: spec.agentId,
      displayName: spec.displayName,
      roleSummary: spec.roleSummary,
      roleProfile,
      workspaceMode,
      harnessPresetId:
        override.harnessPresetId ?? options.presetByAgent?.[spec.agentId] ?? defaultPreset,
      worktreePath,
      ...(branchId ? { branchId } : {}),
      state: 'waiting',
      statusLine: '待命中',
      ...override,
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      permissions,
    } as ProjectMemberInput;
  });
}
