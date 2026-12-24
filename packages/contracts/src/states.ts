import { z } from 'zod';

/**
 * Task lifecycle state labels persisted in task metadata/checkpoints and shown in the UI.
 */
export const TaskLifecycleStateSchema = z.enum([
  'S1_SPEC_DESIGNING',
  'S2_SPEC_FROZEN',
  'S3_SELF_ITERATING',
  'S4_INTERRUPTED',
  'S5_REJECTED_REWORK',
  'S6_VERIFYING',
  'S7_DELIVERED',
  'S8_BUDGET_STOP',
]);

export type TaskLifecycleState = z.infer<typeof TaskLifecycleStateSchema>;

/**
 * Collaborating agent roles across the coordinator and three isolated workflow stages.
 */
export const AgentRoleSchema = z.enum([
  'coordinator',
  'stage1_design',
  'stage2_leader',
  'stage2_subagent',
  'stage3_verify',
]);

export type AgentRole = z.infer<typeof AgentRoleSchema>;

/**
 * Delivery stop criteria configured per operator generation task.
 */
export const DeliveryModeSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('budget_optimal'),
    }),
    z.object({
      kind: z.literal('explicit_target'),
      targetSpeedup: z.number().positive().optional(),
      targetLatencyUs: z.number().positive().optional(),
    }),
  ])
  .refine(
    (mode) =>
      mode.kind !== 'explicit_target' ||
      mode.targetSpeedup !== undefined ||
      mode.targetLatencyUs !== undefined,
    {
      message: 'explicit_target delivery mode requires targetSpeedup or targetLatencyUs',
    },
  );

export type DeliveryMode = z.infer<typeof DeliveryModeSchema>;

/**
 * Hard budget ceilings B enforced by the host runtime across evaluations, wall clock, and branches.
 */
export const BudgetLimitSchema = z.object({
  maxEvals: z.number().int().positive(),
  maxWallClockMs: z.number().int().positive(),
  maxBranchesK: z.number().int().positive(),
});

export type BudgetLimit = z.infer<typeof BudgetLimitSchema>;

/**
 * Cumulative budget consumption tracked monotonically by the workflow engine.
 */
export const BudgetUsageSchema = z.object({
  evalsUsed: z.number().int().nonnegative(),
  wallClockElapsedMs: z.number().nonnegative(),
  branchesCreated: z.number().int().nonnegative(),
});

export type BudgetUsage = z.infer<typeof BudgetUsageSchema>;
