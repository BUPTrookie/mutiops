/**
 * Pure form-state helpers shared by `CreateTaskModal` and `App`.
 *
 * Opening the modal refreshes `system.info` asynchronously. Skill overview, preset list and
 * local harness detection may be merged globally; daemon defaults for roles/budget may fill a
 * form only while the corresponding user edit flag is clean.
 */

export interface RoleFormValue {
  presetId: string;
  model: string;
  reasoningEffort: string;
}

export interface RoleBindingDefaults {
  role: string;
  presetId?: string;
  model?: string;
  reasoningEffort?: string;
}

export interface BudgetFormValues {
  maxEvals: number;
  maxBranchesK: number;
  maxWallClockSec: number;
}

export interface BudgetDefaults {
  maxEvals: number;
  maxBranchesK: number;
  maxWallClockMs: number;
}

export interface StageSkillRefreshable {
  stageSkills: unknown;
  harnessPresets: unknown;
  detectedHarnesses?: unknown;
}

export function mergeStageSkillRefresh<T extends StageSkillRefreshable>(
  previous: T,
  incoming: Pick<T, 'stageSkills' | 'harnessPresets'> & {
    detectedHarnesses?: T['detectedHarnesses'];
  },
): T {
  return {
    ...previous,
    stageSkills: incoming.stageSkills,
    harnessPresets: incoming.harnessPresets,
    ...(incoming.detectedHarnesses !== undefined
      ? { detectedHarnesses: incoming.detectedHarnesses }
      : {}),
  };
}

export function mergeRoleDefaults<K extends string>(
  previous: Record<K, RoleFormValue>,
  bindings: readonly RoleBindingDefaults[],
  edited: boolean,
): Record<K, RoleFormValue> {
  if (edited) {
    return previous;
  }
  const next = { ...previous };
  for (const binding of bindings) {
    const role = binding.role as K;
    if (!(role in next)) {
      continue;
    }
    const presetId = binding.presetId ?? next[role].presetId;
    const presetChanged =
      binding.presetId !== undefined &&
      binding.presetId !== next[role].presetId;
    // A harness change must never carry the previous harness's model or effort across.
    const model = binding.model ?? (presetChanged ? '' : next[role].model);
    const reasoningEffort = presetChanged
      ? ''
      : binding.reasoningEffort ?? next[role].reasoningEffort ?? '';
    next[role] = { presetId, model, reasoningEffort };
  }
  return next;
}

export function budgetFromDefaults(defaults: BudgetDefaults): BudgetFormValues {
  return {
    maxEvals: defaults.maxEvals,
    maxBranchesK: defaults.maxBranchesK,
    maxWallClockSec: Math.round(defaults.maxWallClockMs / 1000),
  };
}

export interface LateSystemInfoApplication<K extends string> {
  roles: Record<K, RoleFormValue>;
  budget: BudgetFormValues;
  rolesEdited: boolean;
  budgetEdited: boolean;
}

/** Apply a late `system.info` without overwriting fields the user already edited. */
export function applyLateSystemInfo<K extends string>(
  state: LateSystemInfoApplication<K>,
  incoming: { bindings: readonly RoleBindingDefaults[]; budget: BudgetDefaults },
): LateSystemInfoApplication<K> {
  return {
    roles: mergeRoleDefaults(state.roles, incoming.bindings, state.rolesEdited),
    budget: state.budgetEdited ? state.budget : budgetFromDefaults(incoming.budget),
    rolesEdited: state.rolesEdited,
    budgetEdited: state.budgetEdited,
  };
}
