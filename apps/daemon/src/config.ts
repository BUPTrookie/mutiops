import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_A5_SOC_VERSION,
  DEFAULT_ASCEND_910B_BPEAK_BYTES_PER_SEC,
  DEFAULT_ASCEND_910B_PPEAK_OPS_PER_SEC,
  MockAscendToolchainRunner,
  RealCANNToolchainRunner,
  resolveSshCannDefaultPeaks,
  SshRemoteCannToolchainRunner,
  type AscendToolchainPort,
} from '@multiops/ascend-toolchain';
import {
  BudgetLimitSchema,
  EnvironmentFingerprintSchema,
  RoleHarnessBindingSchema,
  RuntimeProfileSchema,
  type BudgetLimit,
  type EnvironmentFingerprint,
  type RoleHarnessBinding,
  type RuntimeProfile,
} from '@multiops/contracts';
import { writeJsonAtomic } from '@multiops/workspace-manager';
import { z } from 'zod';

export const CONFIG_FILENAME = 'config.json';

export const ToolchainModeSchema = z.enum(['mock', 'real-cann', 'ssh-cann']);
export type ToolchainMode = z.infer<typeof ToolchainModeSchema>;

export const CannOptionsSchema = z.object({
  cannHome: z.string().min(1).optional(),
  socVersion: z.string().min(1).optional(),
  msOpGenBin: z.string().min(1).optional(),
  cmakeBin: z.string().min(1).optional(),
  bishengBin: z.string().min(1).optional(),
  ccacheBin: z.string().min(1).optional(),
  msSanitizerBin: z.string().min(1).optional(),
  msprofBin: z.string().min(1).optional(),
  pythonBin: z.string().min(1).optional(),
  ccacheDir: z.string().min(1).optional(),
  defaultPPeakOpsPerSec: z.number().positive().optional(),
  defaultBPeakBytesPerSec: z.number().positive().optional(),
  workerIsolationCommand: z.array(z.string().min(1)).optional(),
  legacyAbiV1: z.boolean().optional(),
});

export type CannOptions = z.infer<typeof CannOptionsSchema>;

export const LanguageRuntimeConfigSchema = z.object({
  envScript: z.string().min(1).optional(),
  pythonBin: z.string().min(1).optional(),
  env: z.record(z.string()).optional(),
  extraPythonPath: z.array(z.string().min(1)).optional(),
  workerIsolationCommand: z.array(z.string().min(1)).optional(),
});

export type LanguageRuntimeConfig = z.infer<typeof LanguageRuntimeConfigSchema>;

export const SshCannOptionsSchema = z.object({
  sshTarget: z.string().min(1),
  remoteWorkRoot: z.string().min(1).optional(),
  cannEnvScript: z.string().min(1).optional(),
  pythonBin: z.string().min(1).optional(),
  npuArch: z.string().min(1).optional(),
  socVersion: z.string().min(1).optional(),
  /** Remote CANN version label recorded in the environment fingerprint (default: 9.3.0). */
  cannVersion: z.string().min(1).optional(),
  defaultDeviceId: z.string().min(1).optional(),
  defaultPPeakOpsPerSec: z.number().positive().optional(),
  defaultBPeakBytesPerSec: z.number().positive().optional(),
  sshBin: z.string().min(1).optional(),
  tarBin: z.string().min(1).optional(),
  sshOptions: z.array(z.string()).optional(),
  workerIsolationCommand: z.array(z.string().min(1)).optional(),
  legacyAbiV1: z.boolean().optional(),
  /** Per-runtime overrides keyed by `runtimeProfileId` (or kernel language id). */
  languageRuntimes: z.record(LanguageRuntimeConfigSchema).optional(),
});

export type SshCannOptions = z.infer<typeof SshCannOptionsSchema>;

export function resolveDefaultHomeDir(): string {
  const envHome = process.env.MULTIOPS_HOME?.trim();
  if (envHome) {
    return expandHomePath(envHome);
  }
  return path.join(os.homedir(), '.multiops');
}

export function expandHomePath(inputPath: string): string {
  if (inputPath === '~') {
    return os.homedir();
  }
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return path.resolve(inputPath);
}

export const DEFAULT_ROLE_BINDINGS: readonly RoleHarnessBinding[] = [
  {
    role: 'coordinator',
    instanceId: 'coordinator-main',
    presetId: 'claude-code',
    protocolDriver: 'stream-json',
  },
  {
    role: 'stage1_design',
    instanceId: 'claude-stage1',
    presetId: 'claude-code',
    protocolDriver: 'stream-json',
  },
  {
    role: 'stage2_leader',
    instanceId: 'leader-direct-api',
    presetId: 'direct-llm-api',
    protocolDriver: 'direct-llm-api',
  },
  {
    role: 'stage2_subagent',
    instanceId: 'qoder-subagent',
    presetId: 'qoder',
    protocolDriver: 'acp',
  },
  {
    role: 'stage3_verify',
    instanceId: 'workbuddy-verifier',
    presetId: 'workbuddy',
    protocolDriver: 'acp',
  },
];

export const DEFAULT_BUDGET_LIMIT: BudgetLimit = {
  maxEvals: 24,
  maxWallClockMs: 300_000,
  maxBranchesK: 4,
};

export const DaemonConfigSchema = z.object({
  homeDir: z.string().min(1).default(() => resolveDefaultHomeDir()),
  /**
   * OS user home used for CLI config/cache discovery. Defaults to os.homedir();
   * overridable so isolation tests can separate the MultiOps workspace from user configs.
   */
  userHomeDir: z.string().min(1).optional(),
  host: z.string().min(1).default('127.0.0.1'),
  port: z.number().int().min(0).max(65535).default(4210),
  toolchainMode: ToolchainModeSchema.default('mock'),
  cannOptions: CannOptionsSchema.optional(),
  sshCannOptions: SshCannOptionsSchema.optional(),
  npuDeviceIds: z.array(z.number().int().nonnegative()).min(1).default([0]),
  customProfiles: z.array(RuntimeProfileSchema).default([]),
  defaultRoleBindings: z
    .array(RoleHarnessBindingSchema)
    .min(1)
    .default(() => structuredClone(DEFAULT_ROLE_BINDINGS) as RoleHarnessBinding[]),
  defaultBudgetLimit: BudgetLimitSchema.default(() => ({ ...DEFAULT_BUDGET_LIMIT })),
  /** Optional shared skill library; relative paths resolve against `homeDir`. */
  skillLibraryDir: z.string().min(1).optional(),
});

export type DaemonConfig = z.infer<typeof DaemonConfigSchema>;
export type DaemonConfigInput = z.input<typeof DaemonConfigSchema>;

export function getDefaultDaemonConfig(overrides: Partial<DaemonConfigInput> = {}): DaemonConfig {
  const parsed = DaemonConfigSchema.parse(overrides);
  return {
    ...parsed,
    homeDir: expandHomePath(parsed.homeDir),
    ...(parsed.userHomeDir
      ? { userHomeDir: expandHomePath(parsed.userHomeDir) }
      : {}),
  };
}

export function getConfigFilePath(homeDir = resolveDefaultHomeDir()): string {
  return path.join(expandHomePath(homeDir), CONFIG_FILENAME);
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === 'object' && err !== null && 'code' in err;
}

/**
 * Load `~/.multiops/config.json` (or explicit config file/home dir) and merge with schema defaults.
 * If the config file does not exist yet, returns validated defaults without failing.
 */
export async function loadDaemonConfig(
  homeDirOrConfigPath?: string,
  overrides: Partial<DaemonConfigInput> = {},
): Promise<DaemonConfig> {
  let configPath: string;
  let inferredHomeDir: string | undefined;

  if (homeDirOrConfigPath) {
    const resolved = expandHomePath(homeDirOrConfigPath);
    if (resolved.endsWith('.json')) {
      configPath = resolved;
      inferredHomeDir = path.dirname(resolved);
    } else {
      inferredHomeDir = resolved;
      configPath = path.join(resolved, CONFIG_FILENAME);
    }
  } else {
    inferredHomeDir = resolveDefaultHomeDir();
    configPath = path.join(inferredHomeDir, CONFIG_FILENAME);
  }

  let diskRaw: Record<string, unknown> = {};
  try {
    const rawText = await fs.readFile(configPath, 'utf8');
    const parsedJson = JSON.parse(rawText) as unknown;
    if (typeof parsedJson === 'object' && parsedJson !== null && !Array.isArray(parsedJson)) {
      diskRaw = parsedJson as Record<string, unknown>;
    }
  } catch (err) {
    if (!isErrnoException(err) || err.code !== 'ENOENT') {
      throw err;
    }
  }

  const merged: DaemonConfigInput = {
    ...(inferredHomeDir ? { homeDir: inferredHomeDir } : {}),
    ...diskRaw,
    ...overrides,
  };

  const validated = DaemonConfigSchema.parse(merged);
  return {
    ...validated,
    homeDir: expandHomePath(validated.homeDir),
  };
}

/**
 * Persist validated `DaemonConfig` atomically to `<homeDir>/config.json` (or explicit path).
 */
export async function saveDaemonConfig(
  config: DaemonConfig | DaemonConfigInput,
  explicitPath?: string,
): Promise<string> {
  const validated = DaemonConfigSchema.parse(config);
  const normalized: DaemonConfig = {
    ...validated,
    homeDir: expandHomePath(validated.homeDir),
  };

  const targetPath = explicitPath
    ? expandHomePath(explicitPath)
    : path.join(normalized.homeDir, CONFIG_FILENAME);

  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await writeJsonAtomic(targetPath, normalized);
  return targetPath;
}

/**
 * Instantiate an `AscendToolchainPort` matching the daemon's configured `toolchainMode`.
 */
export function createToolchainPortFromConfig(
  config: Pick<DaemonConfig, 'toolchainMode' | 'cannOptions' | 'sshCannOptions' | 'npuDeviceIds'>,
): AscendToolchainPort {
  if (config.toolchainMode === 'real-cann') {
    const cannOptions = config.cannOptions ?? {};
    return new RealCANNToolchainRunner({
      ...cannOptions,
      workerIsolationCommand: cannOptions.workerIsolationCommand,
      legacyAbiV1: cannOptions.legacyAbiV1,
    });
  }
  if (config.toolchainMode === 'ssh-cann') {
    const sshTarget = config.sshCannOptions?.sshTarget ?? process.env.MULTIOPS_SSH_TARGET;
    if (!sshTarget) {
      throw new Error(
        'toolchainMode "ssh-cann" requires sshCannOptions.sshTarget (or --ssh-target / MULTIOPS_SSH_TARGET)',
      );
    }
    return new SshRemoteCannToolchainRunner({
      ...config.sshCannOptions,
      sshTarget,
      workerIsolationCommand: config.sshCannOptions?.workerIsolationCommand,
      legacyAbiV1: config.sshCannOptions?.legacyAbiV1,
      defaultDeviceId:
        config.sshCannOptions?.defaultDeviceId ?? String(config.npuDeviceIds[0] ?? 0),
    });
  }
  return new MockAscendToolchainRunner();
}

/**
 * Build a reproducible `EnvironmentFingerprint` reflecting the active daemon configuration.
 */
export function buildEnvironmentFingerprint(config: DaemonConfig): EnvironmentFingerprint {
  const isMock = config.toolchainMode === 'mock';
  const isSsh = config.toolchainMode === 'ssh-cann';
  const sshPeaks = isSsh
    ? resolveSshCannDefaultPeaks({
        npuArch: config.sshCannOptions?.npuArch,
        socVersion: config.sshCannOptions?.socVersion,
      })
    : undefined;
  const pPeak = isSsh
    ? (config.sshCannOptions?.defaultPPeakOpsPerSec ?? sshPeaks!.pPeakOpsPerSec)
    : (config.cannOptions?.defaultPPeakOpsPerSec ?? DEFAULT_ASCEND_910B_PPEAK_OPS_PER_SEC);
  const bPeak = isSsh
    ? (config.sshCannOptions?.defaultBPeakBytesPerSec ?? sshPeaks!.bPeakBytesPerSec)
    : (config.cannOptions?.defaultBPeakBytesPerSec ?? DEFAULT_ASCEND_910B_BPEAK_BYTES_PER_SEC);

  return EnvironmentFingerprintSchema.parse({
    osPlatform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    cannVersion: isMock
      ? '8.5.0-mock'
      : isSsh
        ? (config.sshCannOptions?.cannVersion ?? '9.3.0')
        : '8.5.0',
    npuDeviceName: isMock
      ? 'Mock-Ascend-910B'
      : isSsh
        ? (config.sshCannOptions?.socVersion ?? DEFAULT_A5_SOC_VERSION)
        : `Ascend-${config.cannOptions?.socVersion ?? '910B1'}`,
    pPeakOpsPerSec: pPeak,
    bPeakBytesPerSec: bPeak,
    isMockToolchain: isMock,
  });
}

export type { RuntimeProfile, RoleHarnessBinding, BudgetLimit, EnvironmentFingerprint };
