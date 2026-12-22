import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BenchmarkSuiteFileSchema,
  loadDaemonConfig,
  runBenchmarkSuite,
} from '@multiops/daemon';

const REAL_A5_HOME =
  process.env.MULTIOPS_A5_HOME ??
  process.env.MULTIOPS_HOME ??
  path.join(os.homedir(), '.multiops');
const SSH_TARGET = process.env.MULTIOPS_SSH_TARGET ?? '';
const NPU_DEVICE_ID = Number(process.env.MULTIOPS_NPU_DEVICE_ID ?? '0');
const TOOLCHAIN_MODE = (process.env.MULTIOPS_A5_TOOLCHAIN ?? 'ssh-cann')
  .trim()
  .toLowerCase();

function parseArgs(argv) {
  const opts = { suite: undefined, out: undefined, config: undefined, dryRun: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--dry-run') opts.dryRun = true;
    else if (token === '--help' || token === '-h') opts.help = true;
    else if (token === '--suite') opts.suite = argv[++i];
    else if (token.startsWith('--suite=')) opts.suite = token.slice('--suite='.length);
    else if (token === '--out') opts.out = argv[++i];
    else if (token.startsWith('--out=')) opts.out = token.slice('--out='.length);
    else if (token === '--config') opts.config = argv[++i];
    else if (token.startsWith('--config=')) opts.config = token.slice('--config='.length);
    else throw new Error(`Unknown argument: ${token}`);
  }
  return opts;
}

async function loadSuite(suitePath) {
  const raw = JSON.parse(await fs.readFile(path.resolve(suitePath), 'utf8'));
  // Use the exact benchmark schema in both dry-run and real execution. This rejects the
  // same malformed tensors (for example targetShapes: [[5, 0]]) before any connection.
  const parsed = BenchmarkSuiteFileSchema.parse(raw);
  const tasks = Array.isArray(parsed) ? parsed : parsed.tasks;
  const ids = new Set();
  for (const task of tasks) {
    const taskId = task.taskId ?? task.operatorName;
    if (ids.has(taskId)) {
      throw new Error(`Duplicate suite taskId: ${taskId}`);
    }
    ids.add(taskId);
  }
  return parsed;
}

export async function runA5E2E(argv = process.argv.slice(2), deps = {}) {
  const runBenchmark = deps.runBenchmark ?? ((options) => runBenchmarkSuite(options));
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(
      'Usage: node scripts/run-a5-real-e2e.mjs --suite <path> --out <path> [--dry-run]\n',
    );
    return;
  }
  if (opts.suite === undefined || opts.out === undefined) {
    throw new Error('Both --suite and --out are required (use --dry-run for local planning)');
  }
  const suite = await loadSuite(opts.suite);
  const tasks = Array.isArray(suite) ? suite : suite.tasks;

  let daemonConfig;
  if (opts.config !== undefined) {
    const configPath = path.resolve(opts.config);
    // An explicitly requested config file must exist; do not silently fall back.
    await fs.access(configPath);
    daemonConfig = await loadDaemonConfig(configPath);
  }

  const configuredSsh = daemonConfig?.sshCannOptions;
  const resolvedSshTarget = SSH_TARGET || configuredSsh?.sshTarget || '';
  const envOr = (name, fallback) => {
    const value = (process.env[name] ?? '').trim();
    return value.length > 0 ? value : fallback;
  };
  const effectiveSshOptions =
    TOOLCHAIN_MODE === 'ssh-cann'
      ? {
          ...(configuredSsh ?? {}),
          sshTarget: resolvedSshTarget,
          remoteWorkRoot:
            envOr('MULTIOPS_A5_REMOTE_WORK_ROOT', undefined) ?? configuredSsh?.remoteWorkRoot,
          cannEnvScript:
            envOr('MULTIOPS_A5_CANN_ENV_SCRIPT', undefined) ?? configuredSsh?.cannEnvScript,
          pythonBin: envOr('MULTIOPS_A5_PYTHON_BIN', undefined) ?? configuredSsh?.pythonBin,
          npuArch:
            envOr('MULTIOPS_A5_NPU_ARCH', undefined) ?? configuredSsh?.npuArch ?? 'dav-3510',
          socVersion:
            envOr('MULTIOPS_A5_SOC_VERSION', undefined) ??
            configuredSsh?.socVersion ??
            'Ascend950DT_9582',
          defaultDeviceId: String(NPU_DEVICE_ID),
        }
      : undefined;
  const prunedSshOptions =
    effectiveSshOptions !== undefined
      ? Object.fromEntries(
          Object.entries(effectiveSshOptions).filter(([, value]) => value !== undefined),
        )
      : undefined;


  if (opts.dryRun) {
    const outPath = path.resolve(opts.out);
    const plan = {
      schemaVersion: '1.0',
      mode: 'dry-run',
      suiteName: Array.isArray(suite) ? 'MultiOps-A5-Suite' : suite.suiteName,
      sourcePath: path.resolve(opts.suite),
      taskCount: tasks.length,
      tasks,
      sshTargetProvided: (SSH_TARGET || daemonConfig?.sshCannOptions?.sshTarget || '').length > 0,
      configPath: opts.config !== undefined ? path.resolve(opts.config) : undefined,
      roleBindings:
        daemonConfig?.defaultRoleBindings.map((binding) => ({
          role: binding.role,
          instanceId: binding.instanceId,
          presetId: binding.presetId,
        })) ?? undefined,
      customProfileCount: daemonConfig?.customProfiles.length ?? 0,
      sshCannOptions: prunedSshOptions ?? undefined,
      externalConnections: 0,
      generatedAt: new Date().toISOString(),
    };
    await fs.mkdir(path.dirname(outPath), { recursive: true });
    await fs.writeFile(outPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
    process.stdout.write(`[dry-run] ${tasks.length} operators planned -> ${outPath}\n`);
    return;
  }

  if (resolvedSshTarget.length === 0 && TOOLCHAIN_MODE === 'ssh-cann') {
    throw new Error(
      'ssh-cann requires MULTIOPS_SSH_TARGET or sshCannOptions.sshTarget in --config',
    );
  }
  const runId = `run-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const runHome = path.join(REAL_A5_HOME, 'a5-e2e', runId);
  await fs.mkdir(runHome, { recursive: true });
  const ragSetting = (process.env.MULTIOPS_A5_ENABLE_RAG ?? '').trim().toLowerCase();

  const report = await runBenchmark({
    suitePath: opts.suite,
    outPath: path.resolve(opts.out),
    homeDir: runHome,
    toolchainMode: TOOLCHAIN_MODE,
    // Only an explicit environment switch is a global override. Otherwise the suite
    // task's own strategyOptions decide enableRag.
    ...(ragSetting === 'false'
      ? { enableRag: false }
      : ragSetting === 'true'
        ? { enableRag: true }
        : {}),
    concurrency: 1,
    npuDeviceIds: [NPU_DEVICE_ID],
    ...(daemonConfig !== undefined
      ? {
          roleBindings: daemonConfig.defaultRoleBindings,
          customProfiles: daemonConfig.customProfiles,
        }
      : {}),
    ...(prunedSshOptions !== undefined ? { sshCannOptions: prunedSshOptions } : {}),
  });

  const failed = report.results.filter(
    (result) => result.finalState !== 'S7_DELIVERED' || !result.deliveredCorrectly,
  );
  process.stdout.write(
    `[a5-e2e] ${report.results.length - failed.length}/${report.results.length} operators delivered; report=${path.resolve(opts.out)}\n`,
  );
  for (const result of failed) {
    process.stderr.write(
      `[FAIL] ${result.operatorName}: state=${result.finalState} ${result.errorMessage ?? ''}\n`,
    );
  }
  process.exitCode = failed.length === 0 ? 0 : 1;
}

const isEntryPoint =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  runA5E2E().catch((err) => {
    process.stderr.write(`\n[ERROR] ${err?.stack ?? String(err)}\n`);
    process.exitCode = 1;
  });
}
