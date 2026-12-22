import type {
  MeshTemplateId,
  ProjectExecutionMode,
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

/** The four default mesh members map onto these stage roles (`stage2_leader` is workflow-only). */
export const MESH_ROLE_KEYS: readonly TaskRoleKey[] = [
  'coordinator',
  'stage1_design',
  'stage2_subagent',
  'stage3_verify',
];

export interface TaskCreatePayloadInput {
  operatorName: string;
  requirementPrompt?: string;
  workspaceDir?: string;
  executionMode?: ProjectExecutionMode;
  meshTemplate?: MeshTemplateId;
  kernelLanguage?: string;
  stage2StrategyId: string;
  roleConfig: Record<TaskRoleKey, RoleFormValue>;
  presets: readonly Pick<RuntimeProfile, 'profileId' | 'protocolDriver'>[];
  enableOuterLoop: boolean;
  enableRag: boolean;
  enableStageSkills: boolean;
  stagnationWindowW: number;
  parallelBranches: number;
  enableMultiFidelity: boolean;
  enableFailureTriage: boolean;
  enableCrossBranchCrossover: boolean;
  supportsParallelBranches: boolean;
  supportsMultiFidelity: boolean;
  referenceMode: 'source' | 'blackbox';
  generationStartMode: 'clean-slate' | 'warm-start';
  maxGenerations: number;
  enableM0HardFreeze: boolean;
  enableM0AuditOnGreen: boolean;
  enableCompanionPackageExemption: boolean;
  maxBranchesK: number;
  deliveryKind: 'budget_optimal' | 'explicit_target';
  targetSpeedup: number;
  targetLatencyUs: string;
}

/**
 * Build the exact `task.create` payload submitted by `CreateTaskModal`.
 * Kept pure so the stage2 resolver and daemon RPC regression tests exercise the real shape.
 */
export function buildTaskCreateParams(input: TaskCreatePayloadInput): TaskCreateParams {
  const executionMode: ProjectExecutionMode = input.executionMode ?? 'workflow';
  const meshTemplate: MeshTemplateId = input.meshTemplate ?? 'standard-operator';
  const kernelLanguage = input.kernelLanguage?.trim() || 'ascendc';
  const isMesh = executionMode === 'mesh';
  const isMeshBlackbox = isMesh && meshTemplate === 'forgekernel-blackbox';
  const isMeshWhitebox = isMesh && meshTemplate === 'forgekernel-whitebox';
  const isMeshForge = isMeshBlackbox || isMeshWhitebox;
  const roleKeys: TaskRoleKey[] = isMesh
    ? MESH_ROLE_KEYS.filter((role) => input.roleConfig[role] !== undefined)
    : (Object.keys(input.roleConfig) as TaskRoleKey[]);
  const roleBindings: RoleHarnessBinding[] = roleKeys.map((role) => {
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

  const clampedParallelBranches = Math.min(
    6,
    Math.max(1, Math.round(input.parallelBranches || 1)),
  );
  const clampedWindowW = Math.max(1, Math.round(input.stagnationWindowW || 2));
  // Mesh mode ignores the workflow strategy selector; both ForgeKernel mesh templates run on
  // the forge-ascend-loop strategy so the daemon accepts `referenceMode` in strict validation.
  const effectiveStrategyId = isMesh
    ? isMeshForge
      ? 'forge-ascend-loop'
      : 'leader-subagent-dual-loop'
    : input.stage2StrategyId;
  const isForgeAscend = effectiveStrategyId === 'forge-ascend-loop';

  const parsedLatency = Number(input.targetLatencyUs);
  const deliveryMode =
    input.deliveryKind === 'explicit_target'
      ? {
          kind: 'explicit_target' as const,
          ...(input.targetSpeedup > 0 ? { targetSpeedup: input.targetSpeedup } : {}),
          ...(input.targetLatencyUs.trim() &&
          Number.isFinite(parsedLatency) &&
          parsedLatency > 0
            ? { targetLatencyUs: parsedLatency }
            : {}),
        }
      : { kind: 'budget_optimal' as const };

  const strategyOptions: Record<string, unknown> = {
    ...(input.supportsParallelBranches
      ? { parallelBranches: clampedParallelBranches }
      : {}),
    ...(input.supportsMultiFidelity ? { enableMultiFidelity: input.enableMultiFidelity } : {}),
    enableFailureTriage: input.enableFailureTriage,
    enableCrossBranchCrossover: input.enableCrossBranchCrossover,
    maxBranchesK: Math.max(1, Math.round(input.maxBranchesK || 4)),
    ...(isForgeAscend
      ? {
          referenceMode: isMeshWhitebox
            ? 'source'
            : isMeshBlackbox
              ? 'blackbox'
              : input.referenceMode,
          generationStartMode: input.generationStartMode,
          maxGenerations: Math.min(
            6,
            Math.max(1, Math.round(input.maxGenerations || 3)),
          ),
          enableM0HardFreeze: input.enableM0HardFreeze,
          enableM0AuditOnGreen: input.enableM0AuditOnGreen,
          enableCompanionPackageExemption: input.enableCompanionPackageExemption,
        }
      : {}),
  };

  return {
    operatorName: input.operatorName.trim(),
    requirementPrompt: input.requirementPrompt?.trim() ?? '',
    ...(input.workspaceDir?.trim() ? { workspaceDir: input.workspaceDir.trim() } : {}),
    executionMode,
    meshTemplate,
    kernelLanguage,
    stage2StrategyId: effectiveStrategyId,
    roleBindings,
    enableOuterLoop: input.enableOuterLoop,
    enableRag: input.enableRag,
    enableStageSkills: input.enableStageSkills,
    stagnationWindowW: clampedWindowW,
    ...(input.supportsParallelBranches
      ? { parallelBranches: clampedParallelBranches }
      : {}),
    ...(input.supportsMultiFidelity
      ? { enableMultiFidelity: input.enableMultiFidelity }
      : {}),
    enableFailureTriage: input.enableFailureTriage,
    enableCrossBranchCrossover: input.enableCrossBranchCrossover,
    ...(isForgeAscend
      ? {
          enableM0AuditOnGreen: input.enableM0AuditOnGreen,
          enableCompanionPackageExemption: input.enableCompanionPackageExemption,
        }
      : {}),
    strategyOptions,
    deliveryMode,
  };
}
