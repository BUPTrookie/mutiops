import type { FidelityRung, FidelityRungStats } from '@multiops/contracts';
import type {
  BuildResult,
  ProfileResult,
  Stage2HostContext,
  VerifyResult,
} from '@multiops/stage2-spi';

export interface MultiFidelityEvalOptions<TStop = never> {
  enableMultiFidelity: boolean;
  rungStats: FidelityRungStats;
  afterBuildHook?: (
    buildRes: BuildResult,
  ) => Promise<{ stop: true; payload: TStop } | { stop: false }>;
}

export type MultiFidelityEvalResult<TStop = never> =
  | {
      stage: 'build_failed';
      buildRes: BuildResult;
      achievedRung: 'rung0_compile';
      evalsConsumed: 0;
    }
  | {
      stage: 'after_build_stopped';
      buildRes: BuildResult;
      achievedRung: 'rung0_compile';
      stopPayload: TStop;
      evalsConsumed: 0;
    }
  | {
      stage: 'budget_before_verify';
      buildRes: BuildResult;
      achievedRung: FidelityRung;
      evalsConsumed: number;
    }
  | {
      stage: 'verify_failed';
      buildRes: BuildResult;
      verifyRes: VerifyResult;
      achievedRung: 'rung1_smoke' | 'rung2_full_verify';
      evalsConsumed: number;
    }
  | {
      stage: 'budget_before_profile';
      buildRes: BuildResult;
      verifyRes: VerifyResult;
      achievedRung: 'rung2_full_verify';
      evalsConsumed: number;
    }
  | {
      stage: 'completed';
      buildRes: BuildResult;
      verifyRes: VerifyResult;
      profileRes: ProfileResult;
      achievedRung: 'rung3_profile';
      evalsConsumed: number;
    };

/**
 * Create a zero-initialized KernelBrain multi-fidelity funnel stats record.
 */
export function createEmptyRungStats(): FidelityRungStats {
  return {
    rung0Attempted: 0,
    rung0Passed: 0,
    rung1Passed: 0,
    rung2Passed: 0,
    rung3Passed: 0,
    earlyPrunedCount: 0,
  };
}

/**
 * Execute the KernelBrain 4-rung evaluation funnel (`rung0_compile` -> `rung1_smoke`
 * -> `rung2_full_verify` -> `rung3_profile`) with early pruning and cumulative
 * `rungStats` accounting. Falls back to single-fidelity full verify + profile when
 * `enableMultiFidelity === false`.
 */
export async function runMultiFidelityEvaluation<TStop = never>(
  ctx: Stage2HostContext,
  branchId: string,
  options: MultiFidelityEvalOptions<TStop>,
): Promise<MultiFidelityEvalResult<TStop>> {
  const { enableMultiFidelity, rungStats, afterBuildHook } = options;

  // Rung 0: Compile gate (no NPU lease consumed)
  rungStats.rung0Attempted += 1;
  const buildRes = await ctx.toolchain.build(branchId);
  if (!buildRes.ok) {
    rungStats.earlyPrunedCount += 1;
    return {
      stage: 'build_failed',
      buildRes,
      achievedRung: 'rung0_compile',
      evalsConsumed: 0,
    };
  }
  rungStats.rung0Passed += 1;

  if (afterBuildHook) {
    const hookResult = await afterBuildHook(buildRes);
    if (hookResult.stop) {
      return {
        stage: 'after_build_stopped',
        buildRes,
        achievedRung: 'rung0_compile',
        stopPayload: hookResult.payload,
        evalsConsumed: 0,
      };
    }
  }

  let evalsConsumed = 0;
  let verifyRes: VerifyResult;

  if (enableMultiFidelity) {
    // Rung 1: Fast smoke screen (skipSanitizer: true)
    if (!ctx.budget.hasEvalBudget(1)) {
      return {
        stage: 'budget_before_verify',
        buildRes,
        achievedRung: 'rung0_compile',
        evalsConsumed,
      };
    }

    const smokeRes = await ctx.toolchain.verifyAccuracyAndMemory(branchId, {
      smokeOnly: true,
      skipSanitizer: true,
      maxRung: 'rung1_smoke',
    });
    evalsConsumed += smokeRes.evalConsumed;

    if (!smokeRes.ok || !smokeRes.accuracy.passed || !smokeRes.sanitizer.zeroError) {
      rungStats.earlyPrunedCount += 1;
      return {
        stage: 'verify_failed',
        buildRes,
        verifyRes: smokeRes,
        achievedRung: 'rung1_smoke',
        evalsConsumed,
      };
    }
    rungStats.rung1Passed += 1;

    // Rung 2: Full double-golden accuracy + msSanitizer verification
    if (!ctx.budget.hasEvalBudget(1)) {
      return {
        stage: 'budget_before_verify',
        buildRes,
        achievedRung: 'rung1_smoke',
        evalsConsumed,
      };
    }

    verifyRes = await ctx.toolchain.verifyAccuracyAndMemory(branchId, {
      smokeOnly: false,
      maxRung: 'rung2_full_verify',
    });
    evalsConsumed += verifyRes.evalConsumed;

    if (!verifyRes.ok || !verifyRes.accuracy.passed || !verifyRes.sanitizer.zeroError) {
      rungStats.earlyPrunedCount += 1;
      return {
        stage: 'verify_failed',
        buildRes,
        verifyRes,
        achievedRung: 'rung2_full_verify',
        evalsConsumed,
      };
    }
    rungStats.rung2Passed += 1;
  } else {
    // Single-fidelity ablation mode: direct full verification
    if (!ctx.budget.hasEvalBudget(1)) {
      return {
        stage: 'budget_before_verify',
        buildRes,
        achievedRung: 'rung0_compile',
        evalsConsumed,
      };
    }

    verifyRes = await ctx.toolchain.verifyAccuracyAndMemory(branchId);
    evalsConsumed += verifyRes.evalConsumed;

    if (!verifyRes.ok || !verifyRes.accuracy.passed || !verifyRes.sanitizer.zeroError) {
      rungStats.earlyPrunedCount += 1;
      return {
        stage: 'verify_failed',
        buildRes,
        verifyRes,
        achievedRung: 'rung2_full_verify',
        evalsConsumed,
      };
    }
    rungStats.rung2Passed += 1;
  }

  // Rung 3: Stream-synchronized benchmark & msprof bottleneck profiling
  if (!ctx.budget.hasEvalBudget(1)) {
    return {
      stage: 'budget_before_profile',
      buildRes,
      verifyRes,
      achievedRung: 'rung2_full_verify',
      evalsConsumed,
    };
  }

  const profileRes = enableMultiFidelity
    ? await ctx.toolchain.benchmarkAndProfile(branchId, { maxRung: 'rung3_profile' })
    : await ctx.toolchain.benchmarkAndProfile(branchId);
  evalsConsumed += profileRes.evalConsumed;

  if (profileRes.ok) {
    rungStats.rung3Passed += 1;
  }

  return {
    stage: 'completed',
    buildRes,
    verifyRes,
    profileRes,
    achievedRung: 'rung3_profile',
    evalsConsumed,
  };
}
