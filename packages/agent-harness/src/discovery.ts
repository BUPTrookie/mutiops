import { execFile, execFileSync } from 'node:child_process';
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
  /** OS user home directory containing `.claude`, `.codex`, `.gemini`, etc. */
  homeDir?: string;
  forceRefresh?: boolean;
  resolveExecutable?: (command: string, env: NodeJS.ProcessEnv) => string | undefined;
  /**
   * Optional JSON file used to persist live `<cli> models` probe results. The synchronous
   * discovery path merges non-expired entries from this file without spawning a process.
   */
  cacheFilePath?: string;
  /** TTL for persisted live-probe results. Defaults to 30 minutes. */
  probeCacheTtlMs?: number;
}

export interface DiscoverHarnessesAsyncOptions extends DiscoverHarnessesOptions {
  /** Defaults to false under Vitest and true otherwise. */
  probeLiveCli?: boolean;
  liveProbeTimeoutMs?: number;
  execProbe?: (
    executablePath: string,
    args: string[],
    opts: { timeoutMs: number; env: NodeJS.ProcessEnv },
  ) => Promise<string | undefined>;
  /** Internal lifecycle hook so a stopped daemon does not persist a late warm result. */
  shouldPersistCache?: () => boolean;
}

export interface ResolveHarnessExecutableOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  resolveExecutable?: (command: string, env: NodeJS.ProcessEnv) => string | undefined;
}

const CACHE_TTL_MS = 30_000;
const PROBE_CACHE_TTL_MS = 30 * 60_000;
const DEFAULT_LIVE_PROBE_TIMEOUT_MS = 25_000;
const REGISTRY_PATH_TTL_MS = 60_000;
const REGISTRY_PROXY_TTL_MS = 60_000;
const DIRECTORY_LISTING_TTL_MS = 30_000;
const cache = new Map<string, { at: number; result: DetectedHarnessInfo[] }>();
const directoryFileCache = new Map<
  string,
  { at: number; files: Map<string, string> }
>();
const directoryChildCache = new Map<
  string,
  { at: number; children: string[] }
>();
let registryPathCache: { at: number; dirs: string[] } | undefined;
let windowsProxyCache:
  | { at: number; env: { HTTP_PROXY?: string; HTTPS_PROXY?: string } }
  | undefined;

interface ProbeCacheEntry {
  at: number;
  executablePath: string;
  models: DetectedModelInfo[];
}

interface ProbeCacheFile {
  updatedAt: number;
  probes: Record<string, ProbeCacheEntry>;
}

type ProbeKind = 'antigravity' | 'opencode';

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

function readJsonc(filePath: string): unknown {
  const text = readText(filePath);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(stripJsonComments(text)) as unknown;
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

function directoryFileNames(
  directory: string,
): Map<string, string> | undefined {
  const normalizeName = (name: string): string =>
    process.platform === 'win32' ? name.toLowerCase() : name;
  const key = path.resolve(directory).toLowerCase();
  const cached = directoryFileCache.get(key);
  if (cached && Date.now() - cached.at < DIRECTORY_LISTING_TTL_MS) {
    return cached.files;
  }
  let files: Map<string, string>;
  try {
    files = new Map(
      fs
        .readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => [normalizeName(entry.name), entry.name]),
    );
  } catch {
    files = new Map();
  }
  directoryFileCache.set(key, { at: Date.now(), files });
  return files;
}

function findInDirectory(
  directory: string,
  fileNames: readonly string[],
): string | undefined {
  const files = directoryFileNames(directory);
  if (!files) return undefined;
  for (const fileName of fileNames) {
    const wanted =
      process.platform === 'win32' ? fileName.toLowerCase() : fileName;
    const actual = files.get(wanted);
    if (actual) return path.join(directory, actual);
  }
  return undefined;
}

function directoryChildren(directory: string): string[] {
  const key = path.resolve(directory).toLowerCase();
  const cached = directoryChildCache.get(key);
  if (cached && Date.now() - cached.at < DIRECTORY_LISTING_TTL_MS) {
    return cached.children;
  }
  let children: string[] = [];
  try {
    children = fs
      .readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .slice(0, 200)
      .map((entry) => path.join(directory, entry.name));
  } catch {
    children = [];
  }
  directoryChildCache.set(key, { at: Date.now(), children });
  return children;
}

function clearDirectoryCaches(): void {
  directoryFileCache.clear();
  directoryChildCache.clear();
}

function envLookup(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const direct = env[key];
  if (direct !== undefined) return direct;
  const wanted = key.toLowerCase();
  for (const [candidate, value] of Object.entries(env)) {
    if (candidate.toLowerCase() === wanted) return value;
  }
  return undefined;
}

function mergeEnv(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) merged[key] = value;
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      const existing = Object.keys(merged).find(
        (candidate) => candidate.toLowerCase() === key.toLowerCase(),
      );
      if (existing !== undefined) delete merged[existing];
      if (value !== undefined) merged[key] = value;
    }
  }
  return merged;
}

function expandWindowsEnvVars(value: string, env: NodeJS.ProcessEnv): string {
  if (process.platform !== 'win32') return value;
  return value.replace(/%([^%]+)%/g, (match, name: string) => {
    const resolved = envLookup(env, name);
    return resolved ?? match;
  });
}

function unquotePath(value: string): string {
  const trimmed = value.trim();
  return trimmed.replace(/^"+/, '').replace(/"+$/, '');
}

function executableExtensions(env: NodeJS.ProcessEnv): string[] {
  if (process.platform !== 'win32') return [''];
  const raw = envLookup(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD';
  return raw
    .split(';')
    .map((ext) => ext.trim())
    .filter(Boolean)
    .map((ext) => (ext.startsWith('.') ? ext : `.${ext}`));
}

function uniquePaths(dirs: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of dirs) {
    if (!dir) continue;
    const key = path.resolve(dir).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out;
}

function parseRegistryPathOutput(
  output: string | undefined,
  env: NodeJS.ProcessEnv,
): string[] {
  if (!output) return [];
  const dirs: string[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const match = /\s(?:REG_[A-Z_]+)\s+(.+)$/i.exec(rawLine.trim());
    if (!match?.[1]) continue;
    for (const rawDir of match[1].split(path.delimiter)) {
      const expanded = expandWindowsEnvVars(unquotePath(rawDir), env);
      if (expanded) dirs.push(expanded);
    }
  }
  return dirs;
}

function readRegistryPathSync(
  key: string,
  value: string,
  env: NodeJS.ProcessEnv,
): string[] {
  try {
    const output = execFileSync(
      'reg.exe',
      ['query', key, '/v', value],
      {
        windowsHide: true,
        timeout: 4_000,
        encoding: 'utf8',
      },
    );
    return parseRegistryPathOutput(output, env);
  } catch {
    return [];
  }
}

/** Best-effort synchronous registry fallback for runtime profile resolution. */
function registryPathDirsSync(
  env: NodeJS.ProcessEnv,
  allowHostRegistry: boolean,
): string[] {
  if (!allowHostRegistry || process.platform !== 'win32') return [];
  if (
    registryPathCache &&
    Date.now() - registryPathCache.at < REGISTRY_PATH_TTL_MS
  ) {
    return registryPathCache.dirs;
  }
  const dirs = uniquePaths([
    ...readRegistryPathSync(
      'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
      'Path',
      env,
    ),
    ...readRegistryPathSync('HKCU\\Environment', 'Path', env),
  ]);
  registryPathCache = { at: Date.now(), dirs };
  return dirs;
}

function readRegistryPathAsync(
  key: string,
  value: string,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  return new Promise((resolve) => {
    try {
      execFile(
        'reg.exe',
        ['query', key, '/v', value],
        { windowsHide: true, timeout: 4_000, encoding: 'utf8' },
        (error, stdout) => {
          if (error) {
            resolve([]);
            return;
          }
          resolve(parseRegistryPathOutput(stdout, env));
        },
      );
    } catch {
      resolve([]);
    }
  });
}

/** Refresh the Windows User + Machine registry PATH before async discovery. */
async function refreshRegistryPathCache(
  env: NodeJS.ProcessEnv,
  allowHostRegistry: boolean,
): Promise<void> {
  if (!allowHostRegistry || process.platform !== 'win32') return;
  const [machine, user] = await Promise.all([
    readRegistryPathAsync(
      'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
      'Path',
      env,
    ),
    readRegistryPathAsync('HKCU\\Environment', 'Path', env),
  ]);
  registryPathCache = {
    at: Date.now(),
    dirs: uniquePaths([...machine, ...user]),
  };
}

function parseRegistryValueOutput(
  output: string | undefined,
  valueName: string,
): string | undefined {
  if (!output) return undefined;
  const pattern = new RegExp(
    `\\s${valueName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+REG_[A-Z_]+\\s+(.+)$`,
    'i',
  );
  for (const rawLine of output.split(/\r?\n/)) {
    const match = pattern.exec(rawLine.trim());
    if (match?.[1]) return match[1].trim();
  }
  return undefined;
}

function readRegistryValueAsync(
  key: string,
  valueName: string,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    try {
      execFile(
        'reg.exe',
        ['query', key, '/v', valueName],
        { windowsHide: true, timeout: 4_000, encoding: 'utf8' },
        (error, stdout) => {
          if (error) {
            resolve(undefined);
            return;
          }
          resolve(parseRegistryValueOutput(stdout, valueName));
        },
      );
    } catch {
      resolve(undefined);
    }
  });
}

export interface WindowsProxyConfig {
  httpProxy?: string;
  httpsProxy?: string;
}

/**
 * Parse the standard Windows ProxyServer forms: `host:port` or
 * `http=host:port;https=host:port`.
 */
export function parseWindowsProxyServer(raw: string): WindowsProxyConfig {
  const value = raw.trim().replace(/^"+/, '').replace(/"+$/, '');
  if (!value) return {};
  const withScheme = (candidate: string): string => {
    const trimmed = candidate.trim();
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
      ? trimmed
      : `http://${trimmed}`;
  };
  if (!value.includes('=')) {
    const proxy = withScheme(value);
    return { httpProxy: proxy, httpsProxy: proxy };
  }
  const entries = new Map<string, string>();
  for (const entry of value.split(';')) {
    const separator = entry.indexOf('=');
    if (separator <= 0) continue;
    const key = entry.slice(0, separator).trim().toLowerCase();
    const proxyValue = entry.slice(separator + 1).trim();
    if (proxyValue) entries.set(key, proxyValue);
  }
  const http = entries.get('http') ?? entries.get('https');
  const https = entries.get('https') ?? entries.get('http');
  return {
    ...(http ? { httpProxy: withScheme(http) } : {}),
    ...(https ? { httpsProxy: withScheme(https) } : {}),
  };
}

async function resolveWindowsProxyEnv(
  allowHostRegistry: boolean,
): Promise<{ HTTP_PROXY?: string; HTTPS_PROXY?: string }> {
  if (!allowHostRegistry || process.platform !== 'win32') return {};
  if (
    windowsProxyCache &&
    Date.now() - windowsProxyCache.at < REGISTRY_PROXY_TTL_MS
  ) {
    return windowsProxyCache.env;
  }
  const internetSettings =
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
  const [enabledRaw, serverRaw] = await Promise.all([
    readRegistryValueAsync(internetSettings, 'ProxyEnable'),
    readRegistryValueAsync(internetSettings, 'ProxyServer'),
  ]);
  const enabled = /^(?:0x)?1$/i.test(enabledRaw?.trim() ?? '');
  const parsed = enabled && serverRaw ? parseWindowsProxyServer(serverRaw) : {};
  const env = {
    ...(parsed.httpProxy ? { HTTP_PROXY: parsed.httpProxy } : {}),
    ...(parsed.httpsProxy ? { HTTPS_PROXY: parsed.httpsProxy } : {}),
  };
  windowsProxyCache = { at: Date.now(), env };
  return env;
}

async function resolveLiveProbeEnv(
  env: NodeJS.ProcessEnv,
  allowHostRegistry: boolean,
): Promise<NodeJS.ProcessEnv> {
  if (envLookup(env, 'HTTP_PROXY') || envLookup(env, 'HTTPS_PROXY')) {
    return env;
  }
  const proxy = await resolveWindowsProxyEnv(allowHostRegistry);
  if (!proxy.HTTP_PROXY && !proxy.HTTPS_PROXY) return env;
  return {
    ...env,
    ...proxy,
    ...(envLookup(env, 'NO_PROXY')
      ? {}
      : { NO_PROXY: '127.0.0.1,localhost,::1' }),
  };
}

function windowsProgramSearchDirs(
  localAppDataDirs: readonly string[],
  command: string,
): string[] {
  const dirs: string[] = [];
  const stem = executableStem(command);
  for (const localAppData of localAppDataDirs) {
    dirs.push(
      path.join(localAppData, 'Microsoft', 'WindowsApps'),
      path.join(localAppData, stem, 'bin'),
      path.join(localAppData, stem),
    );
    const programsRoot = path.join(localAppData, 'Programs');
    const children = directoryChildren(programsRoot);
    for (const child of children) {
      dirs.push(
        child,
        path.join(child, 'bin'),
        path.join(child, 'resources'),
        path.join(child, 'resources', 'bin'),
      );
    }
  }
  return dirs;
}

function commonExecutableDirs(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  envWasExplicit: boolean,
  command: string,
): string[] {
  const dirs = [
    path.join(homeDir, '.local', 'bin'),
    path.join(homeDir, '.bun', 'bin'),
    path.join(homeDir, '.cargo', 'bin'),
    path.join(homeDir, '.t3', 'bin'),
    path.join(homeDir, '.volta', 'bin'),
    path.join(homeDir, '.npm-global', 'bin'),
  ];
  const isRealUserHome =
    path.resolve(homeDir) === path.resolve(os.homedir());
  if (process.platform === 'win32') {
    const localDirs = uniquePaths([
      ...(isRealUserHome && !envWasExplicit
        ? [envLookup(env, 'LOCALAPPDATA') ?? '']
        : []),
      path.join(homeDir, 'AppData', 'Local'),
    ]);
    const roamingDirs = uniquePaths([
      ...(isRealUserHome && !envWasExplicit
        ? [envLookup(env, 'APPDATA') ?? '']
        : []),
      path.join(homeDir, 'AppData', 'Roaming'),
    ]);
    for (const dir of localDirs) {
      dirs.push(
        path.join(dir, 'Microsoft', 'WindowsApps'),
        path.join(dir, executableStem(command), 'bin'),
        path.join(dir, executableStem(command)),
      );
    }
    for (const dir of roamingDirs) {
      dirs.push(path.join(dir, 'npm'));
    }
    dirs.push(...windowsProgramSearchDirs(localDirs, command));
  } else {
    if (isRealUserHome) {
      dirs.push('/opt/homebrew/bin', '/usr/local/bin');
    }
  }
  return uniquePaths(dirs);
}

function defaultResolveExecutable(
  command: string,
  env: NodeJS.ProcessEnv,
  homeDir: string,
  envWasExplicit: boolean,
): string | undefined {
  const exts = executableExtensions(env);
  const fileNamesFor = (base: string): string[] =>
    /\.[a-z0-9]+$/i.test(base) ? [base] : exts.map((ext) => `${base}${ext}`);
  const pathVariants = Array.from(
    new Set([command, `${executableStem(command)}-cli`]),
  );
  const desktopVariants = Array.from(
    new Set([`${executableStem(command)}-cli`, command]),
  );
  const directCommand = expandWindowsEnvVars(unquotePath(command), env);
  if (directCommand.includes('/') || directCommand.includes('\\')) {
    return fileNamesFor(directCommand).find(isFile);
  }

  const pathValue = envLookup(env, 'PATH') ?? '';
  const isRealUserHome =
    path.resolve(homeDir) === path.resolve(os.homedir());
  const allowHostRegistry =
    process.platform === 'win32' && !envWasExplicit && isRealUserHome;
  const searchDirectory = (
    directory: string,
    variants: readonly string[],
  ): string | undefined => {
    for (const variant of variants) {
      const found = findInDirectory(directory, fileNamesFor(variant));
      if (found) return found;
    }
    return undefined;
  };
  for (const rawDir of pathValue.split(path.delimiter)) {
    const expanded = expandWindowsEnvVars(unquotePath(rawDir), env);
    if (!expanded) continue;
    const found = searchDirectory(expanded, pathVariants);
    if (found) return found;
  }

  for (const dir of registryPathDirsSync(env, allowHostRegistry)) {
    const found = searchDirectory(dir, pathVariants);
    if (found) return found;
  }

  const fallbackDirs = commonExecutableDirs(
    homeDir,
    env,
    envWasExplicit,
    command,
  );
  // Prefer a desktop package's `*-cli` companion across every install root before
  // falling back to a same-named GUI executable such as OpenCode.exe.
  for (const variant of desktopVariants) {
    for (const dir of fallbackDirs) {
      const found = findInDirectory(dir, fileNamesFor(variant));
      if (found) return found;
    }
  }
  return undefined;
}

function commandCandidates(profile: RuntimeProfile): string[] {
  const command = profile.executable ?? profile.profileId;
  const stem = executableStem(command);
  if (
    (command === 'opencode' ||
      profile.profileId.includes('opencode') ||
      stem === 'opencode') &&
    stem !== 'opencode-cli'
  ) {
    return [command, 'opencode-cli'];
  }
  return [command];
}

/** Resolve a harness CLI, including Windows PATH quirks and common user install dirs. */
export function resolveHarnessExecutable(
  command: string,
  opts: ResolveHarnessExecutableOptions = {},
): string | undefined {
  const homeDir = opts.homeDir ?? os.homedir();
  const env = mergeEnv(opts.env);
  const envWasExplicit = opts.env !== undefined;
  const resolve =
    opts.resolveExecutable ??
    ((candidate: string) =>
      defaultResolveExecutable(candidate, env, homeDir, envWasExplicit));
  const candidates =
    command === 'opencode'
      ? [command, 'opencode-cli']
      : [command];
  for (const candidate of candidates) {
    try {
      const resolved = resolve(candidate, env);
      if (resolved) return resolved;
    } catch {
      // A custom resolver must never make discovery fail.
    }
  }
  return undefined;
}

function addModel(
  models: DetectedModelInfo[],
  seen: Set<string>,
  id: string | undefined,
  source: DetectedModelInfo['source'],
  options: {
    label?: string;
    isDefault?: boolean;
    reasoningEffort?: string;
    supportedReasoningEfforts?: string[];
  } = {},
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
    ...(options.supportedReasoningEfforts &&
    options.supportedReasoningEfforts.length > 0
      ? { supportedReasoningEfforts: options.supportedReasoningEfforts }
      : {}),
  });
}

function parseReasoningEffortLevels(value: unknown): string[] {
  const efforts: string[] = [];
  const seen = new Set<string>();
  const push = (candidate: unknown): void => {
    if (typeof candidate !== 'string') return;
    const effort = candidate.trim();
    if (!effort || seen.has(effort)) return;
    seen.add(effort);
    efforts.push(effort);
  };
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') {
        push(item);
      } else if (item && typeof item === 'object' && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        push(rec.effort ?? rec.level ?? rec.value);
      }
    }
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        push(rec.effort ?? rec.level ?? rec.value ?? rec.id);
      } else {
        push(item);
      }
    }
  }
  return efforts;
}

function modelReasoningMetadata(rec: Record<string, unknown>): {
  reasoningEffort?: string;
  supportedReasoningEfforts?: string[];
} {
  const reasoningEffort =
    stringSetting(rec.default_reasoning_level) ??
    stringSetting(rec.defaultReasoningLevel) ??
    stringSetting(rec.reasoning_effort) ??
    stringSetting(rec.reasoningEffort);
  const supported = parseReasoningEffortLevels(
    rec.supported_reasoning_levels ??
      rec.supportedReasoningLevels ??
      rec.supportedReasoningEfforts ??
      rec.efforts,
  );
  return {
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(supported.length > 0 ? { supportedReasoningEfforts: supported } : {}),
  };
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
            ...modelReasoningMetadata(rec),
          },
        );
      }
    }
  } else if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (typeof rec.model === 'string') {
      addModel(models, seen, rec.model, source, modelReasoningMetadata(rec));
    }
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
    const value = envLookup(env, key)?.trim();
    if (value) return value;
  }
  return undefined;
}

function executableStem(executable: string): string {
  return path
    .basename(executable, path.extname(executable))
    .toLowerCase();
}

function stringSetting(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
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
  const configuredConfigDir = envValue(env, 'CLAUDE_CONFIG_DIR');
  const configDir = configuredConfigDir
    ? path.resolve(
        configuredConfigDir.startsWith('~')
          ? path.join(homeDir, configuredConfigDir.slice(1))
          : configuredConfigDir,
      )
    : path.join(homeDir, '.claude');
  if (configuredConfigDir) detectedFrom.push('env:CLAUDE_CONFIG_DIR');
  const settingsPath = path.join(configDir, 'settings.json');
  const localSettingsPath = path.join(configDir, 'settings.local.json');
  const settings = objectRecord(readJson(settingsPath)) ?? {};
  if (readText(settingsPath) !== undefined) detectedFrom.push(settingsPath);
  const localSettings = objectRecord(readJson(localSettingsPath)) ?? {};
  if (readText(localSettingsPath) !== undefined) detectedFrom.push(localSettingsPath);

  const settingsEnv = {
    ...(objectRecord(settings.env) ?? {}),
    ...(objectRecord(localSettings.env) ?? {}),
  };
  const defaults = new Map<string, string>();
  for (const alias of ['sonnet', 'opus', 'haiku']) {
    const value =
      stringSetting(
        settingsEnv[`ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL`],
      ) ?? envValue(env, `ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL`);
    if (value) defaults.set(alias, value);
  }
  const configuredModel =
    stringSetting(localSettings.model) ??
    stringSetting(settings.model) ??
    envValue(env, 'ANTHROPIC_MODEL', 'CLAUDE_MODEL') ??
    stringSetting(settingsEnv.ANTHROPIC_MODEL);
  const defaultReasoningEffort =
    stringSetting(localSettings.effortLevel) ??
    stringSetting(settings.effortLevel) ??
    envValue(env, 'CLAUDE_CODE_EFFORT_LEVEL');
  const resolvedDefault =
    configuredModel !== undefined && defaults.has(configuredModel)
      ? defaults.get(configuredModel)
      : configuredModel;

  if (resolvedDefault) {
    addModel(models, seen, resolvedDefault, 'config', {
      isDefault: true,
      label:
        configuredModel && defaults.has(configuredModel)
          ? `默认 · alias ${configuredModel}`
          : '默认',
    });
  }
  for (const value of [
    settingsEnv.ANTHROPIC_MODEL,
    settingsEnv.ANTHROPIC_DEFAULT_SONNET_MODEL,
    settingsEnv.ANTHROPIC_DEFAULT_OPUS_MODEL,
    settingsEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL,
    env.ANTHROPIC_MODEL,
    env.CLAUDE_MODEL,
    settings.model,
    ...defaults.values(),
  ]) {
    const model = stringSetting(value);
    if (!model || ['sonnet', 'opus', 'haiku'].includes(model)) continue;
    addModel(models, seen, model, 'config');
  }
  for (const alias of ['sonnet', 'opus', 'haiku']) {
    const mapped = defaults.get(alias);
    addModel(models, seen, alias, 'catalog', {
      label: mapped
        ? `alias ${alias} → ${mapped}`
        : `alias ${alias} (CLI default)`,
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
    ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    models,
    detectedFrom,
    ...(!available
      ? {
          statusMessage: `Executable not found: ${profile.executable ?? profile.profileId}`,
        }
      : {}),
    checkedAt: new Date().toISOString(),
  };
}

function detectCodex(
  profile: RuntimeProfile,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  available: boolean,
  executablePath?: string,
): DetectedHarnessInfo {
  const models: DetectedModelInfo[] = [];
  const seen = new Set<string>();
  const detectedFrom: string[] = [];
  const configuredHome = envValue(env, 'CODEX_HOME');
  const codexHome = configuredHome
    ? path.resolve(
        configuredHome.startsWith('~')
          ? path.join(homeDir, configuredHome.slice(1))
          : configuredHome,
      )
    : path.join(homeDir, '.codex');
  const configPath = path.join(codexHome, 'config.toml');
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
  const cachePath = path.join(codexHome, 'models_cache.json');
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
    const existing = models.find((model) => model.id === topModel);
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
      const added = models.pop();
      if (added) models.unshift(added);
    }
  }
  const defaultReasoningEffort =
    topEffort ??
    models.find((model) => model.isDefault)?.reasoningEffort ??
    models.find((model) => model.reasoningEffort)?.reasoningEffort;
  const aggregatedEfforts = Array.from(
    new Set(
      models.flatMap((model) => model.supportedReasoningEfforts ?? []),
    ),
  );
  const supportedReasoningEfforts =
    aggregatedEfforts.length > 0
      ? aggregatedEfforts
      : ['low', 'medium', 'high', 'xhigh'];
  if (executablePath) detectedFrom.push(executablePath);
  return {
    profileId: profile.profileId,
    displayName: profile.displayName ?? profile.profileId,
    protocolDriver: profile.protocolDriver,
    available,
    ...(profile.executable ? { executable: profile.executable } : {}),
    ...(executablePath ? { executablePath } : {}),
    ...(topModel ? { defaultModel: topModel } : {}),
    ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    supportedReasoningEfforts,
    models,
    detectedFrom,
    ...(!available
      ? {
          statusMessage: `Executable not found: ${profile.executable ?? profile.profileId}`,
        }
      : {}),
    checkedAt: new Date().toISOString(),
  };
}

function stripJsonComments(text: string): string {
  let result = '';
  let inString = false;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    const next = text[index + 1];
    if (lineComment) {
      if (char === '\n') {
        lineComment = false;
        result += char;
      }
      continue;
    }
    if (blockComment) {
      if (char === '*' && next === '/') {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (inString) {
      result += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      result += char;
      continue;
    }
    if (char === '/' && next === '/') {
      lineComment = true;
      index += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      blockComment = true;
      index += 1;
      continue;
    }
    result += char;
  }
  return result;
}

function collectProviderModels(
  value: unknown,
  models: DetectedModelInfo[],
  seen: Set<string>,
): void {
  const providers = objectRecord(value);
  if (!providers) return;
  for (const [providerId, rawProvider] of Object.entries(providers)) {
    const provider = objectRecord(rawProvider);
    if (!provider) continue;
    const providerModels = provider.models;
    if (Array.isArray(providerModels)) {
      for (const item of providerModels) {
        if (typeof item === 'string') {
          addModel(
            models,
            seen,
            item.includes('/') ? item : `${providerId}/${item}`,
            'config',
          );
        } else {
          const rec = objectRecord(item);
          if (!rec) continue;
          const modelKey =
            stringSetting(rec.id) ??
            stringSetting(rec.slug) ??
            stringSetting(rec.model) ??
            stringSetting(rec.name);
          if (!modelKey) continue;
          addModel(
            models,
            seen,
            modelKey.includes('/') ? modelKey : `${providerId}/${modelKey}`,
            'config',
            { label: stringSetting(rec.name) },
          );
        }
      }
    } else if (providerModels && typeof providerModels === 'object') {
      for (const [modelKey, rawModel] of Object.entries(providerModels)) {
        const model = objectRecord(rawModel);
        addModel(
          models,
          seen,
          `${providerId}/${modelKey}`,
          'config',
          {
            label:
              stringSetting(model?.name) ??
              stringSetting(model?.display_name) ??
              stringSetting(model?.displayName),
          },
        );
      }
    }
  }
}

function detectOpencode(
  profile: RuntimeProfile,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  available: boolean,
  executablePath?: string,
): DetectedHarnessInfo {
  const models: DetectedModelInfo[] = [];
  const seen = new Set<string>();
  const detectedFrom: string[] = [];
  const configuredConfigPath = envValue(env, 'OPENCODE_CONFIG');
  const configuredConfigDir = envValue(env, 'XDG_CONFIG_HOME');
  const opencodeDir = configuredConfigDir
    ? path.join(
        configuredConfigDir.startsWith('~')
          ? path.join(homeDir, configuredConfigDir.slice(1))
          : configuredConfigDir,
        'opencode',
      )
    : path.join(homeDir, '.config', 'opencode');
  const jsonPath =
    configuredConfigPath && configuredConfigPath.trim()
      ? path.resolve(
          configuredConfigPath.startsWith('~')
            ? path.join(homeDir, configuredConfigPath.slice(1))
            : configuredConfigPath,
        )
      : path.join(opencodeDir, 'opencode.json');
  const jsoncPath = path.join(opencodeDir, 'opencode.jsonc');
  if (configuredConfigPath) detectedFrom.push('env:OPENCODE_CONFIG');
  if (configuredConfigDir) detectedFrom.push('env:XDG_CONFIG_HOME');
  let config = objectRecord(readJson(jsonPath));
  if (config) detectedFrom.push(jsonPath);
  if (!config) {
    config = objectRecord(readJsonc(jsoncPath));
    if (config) detectedFrom.push(jsoncPath);
  }
  const configRecord = config ?? {};
  const configuredDefault = stringSetting(configRecord.model);
  const envModel = envValue(env, 'OPENCODE_MODEL');
  const defaultModel = configuredDefault ?? envModel;
  if (defaultModel) {
    addModel(models, seen, defaultModel, configuredDefault ? 'config' : 'env', {
      isDefault: true,
      label: configuredDefault ? '默认' : '环境变量',
    });
  }
  if (envModel && envModel !== defaultModel) {
    addModel(models, seen, envModel, 'env');
    detectedFrom.push('env:OPENCODE_MODEL');
  }
  collectProviderModels(configRecord.providers, models, seen);
  collectProviderModels(configRecord.provider, models, seen);
  if (executablePath) detectedFrom.push(executablePath);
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
    ...(!available
      ? {
          statusMessage: `Executable not found: ${profile.executable ?? profile.profileId}`,
        }
      : {}),
    checkedAt: new Date().toISOString(),
  };
}

function detectAntigravity(
  profile: RuntimeProfile,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  available: boolean,
  executablePath?: string,
): DetectedHarnessInfo {
  const models: DetectedModelInfo[] = [];
  const seen = new Set<string>();
  const detectedFrom: string[] = [];
  const jsonCandidates = [
    path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json'),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'config.json'),
  ];
  let configuredModel: string | undefined;
  for (const candidate of jsonCandidates) {
    const json = readJson(candidate);
    if (json === undefined) continue;
    detectedFrom.push(candidate);
    if (!configuredModel && json && typeof json === 'object' && !Array.isArray(json)) {
      configuredModel = stringSetting((json as Record<string, unknown>).model);
    }
    collectJsonModels(json, models, seen, 'config');
  }
  const envModel = envValue(env, 'ANTIGRAVITY_MODEL', 'GEMINI_MODEL');
  const defaultModel = configuredModel ?? envModel;
  if (defaultModel) {
    addModel(models, seen, defaultModel, configuredModel ? 'config' : 'env', {
      isDefault: true,
    });
    if (!configuredModel) detectedFrom.push('env:ANTIGRAVITY_MODEL');
  }
  if (executablePath) detectedFrom.push(executablePath);
  const statusMessage = !available
    ? `Executable not found: ${profile.executable ?? profile.profileId}`
    : models.length === 0
      ? '尚未拉取实时模型列表，请点击「重新检测」'
      : undefined;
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
    ...(statusMessage ? { statusMessage } : {}),
    checkedAt: new Date().toISOString(),
  };
}

function collectJsonDirectoryModels(
  directory: string,
  models: DetectedModelInfo[],
  seen: Set<string>,
  detectedFrom: string[],
): void {
  let entries: string[] = [];
  try {
    entries = fs
      .readdirSync(directory)
      .filter((name) => name.toLowerCase().endsWith('.json'))
      .slice(0, 200)
      .map((name) => path.join(directory, name));
  } catch {
    return;
  }
  for (const entry of entries) {
    const json = readJson(entry);
    if (json === undefined) continue;
    detectedFrom.push(entry);
    collectJsonModels(json, models, seen, 'cache');
  }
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
  let defaultReasoningEffort: string | undefined;
  let supportedReasoningEfforts: string[] | undefined;
  const id = profile.profileId;
  const standardConfigs: Record<string, string[]> = {
    qoder: ['.qoder-cli/settings.json', '.qoder-cli/models.json'],
    'qoder-cn': ['.qoder-cn/settings.json', '.qoder-cn/models.json'],
    'qoder-stream': ['.qoder-cli/settings.json', '.qoder-cli/models.json'],
    workbuddy: ['.workbuddy-ai/settings.json', '.workbuddy-ai/models.json'],
    codebuddy: ['.codebuddy/settings.json', '.codebuddy/models.json'],
    'codebuddy-stream': ['.codebuddy/settings.json', '.codebuddy/models.json'],
    cursor: ['.cursor/cli-config.json', '.cursor/models.json'],
    'qwen-code': ['.qwen/settings.json', '.qwen/models.json'],
    kimi: ['.kimi/models.json'],
    gemini: ['.gemini/settings.json', '.gemini/models.json'],
  };
  const standardConfigFiles = standardConfigs[id] ??
    (id.includes('gemini')
      ? standardConfigs.gemini
      : id.includes('qoder')
        ? standardConfigs.qoder
        : undefined) ??
    [];
  for (const relative of standardConfigFiles) {
    jsonCandidates.push(path.join(homeDir, relative));
  }
  const knownEnvKey = (
    {
      qoder: 'QODER_MODEL',
      'qoder-cn': 'QODER_CN_MODEL',
      'qoder-stream': 'QODER_MODEL',
      workbuddy: 'WORKBUDDY_MODEL',
      codebuddy: 'CODEBUDDY_MODEL',
      'codebuddy-stream': 'CODEBUDDY_MODEL',
      cursor: 'CURSOR_MODEL',
      'qwen-code': 'QWEN_MODEL',
      kimi: 'KIMI_MODEL',
      gemini: 'GEMINI_MODEL',
    } as Record<string, string>
  )[id];
  const envKey =
    knownEnvKey ??
    (id.includes('gemini')
      ? 'GEMINI_MODEL'
      : id.includes('qoder')
        ? 'QODER_MODEL'
        : `${id.replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}_MODEL`);
  const envModel = envValue(env, envKey);
  if (envModel) {
    addModel(models, seen, envModel, 'env', { isDefault: true });
    detectedFrom.push(`env:${envKey}`);
  }
  let configModel: string | undefined;
  for (const candidate of jsonCandidates) {
    const json = readJson(candidate);
    if (json === undefined) continue;
    detectedFrom.push(candidate);
    const record = objectRecord(json);
    if (!configModel && record) {
      configModel =
        stringSetting(record.model) ??
        stringSetting(record.defaultModel) ??
        stringSetting(record.default_model);
    }
    collectJsonModels(json, models, seen, 'config');
  }
  if (configModel) {
    addModel(models, seen, configModel, 'config', { isDefault: true });
  }
  if (id === 'qoder' || id === 'qoder-cn' || id === 'qoder-stream') {
    collectJsonDirectoryModels(
      path.join(homeDir, id === 'qoder-cn' ? '.qoder-cn' : '.qoder-cli', '.models'),
      models,
      seen,
      detectedFrom,
    );
  }
  if (id === 'kimi') {
    const tomlPath = path.join(homeDir, '.kimi', 'config.toml');
    const text = readText(tomlPath);
    if (text !== undefined) {
      detectedFrom.push(tomlPath);
      const parsed = parseTomlModels(text);
      if (!configModel && parsed.topModel) {
        configModel = parsed.topModel;
        addModel(models, seen, parsed.topModel, 'config', { isDefault: true });
      }
      for (const model of parsed.profiles.values()) {
        addModel(models, seen, model, 'config');
      }
    }
  }
  if (id === 'direct-llm-api') {
    supportedReasoningEfforts = ['low', 'medium', 'high'];
    defaultReasoningEffort = envValue(
      env,
      'MULTIOPS_LLM_REASONING_EFFORT',
      'OPENAI_REASONING_EFFORT',
    );
    const directEnvModel = envValue(env, 'MULTIOPS_LLM_MODEL', 'OPENAI_MODEL');
    for (const [key, value] of Object.entries(profile.env ?? {})) {
      if (/MODEL/i.test(key) && value) addModel(models, seen, value, 'config');
    }
    if (directEnvModel) {
      addModel(models, seen, directEnvModel, 'env', { isDefault: true });
    }
    if (models.length === 0) {
      for (const model of ['gpt-4.1', 'gpt-4o', 'claude-sonnet-4-5']) {
        addModel(models, seen, model, 'catalog');
      }
    }
  }
  if (executablePath) detectedFrom.push(executablePath);
  const defaultModel = models.find((model) => model.isDefault)?.id;
  return {
    profileId: profile.profileId,
    displayName: profile.displayName ?? profile.profileId,
    protocolDriver: profile.protocolDriver,
    available,
    ...(profile.executable ? { executable: profile.executable } : {}),
    ...(executablePath ? { executablePath } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    ...(supportedReasoningEfforts ? { supportedReasoningEfforts } : {}),
    models,
    detectedFrom,
    ...(!available
      ? {
          statusMessage: `Executable not found: ${profile.executable ?? profile.profileId}`,
        }
      : {}),
    checkedAt: new Date().toISOString(),
  };
}

interface LiveProbeSpec {
  kind: ProbeKind;
  matches: (profile: RuntimeProfile, stem: string) => boolean;
  args: string[];
  marker: string;
  replaceCatalog: boolean;
  parse: (output: string) => DetectedModelInfo[];
}

/** Declarative live-model probe table; add a row here for another native CLI. */
const LIVE_PROBE_SPECS: readonly LiveProbeSpec[] = [
  {
    kind: 'antigravity',
    matches: (profile, stem) => profile.profileId === 'antigravity' || stem === 'agy',
    args: ['models'],
    marker: 'cli:agy models',
    replaceCatalog: true,
    parse: parseAgyModels,
  },
  {
    kind: 'opencode',
    matches: (profile, stem) =>
      profile.profileId.includes('opencode') ||
      stem === 'opencode' ||
      stem === 'opencode-cli',
    args: ['models'],
    marker: 'cli:opencode models',
    replaceCatalog: false,
    parse: parseOpencodeModels,
  },
];

function probeSpecFor(profile: RuntimeProfile): LiveProbeSpec | undefined {
  const stem = executableStem(profile.executable ?? '');
  return LIVE_PROBE_SPECS.find((spec) => spec.matches(profile, stem));
}

function detectHarness(
  profile: RuntimeProfile,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  available: boolean,
  executablePath?: string,
): DetectedHarnessInfo {
  const id = profile.profileId;
  const stem = executableStem(profile.executable ?? '');
  if (id === 'claude-code' || stem === 'claude') {
    return detectClaude(profile, homeDir, env, available, executablePath);
  }
  if (
    id === 'codex' ||
    id === 'codex-exec' ||
    stem === 'codex'
  ) {
    return detectCodex(profile, homeDir, env, available, executablePath);
  }
  if (
    id.includes('opencode') ||
    stem === 'opencode' ||
    stem === 'opencode-cli'
  ) {
    return detectOpencode(profile, homeDir, env, available, executablePath);
  }
  if (id === 'antigravity' || stem === 'agy') {
    return detectAntigravity(profile, homeDir, env, available, executablePath);
  }
  return genericDetect(profile, [], new Set(), env, homeDir, available, executablePath);
}

function normalizeProbeModels(value: unknown): DetectedModelInfo[] {
  if (!Array.isArray(value)) return [];
  const models: DetectedModelInfo[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const rec = objectRecord(item);
    if (!rec) continue;
    addModel(models, seen, stringSetting(rec.id), 'probe', {
      label: stringSetting(rec.label),
      isDefault: rec.isDefault === true,
      reasoningEffort: stringSetting(rec.reasoningEffort),
      supportedReasoningEfforts: parseReasoningEffortLevels(
        rec.supportedReasoningEfforts,
      ),
    });
  }
  return models;
}

function readProbeCache(filePath: string): ProbeCacheFile | undefined {
  const raw = objectRecord(readJson(filePath));
  if (!raw) return undefined;
  const probesRaw = objectRecord(raw.probes) ?? {};
  const probes: Record<string, ProbeCacheEntry> = {};
  for (const [profileId, value] of Object.entries(probesRaw)) {
    const rec = objectRecord(value);
    if (!rec || typeof rec.at !== 'number') continue;
    probes[profileId] = {
      at: rec.at,
      executablePath: stringSetting(rec.executablePath) ?? '',
      models: normalizeProbeModels(rec.models),
    };
  }
  return {
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
    probes,
  };
}

function mergeLiveProbe(
  result: DetectedHarnessInfo,
  entry: ProbeCacheEntry | undefined,
  ttlMs: number,
): DetectedHarnessInfo {
  if (!entry || entry.models.length === 0) return result;
  if (Date.now() - entry.at > ttlMs) return result;
  if (
    entry.executablePath &&
    result.executablePath &&
    path.resolve(entry.executablePath) !== path.resolve(result.executablePath)
  ) {
    return result;
  }
  const spec = probeSpecFor({
    profileId: result.profileId,
    displayName: result.displayName,
    protocolDriver: result.protocolDriver,
    fixedArgs: [],
    blockedArgs: [],
    ...(result.executable ? { executable: result.executable } : {}),
  });
  if (!spec) return result;
  if (spec.replaceCatalog) {
    result.models = result.models.filter((model) => model.source !== 'catalog');
  }
  const seen = new Set(result.models.map((model) => model.id));
  for (const model of entry.models) {
    addModel(result.models, seen, model.id, 'probe', {
      label: model.label,
      isDefault: model.isDefault,
      reasoningEffort: model.reasoningEffort,
      supportedReasoningEfforts: model.supportedReasoningEfforts,
    });
  }
  if (!result.detectedFrom.includes(spec.marker)) {
    result.detectedFrom.push(spec.marker);
  }
  if (result.statusMessage?.startsWith('尚未拉取实时模型列表')) {
    delete result.statusMessage;
  }
  if (!result.defaultModel) {
    const first = result.models[0];
    if (first) {
      first.isDefault = true;
      result.defaultModel = first.id;
    }
  }
  return result;
}

function mergeProbeCacheIntoResults(
  results: DetectedHarnessInfo[],
  cacheFilePath: string | undefined,
  ttlMs: number,
): DetectedHarnessInfo[] {
  if (!cacheFilePath) return results;
  const disk = readProbeCache(cacheFilePath);
  if (!disk) return results;
  return results.map((result) =>
    mergeLiveProbe(result, disk.probes[result.profileId], ttlMs),
  );
}

function discoveryCacheKey(
  homeDir: string,
  cacheFilePath: string | undefined,
  profiles: readonly RuntimeProfile[],
): string {
  return [
    path.resolve(homeDir),
    cacheFilePath ? path.resolve(cacheFilePath) : '',
    profiles
      .map((profile) => `${profile.profileId}:${profile.executable ?? ''}`)
      .join('|'),
  ].join('::');
}

function parseAgyModels(output: string): DetectedModelInfo[] {
  const models: DetectedModelInfo[] = [];
  const seen = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.replace(/\u001b\[[0-9;]*m/g, '').trim();
    if (!line) continue;
    if (/^(fetching|loading|updating|warning|error)\b/i.test(line)) continue;
    if (/^[-=]+$/.test(line)) continue;
    const tabIndex = line.indexOf('\t');
    let id: string;
    let label: string | undefined;
    if (tabIndex >= 0) {
      id = line.slice(0, tabIndex).trim();
      label = line.slice(tabIndex + 1).trim() || undefined;
    } else {
      const match = /^(\S+)(?:\s{2,}|\s+)(.+)$/.exec(line);
      id = (match?.[1] ?? line).trim();
      label = match?.[2]?.trim() || undefined;
    }
    if (!/^[a-z0-9][a-z0-9._:/-]*$/i.test(id)) continue;
    addModel(models, seen, id, 'probe', { label });
  }
  return models;
}

function parseOpencodeModels(output: string): DetectedModelInfo[] {
  const models: DetectedModelInfo[] = [];
  const seen = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.replace(/\u001b\[[0-9;]*m/g, '').trim();
    if (!line || /\s/.test(line)) continue;
    if (!/^[^\s/]+\/[^\s/]+$/.test(line)) continue;
    if (/^https?:\/\//i.test(line)) continue;
    addModel(models, seen, line, 'probe');
  }
  return models;
}

async function defaultExecProbe(
  executablePath: string,
  args: string[],
  opts: { timeoutMs: number; env: NodeJS.ProcessEnv },
): Promise<string | undefined> {
  return new Promise((resolve) => {
    try {
      execFile(
        executablePath,
        args,
        {
          timeout: opts.timeoutMs,
          windowsHide: true,
          env: opts.env,
          maxBuffer: 8 * 1024 * 1024,
        },
        (error, stdout) => {
          if (error) {
            resolve(undefined);
            return;
          }
          resolve(stdout);
        },
      );
    } catch {
      resolve(undefined);
    }
  });
}

/**
 * Fast, dependency-free local discovery of harness executables and the models each CLI
 * already has in its own config/cache. Cached for 30 seconds unless forceRefresh is set.
 * Non-expired live CLI probe results from `cacheFilePath` are merged without spawning.
 */
export function discoverHarnessesAndModels(
  profiles: readonly RuntimeProfile[],
  opts: DiscoverHarnessesOptions = {},
): DetectedHarnessInfo[] {
  const homeDir = opts.homeDir ?? os.homedir();
  const env = mergeEnv(opts.env);
  const ttlMs = opts.probeCacheTtlMs ?? PROBE_CACHE_TTL_MS;
  if (opts.forceRefresh) {
    clearDirectoryCaches();
  }
  const cacheKey = discoveryCacheKey(homeDir, opts.cacheFilePath, profiles);
  const cached = cache.get(cacheKey);
  if (!opts.forceRefresh && cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return structuredClone(
      mergeProbeCacheIntoResults(cached.result, opts.cacheFilePath, ttlMs),
    );
  }
  const result = profiles.map((profile) => {
    let executablePath: string | undefined;
    let available = false;
    if (profile.profileId === 'direct-llm-api') {
      available = Boolean(
        envValue(env, 'MULTIOPS_LLM_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY') ||
          envValue(profile.env ?? {}, 'MULTIOPS_LLM_API_KEY', 'OPENAI_API_KEY'),
      );
    } else {
      for (const command of commandCandidates(profile)) {
        executablePath = resolveHarnessExecutable(command, {
          homeDir,
          env,
          ...(opts.resolveExecutable
            ? { resolveExecutable: opts.resolveExecutable }
            : {}),
        });
        if (executablePath) break;
      }
      available = executablePath !== undefined;
    }
    return detectHarness(profile, homeDir, env, available, executablePath);
  });
  const merged = mergeProbeCacheIntoResults(result, opts.cacheFilePath, ttlMs);
  cache.set(cacheKey, { at: Date.now(), result: merged });
  return structuredClone(merged);
}

/**
 * Refresh discovery and (by default outside tests) probe live CLI model lists in parallel.
 * Probe results replace Antigravity's fallback catalog and augment OpenCode's config models.
 */
export async function discoverHarnessesAndModelsAsync(
  profiles: readonly RuntimeProfile[],
  opts: DiscoverHarnessesAsyncOptions = {},
): Promise<DetectedHarnessInfo[]> {
  const homeDir = opts.homeDir ?? os.homedir();
  const env = mergeEnv(opts.env);
  const allowHostRegistry =
    process.platform === 'win32' &&
    opts.env === undefined &&
    opts.resolveExecutable === undefined &&
    path.resolve(homeDir) === path.resolve(os.homedir());
  await refreshRegistryPathCache(env, allowHostRegistry);
  const probeLiveCli =
    opts.probeLiveCli ?? envLookup(env, 'VITEST') !== 'true';
  const probeEnv = probeLiveCli
    ? await resolveLiveProbeEnv(env, allowHostRegistry)
    : env;
  const timeoutMs = opts.liveProbeTimeoutMs ?? DEFAULT_LIVE_PROBE_TIMEOUT_MS;
  const execProbe = opts.execProbe ?? defaultExecProbe;
  const results = discoverHarnessesAndModels(profiles, opts);
  const probeResults = await Promise.all(
    profiles.map(async (profile): Promise<
      | { profileId: string; executablePath: string; models: DetectedModelInfo[] }
      | undefined
    > => {
      if (!probeLiveCli) return undefined;
      const spec = probeSpecFor(profile);
      if (!spec) return undefined;
      const result = results.find((entry) => entry.profileId === profile.profileId);
      if (!result?.available || !result.executablePath) return undefined;
      const output = await execProbe(result.executablePath, spec.args, {
        timeoutMs,
        env: probeEnv,
      });
      if (!output) return undefined;
      const models = spec.parse(output);
      if (models.length === 0) return undefined;
      return {
        profileId: profile.profileId,
        executablePath: result.executablePath,
        models,
      };
    }),
  );

  const cacheFilePath = opts.cacheFilePath;
  const existingCache =
    (cacheFilePath ? readProbeCache(cacheFilePath) : undefined) ?? {
      updatedAt: 0,
      probes: {},
    };
  const now = Date.now();
  const ttlMs = opts.probeCacheTtlMs ?? PROBE_CACHE_TTL_MS;
  let wroteProbe = false;

  for (const probe of probeResults) {
    if (!probe) continue;
    const result = results.find((entry) => entry.profileId === probe.profileId);
    if (!result) continue;
    const entry: ProbeCacheEntry = {
      at: now,
      executablePath: probe.executablePath,
      models: probe.models,
    };
    mergeLiveProbe(result, entry, ttlMs);
    existingCache.probes[probe.profileId] = entry;
    wroteProbe = true;
  }

  cache.set(discoveryCacheKey(homeDir, cacheFilePath, profiles), {
    at: Date.now(),
    result: results,
  });

  if (
    cacheFilePath &&
    (wroteProbe || Object.keys(existingCache.probes).length > 0) &&
    (opts.shouldPersistCache?.() ?? true)
  ) {
    try {
      existingCache.updatedAt = now;
      fs.mkdirSync(path.dirname(cacheFilePath), { recursive: true });
      fs.writeFileSync(
        cacheFilePath,
        `${JSON.stringify(existingCache, null, 2)}\n`,
        'utf8',
      );
    } catch {
      // Probe caching is a performance optimization; never fail discovery for it.
    }
  }

  return structuredClone(results);
}
