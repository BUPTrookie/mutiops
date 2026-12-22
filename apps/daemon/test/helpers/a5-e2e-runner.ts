import { runA5E2E } from '../../../../scripts/run-a5-real-e2e.mjs';
import { runBenchmarkSuite } from '../../src/benchmark-runner.js';
import { createScriptedTestHarnessRegistry } from './scripted-harness-stub.js';

try {
  await runA5E2E(process.argv.slice(2), {
    runBenchmark: (options: Parameters<typeof runBenchmarkSuite>[0]) =>
      runBenchmarkSuite({
        ...options,
        harnessRegistry: createScriptedTestHarnessRegistry({
          ...(options.roleBindings !== undefined ? { roleBindings: options.roleBindings } : {}),
          ...(options.customProfiles !== undefined
            ? { customProfiles: options.customProfiles }
            : {}),
        }),
      }),
  });
} catch (err) {
  process.stderr.write(`\n[ERROR] ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exitCode = 1;
}
