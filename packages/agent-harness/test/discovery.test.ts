import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  discoverHarnessesAndModels,
  discoverHarnessesAndModelsAsync,
  getBuiltinPreset,
  listBuiltinPresets,
  parseWindowsProxyServer,
  resolveHarnessExecutable,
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
          {
            slug: 'gpt-6.2-astra',
            display_name: 'Astra',
            default_reasoning_level: 'medium',
            supported_reasoning_levels: ['low', 'medium', { effort: 'high' }],
          },
          {
            slug: 'gpt-6.2-sol',
            default_reasoning_level: 'low',
            supported_reasoning_levels: [
              { effort: 'low' },
              { effort: 'medium' },
              { effort: 'high' },
              { effort: 'xhigh' },
            ],
          },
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
    expect(claude.models[0]).toMatchObject({
      id: 'volcengine/deepseek-v4.1-flash',
      isDefault: true,
      label: expect.stringContaining('haiku'),
    });
    expect(claude.models.find((model) => model.id === 'claude-real-sonnet')).toBeDefined();
    expect(claude.detectedFrom.some((entry) => entry.endsWith('settings.json'))).toBe(true);

    const codex = detected.find((entry) => entry.profileId === 'codex')!;
    expect(codex.available).toBe(false);
    expect(codex.defaultModel).toBe('gpt-6.2-sol');
    expect(codex.models[0]).toMatchObject({
      id: 'gpt-6.2-sol',
      isDefault: true,
      reasoningEffort: 'high',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    });
    expect(codex.models.find((model) => model.id === 'gpt-6.2-astra')).toMatchObject({
      reasoningEffort: 'medium',
      supportedReasoningEfforts: ['low', 'medium', 'high'],
    });
    expect(codex.defaultReasoningEffort).toBe('high');
    expect(codex.supportedReasoningEfforts).toEqual(
      expect.arrayContaining(['low', 'medium', 'high', 'xhigh']),
    );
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
      env: {
        OPENAI_API_KEY: 'sk-test',
        OPENAI_REASONING_EFFORT: 'medium',
      },
      forceRefresh: true,
      resolveExecutable: () => undefined,
    });
    expect(detected).toHaveLength(profiles.length);
    const direct = detected.find((entry) => entry.profileId === 'direct-llm-api')!;
    expect(direct.available).toBe(true);
    expect(direct.models.length).toBeGreaterThan(0);
    expect(direct.defaultReasoningEffort).toBe('medium');
    expect(direct.supportedReasoningEfforts).toEqual(['low', 'medium', 'high']);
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

  it('reads settings.local.json and CLAUDE_CONFIG_DIR overrides', async () => {
    const home = await tempHome();
    const configDir = path.join(home, 'custom-claude');
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(
      path.join(configDir, 'settings.json'),
      JSON.stringify({
        model: 'haiku',
        env: {
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'old/haiku-model',
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'real/sonnet-model',
        },
      }),
      'utf8',
    );
    await fs.writeFile(
      path.join(configDir, 'settings.local.json'),
      JSON.stringify({ model: 'sonnet', effortLevel: 'xhigh' }),
      'utf8',
    );
    const detected = discoverHarnessesAndModels([getBuiltinPreset('claude-code')!], {
      homeDir: home,
      env: { CLAUDE_CONFIG_DIR: configDir },
      forceRefresh: true,
      resolveExecutable: (command) => (command === 'claude' ? 'C:/bin/claude.exe' : undefined),
    });
    const claude = detected[0]!;
    expect(claude.defaultModel).toBe('real/sonnet-model');
    expect(claude.models[0]).toMatchObject({
      id: 'real/sonnet-model',
      isDefault: true,
    });
    expect(claude.defaultReasoningEffort).toBe('xhigh');
    expect(claude.supportedReasoningEfforts).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(claude.detectedFrom.some((entry) => entry.endsWith('settings.local.json'))).toBe(true);
  });

  it('supports CODEX_HOME and maps custom executable stems to their detectors', async () => {
    const home = await tempHome();
    const codexHome = path.join(home, 'alt-codex-home');
    await fs.mkdir(codexHome, { recursive: true });
    await fs.writeFile(
      path.join(codexHome, 'config.toml'),
      'model = "gpt-6.2-sol"\nmodel_reasoning_effort = "medium"\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(codexHome, 'models_cache.json'),
      JSON.stringify({ models: [{ slug: 'gpt-6.2-astra' }] }),
      'utf8',
    );
    const custom = {
      ...getBuiltinPreset('codex')!,
      profileId: 'custom-codex-profile',
      executable: 'codex',
    };
    const detected = discoverHarnessesAndModels([custom], {
      homeDir: home,
      env: { CODEX_HOME: codexHome },
      forceRefresh: true,
      resolveExecutable: (command) => (command === 'codex' ? 'C:/bin/codex.exe' : undefined),
    });
    expect(detected[0]).toMatchObject({
      profileId: 'custom-codex-profile',
      defaultModel: 'gpt-6.2-sol',
    });
    expect(detected[0]!.models[0]).toMatchObject({
      id: 'gpt-6.2-sol',
      isDefault: true,
      reasoningEffort: 'medium',
    });
    expect(detected[0]!.models.map((model) => model.id)).toContain('gpt-6.2-astra');
  });

  it('parses OpenCode provider model dictionaries and XDG config overrides', async () => {
    const home = await tempHome();
    const xdg = path.join(home, 'xdg');
    const opencodeDir = path.join(xdg, 'opencode');
    await fs.mkdir(opencodeDir, { recursive: true });
    await fs.writeFile(
      path.join(opencodeDir, 'opencode.json'),
      JSON.stringify({
        model: 'micuapi-native/gemini-4-argon',
        providers: {
          'micuapi-native': {
            models: {
              'gemini-4-argon': { name: 'Gemini 4 Argon' },
              'gemini-4-neon-high': { name: 'Gemini 4 Neon (High)' },
            },
          },
        },
        provider: {
          alt: {
            models: ['alt/model-a'],
          },
        },
      }),
      'utf8',
    );
    const detected = discoverHarnessesAndModels([getBuiltinPreset('opencode')!], {
      homeDir: home,
      env: { XDG_CONFIG_HOME: xdg },
      forceRefresh: true,
      resolveExecutable: (command) =>
        command === 'opencode' ? 'C:/bin/opencode.exe' : undefined,
    });
    const opencode = detected[0]!;
    expect(opencode.defaultModel).toBe('micuapi-native/gemini-4-argon');
    expect(opencode.models[0]).toMatchObject({
      id: 'micuapi-native/gemini-4-argon',
      isDefault: true,
    });
    expect(opencode.models.map((model) => model.id)).toEqual(
      expect.arrayContaining([
        'micuapi-native/gemini-4-neon-high',
        'alt/model-a',
      ]),
    );
    expect(
      opencode.models.find((model) => model.id === 'micuapi-native/gemini-4-neon-high'),
    ).toMatchObject({ label: 'Gemini 4 Neon (High)' });
  });

  it('returns an honest Antigravity placeholder instead of stale catalog models', async () => {
    const home = await tempHome();
    const detected = discoverHarnessesAndModels([getBuiltinPreset('antigravity')!], {
      homeDir: home,
      env: {},
      forceRefresh: true,
      resolveExecutable: () => 'C:/fake/agy.exe',
    });
    expect(detected[0]?.models).toEqual([]);
    expect(detected[0]?.supportedReasoningEfforts).toBeUndefined();
    expect(detected[0]?.statusMessage).toContain('尚未拉取实时模型列表');
    expect(detected[0]?.statusMessage).toContain('重新检测');
  });

  it('parses Windows system proxy strings without host-environment access', () => {
    expect(parseWindowsProxyServer('proxy.corp.example:8080')).toEqual({
      httpProxy: 'http://proxy.corp.example:8080',
      httpsProxy: 'http://proxy.corp.example:8080',
    });
    expect(
      parseWindowsProxyServer(
        'http=proxy.corp.example:8080;https=secure.corp.example:8443',
      ),
    ).toEqual({
      httpProxy: 'http://proxy.corp.example:8080',
      httpsProxy: 'http://secure.corp.example:8443',
    });
    expect(parseWindowsProxyServer('https=secure.corp.example:8443')).toEqual({
      httpProxy: 'http://secure.corp.example:8443',
      httpsProxy: 'http://secure.corp.example:8443',
    });
    expect(parseWindowsProxyServer('')).toEqual({});
  });

  it('resolves quoted/expanded Windows PATH and generic user install dirs', async () => {
    if (process.platform !== 'win32') return;
    const home = await tempHome();
    const localAppData = path.join(home, 'AppData', 'Local');
    const desktopCliDir = path.join(
      localAppData,
      'Programs',
      'AnyVendorDesktop',
      'resources',
    );
    await fs.mkdir(desktopCliDir, { recursive: true });
    const opencodeCli = path.join(desktopCliDir, 'opencode-cli.exe');
    await fs.writeFile(opencodeCli, '', 'utf8');
    const opencodeGui = path.join(localAppData, 'Programs', 'AnyVendorDesktop', 'opencode.exe');
    await fs.writeFile(opencodeGui, '', 'utf8');
    const quotedDir = path.join(home, 'quoted bin');
    await fs.mkdir(quotedDir, { recursive: true });
    await fs.writeFile(path.join(quotedDir, 'agy.exe'), '', 'utf8');
    expect(
      resolveHarnessExecutable('agy', {
        homeDir: home,
        env: { PATH: `"${quotedDir}"`, PATHEXT: '.EXE' },
      })?.toLowerCase(),
    ).toBe(path.join(quotedDir, 'agy.exe').toLowerCase());

    const externalLocal = path.join(home, 'external-local');
    const expandedDir = path.join(externalLocal, 'agy', 'bin');
    await fs.mkdir(expandedDir, { recursive: true });
    await fs.writeFile(path.join(expandedDir, 'agy.exe'), '', 'utf8');
    expect(
      resolveHarnessExecutable('agy', {
        homeDir: path.join(home, 'other-home'),
        env: {
          LOCALAPPDATA: externalLocal,
          PATH: '%LOCALAPPDATA%\\agy\\bin',
          PATHEXT: '.EXE',
        },
      })?.toLowerCase(),
    ).toBe(path.join(expandedDir, 'agy.exe').toLowerCase());

    const localBin = path.join(home, '.local', 'bin');
    await fs.mkdir(localBin, { recursive: true });
    await fs.writeFile(path.join(localBin, 'claude.exe'), '', 'utf8');
    expect(
      resolveHarnessExecutable('claude', {
        homeDir: home,
        env: { PATH: '', PATHEXT: '.EXE' },
      })?.toLowerCase(),
    ).toBe(path.join(localBin, 'claude.exe').toLowerCase());

    const agyBin = path.join(localAppData, 'agy', 'bin');
    await fs.mkdir(agyBin, { recursive: true });
    await fs.writeFile(path.join(agyBin, 'agy.exe'), '', 'utf8');
    expect(
      resolveHarnessExecutable('agy', {
        homeDir: home,
        env: { PATH: '', PATHEXT: '.EXE' },
      })?.toLowerCase(),
    ).toBe(path.join(agyBin, 'agy.exe').toLowerCase());

    expect(
      resolveHarnessExecutable('opencode', {
        homeDir: home,
        env: { PATH: '', PATHEXT: '.EXE' },
      })?.toLowerCase(),
    ).toBe(opencodeCli.toLowerCase());
  });

  it('probes live agy/opencode models, replaces fallback catalog and persists disk cache', async () => {
    const home = await tempHome();
    const opencodeDir = path.join(home, '.config', 'opencode');
    await fs.mkdir(opencodeDir, { recursive: true });
    await fs.writeFile(
      path.join(opencodeDir, 'opencode.json'),
      JSON.stringify({
        model: 'cfg/configured',
        providers: {
          cfg: { models: { configured: { name: 'Configured Model' } } },
        },
      }),
      'utf8',
    );
    const cacheFilePath = path.join(home, 'probe-cache.json');
    const profiles = [
      getBuiltinPreset('antigravity')!,
      getBuiltinPreset('opencode')!,
    ];
    const resolveExecutable = (command: string, _env: NodeJS.ProcessEnv) => {
      if (command === 'agy') return 'C:/fake/agy.exe';
      if (command === 'opencode') return 'C:/fake/opencode.exe';
      return undefined;
    };
    const calls: string[] = [];
    const probeTimeouts: number[] = [];
    const detected = await discoverHarnessesAndModelsAsync(profiles, {
      homeDir: home,
      env: {},
      forceRefresh: true,
      probeLiveCli: true,
      cacheFilePath,
      resolveExecutable,
      execProbe: async (executablePath, args, probeOptions) => {
        calls.push(`${executablePath} ${args.join(' ')}`);
        probeTimeouts.push(probeOptions.timeoutMs);
        if (executablePath.includes('agy')) {
          return [
            'Fetching available models...',
            'gemini-4-neon-high\tGemini 4 Neon (High)',
            'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
          ].join('\n');
        }
        return [
          'cfg/configured',
          'probe/new-model',
          '[info] probing providers',
        ].join('\n');
      },
    });
    expect(calls).toEqual(
      expect.arrayContaining([
        'C:/fake/agy.exe models',
        'C:/fake/opencode.exe models',
      ]),
    );
    expect(probeTimeouts).toEqual([25_000, 25_000]);
    const agy = detected.find((entry) => entry.profileId === 'antigravity')!;
    expect(agy.models.map((model) => model.id)).toEqual([
      'gemini-4-neon-high',
      'claude-opus-5-5-high',
    ]);
    expect(agy.models.every((model) => model.source === 'probe')).toBe(true);
    expect(agy.models[0]).toMatchObject({ label: 'Gemini 4 Neon (High)' });
    expect(agy.detectedFrom).toContain('cli:agy models');
    expect(agy.statusMessage).toBeUndefined();

    const opencode = detected.find((entry) => entry.profileId === 'opencode')!;
    expect(opencode.models.map((model) => model.id)).toEqual(
      expect.arrayContaining(['cfg/configured', 'probe/new-model']),
    );
    expect(
      opencode.models.find((model) => model.id === 'probe/new-model')?.source,
    ).toBe('probe');
    expect(opencode.detectedFrom).toContain('cli:opencode models');

    const cache = JSON.parse(await fs.readFile(cacheFilePath, 'utf8')) as {
      updatedAt: number;
      probes: Record<string, { models: Array<{ id: string }> }>;
    };
    expect(cache.updatedAt).toBeGreaterThan(0);
    expect(cache.probes.antigravity?.models.map((model) => model.id)).toContain(
      'gemini-4-neon-high',
    );

    const secondHome = await tempHome();
    const fromDisk = discoverHarnessesAndModels(profiles, {
      homeDir: secondHome,
      env: {},
      forceRefresh: true,
      cacheFilePath,
      resolveExecutable,
    });
    const diskAgy = fromDisk.find((entry) => entry.profileId === 'antigravity')!;
    expect(diskAgy.models.map((model) => model.id)).toContain('gemini-4-neon-high');
    expect(diskAgy.models.some((model) => model.source === 'catalog')).toBe(false);
    const diskOpencode = fromDisk.find((entry) => entry.profileId === 'opencode')!;
    expect(diskOpencode.models.map((model) => model.id)).toContain('probe/new-model');
  }, 30_000);
});
