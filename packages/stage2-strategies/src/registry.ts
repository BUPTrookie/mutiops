import { Stage2StrategyRegistry } from '@multiops/stage2-spi';

export interface Stage2ConfigInput {
  strategyOptions?: Record<string, unknown>;
  enableRag?: boolean;
  enableOuterLoop?: boolean;
  stagnationWindowW?: number;
  parallelBranches?: number;
  enableMultiFidelity?: boolean;
  enableFailureTriage?: boolean;
  enableCrossBranchCrossover?: boolean;
  maxDebugRetries?: number;
  enableM0AuditOnGreen?: boolean;
  enableCompanionPackageExemption?: boolean;
  maxBranchesK?: number;
}

export interface ResolvedStage2Config<T = Record<string, unknown>> {
  requested: Record<string, unknown>;
  effective: T;
  adjustments: string[];
}

const TOP_LEVEL_KEYS = [
  'enableRag',
  'enableOuterLoop',
  'stagnationWindowW',
  'parallelBranches',
  'enableMultiFidelity',
  'enableFailureTriage',
  'enableCrossBranchCrossover',
  'maxDebugRetries',
  'enableM0AuditOnGreen',
  'enableCompanionPackageExemption',
  'maxBranchesK',
] as const;

/**
 * Single resolver shared by task creation, daemon runs and benchmarks.
 * Top-level explicit values win, legacy strategyOptions fill gaps, schema defaults apply.
 */
export function resolveStage2Config<TConfig = Record<string, unknown>>(
  registry: Stage2StrategyRegistry,
  strategyId: string,
  input: Stage2ConfigInput,
): ResolvedStage2Config<TConfig> {
  const plugin = registry.require<TConfig>(strategyId);
  const requested: Record<string, unknown> = { ...(input.strategyOptions ?? {}) };
  for (const key of TOP_LEVEL_KEYS) {
    const value = input[key];
    if (value !== undefined) {
      requested[key] = value;
    }
  }
  if (requested['parallelBranches'] === undefined) {
    requested['parallelBranches'] = 1;
  }
  if (requested['enableMultiFidelity'] === undefined) {
    requested['enableMultiFidelity'] = false;
  }

  const adjustments: string[] = [];
  const optionKeys = new Set(plugin.optionKeys ?? []);
  for (const key of Object.keys(requested)) {
    if (optionKeys.size > 0 && !optionKeys.has(key)) {
      adjustments.push(`ignored unsupported option "${key}" for ${strategyId}`);
      delete requested[key];
    }
  }
  if (
    (!plugin.capabilities.supportsMultiBranch || strategyId === 'forge-ascend-loop') &&
    requested['parallelBranches'] !== 1
  ) {
    requested['parallelBranches'] = 1;
    adjustments.push(`parallelBranches clamped to 1 for serial strategy ${strategyId}`);
  }
  if (!plugin.capabilities.supportsOuterLoopToggle && requested['enableOuterLoop'] === true) {
    requested['enableOuterLoop'] = false;
    adjustments.push(`enableOuterLoop disabled for ${strategyId}`);
  }
  if (
    plugin.capabilities.supportsMultiFidelity === false &&
    requested['enableMultiFidelity'] === true
  ) {
    requested['enableMultiFidelity'] = false;
    adjustments.push(`enableMultiFidelity disabled for ${strategyId}`);
  }

  const effective = registry.validateConfig<TConfig>(strategyId, requested);
  return { requested, effective, adjustments };
}
import { SingleHarnessBaselineStrategy } from './baseline-single/strategy.js';
import { ForgeAscendLoopStrategy } from './forge-ascend/strategy.js';
import { LeaderSubagentDualLoopStrategy } from './leader-subagent/strategy.js';

/**
 * Create the default Stage 2 strategy plugin registry populated with all
 * built-in strategies (`baseline-single`, `leader-subagent-dual-loop`, and `forge-ascend-loop`).
 */
export function createDefaultStage2Registry(): Stage2StrategyRegistry {
  return new Stage2StrategyRegistry([
    new SingleHarnessBaselineStrategy(),
    new LeaderSubagentDualLoopStrategy(),
    new ForgeAscendLoopStrategy(),
  ]);
}
