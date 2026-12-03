import { Stage2StrategyRegistry } from '@multiops/stage2-spi';
import { SingleHarnessBaselineStrategy } from './baseline-single/strategy.js';
import { ForgeAscendLoopStrategy } from './forge-ascend/strategy.js';
import { LeaderSubagentDualLoopStrategy } from './leader-subagent/strategy.js';

export {
  resolveStage2Config,
  type ResolvedStage2Config,
  type Stage2ConfigInput,
} from '@multiops/stage2-spi';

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
