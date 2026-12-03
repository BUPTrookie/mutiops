import type { FrozenSpecContract } from '@multiops/contracts';
import {
  buildA5DoubleGoldenScript,
  buildA5StreamSyncBenchScript,
} from './generic-a5-harness.js';
import type { CaseManifest } from './case-manifest.js';

/**
 * Build the deterministic PyTorch + torch_npu double-golden verification script.
 *
 * Delegates to the single A5 generator so the local CANN runner, the SSH A5 runner and
 * the C++ `bench_main` all consume exactly the same explicit frozen case manifest.
 */
export function buildDoubleGoldenDriverScript(
  contract: FrozenSpecContract,
  manifest?: CaseManifest,
): string {
  return buildA5DoubleGoldenScript(contract, manifest);
}

/**
 * Build the deterministic PyTorch + torch_npu stream-synchronized latency benchmark script.
 */
export function buildStreamSyncBenchmarkScript(
  contract: FrozenSpecContract,
  opts: { warmupRuns: number; repeatRuns: number },
  manifest?: CaseManifest,
): string {
  return buildA5StreamSyncBenchScript(contract, opts, manifest);
}
