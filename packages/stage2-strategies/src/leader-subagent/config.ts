import { z } from 'zod';

/**
 * Configuration schema for LeaderSubagentDualLoopStrategy covering all Table 4.4
 * ablation switches, dual-loop hyperparameters, K-Search concurrency, multi-fidelity,
 * and DRDebug failure triage controls.
 */
export const LeaderSubagentConfigSchema = z.object({
  enableOuterLoop: z.boolean().default(true),
  enableRag: z.boolean().default(true),
  enableMultiFidelity: z.boolean().default(true),
  enableFailureTriage: z.boolean().default(true),
  enableCrossBranchCrossover: z.boolean().default(true),
  parallelBranches: z.number().int().positive().default(1),
  maxDebugRetries: z.number().int().nonnegative().default(2),
  stagnationWindowW: z.number().int().positive().default(3),
  minGainThreshold: z.number().nonnegative().default(0.03),
  maxBranchesK: z.number().int().positive().default(4),
  localEvalQuotaPerRound: z.number().int().positive().default(4),
  maxTotalRounds: z.number().int().positive().default(12),
  leaderTimeoutMs: z.number().int().positive().default(120_000),
  subagentTimeoutMs: z.number().int().positive().default(300_000),
});

export type LeaderSubagentConfig = z.infer<typeof LeaderSubagentConfigSchema>;
export type LeaderSubagentConfigInput = z.input<typeof LeaderSubagentConfigSchema>;
