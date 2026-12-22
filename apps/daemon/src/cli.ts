#!/usr/bin/env node
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { formatBenchmarkMarkdownReport, runBenchmarkSuite } from './benchmark-runner.js';
import {
  DEFAULT_BUDGET_LIMIT,
  expandHomePath,
  loadDaemonConfig,
  type DaemonConfigInput,
  type LanguageRuntimeConfig,
  type SshCannOptions,
  type ToolchainMode,
} from './config.js';
import { startDaemonServer } from './server.js';

function printUsage(): void {
  const usage = `multiopsd - MultiOps Headless Daemon & Batch Experiment Runner

Usage:
  multiopsd serve [options]
  multiopsd benchmark --suite <file.json> --out <report.json> [options]
  multiopsd team <roster|post|send|read|status|ask-human|spawn|stop> [options]

Team Options (Agent Mesh CLI fallback; reads MULTIOPS_DAEMON_URL / MULTIOPS_PROJECT_ID /
MULTIOPS_AGENT_ID / MULTIOPS_AGENT_TOKEN from the environment):
  roster                                  List project members with state, branch and unread count
  post [--subject <s>] <body>             Post to the shared board (@mentions wake members)
  send --to <agent[,agent]> <body>        Send a direct message (repeatable --to)
  read [--scope board|inbox|all] [--after-seq <n>] [--limit <n>]
  status <statusLine>                     Update your one-line status
  ask-human [--option <text>] <question>  Ask @user for a decision and wait
  spawn --agent-id <id> --role-summary <s> --brief <s> [--display-name <s>]
        [--harness-preset <id>] [--model <m>] [--branch-id <b>]
  stop --agent-id <id> [--reason <s>]     Stop a member and abort its active turn
  Global: --json (raw JSON output), --daemon-url <url> (override MULTIOPS_DAEMON_URL)

Serve Options:
  --host <addr>                           Bind host (default: 127.0.0.1)
  --port <port>                           Bind port (default: 4210)
  --home <dir>                            Workspace home directory (default: ~/.multiops)
  --toolchain <mock|real-cann|ssh-cann>   Toolchain backend (default: mock)
  --ssh-target <user@host>                SSH target for ssh-cann (e.g. user@ascend-host)
  --ssh-remote-root <dir>                 Remote work root for ssh-cann
  --cann-env <path>                       Remote CANN set_env.sh path for ssh-cann
  --npu-arch <arch>                       Remote NPU architecture (default: dav-3510)
  --soc-version <soc>                     Target SoC version (default: Ascend950DT_9582)
  --python-bin <path>                     Remote Python binary for ssh-cann
  --language-runtime <id>=<pythonBin>     Per-kernel-language python runtime (repeatable)
  --language-runtime-env <id>=<script>    Source-this script before that runtime's workers
  --language-runtime-path <id>=<dir>      Append to sys.path for that runtime (repeatable)
  --npu-devices <ids>                     Comma-separated NPU device IDs (default: 0)
  --demo                                  Enable scripted demo harnesses
  --demo-delay <ms>                       Per-step delay in demo mode (default: 0)

Benchmark Options:
  --suite <file.json>                     Path to benchmark suite JSON file
  --out <report.json>                     Output JSON report path (also writes .md sibling)
  --md-out <report.md>                    Explicit Markdown report path
  --home <dir>                            Workspace home directory for benchmark artifacts
  --strategy <id>                         Stage 2 strategy (leader-subagent-dual-loop | forge-ascend-loop)
  --no-outer-loop                         Disable Stage 2 outer-loop refactoring
  --no-rag                                Disable local hybrid RAG retrieval
  --demo                                  Use scripted demo harnesses
  --toolchain <mock|real-cann|ssh-cann>   Toolchain backend (default: mock)
  --ssh-target <user@host>                SSH target for ssh-cann
  --ssh-remote-root <dir>                 Remote work root for ssh-cann
  --cann-env <path>                       Remote CANN set_env.sh path for ssh-cann
  --npu-arch <arch>                       Remote NPU architecture (default: dav-3510)
  --soc-version <soc>                     Target SoC version (default: Ascend950DT_9582)
  --python-bin <path>                     Remote Python binary for ssh-cann
  --language-runtime <id>=<pythonBin>     Per-kernel-language python runtime (repeatable)
  --language-runtime-env <id>=<script>    Source-this script before that runtime's workers
  --language-runtime-path <id>=<dir>      Append to sys.path for that runtime (repeatable)
  --npu-devices <ids>                     Comma-separated NPU device IDs (default: 0)
  --concurrency <n>                       Max concurrent benchmark tasks (default: 1)
  --max-evals <n>                         Override budget maxEvals
  --max-branches <k>                      Override budget maxBranchesK
  -h, --help                              Show this help message
`;
  process.stdout.write(usage);
}

function parseNpuDevices(raw: string | undefined): number[] | undefined {
  if (!raw) {
    return undefined;
  }
  const ids = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => {
      const n = Number(s);
      if (!Number.isInteger(n) || n < 0) {
        throw new Error(`Invalid NPU device ID "${s}"`);
      }
      return n;
    });
  if (ids.length === 0) {
    throw new Error('At least one NPU device ID must be specified');
  }
  return ids;
}

function parseToolchainMode(raw: string | undefined): ToolchainMode | undefined {
  if (!raw) {
    return undefined;
  }
  if (raw !== 'mock' && raw !== 'real-cann' && raw !== 'ssh-cann') {
    throw new Error(`Invalid --toolchain value "${raw}" (expected mock, real-cann, or ssh-cann)`);
  }
  return raw;
}

function parseRuntimeFlagEntries(entries: readonly string[]): Array<[string, string]> {
  return entries.map((entry) => {
    const sep = entry.indexOf('=');
    const runtimeId = entry.slice(0, sep).trim();
    const value = entry.slice(sep + 1).trim();
    if (sep <= 0 || runtimeId.length === 0 || value.length === 0) {
      throw new Error(`Invalid "${entry}" (expected <runtimeId>=<value>, e.g. tilelang=/usr/bin/python3)`);
    }
    return [runtimeId, value] as [string, string];
  });
}

/**
 * Repeatable runtime flags keyed by kernel-language runtime profile id:
 *   --language-runtime tilelang=/home/u/tilelang-venv/bin/python
 *   --language-runtime-env tilelang=/home/u/tilelang-venv/env.sh
 *   --language-runtime-path tilelang=/home/u/tilelang-kernels
 */
export function collectLanguageRuntimes(values: {
  'language-runtime'?: readonly string[];
  'language-runtime-env'?: readonly string[];
  'language-runtime-path'?: readonly string[];
}): Record<string, LanguageRuntimeConfig> | undefined {
  const runtimes: Record<string, LanguageRuntimeConfig> = {};
  const bucket = (id: string): LanguageRuntimeConfig => (runtimes[id] ??= {});
  for (const [id, pythonBin] of parseRuntimeFlagEntries(values['language-runtime'] ?? [])) {
    bucket(id).pythonBin = pythonBin;
  }
  for (const [id, envScript] of parseRuntimeFlagEntries(values['language-runtime-env'] ?? [])) {
    bucket(id).envScript = envScript;
  }
  for (const [id, extraPath] of parseRuntimeFlagEntries(values['language-runtime-path'] ?? [])) {
    const current = bucket(id).extraPythonPath ?? [];
    bucket(id).extraPythonPath = [...current, extraPath];
  }
  return Object.keys(runtimes).length > 0 ? runtimes : undefined;
}

function buildSshCannOptionsFromFlags(values: {
  'ssh-target'?: string;
  'ssh-remote-root'?: string;
  'cann-env'?: string;
  'npu-arch'?: string;
  'soc-version'?: string;
  'python-bin'?: string;
  'language-runtime'?: readonly string[];
  'language-runtime-env'?: readonly string[];
  'language-runtime-path'?: readonly string[];
}): SshCannOptions | undefined {
  const sshTarget = values['ssh-target'] ?? process.env.MULTIOPS_SSH_TARGET;
  if (!sshTarget) {
    return undefined;
  }
  const languageRuntimes = collectLanguageRuntimes(values);
  return {
    sshTarget,
    ...(values['ssh-remote-root'] ? { remoteWorkRoot: values['ssh-remote-root'] } : {}),
    ...(values['cann-env'] ? { cannEnvScript: values['cann-env'] } : {}),
    ...(values['npu-arch'] ? { npuArch: values['npu-arch'] } : {}),
    ...(values['soc-version'] ? { socVersion: values['soc-version'] } : {}),
    ...(values['python-bin'] ? { pythonBin: values['python-bin'] } : {}),
    ...(languageRuntimes ? { languageRuntimes } : {}),
  };
}

async function runServeCommand(args: string[]): Promise<void> {
  const parsed = parseArgs({
    args,
    options: {
      host: { type: 'string' },
      port: { type: 'string' },
      home: { type: 'string' },
      toolchain: { type: 'string' },
      'ssh-target': { type: 'string' },
      'ssh-remote-root': { type: 'string' },
      'cann-env': { type: 'string' },
      'npu-arch': { type: 'string' },
      'soc-version': { type: 'string' },
      'python-bin': { type: 'string' },
      'language-runtime': { type: 'string', multiple: true },
      'language-runtime-env': { type: 'string', multiple: true },
      'language-runtime-path': { type: 'string', multiple: true },
      'npu-devices': { type: 'string' },
      demo: { type: 'boolean', default: false },
      'demo-delay': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: false,
  });

  if (parsed.values.help) {
    printUsage();
    return;
  }

  const overrides: Partial<DaemonConfigInput> = {};
  if (parsed.values.host !== undefined) {
    overrides.host = parsed.values.host;
  }
  if (parsed.values.port !== undefined) {
    const port = Number(parsed.values.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`Invalid --port value "${parsed.values.port}"`);
    }
    overrides.port = port;
  }
  const toolchainMode = parseToolchainMode(parsed.values.toolchain);
  if (toolchainMode !== undefined) {
    overrides.toolchainMode = toolchainMode;
  }
  const sshCannOptions = buildSshCannOptionsFromFlags(parsed.values);
  if (sshCannOptions !== undefined) {
    overrides.sshCannOptions = sshCannOptions;
  }
  if (toolchainMode === 'real-cann') {
    const cannOverrides: NonNullable<DaemonConfigInput['cannOptions']> = {};
    if (parsed.values['soc-version']) {
      cannOverrides.socVersion = parsed.values['soc-version'];
    }
    if (parsed.values['python-bin']) {
      cannOverrides.pythonBin = parsed.values['python-bin'];
    }
    if (Object.keys(cannOverrides).length > 0) {
      overrides.cannOptions = cannOverrides;
    }
  }
  const npuDeviceIds = parseNpuDevices(parsed.values['npu-devices']);
  if (npuDeviceIds !== undefined) {
    overrides.npuDeviceIds = npuDeviceIds;
  }
  if (parsed.values.demo) {
    overrides.demoMode = true;
    // Demo mode must never inherit an SSH/real toolchain from config.json unless the
    // operator explicitly supplied --toolchain.
    if (parsed.values.toolchain === undefined) {
      overrides.toolchainMode = 'mock';
    }
  }
  if (parsed.values['demo-delay'] !== undefined) {
    const delay = Number(parsed.values['demo-delay']);
    if (!Number.isInteger(delay) || delay < 0) {
      throw new Error(`Invalid --demo-delay value "${parsed.values['demo-delay']}"`);
    }
    overrides.demoStepDelayMs = delay;
  }

  const config = await loadDaemonConfig(parsed.values.home, overrides);
  const { server, address } = await startDaemonServer({ config });

  process.stdout.write(
    `${JSON.stringify(
      {
        event: 'daemon.started',
        httpUrl: address.httpUrl,
        wsUrl: address.wsUrl,
        mcpRelayUrl: address.mcpRelayUrl,
        homeDir: server.config.homeDir,
        toolchainMode: server.config.toolchainMode,
        demoMode: server.config.demoMode,
        npuDeviceIds: server.config.npuDeviceIds,
      },
      null,
      2,
    )}\n`,
  );

  let shuttingDown = false;
  const shutdown = async (signalName: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    process.stderr.write(`Received ${signalName}, shutting down multiopsd...\n`);
    await server.close();
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

async function runBenchmarkCommand(args: string[]): Promise<void> {
  const parsed = parseArgs({
    args,
    options: {
      suite: { type: 'string' },
      out: { type: 'string' },
      'md-out': { type: 'string' },
      home: { type: 'string' },
      strategy: { type: 'string' },
      'no-outer-loop': { type: 'boolean', default: false },
      'no-rag': { type: 'boolean', default: false },
      demo: { type: 'boolean', default: false },
      toolchain: { type: 'string' },
      'ssh-target': { type: 'string' },
      'ssh-remote-root': { type: 'string' },
      'cann-env': { type: 'string' },
      'npu-arch': { type: 'string' },
      'soc-version': { type: 'string' },
      'python-bin': { type: 'string' },
      'language-runtime': { type: 'string', multiple: true },
      'language-runtime-env': { type: 'string', multiple: true },
      'language-runtime-path': { type: 'string', multiple: true },
      'npu-devices': { type: 'string' },
      concurrency: { type: 'string' },
      'max-evals': { type: 'string' },
      'max-branches': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: false,
  });

  if (parsed.values.help) {
    printUsage();
    return;
  }

  if (!parsed.values.suite) {
    throw new Error('benchmark subcommand requires --suite <file.json>');
  }

  const toolchainMode = parseToolchainMode(parsed.values.toolchain) ?? 'mock';
  const sshCannOptions = buildSshCannOptionsFromFlags(parsed.values);
  const npuDeviceIds = parseNpuDevices(parsed.values['npu-devices']) ?? [0];
  const concurrency = parsed.values.concurrency ? Number(parsed.values.concurrency) : 1;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error(`Invalid --concurrency value "${parsed.values.concurrency}"`);
  }

  const maxEvals = parsed.values['max-evals']
    ? Number(parsed.values['max-evals'])
    : DEFAULT_BUDGET_LIMIT.maxEvals;
  const maxBranchesK = parsed.values['max-branches']
    ? Number(parsed.values['max-branches'])
    : DEFAULT_BUDGET_LIMIT.maxBranchesK;

  const report = await runBenchmarkSuite({
    suitePath: parsed.values.suite,
    outPath: parsed.values.out,
    markdownOutPath: parsed.values['md-out'],
    homeDir: parsed.values.home ? expandHomePath(parsed.values.home) : undefined,
    strategyId: parsed.values.strategy ?? 'leader-subagent-dual-loop',
    // Only explicit CLI switches become global overrides; omitted flags stay undefined
    // so each suite task's strategyOptions can supply the value.
    ...(parsed.values['no-outer-loop'] ? { enableOuterLoop: false } : {}),
    ...(parsed.values['no-rag'] ? { enableRag: false } : {}),
    demoMode: Boolean(parsed.values.demo),
    toolchainMode,
    ...(sshCannOptions ? { sshCannOptions } : {}),
    npuDeviceIds,
    concurrency,
    budgetLimit: {
      ...DEFAULT_BUDGET_LIMIT,
      maxEvals,
      maxBranchesK,
    },
  });

  process.stdout.write(`${formatBenchmarkMarkdownReport(report)}\n`);
  if (report.jsonReportPath) {
    process.stdout.write(`JSON report written to: ${report.jsonReportPath}\n`);
  }
  if (report.markdownReportPath) {
    process.stdout.write(`Markdown report written to: ${report.markdownReportPath}\n`);
  }
}

export interface TeamCliContext {
  env?: Record<string, string | undefined>;
  stdout?: { write(chunk: string): unknown };
  fetchImpl?: typeof fetch;
}

export interface TeamCliResult {
  action: string;
  status: number;
  ok: boolean;
  result?: unknown;
}

const OPERATOR_TOOL_ACTIONS = new Set([
  'op_spec_get',
  'op_spec_freeze',
  'op_init_workspace',
  'ascend_build',
  'ascend_verify',
  'ascend_profile',
  'op_seal_baseline',
  'op_rag_query',
  'op_rag_record',
  'op_hw_kb_submit',
  'op_leaderboard',
  'op_experiment_annotate',
  'op_candidate_diff',
  'op_deliver',
  'op_branch_promote',
]);

function toCamelCaseOptionKey(key: string): string {
  return key.replace(/-([a-zA-Z0-9])/g, (_match, ch: string) => ch.toUpperCase());
}

function parseOperatorOptionValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      return raw;
    }
  }
  return raw;
}

function buildOperatorToolRequest(
  action: string,
  parsed: ParsedTeamArgs,
): { action: string; payload: Record<string, unknown> } {
  const payload: Record<string, unknown> = {};
  for (const positional of parsed.positionals) {
    const trimmed = positional.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const obj = JSON.parse(trimmed) as unknown;
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          Object.assign(payload, obj as Record<string, unknown>);
          continue;
        }
      } catch {
        // Leave non-JSON positionals to the action-specific handling below.
      }
    }
    if (action === 'op_rag_query') {
      payload.query = payload.query
        ? `${String(payload.query)} ${positional}`
        : positional;
    } else if (payload.input === undefined) {
      payload.input = positional;
    }
  }
  for (const [rawKey, rawValues] of parsed.options.entries()) {
    if (rawKey === 'daemon-url' || rawKey === 'daemonUrl') continue;
    const key = toCamelCaseOptionKey(rawKey);
    const values = rawValues.map(parseOperatorOptionValue);
    payload[key] = values.length > 1 ? values : values[0];
  }
  return { action, payload };
}

const TEAM_USAGE = `Usage: multiops team <roster|post|send|read|status|ask-human|spawn|stop|switch-model|op_*> [options]

Environment:
  MULTIOPS_DAEMON_URL     Daemon base URL (default: http://127.0.0.1:4210)
  MULTIOPS_PROJECT_ID     Project (task) id
  MULTIOPS_AGENT_ID       Member agent id (optional sanity check)
  MULTIOPS_AGENT_TOKEN    Per-member bearer token injected into the wakeup environment

Options:
  --json                  Print the raw JSON result
  --daemon-url <url>      Override MULTIOPS_DAEMON_URL

Actions:
  roster
  post [--subject <s>] [--ref <kind:id>] [--reply-to <messageId>] <body>
  send --to <agent[,agent]> [--subject <s>] [--ref <kind:id>] <body>
  read [--scope board|inbox|all] [--after-seq <n>] [--limit <n>]
  status <statusLine>
  ask-human [--option <text>]... [--options <a|b|c>] <question>
  spawn --agent-id <id> --role-summary <s> [--brief <s>] [--display-name <s>]
        [--role-profile <profile>] [--workspace-mode inherit|isolated]
        [--harness-preset <id>] [--model <m>] [--reasoning-effort <e>] [--branch-id <b>]
  stop --agent-id <id> [--reason <s>]
  switch-model --agent-id <id> [--harness-preset <id>] [--model <m|null>]
        [--reasoning-effort <e|null>] [--reason <s>]
  op_spec_get | op_spec_freeze | op_init_workspace | ascend_build | ascend_verify |
  ascend_profile | op_seal_baseline | op_rag_query | op_rag_record | op_hw_kb_submit |
  op_leaderboard | op_experiment_annotate | op_candidate_diff | op_deliver |
  op_branch_promote
        Pass tool arguments as --<camel-case-option> <value> (JSON values accepted) or as a
        single JSON object positional, e.g. multiops team op_rag_query --query "tiling"
`;

interface ParsedTeamArgs {
  positionals: string[];
  options: Map<string, string[]>;
  flags: Set<string>;
}

function parseTeamOptionArgs(args: readonly string[]): ParsedTeamArgs {
  const positionals: string[] = [];
  const options = new Map<string, string[]>();
  const flags = new Set<string>();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg === '--json' || arg === '-j') {
      flags.add('json');
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      flags.add('help');
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      let value: string | undefined = eq >= 0 ? arg.slice(eq + 1) : undefined;
      if (value === undefined) {
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          value = next;
          i += 1;
        }
      }
      if (value === undefined) {
        throw new Error(`Option "--${key}" requires a value`);
      }
      const bucket = options.get(key) ?? [];
      bucket.push(value);
      options.set(key, bucket);
      continue;
    }
    positionals.push(arg);
  }
  return { positionals, options, flags };
}

function teamOptionValue(parsed: ParsedTeamArgs, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = parsed.options.get(key)?.[0];
    if (value !== undefined) return value;
  }
  return undefined;
}

function teamOptionValues(parsed: ParsedTeamArgs, ...keys: string[]): string[] {
  const out: string[] = [];
  for (const key of keys) {
    const values = parsed.options.get(key);
    if (values) out.push(...values);
  }
  return out;
}

function parseOptionalInteger(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) {
    throw new Error(`Option "--${name}" expects an integer, got "${raw}"`);
  }
  return parsed;
}

const TEAM_REF_KINDS = new Set(['file', 'commit', 'branch', 'artifact', 'verify_result', 'spec']);

function parseTeamRefs(
  rawValues: readonly string[],
): Array<{ kind: string; id: string }> | undefined {
  if (rawValues.length === 0) return undefined;
  return rawValues.map((raw) => {
    const idx = raw.indexOf(':');
    const kind = idx >= 0 ? raw.slice(0, idx) : '';
    const id = idx >= 0 ? raw.slice(idx + 1) : '';
    if (!TEAM_REF_KINDS.has(kind) || id.length === 0) {
      throw new Error(
        `Invalid --ref "${raw}" (expected <kind:id> with kind in ${[...TEAM_REF_KINDS].join(', ')})`,
      );
    }
    return { kind, id };
  });
}

function buildTeamRequest(
  action: string,
  parsed: ParsedTeamArgs,
): { action: string; payload: Record<string, unknown> } {
  const operatorAction = action.replace(/-/g, '_');
  if (OPERATOR_TOOL_ACTIONS.has(operatorAction)) {
    return buildOperatorToolRequest(operatorAction, parsed);
  }
  switch (action) {
    case 'roster':
      return { action, payload: {} };
    case 'post': {
      const body = (teamOptionValue(parsed, 'body') ?? parsed.positionals.join(' ')).trim();
      if (!body) throw new Error('team post requires a message body');
      const subject = teamOptionValue(parsed, 'subject');
      const replyTo = teamOptionValue(parsed, 'reply-to', 'replyToMessageId');
      const refs = parseTeamRefs(teamOptionValues(parsed, 'ref'));
      return {
        action,
        payload: {
          body,
          ...(subject ? { subject } : {}),
          ...(replyTo ? { replyToMessageId: replyTo } : {}),
          ...(refs ? { refs } : {}),
        },
      };
    }
    case 'send': {
      const to = teamOptionValues(parsed, 'to')
        .flatMap((value) => value.split(','))
        .map((value) => value.trim())
        .filter((value) => value.length > 0);
      if (to.length === 0) throw new Error('team send requires --to <agentId[,agentId]>');
      const body = (teamOptionValue(parsed, 'body') ?? parsed.positionals.join(' ')).trim();
      if (!body) throw new Error('team send requires a message body');
      const subject = teamOptionValue(parsed, 'subject');
      const replyTo = teamOptionValue(parsed, 'reply-to', 'replyToMessageId');
      const refs = parseTeamRefs(teamOptionValues(parsed, 'ref'));
      return {
        action,
        payload: {
          to,
          body,
          ...(subject ? { subject } : {}),
          ...(replyTo ? { replyToMessageId: replyTo } : {}),
          ...(refs ? { refs } : {}),
        },
      };
    }
    case 'read': {
      const scope = teamOptionValue(parsed, 'scope') ?? 'all';
      if (scope !== 'board' && scope !== 'inbox' && scope !== 'all') {
        throw new Error(`Invalid --scope "${scope}" (expected board, inbox, or all)`);
      }
      const afterSeq = parseOptionalInteger(teamOptionValue(parsed, 'after-seq', 'afterSeq'), 'after-seq');
      const limit = parseOptionalInteger(teamOptionValue(parsed, 'limit'), 'limit');
      return {
        action,
        payload: {
          scope,
          ...(afterSeq !== undefined ? { afterSeq } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
      };
    }
    case 'status': {
      const statusLine =
        teamOptionValue(parsed, 'status-line', 'statusLine') ??
        (parsed.positionals.length > 0 ? parsed.positionals.join(' ') : undefined);
      if (statusLine === undefined) throw new Error('team status requires a status line');
      return { action, payload: { statusLine } };
    }
    case 'ask-human': {
      const question = (teamOptionValue(parsed, 'question') ?? parsed.positionals.join(' ')).trim();
      if (!question) throw new Error('team ask-human requires a question');
      const options: string[] = [];
      for (const raw of teamOptionValues(parsed, 'options')) {
        const trimmed = raw.trim();
        if (trimmed.startsWith('[')) {
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(trimmed) as unknown;
          } catch {
            throw new Error(`Invalid --options JSON: ${raw}`);
          }
          if (!Array.isArray(parsedJson) || parsedJson.some((item) => typeof item !== 'string')) {
            throw new Error(`Invalid --options JSON: ${raw}`);
          }
          options.push(...(parsedJson as string[]));
        } else {
          options.push(
            ...trimmed
              .split('|')
              .map((item) => item.trim())
              .filter((item) => item.length > 0),
          );
        }
      }
      options.push(
        ...teamOptionValues(parsed, 'option')
          .map((item) => item.trim())
          .filter((item) => item.length > 0),
      );
      return {
        action,
        payload: { question, ...(options.length > 0 ? { options } : {}) },
      };
    }
    case 'spawn': {
      const agentId = teamOptionValue(parsed, 'agent-id', 'agentId');
      if (!agentId) throw new Error('team spawn requires --agent-id <id>');
      const roleSummary = teamOptionValue(parsed, 'role-summary', 'roleSummary');
      if (!roleSummary) throw new Error('team spawn requires --role-summary <text>');
      const brief = (teamOptionValue(parsed, 'brief') ?? parsed.positionals.join(' ')).trim();
      if (!brief) throw new Error('team spawn requires --brief <text>');
      const displayName = teamOptionValue(parsed, 'display-name', 'displayName');
      const roleProfile = teamOptionValue(parsed, 'role-profile', 'roleProfile');
      const workspaceMode = teamOptionValue(parsed, 'workspace-mode', 'workspaceMode');
      const harnessPresetId = teamOptionValue(
        parsed,
        'harness-preset',
        'harness-preset-id',
        'harnessPresetId',
      );
      const model = teamOptionValue(parsed, 'model');
      const reasoningEffort = teamOptionValue(parsed, 'reasoning-effort', 'reasoningEffort');
      const branchId = teamOptionValue(parsed, 'branch-id', 'branchId');
      return {
        action,
        payload: {
          agentId,
          roleSummary,
          brief,
          ...(displayName ? { displayName } : {}),
          ...(roleProfile ? { roleProfile } : {}),
          ...(workspaceMode ? { workspaceMode } : {}),
          ...(harnessPresetId ? { harnessPresetId } : {}),
          ...(model ? { model } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(branchId ? { branchId } : {}),
        },
      };
    }
    case 'switch-model':
    case 'switch_model':
    case 'switchModel': {
      const agentId = teamOptionValue(parsed, 'agent-id', 'agentId') ?? parsed.positionals[0];
      if (!agentId) throw new Error('team switch-model requires --agent-id <id>');
      const harnessPresetId = teamOptionValue(
        parsed,
        'harness-preset',
        'harness-preset-id',
        'harnessPresetId',
      );
      const rawModel = teamOptionValue(parsed, 'model');
      const rawEffort = teamOptionValue(parsed, 'reasoning-effort', 'reasoningEffort');
      const reason = teamOptionValue(parsed, 'reason');
      const normalizeClearable = (raw: string | undefined): string | null | undefined => {
        if (raw === undefined) return undefined;
        if (raw === '' || raw === 'null') return null;
        return raw;
      };
      const model = normalizeClearable(rawModel);
      const reasoningEffort = normalizeClearable(rawEffort);
      return {
        action: 'switch-model',
        payload: {
          agentId,
          ...(harnessPresetId ? { harnessPresetId } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
          ...(reason ? { reason } : {}),
        },
      };
    }
    case 'stop': {
      const agentId = teamOptionValue(parsed, 'agent-id', 'agentId') ?? parsed.positionals[0];
      if (!agentId) throw new Error('team stop requires --agent-id <id>');
      const reason = teamOptionValue(parsed, 'reason');
      return { action, payload: { agentId, ...(reason ? { reason } : {}) } };
    }
    default:
      throw new Error(
        `Unknown team action "${action}". Expected roster|post|send|read|status|ask-human|spawn|stop|switch-model.`,
      );
  }
}

function formatTeamMemberLine(member: unknown): string {
  const record = (member ?? {}) as Record<string, unknown>;
  const unread = typeof record.unreadCount === 'number' ? ` unread=${record.unreadCount}` : '';
  const branch = typeof record.branchId === 'string' && record.branchId ? ` branch=${record.branchId}` : '';
  const status = typeof record.statusLine === 'string' && record.statusLine ? ` | ${record.statusLine}` : '';
  return `@${String(record.agentId ?? '')}（${String(record.displayName ?? '')}，${String(record.state ?? '')}${unread}${branch}）：${String(record.roleSummary ?? '')}${status}`;
}

function formatTeamMessageLine(message: unknown): string {
  const record = (message ?? {}) as Record<string, unknown>;
  const to = Array.isArray(record.toAgentIds)
    ? (record.toAgentIds as unknown[]).map((id) => `@${String(id)}`).join(' ')
    : '';
  const subject = typeof record.subject === 'string' && record.subject ? ` [${record.subject}]` : '';
  return `[seq ${String(record.seq ?? '?')}] @${String(record.fromAgentId ?? '')} → ${to}${subject}: ${String(record.body ?? '')}`;
}

function renderTeamResponse(action: string, result: unknown): string {
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const record = result as Record<string, unknown>;
    if (action === 'roster' && Array.isArray(record.members)) {
      return record.members.map(formatTeamMemberLine).join('\n');
    }
    if ((action === 'post' || action === 'send') && record.message) {
      return formatTeamMessageLine(record.message);
    }
    if (action === 'read' && Array.isArray(record.messages)) {
      return record.messages.length > 0
        ? record.messages.map(formatTeamMessageLine).join('\n')
        : '（无消息）';
    }
    if (action === 'status' && typeof record.agentId === 'string') {
      return `@${record.agentId} 状态已更新：${String(record.statusLine ?? '')}`;
    }
    if (action === 'ask-human' && record.message) {
      return formatTeamMessageLine(record.message);
    }
    if (action === 'spawn' && record.member) {
      return `已招募 ${formatTeamMemberLine(record.member)}`;
    }
    if (action === 'stop' && record.member) {
      return `已停止 ${formatTeamMemberLine(record.member)}`;
    }
    if ((action === 'switch-model' || action === 'switch_model') && record.member) {
      return `已切换 ${formatTeamMemberLine(record.member)}`;
    }
  }
  return JSON.stringify(result, null, 2);
}

/**
 * `multiops team <action>` CLI fallback backed by `POST /team-api/:projectId`.
 * Reads daemon URL, project id and per-agent bearer token from `MULTIOPS_*` env vars.
 */
export async function runTeamCommand(
  args: readonly string[],
  ctx: TeamCliContext = {},
): Promise<TeamCliResult> {
  const stdout = ctx.stdout ?? process.stdout;
  const env = ctx.env ?? process.env;
  const fetchImpl = ctx.fetchImpl ?? fetch;
  const [action, ...rest] = args;
  if (!action || action === '-h' || action === '--help' || action === 'help') {
    stdout.write(TEAM_USAGE);
    return { action: 'help', status: 0, ok: true };
  }
  const parsed = parseTeamOptionArgs(rest);
  if (parsed.flags.has('help')) {
    stdout.write(TEAM_USAGE);
    return { action: 'help', status: 0, ok: true };
  }
  const { action: normalizedAction, payload } = buildTeamRequest(action, parsed);
  const daemonUrl = (
    teamOptionValue(parsed, 'daemon-url', 'daemonUrl') ??
    env.MULTIOPS_DAEMON_URL ??
    'http://127.0.0.1:4210'
  ).replace(/\/+$/, '');
  const projectId = env.MULTIOPS_PROJECT_ID?.trim();
  const token = env.MULTIOPS_AGENT_TOKEN?.trim();
  const agentId = env.MULTIOPS_AGENT_ID?.trim();
  if (!projectId) {
    throw new Error('MULTIOPS_PROJECT_ID is required (run inside a mesh member environment)');
  }
  if (!token) {
    throw new Error('MULTIOPS_AGENT_TOKEN is required (run inside a mesh member environment)');
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
  if (agentId) {
    headers['X-MultiOps-Agent-Id'] = agentId;
  }
  const url = `${daemonUrl}/team-api/${encodeURIComponent(projectId)}`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: normalizedAction, ...payload }),
    });
  } catch (err) {
    throw new Error(
      `Failed to reach MultiOps daemon at ${daemonUrl}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    data = undefined;
  }
  const record =
    data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : {};
  if (!response.ok || record.ok !== true) {
    const message =
      typeof record.error === 'string' ? record.error : `Daemon returned HTTP ${response.status}`;
    throw new Error(message);
  }
  const result = record.result;
  const output = parsed.flags.has('json')
    ? JSON.stringify({ ok: true, action: normalizedAction, result }, null, 2)
    : renderTeamResponse(normalizedAction, result);
  stdout.write(`${output}\n`);
  return { action: normalizedAction, status: response.status, ok: true, result };
}

export async function runCli(
  argv: readonly string[] = process.argv.slice(2),
  ctx: TeamCliContext = {},
): Promise<void> {
  const [subcommand, ...rest] = argv;
  if (!subcommand || subcommand === '-h' || subcommand === '--help') {
    printUsage();
    return;
  }

  if (subcommand === 'serve') {
    await runServeCommand(rest);
    return;
  }

  if (subcommand === 'benchmark') {
    await runBenchmarkCommand(rest);
    return;
  }

  if (subcommand === 'team') {
    await runTeamCommand(rest, ctx);
    return;
  }

  throw new Error(`Unknown subcommand "${subcommand}". Run "multiopsd --help" for usage.`);
}

function isMainEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    const resolved = fs.realpathSync(entry);
    return pathToFileURL(resolved).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  runCli().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
