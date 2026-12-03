import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { AsyncEventQueue, createCombinedAbort } from './utils.js';

export interface TransportSpawnOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string | undefined>;
  abortSignal?: AbortSignal;
  timeoutMs?: number;
  killGraceMs?: number;
  shell?: boolean;
}

export interface TransportExitInfo {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut?: boolean;
  aborted?: boolean;
  abortReason?: string;
}

export interface AgentTransport {
  readonly pid?: number;
  readonly stdoutLines: AsyncIterable<string>;
  readonly stderrLines: AsyncIterable<string>;
  readonly exited: Promise<TransportExitInfo>;
  writeLine(line: string): Promise<void>;
  closeStdin(): Promise<void>;
  kill(reason?: string): Promise<void>;
}

export type TransportFactory = (
  options: TransportSpawnOptions,
) => Promise<AgentTransport> | AgentTransport;

/**
 * Stream UTF-8 lines (splitting on \r\n or \n) from a Node Readable into an AsyncEventQueue.
 */
export function streamLinesFromReadable(stream: Readable | null): AsyncIterable<string> {
  const queue = new AsyncEventQueue<string>();
  if (!stream) {
    queue.close();
    return queue;
  }

  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let finished = false;

  const flushRemaining = (): void => {
    if (finished) {
      return;
    }
    finished = true;
    const trailing = buffer + decoder.end();
    buffer = '';
    if (trailing.length > 0) {
      queue.push(trailing);
    }
    queue.close();
  };

  stream.on('data', (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
    buffer += text;
    let start = 0;
    for (let i = 0; i < buffer.length; i += 1) {
      if (buffer.charCodeAt(i) === 10 /* \n */) {
        let line = buffer.slice(start, i);
        if (line.endsWith('\r')) {
          line = line.slice(0, -1);
        }
        queue.push(line);
        start = i + 1;
      }
    }
    if (start > 0) {
      buffer = buffer.slice(start);
    }
  });

  stream.on('end', flushRemaining);
  stream.on('close', flushRemaining);
  stream.on('error', () => {
    flushRemaining();
  });

  return queue;
}

function isChildAlive(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null && child.pid !== undefined;
}

function runTaskkill(pid: number): Promise<void> {
  return new Promise((resolve) => {
    try {
      const killer = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.once('close', () => resolve());
      killer.once('error', () => resolve());
    } catch {
      resolve();
    }
  });
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (!isChildAlive(child)) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onDone = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      child.removeListener('close', onDone);
      child.removeListener('exit', onDone);
      resolve(true);
    };
    child.once('close', onDone);
    child.once('exit', onDone);
    timer = setTimeout(() => {
      child.removeListener('close', onDone);
      child.removeListener('exit', onDone);
      resolve(!isChildAlive(child));
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  });
}

/**
 * Cross-platform process-tree termination:
 * - Unix: kills the detached process group (-pid) with SIGTERM then SIGKILL after graceMs.
 * - Windows: invokes `taskkill /T /F /PID <pid>` to tear down the entire process tree.
 */
export async function killProcessTree(
  child: ChildProcess,
  graceMs = 1500,
): Promise<void> {
  if (!isChildAlive(child)) {
    return;
  }
  const pid = child.pid;
  if (pid === undefined) {
    return;
  }

  try {
    child.stdin?.destroy();
  } catch {
    // Ignore stream teardown errors
  }

  if (process.platform === 'win32') {
    await runTaskkill(pid);
    if (isChildAlive(child)) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already-exited errors
      }
      await waitForChildExit(child, Math.min(graceMs, 500));
    }
    return;
  }

  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore already-exited errors
    }
  }

  const exitedGracefully = await waitForChildExit(child, graceMs);
  if (!exitedGracefully && isChildAlive(child)) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already-exited errors
      }
    }
    await waitForChildExit(child, 500);
  }
}

function buildSanitizedEnv(
  overrides?: Record<string, string | undefined>,
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) {
      merged[k] = v;
    }
  }
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      if (v === undefined) {
        delete merged[k];
      } else {
        merged[k] = v;
      }
    }
  }
  return merged;
}

function isFileSync(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve a CLI command on Windows against PATH and PATHEXT so `.cmd`/`.bat` shims
 * such as `claude.cmd` and `codex.cmd` are detected even when invoked without an extension.
 */
export function resolveWindowsExecutable(
  command: string,
  env?: Record<string, string | undefined>,
): { resolvedCommand: string; isBatch: boolean } {
  if (process.platform !== 'win32') {
    return { resolvedCommand: command, isBatch: false };
  }

  const pathExtRaw =
    env?.PATHEXT ?? env?.Pathext ?? process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD';
  const pathExts = pathExtRaw
    .split(';')
    .map((e) => e.trim())
    .filter(Boolean);
  const hasExplicitExt = /\.[a-z0-9]+$/i.test(command);
  const hasSeparator = command.includes('\\') || command.includes('/');

  if (hasSeparator) {
    if (isFileSync(command)) {
      return { resolvedCommand: command, isBatch: /\.(cmd|bat)$/i.test(command) };
    }
    if (!hasExplicitExt) {
      for (const ext of pathExts) {
        const withExt = `${command}${ext}`;
        if (isFileSync(withExt)) {
          return { resolvedCommand: withExt, isBatch: /\.(cmd|bat)$/i.test(withExt) };
        }
      }
    }
    return { resolvedCommand: command, isBatch: /\.(cmd|bat)$/i.test(command) };
  }

  const pathEnv = env?.PATH ?? env?.Path ?? process.env.PATH ?? process.env.Path ?? '';
  const dirs = pathEnv.split(';').map((d) => d.trim()).filter(Boolean);

  for (const dir of dirs) {
    if (hasExplicitExt) {
      const candidate = path.join(dir, command);
      if (isFileSync(candidate)) {
        return { resolvedCommand: candidate, isBatch: /\.(cmd|bat)$/i.test(candidate) };
      }
    } else {
      for (const ext of pathExts) {
        const candidate = path.join(dir, `${command}${ext}`);
        if (isFileSync(candidate)) {
          return { resolvedCommand: candidate, isBatch: /\.(cmd|bat)$/i.test(candidate) };
        }
      }
    }
  }

  return { resolvedCommand: command, isBatch: /\.(cmd|bat)$/i.test(command) };
}

function quoteCmdExeArg(arg: string): string {
  // cmd.exe truncates command lines at literal newlines; collapse them defensively.
  const singleLine = arg.replace(/\r?\n/g, ' ');
  const escaped = singleLine
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\*)$/, '$1$1');
  return `"${escaped}"`;
}

export interface ResolvedSpawnCommand {
  command: string;
  args: string[];
  shell: boolean;
  windowsVerbatimArguments: boolean;
  isBatch: boolean;
}

/**
 * Prepare command + args for `child_process.spawn`, safely wrapping Windows `.cmd`/`.bat`
 * wrappers with `cmd.exe /d /s /c` and verbatim argument quoting to avoid ENOENT/EINVAL.
 */
export function resolveCommandForSpawn(
  command: string,
  args: readonly string[],
  env?: Record<string, string | undefined>,
  forceShell?: boolean,
): ResolvedSpawnCommand {
  if (process.platform !== 'win32') {
    return {
      command,
      args: [...args],
      shell: forceShell ?? false,
      windowsVerbatimArguments: false,
      isBatch: false,
    };
  }

  const { resolvedCommand, isBatch } = resolveWindowsExecutable(command, env);
  if (forceShell || isBatch) {
    const comspec = env?.ComSpec ?? env?.COMSPEC ?? process.env.ComSpec ?? 'cmd.exe';
    const innerCmdLine = [quoteCmdExeArg(resolvedCommand), ...args.map(quoteCmdExeArg)].join(' ');
    return {
      command: comspec,
      args: ['/d', '/s', '/c', `"${innerCmdLine}"`],
      shell: false,
      windowsVerbatimArguments: true,
      isBatch,
    };
  }

  return {
    command: resolvedCommand,
    args: [...args],
    shell: false,
    windowsVerbatimArguments: false,
    isBatch: false,
  };
}

/**
 * Spawn a cross-platform child process wrapped as an AgentTransport with full process-tree
 * abort/timeout cleanup and line-oriented stdout/stderr streams.
 */
export function spawnProcessTransport(options: TransportSpawnOptions): AgentTransport {
  const isWin32 = process.platform === 'win32';
  const mergedEnv = buildSanitizedEnv(options.env);
  const resolved = resolveCommandForSpawn(
    options.command,
    options.args,
    mergedEnv,
    options.shell,
  );

  const combined = createCombinedAbort(options.abortSignal, options.timeoutMs ?? 0);

  const child = spawn(resolved.command, resolved.args, {
    cwd: options.cwd,
    env: mergedEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: !isWin32,
    windowsHide: true,
    shell: resolved.shell,
    windowsVerbatimArguments: resolved.windowsVerbatimArguments,
  });

  // Prevent unhandled error event on stdin (e.g. EPIPE when child exits early)
  child.stdin?.on('error', () => {
    // Handled via writeLine / exited
  });

  const stdoutLines = streamLinesFromReadable(child.stdout);
  const stderrLines = streamLinesFromReadable(child.stderr);

  let killPromise: Promise<void> | undefined;
  const triggerKill = (reason?: string): Promise<void> => {
    if (reason && !combined.signal.aborted) {
      combined.abortExternal(reason);
    }
    if (!killPromise) {
      killPromise = killProcessTree(child, options.killGraceMs ?? 1500);
    }
    return killPromise;
  };

  if (combined.signal.aborted) {
    void triggerKill();
  } else {
    combined.signal.addEventListener(
      'abort',
      () => {
        void triggerKill();
      },
      { once: true },
    );
  }

  const exited = new Promise<TransportExitInfo>((resolve) => {
    let settled = false;
    const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      combined.cleanup();
      resolve({
        exitCode,
        signal,
        timedOut: combined.isTimedOut(),
        aborted: combined.isAborted(),
        abortReason: combined.getReason(),
      });
    };

    child.once('error', (err) => {
      if (settled) {
        return;
      }
      settled = true;
      combined.cleanup();
      resolve({
        exitCode: null,
        signal: null,
        timedOut: combined.isTimedOut(),
        aborted: combined.isAborted(),
        abortReason: err.message,
      });
    });

    child.once('close', (code, sig) => {
      finish(code, sig);
    });
  });

  return {
    pid: child.pid,
    stdoutLines,
    stderrLines,
    exited,
    writeLine: (line: string): Promise<void> => {
      const stdin = child.stdin;
      if (!stdin || stdin.destroyed || stdin.writableEnded) {
        return Promise.reject(new Error('Child process stdin is not writable'));
      }
      const payload = line.endsWith('\n') ? line : `${line}\n`;
      return new Promise<void>((resolve, reject) => {
        const ok = stdin.write(payload, 'utf8', (err) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
        if (!ok) {
          stdin.once('drain', () => resolve());
        }
      });
    },
    closeStdin: (): Promise<void> => {
      const stdin = child.stdin;
      if (!stdin || stdin.destroyed || stdin.writableEnded) {
        return Promise.resolve();
      }
      // Call end() without awaiting the callback: on Windows named pipes, libuv's
      // uv_shutdown waits until the child reads EOF or exits, which would deadlock
      // when a child process ignores stdin.
      stdin.end();
      return Promise.resolve();
    },
    kill: async (reason?: string): Promise<void> => {
      await triggerKill(reason);
      await exited;
    },
  };
}

export const defaultProcessTransportFactory: TransportFactory = (options) =>
  spawnProcessTransport(options);
