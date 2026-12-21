import { z } from 'zod';

/**
 * Task lifecycle states aligned with the S1-S8 deterministic workflow state machine.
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

/** Terminal lifecycle states from which no further transitions are allowed. */
export const TERMINAL_STATES: readonly TaskLifecycleState[] = [
  'S7_DELIVERED',
  'S8_BUDGET_STOP',
] as const;

/**
 * Legal state transition matrix enforcing the S1-S8 workflow graph.
 * S6 -> S4 is included to support checkpoint suspension and recovery during Stage 3.
 */
export const LEGAL_STATE_TRANSITIONS: Readonly<
  Record<TaskLifecycleState, readonly TaskLifecycleState[]>
> = {
  S1_SPEC_DESIGNING: ['S2_SPEC_FROZEN', 'S4_INTERRUPTED'],
  S2_SPEC_FROZEN: ['S3_SELF_ITERATING', 'S1_SPEC_DESIGNING'],
  S3_SELF_ITERATING: ['S6_VERIFYING', 'S4_INTERRUPTED', 'S8_BUDGET_STOP', 'S1_SPEC_DESIGNING'],
  S4_INTERRUPTED: ['S1_SPEC_DESIGNING', 'S3_SELF_ITERATING', 'S6_VERIFYING'],
  S5_REJECTED_REWORK: ['S3_SELF_ITERATING', 'S8_BUDGET_STOP', 'S1_SPEC_DESIGNING'],
  S6_VERIFYING: ['S7_DELIVERED', 'S5_REJECTED_REWORK', 'S4_INTERRUPTED', 'S8_BUDGET_STOP', 'S1_SPEC_DESIGNING'],
  S7_DELIVERED: [],
  S8_BUDGET_STOP: [],
} as const;

/**
 * Check whether transitioning from `from` to `to` is permitted by the workflow FSM.
 */
export function canTransition(from: TaskLifecycleState, to: TaskLifecycleState): boolean {
  return LEGAL_STATE_TRANSITIONS[from].includes(to);
}

/**
 * Return true when `state` is a terminal workflow state (`S7_DELIVERED` or `S8_BUDGET_STOP`).
 */
export function isTerminalState(state: TaskLifecycleState): boolean {
  return TERMINAL_STATES.includes(state);
}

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

/**
 * Read-only budget snapshot exposed to Stage 2 strategies and UI observers.
 */
export const BudgetSnapshotSchema = z.object({
  totalEvals: z.number().int().positive(),
  usedEvals: z.number().int().nonnegative(),
  remainingEvals: z.number().int().nonnegative(),
  maxWallClockMs: z.number().int().positive(),
  elapsedWallClockMs: z.number().nonnegative(),
  remainingWallClockMs: z.number().nonnegative(),
  maxBranchesK: z.number().int().positive(),
  branchesCreated: z.number().int().nonnegative(),
  remainingBranchesK: z.number().int().nonnegative(),
  exhausted: z.boolean(),
  exhaustedReason: z.enum(['evals', 'wall_clock']).optional(),
});

export type BudgetSnapshot = z.infer<typeof BudgetSnapshotSchema>;
