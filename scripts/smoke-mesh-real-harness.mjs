#!/usr/bin/env node
// Real CLI harness end-to-end smoke for the Agent Mesh.
// Spawns an isolated daemon on a free port with a temp home + temp git workspace,
// then drives a four-member VectorAdd delivery through real CLI harnesses.
// No personal identifiers, internal IPs or machine-specific absolute paths are embedded.
import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import WebSocket from 'ws';

const execFileAsync = promisify(execFile);

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const DAEMON_CLI_PATH = path.join(REPO_ROOT, 'apps', 'daemon', 'dist', 'cli.js');
const DEFAULT_HARNESS_PRIORITY = ['claude-code', 'codex-exec', 'opencode', 'qoder-cn'];
const VALID_LANGUAGES = new Set(['ascendc', 'tilelang']);
const VALID_TOOLCHAINS = new Set(['mock', 'ssh-cann']);
const VALID_TEMPLATES = new Set(['standard-operator', 'forgekernel-whitebox']);
const VALID_SCENARIOS = new Set(['smoke', 'real-vectoradd']);
const MEMBER_IDS = ['coordinator', 'spec', 'coder-1', 'verifier'];
const ROLE_BINDINGS = [
  'coordinator',
  'stage1_design',
  'stage2_subagent',
  'stage3_verify',
];
const POLL_INTERVAL_MS = 2000;
const STALL_IDLE_MS = 15000;
const AVAILABILITY_ERROR_RE =
  /(unauthorized|invalid[_ -]?api[_ -]?key|authentication failed|not logged in|login required|quota|rate[_ -]?limit|\b429\b|insufficient (?:credit|quota|balance)|billing|ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|fetch failed|socket hang up|network error|getaddrinfo)/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function printUsage() {
  process.stdout.write(
    [
      'Usage: node scripts/smoke-mesh-real-harness.mjs [options]',
      '',
      'Options:',
      '  --harness <profileId>    Real CLI harness preset (default: auto-detect in order',
      `                           ${DEFAULT_HARNESS_PRIORITY.join(' -> ')})`,
      '  --model <modelId>        Optional model override applied to all four roles',
      '  --language <id>          Kernel language: ascendc (default) | tilelang',
      '  --timeout-sec <seconds>  End-to-end timeout (default: 240; 900 when ssh-cann)',
      '  --toolchain <mode>       Daemon toolchain: mock (default) | ssh-cann',
      '  --template <id>          Mesh template: standard-operator (default) | forgekernel-whitebox',
      '  --scenario <id>          Instruction scenario: smoke | real-vectoradd',
      '                           (default: smoke for mock, real-vectoradd for ssh-cann)',
      '  --ssh-target <user@host> SSH target for ssh-cann (required with --toolchain ssh-cann)',
      '  --ssh-remote-root <dir>  Remote work root for ssh-cann',
      '  --cann-env <path>        Remote CANN set_env.sh path for ssh-cann',
      '  --npu-arch <arch>        Remote NPU architecture (e.g. dav-c220, dav-3510)',
      '  --soc-version <soc>      Target SoC version (e.g. Ascend910B3)',
      '  --cann-version <ver>     Remote CANN version label for ssh-cann',
      '  --python-bin <path>      Remote Python binary for ssh-cann',
      '  --npu-devices <ids>      Comma-separated NPU device IDs for ssh-cann',
      '  --keep-temp              Keep the temporary home/workspace directories',
      '  -h, --help               Show this help',
      '',
      'Output: structured JSON report on stdout; progress lines on stderr.',
      '',
    ].join('\n'),
  );
}

function parseArgs(argv) {
  const opts = {
    harness: undefined,
    model: undefined,
    language: 'ascendc',
    timeoutSec: undefined,
    keepTemp: false,
    help: false,
    toolchain: 'mock',
    template: 'standard-operator',
    scenario: undefined,
    sshTarget: undefined,
    sshRemoteRoot: undefined,
    cannEnv: undefined,
    npuArch: undefined,
    socVersion: undefined,
    cannVersion: undefined,
    pythonBin: undefined,
    npuDevices: undefined,
  };
  const nextValue = (flag, index) => {
    const value = argv[index];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--harness':
        opts.harness = nextValue(arg, ++i);
        break;
      case '--model':
        opts.model = nextValue(arg, ++i);
        break;
      case '--language':
        opts.language = nextValue(arg, ++i);
        break;
      case '--toolchain':
        opts.toolchain = nextValue(arg, ++i);
        break;
      case '--template':
        opts.template = nextValue(arg, ++i);
        break;
      case '--scenario':
        opts.scenario = nextValue(arg, ++i);
        break;
      case '--ssh-target':
        opts.sshTarget = nextValue(arg, ++i);
        break;
      case '--ssh-remote-root':
        opts.sshRemoteRoot = nextValue(arg, ++i);
        break;
      case '--cann-env':
        opts.cannEnv = nextValue(arg, ++i);
        break;
      case '--npu-arch':
        opts.npuArch = nextValue(arg, ++i);
        break;
      case '--soc-version':
        opts.socVersion = nextValue(arg, ++i);
        break;
      case '--cann-version':
        opts.cannVersion = nextValue(arg, ++i);
        break;
      case '--python-bin':
        opts.pythonBin = nextValue(arg, ++i);
        break;
      case '--npu-devices':
        opts.npuDevices = nextValue(arg, ++i);
        break;
      case '--timeout-sec': {
        const raw = nextValue(arg, ++i);
        const parsed = Number(raw);
        if (!Number.isFinite(parsed) || parsed < 10) {
          throw new Error(`Invalid --timeout-sec "${raw}" (expected >= 10)`);
        }
        opts.timeoutSec = Math.floor(parsed);
        break;
      }
      case '--keep-temp':
        opts.keepTemp = true;
        break;
      case '-h':
      case '--help':
        opts.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!VALID_LANGUAGES.has(opts.language)) {
    throw new Error(
      `Invalid --language "${opts.language}" (expected one of: ${[...VALID_LANGUAGES].join(', ')})`,
    );
  }
  if (!VALID_TOOLCHAINS.has(opts.toolchain)) {
    throw new Error(
      `Invalid --toolchain "${opts.toolchain}" (expected one of: ${[...VALID_TOOLCHAINS].join(', ')})`,
    );
  }
  if (!VALID_TEMPLATES.has(opts.template)) {
    throw new Error(
      `Invalid --template "${opts.template}" (expected one of: ${[...VALID_TEMPLATES].join(', ')})`,
    );
  }
  if (opts.scenario === undefined) {
    opts.scenario = opts.toolchain === 'ssh-cann' ? 'real-vectoradd' : 'smoke';
  }
  if (!VALID_SCENARIOS.has(opts.scenario)) {
    throw new Error(
      `Invalid --scenario "${opts.scenario}" (expected one of: ${[...VALID_SCENARIOS].join(', ')})`,
    );
  }
  if (opts.timeoutSec === undefined) {
    opts.timeoutSec = opts.toolchain === 'ssh-cann' ? 900 : 240;
  }
  if (opts.toolchain === 'ssh-cann' && !opts.sshTarget) {
    throw new Error('--toolchain ssh-cann requires --ssh-target <user@host>');
  }
  if (opts.toolchain === 'ssh-cann') {
    for (const [flag, value] of [
      ['--ssh-remote-root', opts.sshRemoteRoot],
      ['--cann-env', opts.cannEnv],
      ['--python-bin', opts.pythonBin],
    ]) {
      if (typeof value === 'string' && /^[A-Za-z]:[\\/]/.test(value)) {
        throw new Error(
          `${flag} received a Windows path ("${value}"), which is not a remote POSIX path. ` +
            'When invoking from Git Bash/MSYS, prefix the command with MSYS_NO_PATHCONV=1 so POSIX paths are not rewritten.',
        );
      }
    }
  }
  return opts;
}

function createProgressLogger(startedAt) {
  return (line) => {
    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    process.stderr.write(`[smoke +${elapsedSec}s] ${line}\n`);
  };
}

function previewText(value, max = 140) {
  const compact = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return compact.length <= max ? compact : `${compact.slice(0, max)}...`;
}

function redactSecrets(text) {
  return String(text ?? '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <redacted>')
    .replace(/(MULTIOPS_AGENT_TOKEN["'\s:=]+)[^\s"']+/gi, '$1<redacted>')
    .replace(/\bmesh-[A-Za-z0-9]{8,}\b/g, 'mesh-<redacted>');
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Removes machine-specific absolute paths and secrets from runtime strings before
// they land in the JSON report or progress log.
function createRedactor(paths) {
  const needles = [];
  const add = (value, replacement) => {
    if (!value) return;
    const baseVariants = new Set([value, value.replace(/\\/g, '/'), value.replace(/\//g, '\\')]);
    for (const variant of baseVariants) {
      if (!variant || variant.length <= 1) continue;
      needles.push([variant, replacement]);
      // JSON-encoded transcripts serialize backslashes as double backslashes.
      if (variant.includes('\\')) needles.push([variant.replace(/\\/g, '\\\\'), replacement]);
    }
  };
  add(REPO_ROOT, '<repo>');
  add(os.homedir(), '<userhome>');
  add(os.tmpdir(), '<tmp>');
  try {
    add(fsSync.realpathSync.native(os.homedir()), '<userhome>');
    add(fsSync.realpathSync.native(os.tmpdir()), '<tmp>');
  } catch {
    // realpath is best-effort
  }
  for (const [value, replacement] of paths ?? []) add(value, replacement);
  needles.sort((a, b) => b[0].length - a[0].length);
  const patterns = needles.map(([needle, replacement]) => ({
    pattern: new RegExp(escapeRegExp(needle), 'gi'),
    replacement,
  }));
  return (text) => {
    let out = redactSecrets(text);
    for (const { pattern, replacement } of patterns) {
      out = out.replace(pattern, replacement);
    }
    return out;
  };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error('Failed to allocate a free TCP port'));
      });
    });
  });
}

async function httpJson(url, options = {}) {
  const { method = 'GET', body, timeoutMs = 30000 } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await response.text();
    let parsed;
    try {
      parsed = text.trim().length > 0 ? JSON.parse(text) : {};
    } catch {
      throw new Error(`HTTP ${response.status} from ${url}: non-JSON response: ${previewText(text)}`);
    }
    if (!response.ok) {
      const detail = parsed?.error?.message ?? parsed?.error ?? text;
      throw new Error(`HTTP ${response.status} from ${url}: ${String(detail)}`);
    }
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

function createRpcClient(baseUrl) {
  let nextId = 1;
  return {
    async call(method, params = {}) {
      const id = nextId++;
      let response;
      try {
        response = await httpJson(`${baseUrl}/rpc`, {
          method: 'POST',
          body: { jsonrpc: '2.0', id, method, params },
        });
      } catch (err) {
        throw new Error(`RPC ${method} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (response?.error) {
        const error = new Error(
          `RPC ${method} error (${response.error.code}): ${response.error.message}`,
        );
        error.code = response.error.code;
        error.data = response.error.data;
        throw error;
      }
      return response?.result;
    },
  };
}

async function runGit(args, cwd) {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout;
  } catch (err) {
    const stderr = err && typeof err === 'object' && 'stderr' in err ? String(err.stderr) : '';
    throw new Error(`git ${args.join(' ')} failed: ${stderr || (err instanceof Error ? err.message : String(err))}`);
  }
}

async function initTempGitWorkspace(workspaceDir) {
  await fs.mkdir(workspaceDir, { recursive: true });
  await runGit(['init'], workspaceDir);
  await runGit(['config', 'user.name', 'MultiOps Smoke'], workspaceDir);
  await runGit(['config', 'user.email', 'smoke@example.invalid'], workspaceDir);
  await runGit(['config', 'commit.gpgsign', 'false'], workspaceDir);
  await runGit(['config', 'core.autocrlf', 'false'], workspaceDir);
  await fs.writeFile(
    path.join(workspaceDir, 'README.md'),
    '# MultiOps Agent Mesh smoke workspace\n\nTemporary git repository for real-harness E2E validation.\n',
    'utf8',
  );
  await runGit(['add', 'README.md'], workspaceDir);
  await runGit(['commit', '-m', 'Initial commit'], workspaceDir);
}

function waitForExit(child, timeoutMs) {
  if (!child || child.exitCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    child.once('exit', () => done(true));
  });
}

async function stopDaemon(child) {
  if (!child || child.exitCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
  const exited = await waitForExit(child, 3000);
  if (exited || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
  } else {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
  await waitForExit(child, 2000);
}

function startDaemon({ homeDir, port, log, toolchain = 'mock', ssh = {} }) {
  const args = [
    DAEMON_CLI_PATH,
    'serve',
    '--toolchain',
    toolchain,
    '--home',
    homeDir,
    '--port',
    String(port),
  ];
  if (toolchain === 'ssh-cann') {
    const flagMap = [
      ['--ssh-target', ssh.sshTarget],
      ['--ssh-remote-root', ssh.sshRemoteRoot],
      ['--cann-env', ssh.cannEnv],
      ['--npu-arch', ssh.npuArch],
      ['--soc-version', ssh.socVersion],
      ['--cann-version', ssh.cannVersion],
      ['--python-bin', ssh.pythonBin],
      ['--npu-devices', ssh.npuDevices],
    ];
    for (const [flag, value] of flagMap) {
      if (value !== undefined && value !== null && String(value).length > 0) {
        args.push(flag, String(value));
      }
    }
  }
  const child = spawn(process.execPath, args, {
    cwd: REPO_ROOT,
    env: { ...process.env, MULTIOPS_HARNESS_DISCOVERY: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const logLines = [];
  const pushChunk = (chunk) => {
    const text = String(chunk ?? '');
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      logLines.push(redactSecrets(trimmed));
      if (logLines.length > 400) logLines.shift();
    }
  };
  child.stdout?.on('data', (chunk) => {
    pushChunk(chunk);
    const text = String(chunk);
    if (text.includes('daemon.started')) {
      log(`daemon started on port ${port}`);
    }
  });
  child.stderr?.on('data', pushChunk);
  let spawnError;
  child.once('error', (err) => {
    spawnError = err;
  });
  return {
    child,
    logLines,
    getLogTail(count = 30) {
      return logLines.slice(-count);
    },
    getSpawnError() {
      return spawnError;
    },
  };
}

async function waitForDaemonReady(baseUrl, daemon, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'not probed';
  while (Date.now() < deadline) {
    if (daemon.getSpawnError()) {
      throw new Error(`daemon spawn error: ${daemon.getSpawnError().message}`);
    }
    if (daemon.child.exitCode !== null) {
      throw new Error(
        `daemon exited before becoming ready (code=${daemon.child.exitCode})\n${daemon
          .getLogTail(20)
          .join('\n')}`,
      );
    }
    try {
      const health = await httpJson(`${baseUrl}/health`, { timeoutMs: 2000 });
      if (health?.ok === true && health?.status === 'ready') {
        return health;
      }
      lastError = `health ok=${String(health?.ok)} status=${String(health?.status)}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await sleep(250);
  }
  throw new Error(
    `daemon did not become ready within ${timeoutMs}ms (${lastError})\n${daemon
      .getLogTail(20)
      .join('\n')}`,
  );
}

function connectWs(wsUrl, handlers) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let opened = false;
    const timer = setTimeout(() => {
      if (!opened) reject(new Error(`WebSocket connect timeout: ${wsUrl}`));
    }, 10000);
    ws.once('open', () => {
      opened = true;
      clearTimeout(timer);
      resolve(ws);
    });
    ws.once('error', (err) => {
      if (!opened) {
        clearTimeout(timer);
        reject(new Error(`WebSocket error: ${err instanceof Error ? err.message : String(err)}`));
      } else {
        handlers.onError?.(err);
      }
    });
    ws.on('message', (data) => {
      try {
        const parsed = JSON.parse(data.toString());
        handlers.onMessage(parsed);
      } catch {
        // ignore malformed frames
      }
    });
  });
}

function buildVectorAddMaterials(taskId, options = {}) {
  const normalShape = options.normalShape ?? [1024];
  const tailShape = options.tailShape ?? [33];
  const elementCount = (shape) => shape.reduce((acc, dim) => acc * dim, 1);
  const primaryElements = elementCount(normalShape);
  const contract = {
    schemaVersion: '1.0',
    taskId,
    operatorName: 'VectorAdd',
    operatorCategory: 'elementwise',
    mathSpec: 'z[i] = x[i] + y[i] for i in [0, n)',
    inputs: [
      { name: 'x', dtype: 'FP16', format: 'ND', targetShapes: [normalShape, tailShape] },
      { name: 'y', dtype: 'FP16', format: 'ND', targetShapes: [normalShape, tailShape] },
    ],
    outputs: [{ name: 'z', dtype: 'FP16', format: 'ND', targetShapes: [normalShape, tailShape] }],
    attributes: {},
    theoreticalCost: {
      ops: 2 * primaryElements,
      minBytes: 3 * primaryElements * 2,
      dominantUnit: 'vector',
    },
    accuracyPolicy: {
      tau: 1e-3,
      delta: 1e-3,
      eta: 1e-3,
      k: 2,
      kRmse: 2,
      epsRmse: 1e-3,
      epsEb: 1e-3,
      requireSanitizerZeroError: true,
    },
    deliveryMode: { kind: 'budget_optimal' },
    frozenFiles: {
      goldenScriptRelPath: 'golden_reference.py',
      testCasesRelPath: 'test_cases.json',
      manifestSha256: '0'.repeat(64),
    },
  };
  const goldenReference = [
    'import torch',
    '',
    'def compute_golden(x, y):',
    '    z = x.to(torch.float64) + y.to(torch.float64)',
    '    return (z,)',
    '',
    'def compute_baseline(x, y):',
    '    return (x + y,)',
    '',
  ].join('\n');
  const testCases = {
    randomSeed: 2026,
    cases: [
      {
        caseId: options.normalCaseId ?? 'c0',
        category: 'normal',
        inputShapes: { x: normalShape, y: normalShape },
      },
      {
        caseId: options.tailCaseId ?? 'c1',
        category: 'tail',
        inputShapes: { x: tailShape, y: tailShape },
      },
    ],
  };
  return { contract, goldenReference, testCases };
}

function formatFrozenMaterials(contract, goldenReference, testCases) {
  return [
    '===== 规格冻结材料 =====',
    'contract:',
    JSON.stringify(contract, null, 2),
    '',
    'goldenReference:',
    goldenReference,
    '',
    'testCases:',
    JSON.stringify(testCases, null, 2),
    '===== 规格冻结材料结束 =====',
  ].join('\n');
}

function buildUserInstruction(taskId, language, options = {}) {
  if (options.scenario === 'real-vectoradd') {
    return buildRealVectorAddInstruction(taskId, language, options);
  }
  const { contract, goldenReference, testCases } = buildVectorAddMaterials(taskId);
  // NOTE: only @coordinator is mentioned here so the router wakes only the
  // coordinator on the first hop; downstream handoffs come from the members themselves.
  return [
    '@coordinator 请统筹本次真实 CLI 端到端 VectorAdd 交付冒烟。你只负责协调、分派与检查，不要亲自写代码，也不要亲自调用 op_spec_freeze / op_init_workspace / ascend_* / op_deliver；请严格按下面 4 步推动成员协作。',
    '',
    `团队固定成员：coordinator（你）、spec（规格设计）、coder-1（算子实现，独立 worktree）、verifier（验收审计，可执行权威交付）。内核语言：${language}。`,
    '',
    '工具约定：优先使用原生 MCP 工具 team_* / op_* / ascend_*；只有当 MCP 工具确实不可用时，才使用 shell 回退命令（例如 `node "$MULTIOPS_CLI_PATH" team <action> --json`，环境变量已注入）。',
    '消息约定：请用 team_send 发定向消息；要唤醒下一棒成员，必须把对方 agentId 放入 team_send 的 to 数组（如 to: ["spec"]）。只有在最终向用户汇报时才用 team_post 并在正文开头写 @user。',
    '',
    '第 1 步（由你 coordinator 执行）：立即调用 team_send 发给 spec（to: ["spec"]），正文原样包含下面的“规格冻结材料”和“第 2 步要求”，要求 spec 调用 op_spec_freeze 冻结规格，冻结成功后立即用 team_send 通知 coder-1 并继续第 3 步。发出后本轮立即收尾结束，不要用 sleep 或循环轮询等待进展，后续由成员的消息唤醒你。',
    '',
    '第 2 步（由 spec 执行）：调用 op_spec_freeze（优先使用 MCP 工具），传入下面给定的 contract、goldenReference、testCases（不要改写或用占位符）；确认返回 ok=true 且 version>=1 后，调用 team_send 发给 coder-1（to: ["coder-1"]），正文说明已冻结的 spec version 并传达“第 3 步要求”。',
    '',
    '第 3 步（由 coder-1 执行）：始终在自己被分配的独立 worktree 中操作，不要修改共享根目录。依次调用：op_init_workspace（生成骨架即可）；ascend_build（确认 ok=true）；ascend_verify（fidelityTier 使用 "r2_full"，确认 ok=true、verifyOk=true、antiCheatClean=true，并记录 candidateId）；ascend_profile（带 hypothesis: "VectorAdd baseline vectorized kernel on mock NPU"，确认 ok=true 并记录 medianLatencyUs）。完成后调用 team_send 发给 verifier（to: ["verifier"]），正文包含 candidateId、specVersion、verifyOk、antiCheatClean、medianLatencyUs，并传达“第 4 步要求”。',
    '',
    '第 4 步（由 verifier 执行）：先调用 op_leaderboard 检查榜单，再调用 op_deliver（传入上一步得到的 candidateId）完成权威交付；这两步必须直接使用 MCP 工具（工具名形如 mcp__multiops_*__op_leaderboard 与 mcp__multiops_*__op_deliver；若当前工具列表里未显示，可用 ToolSearch 加载后再调用），禁止改用 shell/CLI 代替，只有 MCP 工具不可用或调用报错时才回退到 CLI 命令。确认 op_deliver 返回 ok=true 且 delivered=true 后，用 team_post 在公共留言板向用户汇报，正文以 @user 开头并包含 candidateId、specVersion、deliveryDir。',
    '',
    '推进要求：严格按顺序唤醒下一棒，不要空转等待，不要重复冻结 spec，不要刷屏；若某个门禁报错，请读取错误信息并修正后重试，仍无法通过时向用户说明。全部完成后 coordinator 可向用户做一次简洁总结。',
    '',
    formatFrozenMaterials(contract, goldenReference, testCases),
  ].join('\n');
}

function buildRealVectorAddInstruction(taskId, language, options = {}) {
  const { contract, goldenReference, testCases } = buildVectorAddMaterials(taskId, {
    normalShape: options.normalShape ?? [16, 1024],
    tailShape: options.tailShape ?? [7, 257],
    normalCaseId: 'c0_normal_16x1024',
    tailCaseId: 'c1_tail_7x257',
  });
  const template = options.template ?? 'forgekernel-whitebox';
  const templateNote =
    template === 'forgekernel-whitebox'
      ? '本次使用 forgekernel-whitebox 明盒模板：保留 M0 架构优先与反作弊门禁；禁止读取或抄袭 frozen/golden_reference.py，禁止调用 aclnn/torch_npu 等外部算子；可正常读取自己 worktree 内的源码。'
      : '本次使用 standard-operator 模板：禁止读取或抄袭 frozen/golden_reference.py，禁止调用 aclnn/torch_npu 等外部算子。';
  // NOTE: only @coordinator is mentioned here so the router wakes only the
  // coordinator on the first hop; downstream handoffs come from the members themselves.
  return [
    '@coordinator 请统筹本次全真端到端 VectorAdd 交付（真实 Agent Mesh + 真实 CLI Harness + 真实 Ascend910B3 NPU，零 mock）。请严格按下面 4 步推动成员协作。',
    '',
    `团队固定成员：coordinator（你）、spec（规格设计）、coder-1（算子实现，独立 worktree）、verifier（验收审计，可执行权威交付）。内核语言：${language}；模板：${template}。`,
    '',
    '工具约定：优先使用原生 MCP 工具 team_* / op_* / ascend_*；只有当 MCP 工具确实不可用时，才使用 shell 回退命令（例如 `node "$MULTIOPS_CLI_PATH" team <action> --json`，环境变量已注入）。',
    '消息约定：请用 team_send 发定向消息；要唤醒下一棒成员，必须把对方 agentId 放入 team_send 的 to 数组（如 to: ["spec"]）。过程同步一律用 team_send 定向发送，避免用 team_post 并在正文里 @ 其他成员造成循环唤醒；只有在最终向用户汇报时才用 team_post 并在正文开头写 @user（且不要 @ 其他成员）。',
    templateNote,
    '',
    '第 1 步（由你 coordinator 执行）：',
    '  1a. 先在公共板（team_post）公布 FP16 VectorAdd 的 MFU / MBU Roofline 上限：目标芯片 Ascend910B3（20 Cube / 40 Vector），平台峰值参数 FP16 算力 320 TFLOPS（3.2e14 ops/s）、HBM 峰值带宽 1.6 TB/s（1.6e12 B/s）。基于下方 contract 的主用例 [16, 1024] 的 theoreticalCost（FLOPs 与最小 GM 读写字节数），明确写出 FLOPs、最小 GM Bytes、算术强度 AI = FLOPs / Bytes、Compute-bound / Memory-bound 判定、理论计算下界 t_compute_floor、访存下界 t_mem_floor 与总下界 t_floor_us = max(t_compute_floor, t_mem_floor)。注意：这条公共板正文不要使用 @ 符号提及任何其他成员（只写普通文本），以免提前唤醒其他成员。',
    '  1b. 然后用 team_send 发给 spec（to: ["spec"]），正文原样包含下面的“规格冻结材料”和“第 2 步要求”，要求 spec 调用 op_spec_freeze 冻结规格，冻结成功后立即用 team_send 通知 coder-1 并继续第 3 步。发出后本轮立即收尾结束，不要用 sleep 或循环轮询等待进展，后续由成员的消息唤醒你。',
    '',
    '第 2 步（由 spec 执行）：调用 op_spec_freeze（优先使用 MCP 工具），传入下面给定的 contract、goldenReference、testCases（不要改写或用占位符）；确认返回 ok=true 且 version>=1 后，调用 team_send 发给 coder-1（to: ["coder-1"]），正文说明已冻结的 spec version、告知公共板上 coordinator 公布的 Roofline 上限，并传达“第 3 步要求”。不要用 team_post @ 其他成员，避免循环唤醒。',
    '',
    '第 3 步（由 coder-1 执行）：始终在自己被分配的独立 worktree 中操作，不要修改共享根目录或 frozen 目录。依次调用：',
    '  3a. op_init_workspace（overwrite 默认 true），检查生成的 op_kernel/vector_add_kernel.cpp 与 op_host/bench_main.cpp 是否已正确实现 FP16 VectorAdd（z = x + y，含 [7, 257] 尾块安全搬运）；如脚手架已满足契约可直接使用，如需修正可编辑自己 worktree 内的源码（严禁读取或修改 frozen/golden_reference.py）。',
    '  3b. ascend_build（建议传 timeoutMs: 600000），确认 ok=true；若编译失败，读取 diagnostics/rawLog 修正源码后重试。',
    '  3c. ascend_verify（fidelityTier: "r2_full"，timeoutMs: 900000，hypothesis: "VectorAdd FP16 elementwise add on Ascend910B3 NPU"），确认 ok=true、verifyOk=true、antiCheatClean=true，记录 candidateId、双黄金精度（RMSE / maxRel）与 msSanitizer（0 error）结果；失败时按 diagnostics/rawLog 修复后重试。',
    '  3d. ascend_profile（candidateId 使用上一步的候选，timeoutMs: 900000，hypothesis 同上），确认 ok=true，记录 medianLatencyUs、bottleneckType、roofline 与 msprof 指标；对照 coordinator 公布的 Roofline 上限计算实测 MFU% / MBU% 及与 t_floor_us 的剩余空间。',
    '  3e. 完成后调用 team_send 发给 verifier（to: ["verifier"]），正文包含 candidateId、specVersion、verifyOk、antiCheatClean、medianLatencyUs、MFU%/MBU% 与 Roofline 对照结论，并传达“第 4 步要求”。',
    '',
    '第 4 步（由 verifier 执行）：先调用 op_leaderboard 检查榜单，再调用 op_deliver（传入上一步得到的 candidateId）完成权威交付；这两步必须直接使用 MCP 工具（工具名形如 mcp__multiops_*__op_leaderboard 与 mcp__multiops_*__op_deliver；若当前工具列表里未显示，可用 ToolSearch 加载后再调用），禁止改用 shell/CLI 代替，只有 MCP 工具不可用或调用报错时才回退到 CLI 命令。确认 op_deliver 返回 ok=true 且 delivered=true 后，用 team_post 在公共留言板向用户汇报，正文以 @user 开头并包含 candidateId、specVersion、deliveryDir、medianLatencyUs、精度/msSanitizer 与 Roofline 对照结论；正文不要 @ 其他成员（避免再次唤醒 spec/coder-1/coordinator）。',
    '',
    '推进要求：严格按顺序唤醒下一棒，不要空转等待，不要重复冻结 spec，不要刷屏；若某个门禁报错，请读取错误信息并修正后重试，仍无法通过时向用户说明。全部完成后 coordinator 可向用户做一次简洁总结。',
    '',
    formatFrozenMaterials(contract, goldenReference, testCases),
  ].join('\n');
}

function normalizePathForCompare(target) {
  let resolved = path.resolve(String(target).replace(/\//g, path.sep));
  try {
    // Git may report the long form of Windows 8.3 paths (or vice versa); compare canonical paths.
    resolved = fsSync.realpathSync.native(resolved);
  } catch {
    // Path may not exist yet; fall back to the lexical form.
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function inspectWorktree(workspaceDir, coder1) {
  const result = {
    memberWorktreeRelative: null,
    branchId: coder1?.branchId ?? null,
    pathExists: false,
    hasGitMarker: false,
    listedByGitWorktree: false,
    branchListed: false,
    independentFromWorkspace: false,
  };
  if (!coder1?.worktreePath) return result;
  const worktreePath = coder1.worktreePath;
  result.memberWorktreeRelative = path.relative(workspaceDir, worktreePath) || '.';
  try {
    const stat = await fs.stat(worktreePath);
    result.pathExists = stat.isDirectory();
  } catch {
    result.pathExists = false;
  }
  try {
    const gitMarker = await fs.stat(path.join(worktreePath, '.git'));
    result.hasGitMarker = Boolean(gitMarker.isFile() || gitMarker.isDirectory());
  } catch {
    result.hasGitMarker = false;
  }
  try {
    const porcelain = await runGit(['worktree', 'list', '--porcelain'], workspaceDir);
    const worktreeEntries = [];
    const branchEntries = [];
    for (const line of porcelain.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) worktreeEntries.push(line.slice('worktree '.length).trim());
      if (line.startsWith('branch ')) branchEntries.push(line.slice('branch '.length).trim());
    }
    const targetNorm = normalizePathForCompare(worktreePath);
    result.listedByGitWorktree = worktreeEntries.some(
      (entry) => normalizePathForCompare(entry) === targetNorm,
    );
    if (result.branchId) {
      result.branchListed = branchEntries.includes(`refs/heads/${result.branchId}`);
    } else {
      result.branchListed = true;
    }
  } catch {
    // leave false
  }
  result.independentFromWorkspace =
    normalizePathForCompare(worktreePath) !== normalizePathForCompare(workspaceDir);
  return result;
}

const SHELL_TOOL_RE = /^(bash|shell|powershell|pwsh|cmd|exec_command|run_shell_command|run_shell|terminal|execute)$/i;
const CLI_CMD_RE =
  /\bteam\s+(roster|post|send|read|status|spawn|stop|ask-human|switch-model)\b|MULTIOPS_CLI_PATH|\/team-api\/|\bcli\.js\b(?=[\s\S]*\bteam\b)|\bmultiops\s+team\b|\bteam_(roster|post|send|read|status|spawn|stop|ask_human|switch_model)\b/;

function classifyToolCall(toolName, argsText) {
  const text = String(argsText ?? '');
  if (/^mcp__/i.test(toolName)) return 'mcp';
  if (/^(team_|op_|ascend_)/.test(toolName)) return 'mcp';
  if (/multiops[A-Za-z0-9_-]*__(team_|op_|ascend_)/i.test(toolName)) return 'mcp';
  if (SHELL_TOOL_RE.test(toolName) || /(bash|shell|exec|terminal)/i.test(toolName)) {
    if (CLI_CMD_RE.test(text)) return 'cli';
    return 'other';
  }
  return 'other';
}

async function readTranscriptEvidence(sessionsDir, sanitize = redactSecrets) {
  const evidence = {
    files: [],
    agents: {},
    toolCalls: [],
    toolResults: [],
    parseErrors: 0,
  };
  let entries = [];
  try {
    entries = await fs.readdir(sessionsDir, { withFileTypes: true });
  } catch {
    return evidence;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
    evidence.files.push(entry.name);
    let raw = '';
    try {
      raw = await fs.readFile(path.join(sessionsDir, entry.name), 'utf8');
    } catch {
      continue;
    }
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        evidence.parseErrors += 1;
        continue;
      }
      const meta = record.meta && typeof record.meta === 'object' ? record.meta : {};
      const role = typeof record.role === 'string' ? record.role : '';
      const agentId =
        typeof meta.meshAgentId === 'string'
          ? meta.meshAgentId
          : role.startsWith('mesh:')
            ? role.slice('mesh:'.length)
            : undefined;
      if (!agentId) continue;
      const agent = (evidence.agents[agentId] ??= {
        entries: 0,
        providerSessionIds: [],
        toolCalls: [],
        toolResults: [],
        terminalStatuses: [],
        assistantTextTail: '',
        runtimeRequests: [],
        usage: null,
      });
      agent.entries += 1;
      if (typeof meta.providerSessionId === 'string' && meta.providerSessionId.length > 0) {
        if (!agent.providerSessionIds.includes(meta.providerSessionId)) {
          agent.providerSessionIds.push(meta.providerSessionId);
        }
      }
      if (record.kind === 'tool_started') {
        const toolName = String(meta.toolName ?? 'unknown');
        const argsSummary = String(meta.argsSummary ?? record.content ?? '');
        const call = {
          agentId,
          toolName,
          callId: typeof meta.callId === 'string' ? meta.callId : null,
          argsSummary: sanitize(argsSummary).slice(0, 1200),
          channel: classifyToolCall(toolName, argsSummary),
        };
        agent.toolCalls.push(call);
        evidence.toolCalls.push(call);
      } else if (record.kind === 'tool_finished') {
        const resultSummary = sanitize(
          String(meta.resultSummary ?? record.content ?? ''),
        ).slice(0, 2000);
        const call = agent.toolCalls.find(
          (entry) => !entry.callId || !meta.callId || entry.callId === meta.callId,
        );
        const result = {
          agentId,
          toolName: call?.toolName ?? null,
          callId: typeof meta.callId === 'string' ? meta.callId : null,
          ok: meta.ok !== false,
          durationMs: typeof meta.durationMs === 'number' ? meta.durationMs : null,
          resultSummary,
        };
        agent.toolResults.push(result);
        evidence.toolResults.push(result);
      } else if (record.kind === 'usage') {
        agent.usage = {
          inputTokens: typeof meta.inputTokens === 'number' ? meta.inputTokens : null,
          outputTokens: typeof meta.outputTokens === 'number' ? meta.outputTokens : null,
          cachedTokens: typeof meta.cachedTokens === 'number' ? meta.cachedTokens : null,
        };
      } else if (record.kind === 'assistant_text' && typeof record.content === 'string') {
        agent.assistantTextTail = (
          agent.assistantTextTail + (agent.assistantTextTail ? '\n' : '') + record.content
        ).slice(-1200);
      } else if (record.kind === 'status' && meta.eventType === 'turn.terminal') {
        agent.terminalStatuses.push({
          status: meta.status ?? 'unknown',
          errorCode: meta.errorCode ?? null,
        });
      } else if (record.kind === 'runtime_request') {
        agent.runtimeRequests.push({
          requestKind: meta.requestKind ?? null,
          content: sanitize(String(record.content ?? '')).slice(0, 400),
        });
      }
    }
  }
  return evidence;
}

function summarizeCandidates(candidates) {
  return (candidates ?? []).map((candidate) => ({
    candidateId: candidate.candidateId,
    agentId: candidate.agentId,
    specVersion: candidate.specVersion,
    buildOk: candidate.buildOk,
    verifyOk: candidate.verifyOk,
    antiCheatClean: candidate.antiCheatClean,
    medianLatencyUs: candidate.medianLatencyUs ?? null,
    speedupVsBase: candidate.speedupVsBase ?? null,
    ratioVsSealedRef: candidate.ratioVsSealedRef ?? null,
    bottleneckType: candidate.bottleneckType ?? null,
    hypothesis: candidate.hypothesis ?? null,
    iterationLayer: candidate.iterationLayer ?? null,
    parentCandidateId: candidate.parentCandidateId ?? null,
    fidelityTier: candidate.fidelityTier ?? null,
    statusTag: candidate.statusTag ?? null,
    verificationEvidence: candidate.verificationEvidence ?? null,
    createdAt: candidate.createdAt,
  }));
}

async function runAttempt(opts, harnessId, log) {
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const timeoutMs = opts.timeoutSec * 1000;
  const baseTempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-mesh-smoke-'));
  const homeDir = path.join(baseTempDir, 'home');
  const workspaceDir = path.join(baseTempDir, 'workspace');
  const sanitize = createRedactor([
    [baseTempDir, '<tmp>'],
    ...(opts.sshTarget ? [[opts.sshTarget, '<ssh-target>']] : []),
  ]);
  const taskId = `mesh-smoke-${Date.now().toString(36)}`;
  const sessionsDir = path.join(homeDir, 'tasks', taskId, 'sessions');
  const deliveryReportPath = path.join(homeDir, 'tasks', taskId, 'delivery', 'verification_report.json');

  const report = {
    schemaVersion: '1.0',
    kind: 'mesh_real_harness_smoke',
    ok: false,
    outcome: 'failed',
    startedAt,
    durationMs: 0,
    harness: harnessId,
    model: opts.model ?? null,
    requestedModel: opts.model ?? null,
    language: opts.language,
    toolchain: opts.toolchain ?? 'mock',
    template: opts.template ?? 'standard-operator',
    scenario: opts.scenario ?? 'smoke',
    sshTargetProvided: Boolean(opts.sshTarget),
    timeoutSec: opts.timeoutSec,
    taskId,
    availableHarnesses: [],
    harnessInfo: null,
    checks: {},
    members: [],
    spec: null,
    candidates: [],
    delivery: null,
    resumeProbe: null,
    channels: {
      mcp: {
        hit: false,
        callCount: 0,
        toolNames: [],
        bareToolNames: [],
        families: { team: [], op: [], ascend: [] },
        perMember: {},
      },
      cli: { hit: false, callCount: 0, toolNames: [], invocations: [], perMember: {} },
      otherToolNames: [],
    },
    errors: [],
    daemonLogTail: [],
  };

  let daemon;
  let ws;
  let availabilityFailure = false;
  let availabilityReason;
  let rpc;
  const meshEvents = [];
  const wakeups = [];
  let gateDeliveredEvent;
  let ragRecordedEvent;
  const messageEvents = [];
  const memberEventStates = new Map();
  const transcript = { sessionsDir };

  try {
    log(`creating temp git workspace for task ${taskId}`);
    await fs.mkdir(homeDir, { recursive: true });
    await initTempGitWorkspace(workspaceDir);

    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/ws`;
    report.daemon = { port, httpUrl: baseUrl, wsUrl };
    daemon = startDaemon({
      homeDir,
      port,
      log,
      toolchain: opts.toolchain ?? 'mock',
      ssh: {
        sshTarget: opts.sshTarget,
        sshRemoteRoot: opts.sshRemoteRoot,
        cannEnv: opts.cannEnv,
        npuArch: opts.npuArch,
        socVersion: opts.socVersion,
        cannVersion: opts.cannVersion,
        pythonBin: opts.pythonBin,
        npuDevices: opts.npuDevices,
      },
    });
    await waitForDaemonReady(baseUrl, daemon);
    rpc = createRpcClient(baseUrl);

    let wsClosed = false;
    ws = await connectWs(wsUrl, {
      onMessage(message) {
        if (message?.method !== 'event.mesh') return;
        const params = message.params;
        if (!params || params.projectId !== taskId) return;
        const event = params.event;
        if (!event || typeof event !== 'object') return;
        meshEvents.push(event);
        if (event.kind === 'member.updated') {
          const key = event.member.agentId;
          const prev = event.previousState ?? memberEventStates.get(key);
          memberEventStates.set(key, event.member.state);
          if (prev !== event.member.state) {
            log(`member @${key}: ${prev ?? '?'} -> ${event.member.state}`);
          }
        } else if (event.kind === 'router.wakeup_started') {
          wakeups.push({ agentId: event.agentId, event: 'started' });
          log(`wakeup started @${event.agentId}`);
        } else if (event.kind === 'router.wakeup_completed') {
          wakeups.push({
            agentId: event.agentId,
            event: 'completed',
            outcome: event.outcome,
            providerSessionId: event.providerSessionId ?? null,
            error: event.error ?? null,
          });
          log(
            `wakeup completed @${event.agentId}: outcome=${event.outcome}` +
              (event.providerSessionId ? ` session=${event.providerSessionId}` : '') +
              (event.error ? ` error=${previewText(event.error, 160)}` : ''),
          );
        } else if (event.kind === 'message.posted') {
          const msg = event.message;
          if (msg) {
            messageEvents.push(msg);
            log(
              `message #${msg.seq} @${msg.fromAgentId} -> ${(msg.toAgentIds ?? []).join(',')}: ` +
                `${previewText(msg.subject ?? msg.body, 100)}`,
            );
          }
        } else if (event.kind === 'gate.delivered') {
          gateDeliveredEvent = event;
          log(
            `GATE DELIVERED candidate=${event.candidateId} specVersion=${event.specVersion} agent=@${event.agentId}`,
          );
        } else if (event.kind === 'gate.rag_recorded') {
          ragRecordedEvent = event;
          log(`RAG recorded collection=${event.collection} doc=${event.docId}`);
        }
      },
      onError(err) {
        if (!wsClosed) {
          report.errors.push(
            `websocket error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      },
    });

    const systemInfo = await rpc.call('system.info', {});
    const detectedHarnesses = Array.isArray(systemInfo?.detectedHarnesses)
      ? systemInfo.detectedHarnesses
      : [];
    report.availableHarnesses = detectedHarnesses
      .filter((item) => item?.available === true)
      .map((item) => item.profileId);
    let harnessInfo = detectedHarnesses.find((item) => item?.profileId === harnessId);
    if (!harnessInfo || harnessInfo.available !== true) {
      try {
        const refreshed = await rpc.call('system.refreshHarnesses', {});
        const refreshedHarnesses = Array.isArray(refreshed?.detectedHarnesses)
          ? refreshed.detectedHarnesses
          : [];
        report.availableHarnesses = refreshedHarnesses
          .filter((item) => item?.available === true)
          .map((item) => item.profileId);
        harnessInfo = refreshedHarnesses.find((item) => item?.profileId === harnessId);
      } catch (err) {
        report.errors.push(
          `system.refreshHarnesses failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    report.harnessInfo = harnessInfo
      ? {
          profileId: harnessInfo.profileId,
          available: harnessInfo.available === true,
          protocolDriver: harnessInfo.protocolDriver ?? null,
          defaultModel: harnessInfo.defaultModel ?? null,
          statusMessage: harnessInfo.statusMessage ?? null,
        }
      : null;
    report.model = opts.model ?? harnessInfo?.defaultModel ?? null;
    if (!harnessInfo || harnessInfo.available !== true) {
      report.outcome = 'unavailable';
      report.errors.push(
        `harness "${harnessId}" is not available (available: ${report.availableHarnesses.join(', ') || 'none'})`,
      );
      availabilityFailure = true;
      availabilityReason = `harness "${harnessId}" not detected as available`;
      return { status: 'unavailable', availabilityFailure, reason: availabilityReason, report };
    }

    const roleBindings = ROLE_BINDINGS.map((role) => ({
      role,
      instanceId: `smoke-${harnessId}-${role}`,
      presetId: harnessId,
      ...(opts.model ? { model: opts.model } : {}),
    }));
    log(`creating mesh task with harness=${harnessId}${opts.model ? ` model=${opts.model}` : ''}`);
    await rpc.call('task.create', {
      taskId,
      operatorName: 'VectorAdd',
      requirementPrompt:
        (opts.scenario ?? 'smoke') === 'real-vectoradd'
          ? '全真端到端 VectorAdd 交付：真实 Agent Mesh + 真实 CLI Harness + 真实 Ascend910B3 NPU，先估算 MFU/MBU Roofline，再冻结最小规格、实现、验证、剖析并完成权威交付。'
          : '真实 CLI Harness Agent Mesh 端到端冒烟：冻结 VectorAdd 最小规格、实现、验证、剖析并完成权威交付。',
      executionMode: 'mesh',
      meshTemplate: opts.template ?? 'standard-operator',
      kernelLanguage: opts.language,
      workspaceDir,
      enableRag: true,
      roleBindings,
    });

    const seededSnapshot = await rpc.call('mesh.snapshot', { projectId: taskId });
    const seededMembers = Array.isArray(seededSnapshot?.members) ? seededSnapshot.members : [];
    const seededIds = seededMembers.map((member) => member.agentId);
    const defaultRosterSeeded = MEMBER_IDS.every((id) => seededIds.includes(id));
    const coder1 = seededMembers.find((member) => member.agentId === 'coder-1');
    const worktreeInspection = await inspectWorktree(workspaceDir, coder1);
    const independentWorktreeCreated =
      worktreeInspection.pathExists &&
      worktreeInspection.hasGitMarker &&
      worktreeInspection.listedByGitWorktree &&
      worktreeInspection.independentFromWorkspace;
    log(
      `seeded members=[${seededIds.join(',')}] worktree=${worktreeInspection.memberWorktreeRelative ?? 'n/a'} ` +
        `independent=${independentWorktreeCreated}`,
    );

    const instruction = buildUserInstruction(taskId, opts.language, {
      scenario: opts.scenario ?? 'smoke',
      template: opts.template ?? 'standard-operator',
    });
    log(`posting end-to-end user instruction (${instruction.length} chars)`);
    await rpc.call('mesh.post', {
      projectId: taskId,
      fromAgentId: 'user',
      channel: 'board',
      subject:
        (opts.scenario ?? 'smoke') === 'real-vectoradd'
          ? '全真端到端：VectorAdd 交付（真实 Agent Mesh + 真实 CLI + 真实 NPU）'
          : '端到端冒烟：VectorAdd 交付（真实 CLI Harness）',
      body: instruction,
    });

    const deadline = startedAtMs + timeoutMs;
    let latestSnapshot = seededSnapshot;
    let seenMessageSeq =
      Math.max(0, ...(seededSnapshot?.messages ?? []).map((message) => message.seq ?? 0));
    let lastSeenSpecVersion = latestSnapshot?.latestSpecVersion?.version ?? null;
    let lastCandidateCount = latestSnapshot?.candidates?.length ?? 0;
    let lastProgressAt = Date.now();
    let gateDelivered = false;
    let idleSince = Date.now();

    while (Date.now() < deadline) {
      await sleep(POLL_INTERVAL_MS);
      let snapshot;
      try {
        snapshot = await rpc.call('mesh.snapshot', { projectId: taskId });
      } catch (err) {
        report.errors.push(
          `mesh.snapshot poll failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }
      latestSnapshot = snapshot;
      const members = Array.isArray(snapshot.members) ? snapshot.members : [];
      const messages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
      const memberStates = members
        .map((member) => `${member.agentId}=${member.state}${member.unreadCount ? `(${member.unreadCount})` : ''}`)
        .join(' ');
      const specVersion = snapshot.latestSpecVersion?.version ?? null;
      const candidateCount = Array.isArray(snapshot.candidates) ? snapshot.candidates.length : 0;
      const deliveredBySnapshot = messages.some(
        (message) => message.subject === '权威交付完成' || message.fromAgentId === 'verifier' && String(message.body ?? '').startsWith('@user 交付完成'),
      );
      log(
        `poll: members[${memberStates}] msgs=${snapshot.nextSeq ? snapshot.nextSeq - 1 : messages.length} ` +
          `spec=${specVersion ? `v${specVersion}` : '-'} candidates=${candidateCount} ` +
          `rag=${(snapshot.recentRagEvents ?? []).length} delivered=${gateDelivered || deliveredBySnapshot}`,
      );

      for (const message of messages) {
        if ((message.seq ?? 0) > seenMessageSeq) {
          seenMessageSeq = Math.max(seenMessageSeq, message.seq ?? 0);
          lastProgressAt = Date.now();
          log(
            `board #${message.seq} @${message.fromAgentId} -> ${(message.toAgentIds ?? []).join(',')}: ` +
              `${previewText(message.subject ?? message.body, 100)}`,
          );
        }
      }
      if (specVersion !== null && specVersion !== lastSeenSpecVersion) {
        lastSeenSpecVersion = specVersion;
        lastProgressAt = Date.now();
        log(`spec frozen: v${specVersion}`);
      }
      if (candidateCount !== lastCandidateCount) {
        lastCandidateCount = candidateCount;
        lastProgressAt = Date.now();
        log(`candidate count: ${candidateCount}`);
      }

      const hasWorking = members.some((member) => member.state === 'working');
      const hasUnread = members.some((member) => (member.unreadCount ?? 0) > 0);
      if (hasWorking || hasUnread) {
        idleSince = Date.now();
      } else if (Date.now() - lastProgressAt >= STALL_IDLE_MS && gateDeliveredEvent) {
        break;
      } else if (
        Date.now() - lastProgressAt >= STALL_IDLE_MS &&
        wakeups.some((entry) => entry.event === 'completed') &&
        !hasWorking &&
        !hasUnread
      ) {
        log('no active wakeups or unread messages for a while; stopping poll loop as stalled');
        report.errors.push(
          `stalled: no delivery after ${STALL_IDLE_MS}ms of idle members (wakeups=${wakeups.length})`,
        );
        break;
      }
      if (hasWorking || hasUnread) idleSince = Date.now();

      const reportFileExistsNow = fsSync.existsSync(deliveryReportPath);
      if (gateDeliveredEvent || deliveredBySnapshot || reportFileExistsNow) {
        gateDelivered = Boolean(gateDeliveredEvent || deliveredBySnapshot || reportFileExistsNow);
        log('delivery observed; letting trailing events flush');
        await sleep(1500);
        break;
      }
    }

    if (!gateDelivered && Date.now() >= deadline) {
      report.errors.push(`timeout after ${opts.timeoutSec}s waiting for gate.delivered`);
    }

    // Second-turn resume probe on the coordinator (read_only + providerSessionId write-back).
    const resumeProbe = {
      tested: false,
      agentId: 'coordinator',
      skippedReason: null,
      firstProviderSessionId: null,
      priorCoordinatorCompletions: 0,
      secondTurnStarted: false,
      secondTurnCompleted: false,
      secondTurnOutcome: null,
      providerSessionIdAfter: null,
      error: null,
    };
    const coordinatorCompleted = () =>
      wakeups.filter((entry) => entry.agentId === 'coordinator' && entry.event === 'completed');
    const waitForCoordinatorIdle = async (timeoutMs) => {
      const end = Date.now() + timeoutMs;
      let snap = null;
      while (Date.now() < end) {
        snap = await rpc.call('mesh.snapshot', { projectId: taskId }).catch(() => null);
        const current = snap?.members?.find((member) => member.agentId === 'coordinator');
        const startedCount = wakeups.filter(
          (entry) => entry.agentId === 'coordinator' && entry.event === 'started',
        ).length;
        const completedCount = coordinatorCompleted().length;
        if (current && current.state !== 'working' && startedCount <= completedCount) {
          return { snapshot: snap, coordinator: current };
        }
        await sleep(1000);
      }
      return {
        snapshot: snap,
        coordinator: snap?.members?.find((member) => member.agentId === 'coordinator'),
      };
    };
    try {
      // Wait for the coordinator's first turn to finish so providerSessionId is persisted.
      const firstTurnDeadline = Date.now() + 60000;
      while (Date.now() < firstTurnDeadline && coordinatorCompleted().length === 0) {
        await sleep(1000);
      }
      const idle = await waitForCoordinatorIdle(30000);
      resumeProbe.firstProviderSessionId = idle.coordinator?.providerSessionId ?? null;
      resumeProbe.priorCoordinatorCompletions = coordinatorCompleted().length;
      const remainingMs = deadline - Date.now();
      if (!idle.coordinator?.providerSessionId) {
        resumeProbe.skippedReason =
          idle.coordinator?.state === 'working'
            ? 'coordinator still working after wait; providerSessionId not yet persisted'
            : 'coordinator has no providerSessionId after first turn';
      } else if (remainingMs < 8000) {
        resumeProbe.skippedReason = 'insufficient time remaining';
      } else {
        resumeProbe.tested = true;
        const wakeupsBefore = wakeups.length;
        log(
          `resume probe: posting second turn for @coordinator (session=${idle.coordinator.providerSessionId})`,
        );
        await rpc.call('mesh.post', {
          projectId: taskId,
          fromAgentId: 'user',
          channel: 'board',
          subject: '交付确认（多轮续跑探针）',
          body:
            '@coordinator 交付门禁记录已收到。请只做一个简短的只读确认：不要调用 op_spec_freeze / ascend_* / op_deliver，不要修改任何文件，也不要用 sleep 等待；直接用 team_post 向用户汇报一句话确认当前交付状态，然后结束本轮。',
        });
        const probeDeadline = Math.min(deadline + 60000, Date.now() + 60000);
        while (Date.now() < probeDeadline) {
          await sleep(1500);
          const slice = wakeups.slice(wakeupsBefore);
          const startedIndex = slice.findIndex(
            (entry) => entry.agentId === 'coordinator' && entry.event === 'started',
          );
          if (startedIndex >= 0) {
            resumeProbe.secondTurnStarted = true;
            const completedEntry = slice
              .slice(startedIndex + 1)
              .find((entry) => entry.agentId === 'coordinator' && entry.event === 'completed');
            if (completedEntry) {
              resumeProbe.secondTurnCompleted = true;
              resumeProbe.secondTurnOutcome = completedEntry.outcome ?? null;
              resumeProbe.providerSessionIdAfter = completedEntry.providerSessionId ?? null;
              resumeProbe.error = completedEntry.error ?? null;
              break;
            }
          }
          const snap = await rpc.call('mesh.snapshot', { projectId: taskId }).catch(() => null);
          const current = snap?.members?.find((member) => member.agentId === 'coordinator');
          if (current?.state === 'error' && resumeProbe.secondTurnStarted) {
            resumeProbe.secondTurnOutcome = 'error';
            resumeProbe.providerSessionIdAfter = current.providerSessionId ?? null;
            break;
          }
        }
        if (resumeProbe.tested && !resumeProbe.secondTurnCompleted) {
          if (!resumeProbe.secondTurnStarted) {
            resumeProbe.skippedReason = 'second turn never started';
          } else if (!resumeProbe.error) {
            resumeProbe.error = 'second turn did not complete before probe timeout';
          }
        }
        if (resumeProbe.tested && resumeProbe.secondTurnCompleted) {
          log(
            `resume probe completed: outcome=${resumeProbe.secondTurnOutcome} ` +
              `session=${resumeProbe.providerSessionIdAfter ?? 'none'}`,
          );
        }
      }
    } catch (err) {
      resumeProbe.error = err instanceof Error ? err.message : String(err);
      report.errors.push(`resume probe failed: ${resumeProbe.error}`);
    }
    if (resumeProbe.tested && resumeProbe.error) {
      report.errors.push(`multi-turn resume probe: ${resumeProbe.error}`);
    }
    report.resumeProbe = resumeProbe;

    // Give transcripts a moment to flush after the last turn.
    await sleep(800);
    let finalSnapshot;
    try {
      finalSnapshot = await rpc.call('mesh.snapshot', { projectId: taskId, limit: 500 });
    } catch {
      finalSnapshot = latestSnapshot;
    }
    const finalMembers = Array.isArray(finalSnapshot?.members) ? finalSnapshot.members : [];
    const finalMessages = Array.isArray(finalSnapshot?.messages) ? finalSnapshot.messages : [];
    const finalCandidates = Array.isArray(finalSnapshot?.candidates)
      ? finalSnapshot.candidates
      : [];
    const latestSpec = finalSnapshot?.latestSpecVersion ?? null;

    transcript.evidence = await readTranscriptEvidence(sessionsDir, sanitize);
    delete transcript.sessionsDir;
    transcript.evidenceByAgent = transcript.evidence.agents || {};
    const transcriptToolCalls = transcript.evidence.toolCalls || [];

    const mcpCalls = transcriptToolCalls.filter((call) => call.channel === 'mcp');
    const cliCalls = transcriptToolCalls.filter((call) => call.channel === 'cli');
    const toolNames = [...new Set(transcriptToolCalls.map((call) => call.toolName))];
    const mcpToolNames = [...new Set(mcpCalls.map((call) => call.toolName))];
    const cliToolNames = [...new Set(cliCalls.map((call) => call.toolName))];
    const perMember = (calls) => {
      const out = {};
      for (const call of calls) {
        (out[call.agentId] ??= []).push(call.toolName);
      }
      for (const key of Object.keys(out)) out[key] = [...new Set(out[key])];
      return out;
    };
    const bareMcpToolNames = [
      ...new Set(mcpCalls.map((call) => call.toolName.replace(/^mcp__.*?__/, ''))),
    ];
    report.toolResults = transcript.evidence.toolResults ?? [];
    report.channels = {
      mcp: {
        hit: mcpCalls.length > 0,
        callCount: mcpCalls.length,
        toolNames: mcpToolNames,
        bareToolNames: bareMcpToolNames,
        families: {
          team: bareMcpToolNames.filter((name) => name.startsWith('team_')),
          op: bareMcpToolNames.filter((name) => name.startsWith('op_')),
          ascend: bareMcpToolNames.filter((name) => name.startsWith('ascend_')),
        },
        perMember: perMember(mcpCalls),
      },
      cli: {
        hit: cliCalls.length > 0,
        callCount: cliCalls.length,
        toolNames: cliToolNames,
        perMember: perMember(cliCalls),
        invocations: cliCalls.slice(0, 40).map((call) => ({
          agentId: call.agentId,
          toolName: call.toolName,
          argsSummary: previewText(call.argsSummary, 400),
        })),
      },
      otherToolNames: toolNames.filter(
        (name) => !mcpToolNames.includes(name) && !cliToolNames.includes(name),
      ),
    };

    const membersReport = finalMembers.map((member) => {
      const agentTranscript = transcript.evidenceByAgent?.[member.agentId];
      const agentToolCalls = agentTranscript?.toolCalls ?? [];
      const agentMcp = agentToolCalls.filter((call) => call.channel === 'mcp');
      const agentCli = agentToolCalls.filter((call) => call.channel === 'cli');
      const wakeEntries = wakeups.filter((entry) => entry.agentId === member.agentId);
      const wakeStarted = wakeEntries.some((entry) => entry.event === 'started');
      const wakeCompleted = wakeEntries.filter((entry) => entry.event === 'completed');
      const memberUpdatedWorking = meshEvents.some(
        (event) =>
          event.kind === 'member.updated' &&
          event.member?.agentId === member.agentId &&
          event.member?.state === 'working',
      );
      const transcriptSessionIds = agentTranscript?.providerSessionIds ?? [];
      const providerSessionId =
        member.providerSessionId ??
        transcriptSessionIds[0] ??
        wakeCompleted.find((entry) => entry.providerSessionId)?.providerSessionId ??
        null;
      return {
        agentId: member.agentId,
        roleProfile: member.roleProfile ?? null,
        harnessPresetId: member.harnessPresetId,
        model: member.model ?? null,
        state: member.state,
        worktreeRelative: path.relative(workspaceDir, member.worktreePath) || '.',
        branchId: member.branchId ?? null,
        providerSessionId,
        woke:
          wakeStarted ||
          memberUpdatedWorking ||
          (agentTranscript?.entries ?? 0) > 0 ||
          Boolean(providerSessionId),
        wakeupStarts: wakeEntries.filter((entry) => entry.event === 'started').length,
        wakeupCompletions: wakeCompleted.map((entry) => ({
          outcome: entry.outcome ?? null,
          error: entry.error ? sanitize(entry.error) : null,
          providerSessionId: entry.providerSessionId ?? null,
        })),
        transcriptEntries: agentTranscript?.entries ?? 0,
        terminalStatuses: agentTranscript?.terminalStatuses ?? [],
        toolCallCount: agentToolCalls.length,
        mcpToolNames: [...new Set(agentMcp.map((call) => call.toolName))],
        cliToolNames: [...new Set(agentCli.map((call) => call.toolName))],
        runtimeRequests: agentTranscript?.runtimeRequests ?? [],
        assistantTextTail: agentTranscript?.assistantTextTail
          ? previewText(sanitize(agentTranscript.assistantTextTail), 600)
          : null,
      };
    });

    for (const member of membersReport) {
      for (const completion of member.wakeupCompletions) {
        if (completion.outcome && completion.outcome !== 'completed') {
          report.errors.push(
            `wakeup @${member.agentId} outcome=${completion.outcome}` +
              (completion.error ? `: ${completion.error}` : ''),
          );
        }
      }
      if (member.state === 'error' && member.wakeupCompletions.length === 0) {
        report.errors.push(`member @${member.agentId} ended in error state`);
      }
    }
    if (transcript.evidence.parseErrors > 0) {
      report.errors.push(`transcript parse errors: ${transcript.evidence.parseErrors}`);
    }

    const membersWoke = {};
    for (const id of MEMBER_IDS) {
      membersWoke[id] = Boolean(membersReport.find((member) => member.agentId === id)?.woke);
    }
    const providerSessionIds = {};
    for (const id of MEMBER_IDS) {
      providerSessionIds[id] =
        membersReport.find((member) => member.agentId === id)?.providerSessionId ?? null;
    }

    const candidateSummaries = summarizeCandidates(finalCandidates);
    const latestSpecVersionNumber = latestSpec?.version ?? null;
    const verifiedCandidate = finalCandidates.find(
      (candidate) =>
        candidate.verifyOk === true &&
        candidate.antiCheatClean === true &&
        candidate.buildOk === true &&
        (latestSpecVersionNumber === null || candidate.specVersion === latestSpecVersionNumber),
    );
    const profiledCandidate = finalCandidates.find(
      (candidate) => typeof candidate.medianLatencyUs === 'number' && candidate.medianLatencyUs > 0,
    );
    const deliveredCandidate = finalCandidates.find(
      (candidate) => candidate.statusTag === 'delivered',
    );
    const deliveredBoardMessage = finalMessages.find(
      (message) =>
        message.subject === '权威交付完成' ||
        (message.fromAgentId === 'verifier' && String(message.body ?? '').startsWith('@user 交付完成')),
    );
    const verificationReportExists = fsSync.existsSync(deliveryReportPath);
    let verificationReport = null;
    if (verificationReportExists) {
      try {
        const raw = JSON.parse(await fs.readFile(deliveryReportPath, 'utf8'));
        verificationReport = {
          kind: raw.kind ?? null,
          taskId: raw.taskId ?? null,
          operatorName: raw.operatorName ?? null,
          kernelLanguage: raw.kernelLanguage ?? null,
          specVersion: raw.specVersion ?? null,
          candidateId: raw.candidateId ?? null,
          deliveredByAgentId: raw.deliveredByAgentId ?? null,
          deliveredAt: raw.deliveredAt ?? null,
        };
      } catch (err) {
        report.errors.push(
          `failed to parse delivery verification report: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    const ragEvents = Array.isArray(finalSnapshot?.recentRagEvents)
      ? finalSnapshot.recentRagEvents
      : [];
    const ragRecorded = Boolean(ragRecordedEvent) || ragEvents.length > 0;
    const deliveryCompleted = Boolean(
      gateDeliveredEvent || deliveredBoardMessage || verificationReportExists,
    );
    const opDeliverCompleted = Boolean(
      (deliveredBoardMessage || gateDeliveredEvent) &&
        (deliveredCandidate || verificationReportExists || gateDeliveredEvent),
    );

    const hasMcpOrCliHit = mcpCalls.length > 0 || cliCalls.length > 0;
    const checks = {
      defaultRosterSeeded,
      independentWorktreeCreated,
      worktree: worktreeInspection,
      membersWoke,
      providerSessionIds,
      allMembersWoke: MEMBER_IDS.every((id) => membersWoke[id]),
      specFrozen: Boolean(latestSpec),
      verifiedCandidateProduced: Boolean(verifiedCandidate),
      profileRecorded: Boolean(profiledCandidate),
      ragRecorded,
      deliveryCompleted,
      gateDeliveredEventSeen: Boolean(gateDeliveredEvent),
      opDeliverCompleted,
      mcpChannelHit: mcpCalls.length > 0,
      cliChannelHit: cliCalls.length > 0,
      channelHit: hasMcpOrCliHit,
      multiTurnResumeOk:
        resumeProbe.tested && resumeProbe.secondTurnCompleted && resumeProbe.secondTurnOutcome === 'completed',
    };
    report.checks = checks;

    report.members = membersReport;
    report.spec = latestSpec
      ? {
          version: latestSpec.version,
          operatorName: latestSpec.operatorName ?? null,
          kernelLanguage: latestSpec.kernelLanguage ?? null,
          caseCount: latestSpec.caseCount ?? null,
          frozenAt: latestSpec.frozenAt ?? null,
          frozenByAgentId: latestSpec.frozenByAgentId ?? null,
        }
      : null;
    report.candidates = candidateSummaries;
    report.delivery = {
      gateDeliveredEvent: gateDeliveredEvent
        ? {
            candidateId: gateDeliveredEvent.candidateId,
            agentId: gateDeliveredEvent.agentId,
            specVersion: gateDeliveredEvent.specVersion,
            deliveryDirRelative: path.relative(baseTempDir, gateDeliveredEvent.deliveryDir ?? ''),
            exportedDirRelative: gateDeliveredEvent.exportedDir
              ? path.relative(baseTempDir, gateDeliveredEvent.exportedDir)
              : null,
          }
        : null,
      ragRecordedEvent: ragRecordedEvent
        ? {
            collection: ragRecordedEvent.collection,
            docId: ragRecordedEvent.docId,
            title: ragRecordedEvent.title,
            reason: ragRecordedEvent.reason,
            agentId: ragRecordedEvent.agentId,
            candidateId: ragRecordedEvent.candidateId ?? null,
          }
        : null,
      boardMessage: deliveredBoardMessage
        ? {
            seq: deliveredBoardMessage.seq,
            fromAgentId: deliveredBoardMessage.fromAgentId,
            subject: deliveredBoardMessage.subject ?? null,
            body: previewText(sanitize(deliveredBoardMessage.body), 400),
          }
        : null,
      verificationReportExists,
      verificationReport,
      deliveredCandidateId: deliveredCandidate?.candidateId ?? null,
      recentRagEventCount: ragEvents.length,
    };
    report.messages = finalMessages.map((message) => ({
      seq: message.seq,
      channel: message.channel,
      fromAgentId: message.fromAgentId,
      toAgentIds: message.toAgentIds,
      subject: message.subject ?? null,
      bodyPreview: previewText(sanitize(message.body), 200),
      hopCount: message.hopCount,
    }));
    const ROOFLINE_RE = /(roofline|mfu|mbu|算术强度|memory[- ]bound|compute[- ]bound|t_floor|t_mem_floor|t_compute_floor)/i;
    report.rooflineBoardMentions = finalMessages
      .filter((message) => ROOFLINE_RE.test(`${message.subject ?? ''}\n${message.body ?? ''}`))
      .map((message) => ({
        seq: message.seq,
        fromAgentId: message.fromAgentId,
        subject: message.subject ?? null,
        bodyPreview: previewText(sanitize(message.body), 1200),
      }));

    const missingCore = [];
    if (!checks.defaultRosterSeeded) missingCore.push('defaultRosterSeeded');
    if (!checks.independentWorktreeCreated) missingCore.push('independentWorktreeCreated');
    if (!checks.allMembersWoke) missingCore.push('allMembersWoke');
    if (!checks.specFrozen) missingCore.push('specFrozen');
    if (!checks.verifiedCandidateProduced) missingCore.push('verifiedCandidateProduced');
    if (!checks.profileRecorded) missingCore.push('profileRecorded');
    if (!checks.ragRecorded) missingCore.push('ragRecorded');
    if (!checks.deliveryCompleted) missingCore.push('deliveryCompleted');
    if (!checks.opDeliverCompleted) missingCore.push('opDeliverCompleted');
    if (!checks.channelHit) missingCore.push('channelHit');
    if (missingCore.length > 0) {
      report.errors.push(`missing checks: ${missingCore.join(', ')}`);
    }

    if (checks.multiTurnResumeOk) {
      report.outcome = 'passed';
      report.ok = missingCore.length === 0;
    } else {
      report.outcome = missingCore.length === 0 ? 'passed_without_resume' : 'failed';
      report.ok = false;
    }

    if (
      !report.ok &&
      !checks.allMembersWoke &&
      transcriptToolCalls.length === 0 &&
      AVAILABILITY_ERROR_RE.test(
        [...report.errors, ...daemon.getLogTail(40)].join('\n'),
      )
    ) {
      availabilityFailure = true;
      availabilityReason = `harness "${harnessId}" failed to run (provider/network/auth/quota)`;
    }

    return { status: report.ok ? 'passed' : 'failed', availabilityFailure, reason: availabilityReason, report };
  } catch (err) {
    report.errors.push(sanitize(err instanceof Error ? err.message : String(err)));
    report.outcome = 'failed';
    report.ok = false;
    if (availabilityRegexMatchesAttempt(report)) {
      availabilityFailure = true;
      availabilityReason = `harness "${harnessId}" failed to start (provider/network/auth/quota)`;
    }
    return { status: 'failed', availabilityFailure, reason: availabilityReason, report };
  } finally {
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    if (rpc && fsSync.existsSync(path.join(homeDir, 'tasks'))) {
      try {
        await rpc.call('mesh.pause', { projectId: taskId, reason: 'smoke finished' });
        await sleep(800);
      } catch {
        // mesh may not exist for early failures
      }
    }
    if (daemon) {
      await stopDaemon(daemon.child);
      report.daemonLogTail = daemon.getLogTail(40).map((line) => sanitize(line));
    }
    report.durationMs = Date.now() - startedAtMs;
    report.temp = { dirName: path.basename(baseTempDir), kept: opts.keepTemp };
    if (!opts.keepTemp) {
      try {
        await fs.rm(baseTempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
      } catch (err) {
        report.temp = {
          dirName: path.basename(baseTempDir),
          kept: true,
          cleanupError: sanitize(err instanceof Error ? err.message : String(err)),
        };
      }
    }
    if (report.daemon) {
      report.daemon.logLineCount = daemon?.logLines.length ?? 0;
    }
    report.errors = (report.errors ?? []).map((entry) => sanitize(entry));
    delete transcript.sessionsDir;
  }
}

function availabilityRegexMatchesAttempt(report) {
  const haystack = [...(report.errors ?? []), ...(report.daemonLogTail ?? [])].join('\n');
  return AVAILABILITY_ERROR_RE.test(haystack);
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    printUsage();
    return;
  }
  if (!fsSync.existsSync(DAEMON_CLI_PATH)) {
    process.stderr.write(
      `Daemon build not found at ${path.relative(REPO_ROOT, DAEMON_CLI_PATH)}; run "npm run build" first.\n`,
    );
    process.exitCode = 2;
    return;
  }

  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const log = createProgressLogger(startedAtMs);
  const candidates = [];
  if (opts.harness) candidates.push(opts.harness);
  for (const id of DEFAULT_HARNESS_PRIORITY) {
    if (!candidates.includes(id)) candidates.push(id);
  }

  const attempts = [];
  let finalResult = null;
  let lastAttempt = null;
  for (const harnessId of candidates) {
    log(`attempting harness: ${harnessId}`);
    let result;
    try {
      result = await runAttempt(opts, harnessId, log);
    } catch (err) {
      result = {
        status: 'failed',
        availabilityFailure: false,
        report: {
          schemaVersion: '1.0',
          kind: 'mesh_real_harness_smoke',
          ok: false,
          outcome: 'failed',
          startedAt,
          durationMs: Date.now() - startedAtMs,
          harness: harnessId,
          model: opts.model ?? null,
          language: opts.language,
          errors: [err instanceof Error ? err.message : String(err)],
        },
      };
    }
    lastAttempt = result;
    attempts.push({
      harness: harnessId,
      status: result.status,
      outcome: result.report?.outcome ?? result.status,
      durationMs: result.report?.durationMs ?? 0,
      ok: result.report?.ok ?? false,
      reason: result.reason ?? null,
      errors: (result.report?.errors ?? []).slice(0, 5),
    });
    log(
      `harness ${harnessId} finished: status=${result.status} ok=${String(result.report?.ok)} ` +
        `duration=${result.report?.durationMs ?? 0}ms`,
    );
    if (result.status === 'passed' && result.report?.ok) {
      finalResult = result;
      break;
    }
    if (result.availabilityFailure) {
      log(`harness ${harnessId} unavailable at runtime (${result.reason}); trying next harness`);
      continue;
    }
    finalResult = result;
    break;
  }

  const report = finalResult?.report ?? lastAttempt?.report;
  const attemptsSummary = [];

  // Rebuild attempts metadata against final report without mutating nested attempt objects.
  if (report) {
    report.attempts = attempts;
    report.fallbacks = attempts.slice(1).map((attempt, index) => ({
      from: attempts[index].harness,
      to: attempt.harness,
      reason: attempts[index].reason ?? 'previous harness unavailable',
    }));
    report.selection = {
      requestedHarness: opts.harness ?? null,
      priority: DEFAULT_HARNESS_PRIORITY,
      selectedHarness: report.harness ?? null,
      totalDurationMs: Date.now() - startedAtMs,
    };
  }
  const output =
    report ??
    {
      schemaVersion: '1.0',
      kind: 'mesh_real_harness_smoke',
      ok: false,
      outcome: 'failed',
      startedAt,
      durationMs: Date.now() - startedAtMs,
      harness: opts.harness ?? null,
      model: opts.model ?? null,
      language: opts.language,
      errors: ['no harness attempt produced a report'],
      attempts: attemptsSummary,
      attempts,
    };

  if (!output.attempts) output.attempts = attempts;
  if (!output.selection) {
    output.selection = {
      requestedHarness: opts.harness ?? null,
      priority: DEFAULT_HARNESS_PRIORITY,
      selectedHarness: output.harness ?? null,
      totalDurationMs: Date.now() - startedAtMs,
    };
  }
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  process.exitCode = output.ok ? 0 : 1;
}

const isMain = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(fsSync.realpathSync(entry)) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  main().finally(() => {
    // Give stdout/stderr a tick to flush before exiting.
    setTimeout(() => process.exit(process.exitCode ?? 0), 50);
  });
}

export {
  buildRealVectorAddInstruction,
  buildUserInstruction,
  buildVectorAddMaterials,
  classifyToolCall,
  parseArgs,
  readTranscriptEvidence,
};
