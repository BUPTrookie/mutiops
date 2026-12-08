import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  discoverHarnessesAndModels,
  getBuiltinPreset,
  listBuiltinPresets,
} from '../src/index.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => undefined);
  }
});

async function tempHome(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-discovery-'));
  dirs.push(dir);
  return dir;
}

describe('local harness discovery', () => {
  it('detects Claude aliases and Codex config/cache models with availability', async () => {
    const home = await tempHome();
    await fs.mkdir(path.join(home, '.claude'), { recursive: true });
    await fs.writeFile(
      path.join(home, '.claude', 'settings.json'),
      JSON.stringify({
        model: 'haiku',
        env: {
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'volcengine/deepseek-v4.1-flash',
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-real-sonnet',
        },
      }),
      'utf8',
    );
    await fs.mkdir(path.join(home, '.codex'), { recursive: true });
    await fs.writeFile(
      path.join(home, '.codex', 'config.toml'),
      [
        'model = "gpt-6.2-sol"',
        'model_reasoning_effort = "high"',
        '',
        '[profiles.fast]',
        'model = "gpt-6.1-terra"',
      ].join('\n'),
      'utf8',
    );
    await fs.writeFile(
      path.join(home, '.codex', 'models_cache.json'),
      JSON.stringify({
        models: [
          { slug: 'gpt-6.2-astra', display_name: 'Astra' },
          { slug: 'gpt-6.2-sol' },
          { id: 'gpt-6.2-astra' },
        ],
      }),
      'utf8',
    );

    const profiles = listBuiltinPresets();
    const detected = discoverHarnessesAndModels(profiles, {
      homeDir: home,
      env: {},
      forceRefresh: true,
      resolveExecutable: (command) => (command === 'claude' ? 'C:/bin/claude.exe' : undefined),
    });
    const claude = detected.find((entry) => entry.profileId === 'claude-code')!;
    expect(claude.available).toBe(true);
    expect(claude.executablePath).toBe('C:/bin/claude.exe');
    expect(claude.defaultModel).toBe('volcengine/deepseek-v4.1-flash');
    expect(claude.models.find((model) => model.id === 'volcengine/deepseek-v4.1-flash')).toMatchObject({
      isDefault: true,
      label: expect.stringContaining('haiku'),
    });
    expect(claude.models.some((model) => model.id === 'claude-real-sonnet')).toBe(true);
    expect(claude.detectedFrom.some((entry) => entry.endsWith('settings.json'))).toBe(true);

    const codex = detected.find((entry) => entry.profileId === 'codex')!;
    expect(codex.available).toBe(false);
    expect(codex.defaultModel).toBe('gpt-6.2-sol');
    expect(codex.models[0]).toMatchObject({
      id: 'gpt-6.2-sol',
      isDefault: true,
      reasoningEffort: 'high',
    });
    expect(codex.models.map((model) => model.id)).toEqual(
      expect.arrayContaining(['gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.2-astra']),
    );
    // Duplicate cache ids are removed while preserving first-seen order.
    expect(codex.models.filter((model) => model.id === 'gpt-6.2-astra')).toHaveLength(1);
  }, 30_000);

  it('degrades gracefully for missing/corrupt configs and detects direct API availability', async () => {
    const home = await tempHome();
    await fs.mkdir(path.join(home, '.claude'), { recursive: true });
    await fs.writeFile(path.join(home, '.claude', 'settings.json'), '{ not json', 'utf8');
    await fs.mkdir(path.join(home, '.codex'), { recursive: true });
    await fs.writeFile(path.join(home, '.codex', 'config.toml'), 'model = "broken', 'utf8');
    await fs.writeFile(path.join(home, '.codex', 'models_cache.json'), '{oops', 'utf8');

    const profiles = listBuiltinPresets();
    const detected = discoverHarnessesAndModels(profiles, {
      homeDir: home,
      env: { OPENAI_API_KEY: 'sk-test' },
      forceRefresh: true,
      resolveExecutable: () => undefined,
    });
    expect(detected).toHaveLength(profiles.length);
    const direct = detected.find((entry) => entry.profileId === 'direct-llm-api')!;
    expect(direct.available).toBe(true);
    expect(direct.models.length).toBeGreaterThan(0);
    const claude = detected.find((entry) => entry.profileId === 'claude-code')!;
    expect(claude.available).toBe(false);
    expect(claude.models.map((model) => model.id)).toEqual(
      expect.arrayContaining(['sonnet', 'opus', 'haiku']),
    );
  }, 30_000);

  it('honors a custom profile and environment-provided model', async () => {
    const home = await tempHome();
    const custom = {
      ...getBuiltinPreset('gemini')!,
      profileId: 'custom-gemini',
      displayName: 'Custom Gemini',
    };
    const detected = discoverHarnessesAndModels([custom], {
      homeDir: home,
      env: { GEMINI_MODEL: 'gemini-custom' },
      forceRefresh: true,
      resolveExecutable: () => 'C:/bin/gemini.exe',
    });
    expect(detected[0]).toMatchObject({
      profileId: 'custom-gemini',
      available: true,
      defaultModel: 'gemini-custom',
    });
  });
});
