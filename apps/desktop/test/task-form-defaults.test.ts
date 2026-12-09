import { describe, expect, it } from 'vitest';
import {
  applyLateSystemInfo,
  budgetFromDefaults,
  mergeRoleDefaults,
  mergeStageSkillRefresh,
  type RoleFormValue,
} from '../src/renderer/lib/task-form-defaults.js';

type Role = 'stage1_design' | 'stage2_leader' | 'stage2_subagent' | 'stage3_verify' | 'coordinator';

const initialRoles: Record<Role, RoleFormValue> = {
  coordinator: { presetId: 'claude-code', model: 'sonnet', reasoningEffort: 'medium' },
  stage1_design: { presetId: 'claude-code', model: 'sonnet', reasoningEffort: 'medium' },
  stage2_leader: { presetId: 'direct-llm-api', model: 'gpt-4o', reasoningEffort: 'high' },
  stage2_subagent: { presetId: 'qoder', model: 'qwen', reasoningEffort: '' },
  stage3_verify: { presetId: 'workbuddy', model: 'deepseek', reasoningEffort: '' },
};

const incomingBindings = [
  { role: 'stage1_design', presetId: 'codex', model: 'gpt-5', reasoningEffort: 'high' },
  { role: 'stage2_subagent', presetId: 'kimi', model: 'kimi-k2', reasoningEffort: 'xhigh' },
];

const incomingBudget = { maxEvals: 99, maxBranchesK: 9, maxWallClockMs: 999_000 };

describe('modal late system.info application', () => {
  it('preserves edited roles and budget when a delayed response arrives', () => {
    const editedRoles = {
      ...initialRoles,
      stage1_design: { presetId: 'claude-code', model: 'user-model', reasoningEffort: 'max' },
    };
    const editedBudget = { maxEvals: 7, maxBranchesK: 2, maxWallClockSec: 42 };
    const applied = applyLateSystemInfo(
      {
        roles: editedRoles,
        budget: editedBudget,
        rolesEdited: true,
        budgetEdited: true,
      },
      { bindings: incomingBindings, budget: incomingBudget },
    );
    expect(applied.roles).toBe(editedRoles);
    expect(applied.budget).toBe(editedBudget);
  });

  it('fills only untouched fields independently', () => {
    const editedRoles = {
      ...initialRoles,
      stage2_subagent: { presetId: 'qoder', model: 'user-edit', reasoningEffort: 'low' },
    };
    const applied = applyLateSystemInfo(
      {
        roles: editedRoles,
        budget: budgetFromDefaults({ maxEvals: 1, maxBranchesK: 1, maxWallClockMs: 10_000 }),
        rolesEdited: true,
        budgetEdited: false,
      },
      { bindings: incomingBindings, budget: incomingBudget },
    );
    expect(applied.roles).toBe(editedRoles);
    expect(applied.budget).toEqual({ maxEvals: 99, maxBranchesK: 9, maxWallClockSec: 999 });

    const budgetEdited = applyLateSystemInfo(
      {
        roles: initialRoles,
        budget: { maxEvals: 5, maxBranchesK: 2, maxWallClockSec: 30 },
        rolesEdited: false,
        budgetEdited: true,
      },
      { bindings: incomingBindings, budget: incomingBudget },
    );
    expect(budgetEdited.roles.stage1_design).toEqual({
      presetId: 'codex',
      model: 'gpt-5',
      reasoningEffort: '',
    });
    expect(budgetEdited.roles.stage2_leader).toEqual(initialRoles.stage2_leader);
    expect(budgetEdited.budget).toEqual({ maxEvals: 5, maxBranchesK: 2, maxWallClockSec: 30 });
  });

  it('a new modal session re-seeds both roles and budget from the latest defaults', () => {
    const reseededRoles = mergeRoleDefaults(initialRoles, incomingBindings, false);
    const reseededBudget = budgetFromDefaults(incomingBudget);
    expect(reseededRoles.stage1_design).toEqual({
      presetId: 'codex',
      model: 'gpt-5',
      reasoningEffort: '',
    });
    expect(reseededRoles.stage2_subagent).toEqual({
      presetId: 'kimi',
      model: 'kimi-k2',
      reasoningEffort: '',
    });
    expect(reseededBudget).toEqual({ maxEvals: 99, maxBranchesK: 9, maxWallClockSec: 999 });
  });

  it('never carries a model or reasoning effort across a harness preset change', () => {
    const previous = {
      stage2_leader: {
        presetId: 'claude-code',
        model: 'stale-claude-model',
        reasoningEffort: 'high',
      },
      stage2_subagent: {
        presetId: 'qoder',
        model: 'keep-qoder-model',
        reasoningEffort: 'medium',
      },
    };
    const merged = mergeRoleDefaults(
      previous,
      [
        { role: 'stage2_leader', presetId: 'codex-exec' },
        { role: 'stage2_subagent', presetId: 'qoder' },
      ],
      false,
    );
    expect(merged.stage2_leader).toEqual({
      presetId: 'codex-exec',
      model: '',
      reasoningEffort: '',
    });
    expect(merged.stage2_subagent).toEqual({
      presetId: 'qoder',
      model: 'keep-qoder-model',
      reasoningEffort: 'medium',
    });
  });

  it('applies a daemon reasoning default when the harness itself is unchanged', () => {
    const previous = {
      stage1_design: {
        presetId: 'claude-code',
        model: 'sonnet',
        reasoningEffort: '',
      },
    };
    const merged = mergeRoleDefaults(
      previous,
      [
        {
          role: 'stage1_design',
          presetId: 'claude-code',
          reasoningEffort: 'high',
        },
      ],
      false,
    );
    expect(merged.stage1_design).toEqual({
      presetId: 'claude-code',
      model: 'sonnet',
      reasoningEffort: 'high',
    });
  });

  it('falls back to detected local harnesses and clears stale default models', () => {
    const previous = {
      coordinator: { presetId: 'claude-code', model: '', reasoningEffort: '' },
      stage1_design: { presetId: 'claude-code', model: '', reasoningEffort: '' },
      stage2_leader: { presetId: 'direct-llm-api', model: 'gpt-4o', reasoningEffort: '' },
      stage2_subagent: { presetId: 'qoder', model: 'qwen3-coder-plus', reasoningEffort: 'high' },
      stage3_verify: { presetId: 'workbuddy', model: 'deepseek-r1', reasoningEffort: '' },
    };
    const detected = [
      { profileId: 'claude-code', available: true, models: [{ id: 'claude-local' }] },
      { profileId: 'direct-llm-api', available: false, models: [] },
      { profileId: 'qoder', available: false, models: [] },
      { profileId: 'workbuddy', available: false, models: [] },
      { profileId: 'codex-exec', available: true, models: [{ id: 'gpt-6.2-sol' }] },
    ];
    const merged = mergeRoleDefaults(
      previous,
      [
        { role: 'coordinator', presetId: 'claude-code' },
        { role: 'stage1_design', presetId: 'claude-code' },
        { role: 'stage2_leader', presetId: 'direct-llm-api', model: 'gpt-4o' },
        { role: 'stage2_subagent', presetId: 'qoder', model: 'qwen3-coder-plus' },
        { role: 'stage3_verify', presetId: 'workbuddy', model: 'deepseek-r1' },
      ],
      false,
      detected,
    );
    expect(merged.coordinator).toEqual({
      presetId: 'claude-code',
      model: '',
      reasoningEffort: '',
    });
    expect(merged.stage2_leader).toEqual({
      presetId: 'codex-exec',
      model: '',
      reasoningEffort: '',
    });
    expect(merged.stage2_subagent).toEqual({
      presetId: 'codex-exec',
      model: '',
      reasoningEffort: '',
    });
    expect(merged.stage3_verify).toEqual({
      presetId: 'codex-exec',
      model: '',
      reasoningEffort: '',
    });
  });

  it('global refresh merges skills, presets and detected harnesses, keeping other fields', () => {
    const previous = {
      homeDir: '/home/u/.multiops',
      toolchainMode: 'mock',
      stageSkills: [{ id: 'old' }],
      harnessPresets: [{ profileId: 'old' }],
      detectedHarnesses: [{ profileId: 'old-cli', models: [] }],
      ragStats: { enabled: true },
    };
    const detectedHarnesses = [
      { profileId: 'codex', available: true, models: [{ id: 'gpt-6.2-sol' }] },
    ];
    const merged = mergeStageSkillRefresh(previous, {
      stageSkills: [{ id: 'new' }],
      harnessPresets: [{ profileId: 'new' }],
      detectedHarnesses,
    });
    expect(merged.stageSkills).toEqual([{ id: 'new' }]);
    expect(merged.harnessPresets).toEqual([{ profileId: 'new' }]);
    expect(merged.detectedHarnesses).toBe(detectedHarnesses);
    expect(merged.homeDir).toBe(previous.homeDir);
    expect(merged.ragStats).toBe(previous.ragStats);
  });

  it('preserves detected harnesses when a legacy refresh omits the field', () => {
    const previous = {
      stageSkills: [{ id: 'old' }],
      harnessPresets: [{ profileId: 'old' }],
      detectedHarnesses: [{ profileId: 'codex', available: true }],
    };
    const merged = mergeStageSkillRefresh(previous, {
      stageSkills: [{ id: 'new' }],
      harnessPresets: [{ profileId: 'new' }],
    });
    expect(merged.detectedHarnesses).toBe(previous.detectedHarnesses);
  });
});
