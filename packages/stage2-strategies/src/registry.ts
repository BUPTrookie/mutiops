import { Stage2StrategyRegistry } from '@multiops/stage2-spi';
import { ForgeAscendLoopStrategy } from './forge-ascend/strategy.js';
import { LeaderSubagentDualLoopStrategy } from './leader-subagent/strategy.js';

export {
  resolveStage2Config,
  type ResolvedStage2Config,
  type Stage2ConfigInput,
} from '@multiops/stage2-spi';

/**
 * Create the default Stage 2 strategy plugin registry populated with the two
 * supported strategies (`leader-subagent-dual-loop` and `forge-ascend-loop`).
 */
export function createDefaultStage2Registry(): Stage2StrategyRegistry {
  return new Stage2StrategyRegistry([
    new LeaderSubagentDualLoopStrategy(),
    new ForgeAscendLoopStrategy(),
  ]);
}
