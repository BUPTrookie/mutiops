#!/usr/bin/env node
// Restart the local MultiOps daemon with the latest build, inheriting the previous
// process's launch arguments unless explicitly overridden via `-- <args...>`.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_PORT = 4210;

const DAEMON_CLI_REL = 'apps/daemon/dist/cli.js';
const DAEMON_CLI_SUFFIX = `/${DAEMON_CLI_REL.toLowerCase()}`;
const HEALTH_TIMEOUT_MS = 15_000;
const INDEX_TIMEOUT_MS = 5_000;
const STOP_TIMEOUT_MS = 10_000;
const KILL_ESCALATION_MS = 5_000;
const POLL_INTERVAL_MS = 200;
const HTTP_TIMEOUT_MS = 2_000;

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function parsePortValue(raw) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`Invalid --port value "${raw}" (expected an integer between 1 and 65535)`);
  }
  return value;
}

/**
 * Tokenize a process command line (Windows or POSIX). Quotes group tokens and are
 * stripped; backslashes are kept verbatim so Windows paths survive untouched.
 */
export function tokenizeCommandLine(commandLine) {
  const tokens = [];
  let current = '';
  let quote = null;
  let hasToken = false;

  for (const ch of String(commandLine ?? '')) {
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

/** True when a single command-line token points at `apps/daemon/dist/cli.js` (any separator/case). */
export function isMultiOpsCliToken(token) {
  if (typeof token !== 'string') return false;
  const normalized = token.replace(/\\/g, '/').replace(/^["']|["']$/g, '').toLowerCase();
  return normalized === DAEMON_CLI_REL || normalized.endsWith(DAEMON_CLI_SUFFIX);
}

/**
 * Extract the original daemon arguments starting at `serve` from a process command line.
 * Returns `null` when the command line is not a MultiOps daemon `serve` invocation.
 */
export function extractDaemonServeArgs(commandLine) {
  if (typeof commandLine !== 'string' || commandLine.trim() === '') return null;
  const tokens = tokenizeCommandLine(commandLine);
  let cliIndex = -1;
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    if (isMultiOpsCliToken(tokens[i])) {
      cliIndex = i;
      break;
    }
  }
  if (cliIndex === -1) return null;
  const rest = tokens.slice(cliIndex + 1);
  const serveIndex = rest.indexOf('serve');
  if (serveIndex === -1) return null;
  return rest.slice(serveIndex);
}

/** Read the effective `--port` from a `serve ...` argument list, if present. */
export function findServePort(serveArgs) {
  if (!Array.isArray(serveArgs)) return null;
  for (let i = 0; i < serveArgs.length; i += 1) {
    const arg = serveArgs[i];
    if (arg === '--port') {
      const value = Number(serveArgs[i + 1]);
      if (Number.isInteger(value) && value >= 1 && value <= 65535) return value;
    } else if (typeof arg === 'string' && arg.startsWith('--port=')) {
      const value = Number(arg.slice('--port='.length));
      if (Number.isInteger(value) && value >= 1 && value <= 65535) return value;
    }
  }
  return null;
}

/** Return a copy of `serveArgs` whose `--port` points at `port` (appending it when missing). */
export function ensureServePort(serveArgs, port) {
  const args = Array.isArray(serveArgs) ? [...serveArgs] : [];
  const portText = String(port);
  const inlineIndex = args.findIndex(
    (arg) => typeof arg === 'string' && arg.startsWith('--port='),
  );
  if (inlineIndex !== -1) {
    args[inlineIndex] = `--port=${portText}`;
    return args;
  }
  const flagIndex = args.indexOf('--port');
  if (flagIndex !== -1) {
    if (flagIndex + 1 < args.length) {
      args[flagIndex + 1] = portText;
    } else {
      args.push(portText);
    }
    return args;
  }
  return [...args, '--port', portText];
}

/**
 * Parse CLI arguments: `[--port <n>] [-- <daemon args...>]`.
 * Explicit daemon args are everything after `--`; if they carry their own `--port`
 * and no script-level `--port` was supplied, that port becomes the target port.
 */
export function parseRestartArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  let port = null;
  let explicitArgs = null;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      const rest = args.slice(i + 1);
      explicitArgs = rest.length > 0 ? rest : null;
      break;
    }
    if (arg === '--port') {
      if (i + 1 >= args.length) throw new Error('Missing value for --port');
      port = parsePortValue(args[i + 1]);
      i += 1;
      continue;
    }
    if (typeof arg === 'string' && arg.startsWith('--port=')) {
      port = parsePortValue(arg.slice('--port='.length));
      continue;
    }
    throw new Error(
      `Unknown argument "${arg}". Usage: restart-daemon.mjs [--port <n>] [-- <daemon args...>]`,
    );
  }

  if (port === null) {
    const explicitPort = explicitArgs ? findServePort(explicitArgs) : null;
    port = explicitPort ?? DEFAULT_PORT;
  }
  return { port, explicitArgs };
}

/** Extract the hashed Vite entry bundle path (`/assets/index-*.js`) from root HTML. */
export function extractIndexAsset(html) {
  if (typeof html !== 'string' || html.length === 0) return null;
  const pattern = /<script\b[^>]*\bsrc\s*=\s*["']([^"']*assets\/index-[^"']+\.js)["'][^>]*>/gi;
  let asset = null;
  for (const match of html.matchAll(pattern)) {
    const src = match[1].replace(/^\.?\//, '');
    asset = `/${src}`;
  }
  return asset;
}

function runCapture(file, args) {
  return execFileSync(file, args, {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 15_000,
  });
}

/** Find PIDs listening on TCP `port` (loopback or otherwise). Node chooses the right OS tool. */
export async function findListeningPids(port) {
  if (process.platform === 'win32') {
    const output = runCapture('netstat', ['-ano']);
    const pids = new Set();
    for (const line of output.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 5 || parts[0].toUpperCase() !== 'TCP') continue;
      const local = parts[1];
      const state = parts[3].toUpperCase();
      const pid = Number(parts[4]);
      const localPort = Number(local.slice(local.lastIndexOf(':') + 1));
      if (state !== 'LISTENING' || localPort !== port) continue;
      if (!Number.isInteger(pid) || pid <= 0) continue;
      pids.add(pid);
    }
    return [...pids];
  }

  try {
    const output = runCapture('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t']);
    const pids = [
      ...new Set(
        output
          .split(/\s+/)
          .map((token) => Number(token))
          .filter((pid) => Number.isInteger(pid) && pid > 0),
      ),
    ];
    if (pids.length > 0) return pids;
  } catch {
    // lsof missing or no listener matched; fall through to ss.
  }
  try {
    const output = runCapture('ss', ['-ltnp', `sport = :${port}`]);
    const pids = new Set();
    for (const match of output.matchAll(/pid=(\d+)/g)) {
      pids.add(Number(match[1]));
    }
    return [...pids];
  } catch {
    return [];
  }
}

/** Read a process's full command line, or `null` when it cannot be inspected. */
export async function getProcessCommandLine(pid) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0) return null;

  if (process.platform === 'win32') {
    try {
      const output = runCapture('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-CimInstance Win32_Process -Filter 'ProcessId=${numericPid}').CommandLine`,
      ]);
      const line = output.trim();
      return line.length > 0 ? line : null;
    } catch {
      try {
        const output = runCapture('wmic', [
          'process',
          'where',
          `processid=${numericPid}`,
          'get',
          'commandline',
          '/value',
        ]);
        const match = output.match(/CommandLine=([^\r\n]*)/);
        const line = match ? match[1].trim() : '';
        return line.length > 0 ? line : null;
      } catch {
        return null;
      }
    }
  }

  try {
    const output = runCapture('ps', ['-p', String(numericPid), '-o', 'command=']);
    const line = output.trim();
    return line.length > 0 ? line : null;
  } catch {
    return null;
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function killPid(pid) {
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 15_000,
      });
      return;
    } catch {
      // Fall back to process.kill when taskkill is unavailable or the process already exited.
    }
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    if (!(err && err.code === 'ESRCH')) throw err;
  }
}

async function stopListeningProcesses(pids, port, timeoutMs) {
  for (const pid of pids) {
    killPid(pid);
  }
  const startedAt = Date.now();
  let escalated = false;
  for (;;) {
    const listeners = await findListeningPids(port);
    if (listeners.length === 0) return;
    const elapsed = Date.now() - startedAt;
    if (elapsed >= timeoutMs) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for port ${port} to be released (still held by pid ${listeners.join(', ')})`,
      );
    }
    if (process.platform !== 'win32' && !escalated && elapsed >= KILL_ESCALATION_MS) {
      escalated = true;
      for (const pid of pids) {
        if (!isProcessAlive(pid)) continue;
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Process already exited between the liveness check and the kill.
        }
      }
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

// Native http.get never consults HTTP_PROXY/HTTPS_PROXY, so the probe always goes
// straight to loopback even when corporate proxy variables are exported.
function httpGet(port, requestPath, timeoutMs = HTTP_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        host: '127.0.0.1',
        port,
        path: requestPath,
        method: 'GET',
        agent: false,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Request to ${requestPath} timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
  });
}

async function waitForHealth(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastDetail = null;
  while (Date.now() < deadline) {
    try {
      const response = await httpGet(port, '/health');
      if (response.statusCode === 200) {
        const payload = JSON.parse(response.body);
        if (payload && payload.ok === true && payload.status === 'ready') {
          return payload;
        }
        lastDetail = `health not ready: ${response.body.slice(0, 200)}`;
      } else {
        lastDetail = `GET /health returned HTTP ${response.statusCode}`;
      }
    } catch (err) {
      lastDetail = err instanceof Error ? err.message : String(err);
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for 127.0.0.1:${port}/health to report ready${
      lastDetail ? ` (${lastDetail})` : ''
    }`,
  );
}

async function waitForIndexAsset(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastDetail = null;
  while (Date.now() < deadline) {
    try {
      const response = await httpGet(port, '/');
      if (response.statusCode === 200) {
        const asset = extractIndexAsset(response.body);
        if (asset) return asset;
        lastDetail = 'index page does not reference assets/index-*.js';
      } else {
        lastDetail = `GET / returned HTTP ${response.statusCode}`;
      }
    } catch (err) {
      lastDetail = err instanceof Error ? err.message : String(err);
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for / to serve assets/index-*.js${
      lastDetail ? ` (${lastDetail})` : ''
    }`,
  );
}

function readLogTail(logFile, maxBytes = 2000) {
  try {
    const stat = fs.statSync(logFile);
    const size = Math.min(stat.size, maxBytes);
    if (size <= 0) return '';
    const fd = fs.openSync(logFile, 'r');
    try {
      const buffer = Buffer.alloc(size);
      fs.readSync(fd, buffer, 0, size, stat.size - size);
      return buffer.toString('utf8').trim();
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

/**
 * Stop the MultiOps daemon currently listening on `port` (if any) and launch a fresh one
 * from the repo build, then verify health and the served renderer entry bundle.
 */
export async function restartDaemon(options = {}) {
  const repoRoot = options.repoRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const port = options.port ?? DEFAULT_PORT;
  const explicitArgs = Array.isArray(options.explicitArgs) && options.explicitArgs.length > 0
    ? options.explicitArgs
    : null;
  const healthTimeoutMs = options.healthTimeoutMs ?? HEALTH_TIMEOUT_MS;
  const indexTimeoutMs = options.indexTimeoutMs ?? INDEX_TIMEOUT_MS;
  const stopTimeoutMs = options.stopTimeoutMs ?? STOP_TIMEOUT_MS;

  const cliPath = path.join(repoRoot, ...DAEMON_CLI_REL.split('/'));
  if (!fs.existsSync(cliPath)) {
    throw new Error(`Daemon build not found at ${DAEMON_CLI_REL}; run "npm run build" first.`);
  }

  const listenerPids = await findListeningPids(port);
  const oldPids = [];
  let inheritedServeArgs = null;

  for (const pid of listenerPids) {
    const commandLine = await getProcessCommandLine(pid);
    const serveArgs = extractDaemonServeArgs(commandLine);
    if (!serveArgs) {
      const detail = commandLine ? `: ${commandLine}` : ' (command line unavailable)';
      throw new Error(
        `Port ${port} is held by a non-MultiOps process (pid ${pid}${detail}). Refusing to stop an unrelated process.`,
      );
    }
    oldPids.push(pid);
    if (!inheritedServeArgs) inheritedServeArgs = serveArgs;
  }

  let serveArgs;
  if (explicitArgs) {
    serveArgs = explicitArgs[0] === 'serve' ? ensureServePort(explicitArgs, port) : [...explicitArgs];
  } else if (inheritedServeArgs) {
    serveArgs = ensureServePort(inheritedServeArgs, port);
  } else {
    serveArgs = ['serve', '--port', String(port)];
  }
  const cliArgs = [DAEMON_CLI_REL, ...serveArgs];

  if (oldPids.length > 0) {
    await stopListeningProcesses(oldPids, port, stopTimeoutMs);
  }

  const logFile = options.logFile ?? path.join(os.tmpdir(), `multiops-daemon-${port}.log`);
  const logFd = fs.openSync(logFile, 'a');
  let child;
  try {
    child = spawn(process.execPath, cliArgs, {
      cwd: repoRoot,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
    });
  } finally {
    fs.closeSync(logFd);
  }
  let spawnError = null;
  child.on('error', (err) => {
    spawnError = err;
  });
  child.unref();
  const newPid = child.pid ?? null;
  if (newPid === null) {
    throw new Error('Failed to spawn the replacement daemon process.');
  }

  let health;
  try {
    health = await waitForHealth(port, healthTimeoutMs);
  } catch (err) {
    const tail = readLogTail(logFile);
    const spawnDetail = spawnError ? ` (spawn error: ${spawnError.message})` : '';
    throw new Error(
      `${err.message}${spawnDetail}${tail ? `\n--- ${logFile} tail ---\n${tail}` : ''}`,
    );
  }

  let indexAsset;
  try {
    indexAsset = await waitForIndexAsset(port, indexTimeoutMs);
  } catch (err) {
    throw new Error(`${err.message}; make sure the desktop renderer is built ("npm run build").`);
  }

  return {
    oldPid: oldPids[0] ?? null,
    newPid,
    port,
    args: cliArgs,
    health,
    indexAsset,
    logFile,
  };
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  const normalize = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const entryPath = normalize(entry);
  const thisPath = normalize(fileURLToPath(import.meta.url));
  return process.platform === 'win32'
    ? entryPath.toLowerCase() === thisPath.toLowerCase()
    : entryPath === thisPath;
}

if (isMainModule()) {
  const run = async () => {
    const { port, explicitArgs } = parseRestartArgs(process.argv.slice(2));
    const summary = await restartDaemon({ port, explicitArgs });
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  };
  run().catch((err) => {
    process.stderr.write(`restart-daemon failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
