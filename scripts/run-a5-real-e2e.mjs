#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  runBenchmarkSuite,
} from '@multiops/daemon';

const REAL_A5_HOME =
  process.env.MULTIOPS_A5_HOME ?? process.env.MULTIOPS_HOME ?? '~/.multiops';
const SSH_TARGET = process.env.MULTIOPS_SSH_TARGET ?? '';
const NPU_DEVICE_ID = Number(process.env.MULTIOPS_NPU_DEVICE_ID ?? '0');
const TOOLCHAIN_MODE = (process.env.MULTIOPS_A5_TOOLCHAIN ?? 'ssh-cann')
  .trim()
  .toLowerCase();

function parseArgs(argv) {
  const opts = { suite: undefined, out: undefined, dryRun: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--dry-run') opts.dryRun = true;
    else if (token === '--help' || token === '-h') opts.help = true;
    else if (token === '--suite') opts.suite = argv[++i];
    else if (token.startsWith('--suite=')) opts.suite = token.slice('--suite='.length);
    else if (token === '--out') opts.out = argv[++i];
    else if (token.startsWith('--out=')) opts.out = token.slice('--out='.length);
    else throw new Error(`Unknown argument: ${token}`);
  }
  return opts;
}

async function loadSuite(suitePath) {
  const raw = JSON.parse(await fs.readFile(path.resolve(suitePath), 'utf8'));
  const tasks = Array.isArray(raw) ? raw : raw?.tasks;
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new Error('Suite must contain a non-empty tasks array');
  }
  const ids = new Set();
  for (const task of tasks) {
    if (typeof task?.operatorName !== 'string' || task.operatorName.trim().length === 0) {
      throw new Error('Every suite task requires operatorName');
    }
    const taskId = task.taskId ?? task.operatorName;
    if (ids.has(taskId)) {
      throw new Error(`Duplicate suite taskId: ${taskId}`);
    }
    ids.add(taskId);
    if (task.initialInputs !== undefined) {
      if (!Array.isArray(task.initialInputs)) {
        throw new Error(`initialInputs must be an array for ${taskId}`);
      }
      for (const input of task.initialInputs) {
        if (typeof input?.name !== 'string' || input.name.length === 0) {
          throw new Error(`initial input is missing a name for ${taskId}`);
        }
      }
    }
  }
  return raw;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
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

  if (opts.dryRun) {
    const outPath = path.resolve(opts.out);
    const plan = {
      schemaVersion: '1.0',
      mode: 'dry-run',
      suiteName: Array.isArray(suite) ? 'MultiOps-A5-Suite' : suite.suiteName,
      sourcePath: path.resolve(opts.suite),
      taskCount: tasks.length,
      tasks,
      sshTargetProvided: SSH_TARGET.length > 0,
      externalConnections: 0,
      generatedAt: new Date().toISOString(),
    };
    await fs.mkdir(path.dirname(outPath), { recursive: true });
    await fs.writeFile(outPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
    process.stdout.write(`[dry-run] ${tasks.length} operators planned -> ${outPath}\n`);
    return;
  }

  if (SSH_TARGET.length === 0 && TOOLCHAIN_MODE === 'ssh-cann') {
    throw new Error('MULTIOPS_SSH_TARGET is required for real A5 execution');
  }

  const runId = `run-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const runHome = path.join(REAL_A5_HOME, 'a5-e2e', runId);
  await fs.mkdir(runHome, { recursive: true });

  const report = await runBenchmarkSuite({
    suitePath: opts.suite,
    outPath: path.resolve(opts.out),
    homeDir: runHome,
    toolchainMode: TOOLCHAIN_MODE,
    demoMode: TOOLCHAIN_MODE === 'mock',
    enableRag: process.env.MULTIOPS_A5_ENABLE_RAG !== 'false',
    concurrency: 1,
    npuDeviceIds: [NPU_DEVICE_ID],
    ...(TOOLCHAIN_MODE === 'ssh-cann'
      ? {
          sshCannOptions: {
            sshTarget: SSH_TARGET,
            defaultDeviceId: String(NPU_DEVICE_ID),
            npuArch: process.env.MULTIOPS_A5_NPU_ARCH ?? 'dav-3510',
            socVersion: process.env.MULTIOPS_A5_SOC_VERSION ?? 'Ascend950DT_9582',
          },
        }
      : {}),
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

main().catch((err) => {
  process.stderr.write(`\n[ERROR] ${err?.stack ?? String(err)}\n`);
  process.exitCode = 1;
});
