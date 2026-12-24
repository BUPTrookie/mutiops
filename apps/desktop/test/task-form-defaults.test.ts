import { describe, expect, it } from 'vitest';
import {
  mergeRoleDefaults,
  type RoleFormValue,
} from '../src/renderer/lib/task-form-defaults.js';

type Role =
  | 'stage1_design'
  | 'stage2_leader'
  | 'stage2_subagent'
  | 'stage3_verify'
  | 'coordinator';

const initialRoles: Record<Role, RoleFormValue> = {
  coordinator: { presetId: 'claude-code', model: 'sonnet', reasoningEffort: 'medium' },
  stage1_design: { presetId: 'claude-code', model: 'sonnet', reasoningEffort: 'medium' },
  stage2_leader: { presetId: 'claude-code', model: 'opus-4.5', reasoningEffort: 'high' },
  stage2_subagent: { presetId: 'qoder', model: 'qwen', reasoningEffort: '' },
  stage3_verify: { presetId: 'workbuddy', model: 'deepseek', reasoningEffort: '' },
};

const incomingBindings = [
  { role: 'stage1_design', presetId: 'codex', model: 'gpt-5', reasoningEffort: 'high' },
  { role: 'stage2_subagent', presetId: 'kimi', model: 'kimi-k2', reasoningEffort: 'xhigh' },
];

describe('modal late system.info application', () => {
  it('preserves edited roles when a delayed response arrives', () => {
    const editedRoles = {
      ...initialRoles,
      stage1_design: { presetId: 'claude-code', model: 'user-model', reasoningEffort: 'max' },
    };
    const applied = mergeRoleDefaults(editedRoles, incomingBindings, true);
    expect(applied).toBe(editedRoles);
  });

  it('fills only untouched roles while preserving user edits', () => {
    const editedRoles = {
      ...initialRoles,
      stage2_subagent: { presetId: 'qoder', model: 'user-edit', reasoningEffort: 'low' },
    };
    const applied = mergeRoleDefaults(
      editedRoles,
      [
        { role: 'stage1_design', presetId: 'codex', model: 'gpt-5', reasoningEffort: 'high' },
      ],
      false,
    );
    expect(applied.stage1_design).toEqual({
      presetId: 'codex',
      model: 'gpt-5',
      reasoningEffort: '',
    });
    expect(applied.coordinator).toEqual(initialRoles.coordinator);
    expect(applied.stage2_subagent).toEqual(editedRoles.stage2_subagent);
  });

  it('a new modal session re-seeds roles from the latest defaults', () => {
    const reseededRoles = mergeRoleDefaults(initialRoles, incomingBindings, false);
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
    expect(reseededRoles.coordinator).toEqual(initialRoles.coordinator);
    expect(reseededRoles.stage3_verify).toEqual(initialRoles.stage3_verify);
  });

  it('never carries a model or reasoning effort across a harness preset change', () => {
    const previous = {
      stage2_subagent: {
        presetId: 'qoder',
        model: 'keep-qoder-model',
        reasoningEffort: 'medium',
      },
      stage3_verify: {
        presetId: 'workbuddy',
        model: 'stale-workbuddy-model',
        reasoningEffort: 'high',
      },
    };
    const merged = mergeRoleDefaults(
      previous,
      [
        { role: 'stage2_subagent', presetId: 'qoder' },
        { role: 'stage3_verify', presetId: 'codex-exec' },
      ],
      false,
    );
    expect(merged.stage2_subagent).toEqual({
      presetId: 'qoder',
      model: 'keep-qoder-model',
      reasoningEffort: 'medium',
    });
    expect(merged.stage3_verify).toEqual({
      presetId: 'codex-exec',
      model: '',
      reasoningEffort: '',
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
    const previous: Record<Role, RoleFormValue> = {
      coordinator: { presetId: 'claude-code', model: '', reasoningEffort: '' },
      stage1_design: { presetId: 'claude-code', model: '', reasoningEffort: '' },
      stage2_subagent: { presetId: 'qoder', model: 'qwen3-coder-plus', reasoningEffort: 'high' },
      stage3_verify: { presetId: 'workbuddy', model: 'deepseek-r1', reasoningEffort: '' },
    };
    const detected = [
      { profileId: 'claude-code', available: true, models: [{ id: 'claude-local' }] },
      { profileId: 'qoder', available: false, models: [] },
      { profileId: 'workbuddy', available: false, models: [] },
      { profileId: 'codex-exec', available: true, models: [{ id: 'gpt-6.2-sol' }] },
    ];
    const merged = mergeRoleDefaults(
      previous,
      [
        { role: 'coordinator', presetId: 'claude-code' },
        { role: 'stage1_design', presetId: 'claude-code' },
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
    expect(merged.stage1_design).toEqual({
      presetId: 'claude-code',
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
});
