import {
  RuntimeProfileSchema,
  type RoleHarnessBinding,
  type RuntimeProfile,
} from '@multiops/contracts';
import { inferReasoningEffortDeclaration } from './utils.js';

const RAW_BUILTIN_PRESETS: readonly RuntimeProfile[] = [
  RuntimeProfileSchema.parse({
    profileId: 'claude-code',
    displayName: 'Claude Code CLI',
    protocolDriver: 'stream-json',
    executable: 'claude',
    fixedArgs: [
      '-p',
      '--verbose',
      '--output-format',
      'stream-json',
      '--input-format',
      'stream-json',
    ],
    blockedArgs: ['-p', '--print', '--output-format', '--input-format'],
    // Real NPU build/verify/profile tool calls routinely exceed Claude Code's default
    // 60s MCP tool timeout; keep it above the 15-minute toolchain budget.
    env: { MCP_TOOL_TIMEOUT: '1200000' },
    modelFlag: '--model',
    reasoningEffortFlag: '--effort',
    briefDelivery: {
      mode: 'inline-flag',
      flag: '--append-system-prompt',
      filename: 'CLAUDE.md',
      markerId: 'multiops-brief',
    },
    mcpInjection: {
      mode: 'cli-json-file',
      flag: '--mcp-config',
      strictFlag: '--strict-mcp-config',
    },
    permissionPolicy: {
      readOnlyFlags: ['--permission-mode', 'dontAsk'],
      workspaceWriteFlags: ['--permission-mode', 'bypassPermissions'],
      disallowedTools: ['AskUserQuestion', 'EnterPlanMode'],
      disallowedToolsFlag: '--disallowedTools',
      allowedToolsFlag: '--allowedTools',
    },
    resumeStrategy: {
      mode: 'cli-flag',
      flag: '--resume',
      resumeRejectedPatterns: [
        'No conversation found',
        'session.*not found',
        'resume.*failed',
        'requires a valid session ID',
        'is not a UUID',
      ],
    },
    dialectId: 'default',
  }),
  RuntimeProfileSchema.parse({
    profileId: 'codex',
    displayName: 'OpenAI Codex CLI',
    protocolDriver: 'app-server',
    executable: 'codex',
    fixedArgs: ['app-server', '--listen', 'stdio://'],
    blockedArgs: ['app-server', '--listen', '--model', '--sandbox'],
    reasoningEffortConfigKey: 'model_reasoning_effort',
    briefDelivery: {
      mode: 'workspace-file',
      filename: 'AGENTS.md',
      markerId: 'multiops-brief',
    },
    mcpInjection: {
      mode: 'home-config-toml',
      flag: '-c',
      homeEnvVar: 'CODEX_HOME',
    },
    resumeStrategy: {
      mode: 'thread-resume',
      flag: 'resume',
      resumeRejectedPatterns: ['thread.*not found', 'session.*not found'],
    },
    dialectId: 'default',
  }),
  RuntimeProfileSchema.parse({
    profileId: 'codex-exec',
    displayName: 'OpenAI Codex CLI (Exec JSONL)',
    protocolDriver: 'jsonl-cli',
    executable: 'codex',
    fixedArgs: [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--dangerously-bypass-approvals-and-sandbox',
    ],
    blockedArgs: ['exec', '--json'],
    modelFlag: '--model',
    reasoningEffortConfigKey: 'model_reasoning_effort',
    briefDelivery: {
      mode: 'workspace-file',
      filename: 'AGENTS.md',
      markerId: 'multiops-brief',
    },
    mcpInjection: {
      mode: 'home-config-toml',
      flag: '-c',
      homeEnvVar: 'CODEX_HOME',
    },
    resumeStrategy: {
      mode: 'none',
    },
    dialectId: 'default',
  }),
  RuntimeProfileSchema.parse({
    profileId: 'antigravity',
    displayName: 'Antigravity CLI (ACP)',
    protocolDriver: 'acp',
    executable: 'agy',
    fixedArgs: ['acp', '--dangerously-skip-permissions'],
    blockedArgs: ['acp'],
    briefDelivery: {
      mode: 'workspace-file',
      filename: 'AGENTS.md',
      markerId: 'multiops-brief',
    },
    mcpInjection: {
      mode: 'acp-session-servers',
    },
    resumeStrategy: {
      mode: 'acp-resume',
      flag: '--resume',
      resumeRejectedPatterns: ['session not found', 'Resource not found'],
    },
    dialectId: 'default',
  }),
  RuntimeProfileSchema.parse({
    profileId: 'qoder',
    displayName: 'Qoder CLI (ACP)',
    protocolDriver: 'acp',
    executable: 'qodercli',
    fixedArgs: ['--yolo', '--acp'],
    blockedArgs: ['--acp'],
    modelFlag: '--model',
    briefDelivery: {
      mode: 'prompt-prefix',
    },
    mcpInjection: {
      mode: 'acp-session-servers',
    },
    permissionPolicy: {
      acpReadOnlyModeId: 'plan',
      acpWriteModeId: 'code',
    },
    resumeStrategy: {
      mode: 'acp-resume',
      flag: '--resume',
      resumeRejectedPatterns: ['session not found', 'Resource not found'],
    },
    dialectId: 'qoder',
    protocolOptions: {
      modelAdvertisementGraceMs: 1500,
    },
  }),
  RuntimeProfileSchema.parse({
    profileId: 'qoder-cn',
    displayName: 'Qoder CN CLI (ACP)',
    protocolDriver: 'acp',
    executable: 'qoderclicn',
    fixedArgs: ['--yolo', '--acp'],
    blockedArgs: ['--acp'],
    modelFlag: '--model',
    briefDelivery: {
      mode: 'prompt-prefix',
    },
    mcpInjection: {
      mode: 'acp-session-servers',
    },
    permissionPolicy: {
      acpReadOnlyModeId: 'plan',
      acpWriteModeId: 'code',
    },
    resumeStrategy: {
      mode: 'acp-resume',
      flag: '--resume',
      resumeRejectedPatterns: ['session not found', 'Resource not found'],
    },
    dialectId: 'qoder',
    protocolOptions: {
      modelAdvertisementGraceMs: 1500,
    },
  }),
  RuntimeProfileSchema.parse({
    profileId: 'qoder-stream',
    displayName: 'Qoder CLI (Stream JSON)',
    protocolDriver: 'stream-json',
    executable: 'qodercli',
    fixedArgs: ['-p', '--output-format', 'stream-json'],
    blockedArgs: ['-p', '--output-format'],
    modelFlag: '--model',
    briefDelivery: {
      mode: 'prompt-prefix',
    },
    mcpInjection: {
      mode: 'cli-json-file',
      flag: '--mcp-config',
    },
    permissionPolicy: {
      readOnlyFlags: ['--permission-mode', 'plan'],
      workspaceWriteFlags: ['--yolo'],
    },
    resumeStrategy: {
      mode: 'cli-flag',
      flag: '--resume',
      resumeRejectedPatterns: ['session not found', 'Resource not found'],
    },
    dialectId: 'qoder',
  }),
  RuntimeProfileSchema.parse({
    profileId: 'workbuddy',
    displayName: 'WorkBuddy CLI (ACP)',
    protocolDriver: 'acp',
    executable: 'workbuddy',
    fixedArgs: ['--acp'],
    blockedArgs: ['--acp'],
    modelFlag: '--model',
    briefDelivery: {
      mode: 'workspace-file',
      filename: 'CODEBUDDY.local.md',
      markerId: 'multiops-brief',
    },
    mcpInjection: {
      mode: 'acp-session-servers',
    },
    permissionPolicy: {
      acpReadOnlyModeId: 'plan',
      acpWriteModeId: 'agent',
    },
    resumeStrategy: {
      mode: 'acp-load',
      flag: '--resume',
      resumeRejectedPatterns: ['session not found', 'Resource not found'],
    },
    dialectId: 'codebuddy',
  }),
  RuntimeProfileSchema.parse({
    profileId: 'codebuddy',
    displayName: 'CodeBuddy CLI (ACP)',
    protocolDriver: 'acp',
    executable: 'codebuddy',
    fixedArgs: ['--acp'],
    blockedArgs: ['--acp'],
    modelFlag: '--model',
    briefDelivery: {
      mode: 'workspace-file',
      filename: 'CODEBUDDY.local.md',
      markerId: 'multiops-brief',
    },
    mcpInjection: {
      mode: 'acp-session-servers',
    },
    permissionPolicy: {
      acpReadOnlyModeId: 'plan',
      acpWriteModeId: 'agent',
    },
    resumeStrategy: {
      mode: 'acp-load',
      flag: '--resume',
      resumeRejectedPatterns: ['session not found', 'Resource not found'],
    },
    dialectId: 'codebuddy',
  }),
  RuntimeProfileSchema.parse({
    profileId: 'codebuddy-stream',
    displayName: 'CodeBuddy CLI (Stream JSON)',
    protocolDriver: 'stream-json',
    executable: 'codebuddy',
    fixedArgs: ['-p', '--output-format', 'stream-json'],
    blockedArgs: ['-p', '--output-format'],
    modelFlag: '--model',
    briefDelivery: {
      mode: 'workspace-file',
      filename: 'CODEBUDDY.local.md',
      markerId: 'multiops-brief',
    },
    mcpInjection: {
      mode: 'cli-json-file',
      flag: '--mcp-config',
    },
    permissionPolicy: {
      readOnlyFlags: ['--permission-mode', 'plan'],
      workspaceWriteFlags: ['--dangerously-skip-permissions'],
    },
    resumeStrategy: {
      mode: 'cli-flag',
      flag: '--resume',
      resumeRejectedPatterns: ['session not found'],
    },
    dialectId: 'codebuddy',
  }),
  RuntimeProfileSchema.parse({
    profileId: 'opencode',
    displayName: 'OpenCode CLI (ACP)',
    protocolDriver: 'acp',
    executable: 'opencode',
    fixedArgs: ['acp'],
    blockedArgs: ['acp'],
    modelFlag: '--model',
    briefDelivery: {
      mode: 'workspace-file',
      filename: 'AGENTS.md',
      markerId: 'multiops-brief',
    },
    mcpInjection: {
      mode: 'acp-session-servers',
    },
    permissionPolicy: {
      acpReadOnlyModeId: 'plan',
      acpWriteModeId: 'build',
    },
    resumeStrategy: {
      mode: 'acp-load',
      flag: '--session',
      resumeRejectedPatterns: ['session not found', 'Resource not found'],
    },
    dialectId: 'default',
  }),
  RuntimeProfileSchema.parse({
    profileId: 'cursor',
    displayName: 'Cursor Agent CLI (ACP)',
    protocolDriver: 'acp',
    executable: 'cursor-agent',
    fixedArgs: ['acp'],
    blockedArgs: ['acp'],
    modelFlag: '--model',
    briefDelivery: {
      mode: 'workspace-file',
      filename: '.cursorrules',
      markerId: 'multiops-brief',
    },
    mcpInjection: {
      mode: 'acp-session-servers',
    },
    permissionPolicy: {
      acpReadOnlyModeId: 'ask',
      acpWriteModeId: 'agent',
    },
    resumeStrategy: {
      mode: 'acp-resume',
      flag: '--resume',
      resumeRejectedPatterns: ['session not found', 'Resource not found'],
    },
    dialectId: 'default',
  }),
  RuntimeProfileSchema.parse({
    profileId: 'qwen-code',
    displayName: 'Qwen Code CLI (ACP)',
    protocolDriver: 'acp',
    executable: 'qwen',
    fixedArgs: ['--acp'],
    blockedArgs: ['--acp'],
    modelFlag: '--model',
    briefDelivery: {
      mode: 'workspace-file',
      filename: 'QWEN.md',
      markerId: 'multiops-brief',
    },
    mcpInjection: {
      mode: 'acp-session-servers',
    },
    permissionPolicy: {
      acpReadOnlyModeId: 'plan',
      acpWriteModeId: 'yolo',
    },
    resumeStrategy: {
      mode: 'acp-load',
      flag: '--resume',
      resumeRejectedPatterns: ['session not found', 'Resource not found'],
    },
    dialectId: 'default',
  }),
  RuntimeProfileSchema.parse({
    profileId: 'kimi',
    displayName: 'Kimi CLI (ACP)',
    protocolDriver: 'acp',
    executable: 'kimi',
    fixedArgs: ['acp'],
    blockedArgs: ['acp'],
    modelFlag: '--model',
    briefDelivery: {
      mode: 'prompt-prefix',
    },
    mcpInjection: {
      mode: 'acp-session-servers',
    },
    permissionPolicy: {
      acpReadOnlyModeId: 'plan',
      acpWriteModeId: 'agent',
    },
    resumeStrategy: {
      mode: 'acp-load',
      flag: '--session',
      resumeRejectedPatterns: ['session not found', 'Resource not found'],
    },
    dialectId: 'default',
  }),
  RuntimeProfileSchema.parse({
    profileId: 'codearts',
    displayName: 'Huawei CodeArts CLI',
    protocolDriver: 'jsonl-cli',
    executable: 'codearts',
    fixedArgs: ['--output-format', 'jsonl'],
    blockedArgs: ['--output-format'],
    modelFlag: '--model',
    briefDelivery: {
      mode: 'temp-file-flag',
      flag: '--system-prompt-file',
    },
    mcpInjection: {
      mode: 'unsupported',
    },
    permissionPolicy: {
      readOnlyFlags: ['--read-only'],
      workspaceWriteFlags: ['--auto-approve'],
    },
    resumeStrategy: {
      mode: 'cli-flag',
      flag: '--resume',
      resumeRejectedPatterns: ['session not found'],
    },
    dialectId: 'default',
  }),
  RuntimeProfileSchema.parse({
    profileId: 'deveco',
    displayName: 'Huawei DevEco Agent CLI',
    protocolDriver: 'jsonl-cli',
    executable: 'deveco-agent',
    fixedArgs: ['--jsonl'],
    blockedArgs: ['--jsonl'],
    modelFlag: '--model',
    briefDelivery: {
      mode: 'temp-file-flag',
      flag: '--brief-file',
    },
    mcpInjection: {
      mode: 'unsupported',
    },
    permissionPolicy: {
      readOnlyFlags: ['--read-only'],
      workspaceWriteFlags: ['--write'],
    },
    resumeStrategy: {
      mode: 'none',
    },
    dialectId: 'default',
  }),
  RuntimeProfileSchema.parse({
    profileId: 'zcode',
    displayName: 'ZCode App-Server CLI',
    protocolDriver: 'app-server',
    executable: 'zcode',
    fixedArgs: ['app-server'],
    blockedArgs: ['app-server'],
    modelFlag: '--model',
    briefDelivery: {
      mode: 'prompt-prefix',
    },
    mcpInjection: {
      mode: 'unsupported',
    },
    permissionPolicy: {
      readOnlyFlags: ['--read-only'],
      workspaceWriteFlags: ['--write'],
    },
    resumeStrategy: {
      mode: 'thread-resume',
      flag: 'resume',
      resumeRejectedPatterns: ['thread.*not found', 'session.*not found'],
    },
    dialectId: 'zcode-unframed',
  }),
  RuntimeProfileSchema.parse({
    profileId: 'direct-llm-api',
    displayName: 'Direct OpenAI/Anthropic HTTP API',
    protocolDriver: 'direct-llm-api',
    fixedArgs: [],
    blockedArgs: [],
    briefDelivery: {
      mode: 'acp-meta',
    },
    mcpInjection: {
      mode: 'acp-session-servers',
    },
    resumeStrategy: {
      mode: 'none',
    },
    dialectId: 'default',
    protocolOptions: {
      apiFormat: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o',
    },
  }),
];

const NATIVE_SKILL_INSTALL_DIRS: Readonly<Record<string, string>> = {
  'claude-code': '.claude/skills',
  codex: '.agents/skills',
  'codex-exec': '.agents/skills',
  opencode: '.agents/skills',
  antigravity: '.agents/skills',
  'qwen-code': '.agents/skills',
  kimi: '.agents/skills',
  codebuddy: '.codebuddy/skills',
  'codebuddy-stream': '.codebuddy/skills',
};

for (const preset of RAW_BUILTIN_PRESETS) {
  const skillInstallDir = NATIVE_SKILL_INSTALL_DIRS[preset.profileId];
  if (skillInstallDir !== undefined) {
    preset.skillInstallDir = skillInstallDir;
  }
}

const BUILTIN_PRESET_MAP = new Map<string, RuntimeProfile>(
  RAW_BUILTIN_PRESETS.map((preset) => [preset.profileId, preset]),
);

function cloneProfile(profile: RuntimeProfile): RuntimeProfile {
  return structuredClone(profile);
}

export function getBuiltinPreset(id: string): RuntimeProfile | undefined {
  const found = BUILTIN_PRESET_MAP.get(id);
  return found ? cloneProfile(found) : undefined;
}

export function listBuiltinPresets(): readonly RuntimeProfile[] {
  return RAW_BUILTIN_PRESETS.map(cloneProfile);
}

/**
 * Determine whether a blocked flag takes a value argument based on how it appears in fixedArgs
 * or common key-value flag conventions.
 */
function detectFlagsTakingValue(
  blockedArgs: readonly string[],
  fixedArgs: readonly string[],
): Set<string> {
  const takesValue = new Set<string>();
  for (const blocked of blockedArgs) {
    const idx = fixedArgs.indexOf(blocked);
    if (idx >= 0) {
      const next = fixedArgs[idx + 1];
      if (next !== undefined && !next.startsWith('-')) {
        takesValue.add(blocked);
      }
    }
  }
  return takesValue;
}

/**
 * Strip any blocked CLI flags (and their paired value tokens if applicable) from user extraArgs.
 */
export function sanitizeExtraArgs(
  extraArgs: readonly string[],
  blockedArgs: readonly string[],
  fixedArgs: readonly string[] = [],
): string[] {
  if (extraArgs.length === 0 || blockedArgs.length === 0) {
    return [...extraArgs];
  }
  const blockedSet = new Set(blockedArgs);
  const valueFlags = detectFlagsTakingValue(blockedArgs, fixedArgs);
  const sanitized: string[] = [];

  for (let i = 0; i < extraArgs.length; i += 1) {
    const token = extraArgs[i]!;
    let isBlocked = blockedSet.has(token);
    let matchedBlockedFlag: string | undefined = isBlocked ? token : undefined;

    if (!isBlocked) {
      for (const blocked of blockedArgs) {
        if (token.startsWith(`${blocked}=`)) {
          isBlocked = true;
          matchedBlockedFlag = blocked;
          break;
        }
      }
    }

    if (isBlocked) {
      if (
        matchedBlockedFlag &&
        token === matchedBlockedFlag &&
        valueFlags.has(matchedBlockedFlag)
      ) {
        const next = extraArgs[i + 1];
        if (next !== undefined && !next.startsWith('-')) {
          i += 1;
        }
      }
      continue;
    }

    sanitized.push(token);
  }

  return sanitized;
}

/**
 * Remove an older reasoning-effort override from fixed/extra args so an explicit
 * per-task selection is not passed twice to the same CLI.
 */
function stripReasoningEffortArgs(
  args: readonly string[],
  flag: string | undefined,
  configKey: string | undefined,
): string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (flag) {
      if (arg === flag) {
        index += 1;
        continue;
      }
      if (arg.startsWith(`${flag}=`)) continue;
    }
    if (configKey) {
      if (
        (arg === '-c' || arg === '--config') &&
        (args[index + 1] ?? '').includes(`${configKey}=`)
      ) {
        index += 1;
        continue;
      }
      if (
        arg.startsWith(`${configKey}=`) ||
        arg.startsWith(`-c${configKey}=`) ||
        arg.startsWith(`--config=${configKey}=`)
      ) {
        continue;
      }
    }
    out.push(arg);
  }
  return out;
}

/**
 * Resolve a RoleHarnessBinding against built-in presets or custom RuntimeProfiles,
 * merging executableOverride, sanitized extraArgs, model, reasoning effort, and envOverrides.
 */
export function resolveRuntimeProfile(
  binding: RoleHarnessBinding,
  customProfiles?: Record<string, RuntimeProfile> | readonly RuntimeProfile[],
): RuntimeProfile {
  let base: RuntimeProfile | undefined;

  if (binding.customProfile) {
    base = RuntimeProfileSchema.parse(binding.customProfile);
  } else if (binding.presetId) {
    if (Array.isArray(customProfiles)) {
      const found = customProfiles.find((p) => p.profileId === binding.presetId);
      if (found) {
        base = RuntimeProfileSchema.parse(found);
      }
    } else if (customProfiles && binding.presetId in customProfiles) {
      base = RuntimeProfileSchema.parse(
        (customProfiles as Record<string, RuntimeProfile>)[binding.presetId],
      );
    }
    if (!base) {
      base = getBuiltinPreset(binding.presetId);
    }
  }

  if (!base) {
    throw new Error(
      `Cannot resolve RuntimeProfile for role "${binding.role}" (instanceId="${binding.instanceId}", presetId="${binding.presetId ?? ''}")`,
    );
  }

  const sanitizedExtraArgs = binding.extraArgs
    ? sanitizeExtraArgs(binding.extraArgs, base.blockedArgs, base.fixedArgs)
    : [];

  const baseReasoningEffort =
    typeof base.protocolOptions?.reasoningEffort === 'string'
      ? base.protocolOptions.reasoningEffort.trim()
      : undefined;
  const effectiveReasoningEffort =
    binding.reasoningEffort?.trim() || baseReasoningEffort;
  const inferredEffort = inferReasoningEffortDeclaration(base);
  const effortFlag = base.reasoningEffortFlag ?? inferredEffort.flag;
  const effortConfigKey =
    base.reasoningEffortConfigKey ?? inferredEffort.configKey;
  const fixedArgs = effectiveReasoningEffort
    ? stripReasoningEffortArgs(base.fixedArgs, effortFlag, effortConfigKey)
    : [...base.fixedArgs];
  const extraArgs = effectiveReasoningEffort
    ? stripReasoningEffortArgs(sanitizedExtraArgs, effortFlag, effortConfigKey)
    : sanitizedExtraArgs;

  const mergedProtocolOptionsValue = {
    ...(base.protocolOptions ?? {}),
    ...(binding.model !== undefined ? { model: binding.model } : {}),
    ...(binding.reasoningEffort !== undefined
      ? { reasoningEffort: binding.reasoningEffort }
      : {}),
  };
  const mergedProtocolOptions =
    Object.keys(mergedProtocolOptionsValue).length > 0
      ? mergedProtocolOptionsValue
      : undefined;

  const mergedEnv =
    base.env || binding.envOverrides
      ? { ...(base.env ?? {}), ...(binding.envOverrides ?? {}) }
      : undefined;

  return RuntimeProfileSchema.parse({
    ...base,
    protocolDriver: binding.protocolDriver ?? base.protocolDriver,
    executable: binding.executableOverride ?? base.executable,
    ...(effortFlag && !base.reasoningEffortFlag
      ? { reasoningEffortFlag: effortFlag }
      : {}),
    ...(effortConfigKey && !base.reasoningEffortConfigKey
      ? { reasoningEffortConfigKey: effortConfigKey }
      : {}),
    fixedArgs: [...fixedArgs, ...extraArgs],
    env: mergedEnv,
    protocolOptions: mergedProtocolOptions,
  });
}
