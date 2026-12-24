import type {
  MeshTemplateId,
  RoleHarnessBinding,
  RuntimeProfile,
  TaskCreateParams,
} from './rpc-client';
import type { RoleFormValue } from './task-form-defaults';

export type TaskRoleKey =
  | 'coordinator'
  | 'stage1_design'
  | 'stage2_leader'
  | 'stage2_subagent'
  | 'stage3_verify';

export const MESH_ROLE_KEYS: readonly TaskRoleKey[] = [
  'coordinator',
  'stage1_design',
  'stage2_leader',
  'stage2_subagent',
  'stage3_verify',
];

export interface TaskCreatePayloadInput {
  operatorName: string;
  requirementPrompt?: string;
  workspaceDir?: string;
  meshTemplate?: MeshTemplateId;
  kernelLanguage?: string;
  roleConfig: Record<TaskRoleKey, RoleFormValue>;
  presets: readonly Pick<RuntimeProfile, 'profileId' | 'protocolDriver'>[];
}

/**
 * Build the exact `task.create` payload submitted by `CreateTaskModal`.
 * Kept pure so the daemon RPC and desktop form regression tests exercise the real shape.
 */
export function buildTaskCreateParams(input: TaskCreatePayloadInput): TaskCreateParams {
  const meshTemplate: MeshTemplateId = input.meshTemplate ?? 'standard-operator';
  const kernelLanguage = input.kernelLanguage?.trim() || 'ascendc';
  const roleBindings: RoleHarnessBinding[] = MESH_ROLE_KEYS.filter(
    (role) => input.roleConfig[role] !== undefined,
  ).map((role) => {
    const cfg = input.roleConfig[role];
    const preset = input.presets.find((candidate) => candidate.profileId === cfg.presetId);
    return {
      role,
      instanceId: `${role}-${cfg.presetId}`,
      presetId: cfg.presetId,
      ...(preset ? { protocolDriver: preset.protocolDriver } : {}),
      ...(cfg.model.trim() ? { model: cfg.model.trim() } : {}),
      ...(cfg.reasoningEffort.trim()
        ? { reasoningEffort: cfg.reasoningEffort.trim() }
        : {}),
    };
  });

  const referenceMode =
    meshTemplate === 'forgekernel-blackbox'
      ? 'blackbox'
      : meshTemplate === 'forgekernel-whitebox'
        ? 'source'
        : undefined;

  return {
    operatorName: input.operatorName.trim(),
    requirementPrompt: input.requirementPrompt?.trim() ?? '',
    ...(input.workspaceDir?.trim() ? { workspaceDir: input.workspaceDir.trim() } : {}),
    meshTemplate,
    kernelLanguage,
    roleBindings,
    ...(referenceMode ? { strategyOptions: { referenceMode } } : {}),
  };
}
