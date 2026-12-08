import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  DetectedHarnessInfo,
  DetectedModelInfo,
  RuntimeProfile,
} from '@multiops/contracts';

export interface DiscoverHarnessesOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  forceRefresh?: boolean;
  resolveExecutable?: (command: string, env: NodeJS.ProcessEnv) => string | undefined;
}

const CACHE_TTL_MS = 30_000;
const cache = new Map<string, { at: number; result: DetectedHarnessInfo[] }>();

function readText(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

function readJson(filePath: string): unknown {
  const text = readText(filePath);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function defaultResolveExecutable(
  command: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const exts =
    process.platform === 'win32'
      ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
      : [''];
  const candidatesFor = (base: string): string[] =>
    /\.[a-z0-9]+$/i.test(base) ? [base] : exts.map((ext) => `${base}${ext}`);
  if (command.includes('/') || command.includes('\\')) {
    return candidatesFor(command).find(isFile);
  }
  const pathValue = env.PATH ?? env.Path ?? '';
  for (const dir of pathValue.split(path.delimiter).filter(Boolean)) {
    for (const candidate of candidatesFor(path.join(dir, command))) {
      if (isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

function addModel(
  models: DetectedModelInfo[],
  seen: Set<string>,
  id: string | undefined,
  source: DetectedModelInfo['source'],
  options: { label?: string; isDefault?: boolean; reasoningEffort?: string } = {},
): void {
  const trimmed = id?.trim();
  if (!trimmed || seen.has(trimmed)) return;
  seen.add(trimmed);
  models.push({
    id: trimmed,
    ...(options.label ? { label: options.label } : {}),
    source,
    ...(options.isDefault ? { isDefault: true } : {}),
    ...(options.reasoningEffort
      ? { reasoningEffort: options.reasoningEffort }
      : {}),
  });
}

function collectJsonModels(
  value: unknown,
  models: DetectedModelInfo[],
  seen: Set<string>,
  source: DetectedModelInfo['source'] = 'config',
): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') {
        addModel(models, seen, item, source);
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        addModel(
          models,
          seen,
          typeof rec.id === 'string'
            ? rec.id
            : typeof rec.slug === 'string'
              ? rec.slug
              : typeof rec.model === 'string'
                ? rec.model
                : typeof rec.name === 'string'
                  ? rec.name
                  : undefined,
          source,
          {
            label:
              typeof rec.display_name === 'string'
                ? rec.display_name
                : typeof rec.displayName === 'string'
                  ? rec.displayName
                  : typeof rec.description === 'string'
                    ? rec.description
                    : undefined,
          },
        );
      }
    }
  } else if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (typeof rec.model === 'string') addModel(models, seen, rec.model, source);
    if (Array.isArray(rec.models)) {
      collectJsonModels(rec.models, models, seen, source);
    }
  }
}

function parseTomlModels(
  text: string,
): { topModel?: string; topEffort?: string; profiles: Map<string, string> } {
  let topModel: string | undefined;
  let topEffort: string | undefined;
  let section = '';
  const profiles = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const sectionMatch = /^\[profiles\.([^\]]+)\]$/.exec(line);
    if (sectionMatch) {
      section = sectionMatch[1]!;
      continue;
    }
    const kv = /^([A-Za-z0-9_.-]+)\s*=\s*["']([^"']*)["']/.exec(line);
    if (!kv) continue;
    const key = kv[1]!;
    const value = kv[2]!;
    if (section && key === 'model') profiles.set(section, value);
    if (!section && key === 'model') topModel = value;
    if (!section && key === 'model_reasoning_effort') topEffort = value;
  }
  return { topModel, topEffort, profiles };
}

function envValue(env: NodeJS.ProcessEnv, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

function detectClaude(
  profile: RuntimeProfile,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  available: boolean,
  executablePath?: string,
): DetectedHarnessInfo {
  const models: DetectedModelInfo[] = [];
  const seen = new Set<string>();
  const detectedFrom: string[] = [];
  const settingsPath = path.join(homeDir, '.claude', 'settings.json');
  const settings = readJson(settingsPath) as
    | { model?: unknown; env?: Record<string, unknown> }
    | undefined;
  if (settings !== undefined) detectedFrom.push(settingsPath);
  const settingsEnv =
    settings?.env && typeof settings.env === 'object' ? settings.env : {};
  const stringSetting = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;
  const defaults = new Map<string, string>();
  for (const alias of ['sonnet', 'opus', 'haiku']) {
    const value = stringSetting(settingsEnv[`ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL`]);
    if (value) defaults.set(alias, value);
  }
  const configuredModel =
    stringSetting(settings?.model) ??
    envValue(env, 'ANTHROPIC_MODEL', 'CLAUDE_MODEL') ??
    stringSetting(settingsEnv.ANTHROPIC_MODEL);
  for (const value of [
    settingsEnv.ANTHROPIC_MODEL,
    settingsEnv.ANTHROPIC_DEFAULT_SONNET_MODEL,
    settingsEnv.ANTHROPIC_DEFAULT_OPUS_MODEL,
    settingsEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL,
    env.ANTHROPIC_MODEL,
    env.CLAUDE_MODEL,
    settings?.model,
  ]) {
    const model = stringSetting(value);
    if (model && ![...defaults.values()].includes(model)) addModel(models, seen, model, 'config');
  }
  for (const [alias, model] of defaults) {
    addModel(models, seen, model, 'config', { label: `${model} (${alias})` });
  }
  const resolvedDefault =
    configuredModel !== undefined && defaults.has(configuredModel)
      ? defaults.get(configuredModel)
      : configuredModel;
  if (configuredModel && defaults.has(configuredModel)) {
    addModel(models, seen, resolvedDefault, 'config', {
      label: `${resolvedDefault} (${configuredModel})`,
      isDefault: true,
    });
  } else if (configuredModel) {
    addModel(models, seen, configuredModel, 'config', { isDefault: true });
  }
  for (const model of models) {
    if (model.id === resolvedDefault) model.isDefault = true;
  }
  for (const alias of ['sonnet', 'opus', 'haiku']) {
    addModel(models, seen, alias, 'catalog', {
      label: defaults.has(alias) ? `alias ${alias}` : `alias ${alias} (CLI default)`,
    });
  }
  if (executablePath) detectedFrom.push(executablePath);
  return {
    profileId: profile.profileId,
    displayName: profile.displayName ?? profile.profileId,
    protocolDriver: profile.protocolDriver,
    available,
    ...(profile.executable ? { executable: profile.executable } : {}),
    ...(executablePath ? { executablePath } : {}),
    ...(resolvedDefault ? { defaultModel: resolvedDefault } : {}),
    models,
    detectedFrom,
    ...(!available ? { statusMessage: `Executable not found: ${profile.executable ?? profile.profileId}` } : {}),
    checkedAt: new Date().toISOString(),
  };
}

function detectCodex(
  profile: RuntimeProfile,
  homeDir: string,
  available: boolean,
  executablePath?: string,
): DetectedHarnessInfo {
  const models: DetectedModelInfo[] = [];
  const seen = new Set<string>();
  const detectedFrom: string[] = [];
  const configPath = path.join(homeDir, '.codex', 'config.toml');
  const configText = readText(configPath);
  let topModel: string | undefined;
  let topEffort: string | undefined;
  if (configText !== undefined) {
    detectedFrom.push(configPath);
    const parsed = parseTomlModels(configText);
    topModel = parsed.topModel;
    topEffort = parsed.topEffort;
    for (const model of parsed.profiles.values()) {
      addModel(models, seen, model, 'config');
    }
  }
  const cachePath = path.join(homeDir, '.codex', 'models_cache.json');
  const cacheJson = readJson(cachePath);
  if (cacheJson !== undefined) {
    detectedFrom.push(cachePath);
    const container =
      cacheJson && typeof cacheJson === 'object' && !Array.isArray(cacheJson)
        ? (cacheJson as Record<string, unknown>).models ?? cacheJson
        : cacheJson;
    collectJsonModels(container, models, seen, 'cache');
  }
  if (topModel) {
    const existing = models.find((m) => m.id === topModel);
    if (existing) {
      existing.isDefault = true;
      if (topEffort) existing.reasoningEffort = topEffort;
      models.splice(models.indexOf(existing), 1);
      models.unshift(existing);
    } else {
      addModel(models, seen, topModel, 'config', {
        isDefault: true,
        ...(topEffort ? { reasoningEffort: topEffort } : {}),
      });
      models.unshift(models.pop()!);
    }
  }
  if (executablePath) detectedFrom.push(executablePath);
  return {
    profileId: profile.profileId,
    displayName: profile.displayName ?? profile.profileId,
    protocolDriver: profile.protocolDriver,
    available,
    ...(profile.executable ? { executable: profile.executable } : {}),
    ...(executablePath ? { executablePath } : {}),
    ...(topModel ? { defaultModel: topModel } : {}),
    models,
    detectedFrom,
    ...(!available ? { statusMessage: `Executable not found: ${profile.executable ?? profile.profileId}` } : {}),
    checkedAt: new Date().toISOString(),
  };
}

function genericDetect(
  profile: RuntimeProfile,
  models: DetectedModelInfo[],
  seen: Set<string>,
  env: NodeJS.ProcessEnv,
  homeDir: string,
  available: boolean,
  executablePath?: string,
): DetectedHarnessInfo {
  const detectedFrom: string[] = [];
  const jsonCandidates: string[] = [];
  const id = profile.profileId;
  if (id === 'antigravity') {
    jsonCandidates.push(
      path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json'),
      path.join(homeDir, '.gemini', 'antigravity-cli', 'config.json'),
    );
    const envModel = envValue(env, 'ANTIGRAVITY_MODEL', 'GEMINI_MODEL');
    if (envModel) {
      addModel(models, seen, envModel, 'env', { isDefault: true });
      detectedFrom.push('env:ANTIGRAVITY_MODEL');
    }
  } else if (id.startsWith('qoder')) {
    const dir = id === 'qoder' ? '.qoder-cli' : '.qoder-cn';
    jsonCandidates.push(path.join(homeDir, dir, 'settings.json'));
    const envModel = envValue(env, 'QODER_MODEL');
    if (envModel) addModel(models, seen, envModel, 'env', { isDefault: true });
  } else if (id.includes('opencode')) {
    jsonCandidates.push(path.join(homeDir, '.config', 'opencode', 'opencode.json'));
    const envModel = envValue(env, 'OPENCODE_MODEL');
    if (envModel) addModel(models, seen, envModel, 'env', { isDefault: true });
  } else if (id.includes('gemini') && id !== 'antigravity') {
    jsonCandidates.push(path.join(homeDir, '.gemini', 'settings.json'));
    const envModel = envValue(env, 'GEMINI_MODEL');
    if (envModel) addModel(models, seen, envModel, 'env', { isDefault: true });
  }
  for (const candidate of jsonCandidates) {
    const json = readJson(candidate);
    if (json !== undefined) {
      detectedFrom.push(candidate);
      collectJsonModels(json, models, seen, 'config');
    }
  }
  if (id === 'direct-llm-api') {
    const envModel = envValue(env, 'MULTIOPS_LLM_MODEL', 'OPENAI_MODEL');
    for (const [key, value] of Object.entries(profile.env ?? {})) {
      if (/MODEL/i.test(key) && value) addModel(models, seen, value, 'config');
    }
    if (envModel) addModel(models, seen, envModel, 'env', { isDefault: true });
    if (models.length === 0) {
      for (const model of ['gpt-4.1', 'gpt-4o', 'claude-sonnet-4-5']) {
        addModel(models, seen, model, 'catalog');
      }
    }
  }
  if (id === 'antigravity' && models.length === 0) {
    for (const model of ['gemini-2.5-pro', 'gemini-2.5-flash']) {
      addModel(models, seen, model, 'catalog');
    }
  }
  if (executablePath) detectedFrom.push(executablePath);
  const defaultModel = models.find((m) => m.isDefault)?.id;
  return {
    profileId: profile.profileId,
    displayName: profile.displayName ?? profile.profileId,
    protocolDriver: profile.protocolDriver,
    available,
    ...(profile.executable ? { executable: profile.executable } : {}),
    ...(executablePath ? { executablePath } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    models,
    detectedFrom,
    ...(!available ? { statusMessage: `Executable not found: ${profile.executable ?? profile.profileId}` } : {}),
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Fast, dependency-free local discovery of harness executables and the models each CLI
 * already has in its own config/cache. Cached for 30 seconds unless forceRefresh is set.
 */
export function discoverHarnessesAndModels(
  profiles: readonly RuntimeProfile[],
  opts: DiscoverHarnessesOptions = {},
): DetectedHarnessInfo[] {
  const homeDir = opts.homeDir ?? os.homedir();
  const env = { ...process.env, ...(opts.env ?? {}) };
  const cacheKey = homeDir;
  const cached = cache.get(cacheKey);
  if (!opts.forceRefresh && cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return structuredClone(cached.result);
  }
  const resolveExecutable = opts.resolveExecutable ?? defaultResolveExecutable;
  const result = profiles.map((profile) => {
    let executablePath: string | undefined;
    let available = false;
    if (profile.profileId === 'direct-llm-api') {
      available = Boolean(
        envValue(
          env,
          'MULTIOPS_LLM_API_KEY',
          'OPENAI_API_KEY',
          'ANTHROPIC_API_KEY',
        ) ||
          envValue(profile.env ?? {}, 'MULTIOPS_LLM_API_KEY', 'OPENAI_API_KEY'),
      );
    } else {
      const command = profile.executable ?? profile.profileId;
      executablePath = resolveExecutable(command, env);
      available = executablePath !== undefined;
    }
    if (profile.profileId === 'claude-code') {
      return detectClaude(profile, homeDir, env, available, executablePath);
    }
    if (profile.profileId === 'codex' || profile.profileId === 'codex-exec') {
      return detectCodex(profile, homeDir, available, executablePath);
    }
    return genericDetect(profile, [], new Set(), env, homeDir, available, executablePath);
  });
  cache.set(cacheKey, { at: Date.now(), result });
  return structuredClone(result);
}
