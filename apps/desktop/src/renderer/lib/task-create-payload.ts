import type { RoleHarnessBinding, RuntimeProfile, TaskCreateParams } from './rpc-client';
import type { RoleFormValue } from './task-form-defaults';

export type TaskRoleKey =
  | 'coordinator'
  | 'stage1_design'
  | 'stage2_leader'
  | 'stage2_subagent'
  | 'stage3_verify';

export interface TaskCreatePayloadInput {
  operatorName: string;
  requirementPrompt?: string;
  workspaceDir?: string;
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
  maxEvals: number;
  maxBranchesK: number;
  maxWallClockSec: number;
  deliveryKind: 'budget_optimal' | 'explicit_target';
  targetSpeedup: number;
  targetLatencyUs: string;
}

/**
 * Build the exact `task.create` payload submitted by `CreateTaskModal`.
 * Kept pure so the stage2 resolver and daemon RPC regression tests exercise the real shape.
 */
export function buildTaskCreateParams(input: TaskCreatePayloadInput): TaskCreateParams {
  const roleBindings: RoleHarnessBinding[] = (
    Object.keys(input.roleConfig) as TaskRoleKey[]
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

  const clampedParallelBranches = Math.min(
    6,
    Math.max(1, Math.round(input.parallelBranches || 1)),
  );
  const clampedWindowW = Math.max(1, Math.round(input.stagnationWindowW || 2));
  const isForgeAscend = input.stage2StrategyId === 'forge-ascend-loop';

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
    ...(isForgeAscend
      ? {
          referenceMode: input.referenceMode,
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
    stage2StrategyId: input.stage2StrategyId,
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
    budgetLimit: {
      maxEvals: Math.max(1, input.maxEvals),
      maxBranchesK: Math.max(1, input.maxBranchesK),
      maxWallClockMs: Math.max(10_000, input.maxWallClockSec * 1000),
    },
    deliveryMode,
  };
}
