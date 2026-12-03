import { z } from 'zod';

/**
 * Agent Skill scopes supported by MultiOps stage injection.
 * `stage2` is the shared Stage 2 list; the other two are role-specific layers.
 */
export const StageSkillScopeSchema = z.enum([
  'stage1',
  'stage2',
  'stage2_leader',
  'stage2_subagent',
  'stage3',
]);

export type StageSkillScope = z.infer<typeof StageSkillScopeSchema>;

/** Agent Skills name rule: lowercase alphanumerics separated by single hyphens. */
export const STAGE_SKILL_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const StageSkillIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(STAGE_SKILL_ID_PATTERN, 'skill id must be lowercase kebab-case');

/**
 * Per-task explicit selection. An omitted layer auto-selects every matching skill;
 * an empty array clears that layer. Role layers add on top of the shared `stage2` list.
 */
export const StageSkillSelectionSchema = z.object({
  stage1: z.array(StageSkillIdSchema).optional(),
  stage2: z.array(StageSkillIdSchema).optional(),
  stage2Leader: z.array(StageSkillIdSchema).optional(),
  stage2Subagent: z.array(StageSkillIdSchema).optional(),
  stage3: z.array(StageSkillIdSchema).optional(),
});

export type StageSkillSelection = z.infer<typeof StageSkillSelectionSchema>;

/** Canonical relative install directory owned by a runtime profile (e.g. `.claude/skills`). */
export const SkillInstallDirSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !value.startsWith('/') &&
      !value.startsWith('\\') &&
      !/^[A-Za-z]:/.test(value) &&
      !value.split(/[\\/]+/).some((part) => part === '..'),
    'skillInstallDir must be a relative path without parent traversal',
  );

/** Cache-busting metadata stored next to installed skills. */
export const StageSkillMetadataFile = '.multiops-stage-skills.json';

export const StageSkillMountEntrySchema = z.object({
  id: StageSkillIdSchema,
  /** Scope the copy was generated for (`stage2_shared` is used for shared Stage 2). */
  scope: z.enum(['stage1', 'stage2_shared', 'stage2_leader', 'stage2_subagent', 'stage3']),
  /** Workspace-relative directory that contains the copied SKILL.md. */
  targetRelPath: z.string().min(1),
  /** Absolute source directory, kept for diagnostics only. */
  sourcePath: z.string().min(1).optional(),
});

export const StageSkillMountRecordSchema = z.object({
  schemaVersion: z.literal('1.0'),
  skills: z.array(StageSkillMountEntrySchema),
  updatedAt: z.string().datetime(),
});

export type StageSkillMountEntry = z.infer<typeof StageSkillMountEntrySchema>;
export type StageSkillMountRecord = z.infer<typeof StageSkillMountRecordSchema>;

/** Entry returned by `system.info.stageSkills`; paths are valid on the daemon host. */
export const StageSkillSummarySchema = z.object({
  id: StageSkillIdSchema,
  name: z.string().min(1),
  description: z.string().min(1),
  stages: z.array(StageSkillScopeSchema),
  source: z.enum(['builtin', 'library', 'task']),
  sourcePath: z.string().min(1),
  targetSocs: z.array(z.string()).optional(),
  cannVersions: z.array(z.string()).optional(),
});

export type StageSkillSummary = z.infer<typeof StageSkillSummarySchema>;
