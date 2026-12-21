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

export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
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
