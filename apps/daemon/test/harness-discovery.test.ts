import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DetectedHarnessInfo } from '@multiops/contracts';
import {
  RPC_METHODS,
  getDefaultDaemonConfig,
  MultiOpsDaemonServer,
} from '../src/index.js';

const cleanup: string[] = [];

afterEach(async () => {
  for (const dir of cleanup.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(
      () => undefined,
    );
  }
});

describe('daemon local harness discovery', () => {
  it('reads userHomeDir configs while keeping the MultiOps workspace clean', async () => {
    const workspaceHome = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-workspace-'));
    const userHome = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-user-home-'));
    cleanup.push(workspaceHome, userHome);
    await fs.mkdir(path.join(userHome, '.codex'), { recursive: true });
    await fs.writeFile(
      path.join(userHome, '.codex', 'config.toml'),
      'model = "gpt-6.2-sol"\nmodel_reasoning_effort = "high"\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(userHome, '.codex', 'models_cache.json'),
      JSON.stringify({ models: [{ slug: 'gpt-6.2-astra' }, { slug: 'gpt-6.2-sol' }] }),
      'utf8',
    );
    await fs.mkdir(path.join(userHome, '.claude'), { recursive: true });
    await fs.writeFile(
      path.join(userHome, '.claude', 'settings.json'),
      JSON.stringify({
        model: 'haiku',
        env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: 'volcengine/deepseek-v4.1-flash' },
      }),
      'utf8',
    );

    const server = new MultiOpsDaemonServer({
      config: getDefaultDaemonConfig({
        homeDir: workspaceHome,
        userHomeDir: userHome,
        host: '127.0.0.1',
        port: 0,
        toolchainMode: 'mock',
        demoMode: true,
        npuDeviceIds: [0],
      }),
    });
    try {
      const info = (await server.invokeMethod(RPC_METHODS.SYSTEM_INFO)) as {
        detectedHarnesses: DetectedHarnessInfo[];
      };
      const claude = info.detectedHarnesses.find((entry) => entry.profileId === 'claude-code')!;
      expect(claude.models[0]).toMatchObject({
        id: 'volcengine/deepseek-v4.1-flash',
        isDefault: true,
      });
      const codex = info.detectedHarnesses.find((entry) => entry.profileId === 'codex')!;
      expect(codex.defaultModel).toBe('gpt-6.2-sol');
      expect(codex.models[0]).toMatchObject({
        id: 'gpt-6.2-sol',
        isDefault: true,
        reasoningEffort: 'high',
      });
      expect(codex.detectedFrom.some((entry) => entry.startsWith(userHome))).toBe(true);
      expect(codex.detectedFrom.some((entry) => entry.startsWith(workspaceHome))).toBe(false);

      const refreshed = (await server.invokeMethod(
        RPC_METHODS.SYSTEM_REFRESH_HARNESSES,
      )) as { detectedHarnesses: DetectedHarnessInfo[] };
      const refreshedCodex = refreshed.detectedHarnesses.find(
        (entry) => entry.profileId === 'codex',
      )!;
      expect(refreshedCodex.defaultModel).toBe('gpt-6.2-sol');
      const refreshedClaude = refreshed.detectedHarnesses.find(
        (entry) => entry.profileId === 'claude-code',
      )!;
      expect(refreshedClaude.defaultModel).toBe('volcengine/deepseek-v4.1-flash');
      await expect(
        fs.access(path.join(workspaceHome, '.codex', 'config.toml')),
      ).rejects.toThrow();
    } finally {
      await server.close();
    }
  }, 30_000);
});
