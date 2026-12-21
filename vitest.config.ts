import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

const workspacePackageAliases: Record<string, string> = {
  '@multiops/contracts': path.resolve(rootDir, 'packages/contracts/src/index.ts'),
};

for (const [pkgName, relPath] of [
  ['@multiops/stage2-spi', 'packages/stage2-spi/src/index.ts'],
  ['@multiops/workspace-manager', 'packages/workspace-manager/src/index.ts'],
  ['@multiops/rag-engine', 'packages/rag-engine/src/index.ts'],
  ['@multiops/ascend-toolchain', 'packages/ascend-toolchain/src/index.ts'],
  ['@multiops/kernel-language', 'packages/kernel-language/src/index.ts'],
  ['@multiops/agent-harness', 'packages/agent-harness/src/index.ts'],
  ['@multiops/agent-mesh', 'packages/agent-mesh/src/index.ts'],
  ['@multiops/stage1-design', 'packages/stage1-design/src/index.ts'],
  ['@multiops/stage2-strategies', 'packages/stage2-strategies/src/index.ts'],
  ['@multiops/stage3-verify', 'packages/stage3-verify/src/index.ts'],
  ['@multiops/workflow-engine', 'packages/workflow-engine/src/index.ts'],
  ['@multiops/daemon', 'apps/daemon/src/index.ts'],
  ['@multiops/desktop', 'apps/desktop/src/renderer/lib/rpc-client.ts'],
] as const) {
  const absPath = path.resolve(rootDir, relPath);
  if (fs.existsSync(absPath)) {
    workspacePackageAliases[pkgName] = absPath;
  }
}

export default defineConfig({
  resolve: {
    alias: workspacePackageAliases,
  },
  test: {
    environment: 'node',
    testTimeout: 30_000,
    maxWorkers: 4,
    include: [
      'packages/*/test/**/*.test.ts',
      'apps/*/test/**/*.test.ts',
      'tests/**/*.test.ts',
    ],
    passWithNoTests: false,
  },
});
