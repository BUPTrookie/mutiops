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

export interface DetectedHarnessDefault {
  profileId: string;
  available: boolean;
  models?: ReadonlyArray<{ id: string }>;
}

const LOCAL_HARNESS_PREFERENCE = [
  'codex-exec',
  'codex',
  'claude-code',
  'antigravity',
  'opencode',
] as const;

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
  detectedHarnesses: readonly DetectedHarnessDefault[] = [],
): Record<K, RoleFormValue> {
  if (edited) {
    return previous;
  }
  const detectedByProfile = new Map(
    detectedHarnesses.map((entry) => [entry.profileId, entry]),
  );
  const availableHarnesses = detectedHarnesses.filter((entry) => entry.available);
  const preferredAvailable =
    LOCAL_HARNESS_PREFERENCE.map((id) => detectedByProfile.get(id)).find(
      (entry): entry is DetectedHarnessDefault => Boolean(entry?.available),
    ) ?? availableHarnesses[0];

  const next = { ...previous };
  for (const binding of bindings) {
    const role = binding.role as K;
    if (!(role in next)) {
      continue;
    }
    const requestedPreset = binding.presetId ?? next[role].presetId;
    const requestedInfo = detectedByProfile.get(requestedPreset);
    const shouldFallback =
      availableHarnesses.length > 0 &&
      requestedInfo?.available === false &&
      preferredAvailable !== undefined;
    const presetId = shouldFallback
      ? preferredAvailable.profileId
      : requestedPreset;
    const presetChanged = presetId !== next[role].presetId;
    // A harness change must never carry the previous harness's model or effort across.
    let model = shouldFallback
      ? ''
      : binding.model ?? (presetChanged ? '' : next[role].model);
    const chosenModels = detectedByProfile.get(presetId)?.models ?? [];
    if (
      model &&
      chosenModels.length > 0 &&
      !chosenModels.some((candidate) => candidate.id === model)
    ) {
      model = '';
    }
    const reasoningEffort =
      shouldFallback || presetChanged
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
