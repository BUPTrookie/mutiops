import { spawn } from 'node:child_process';
import type {
  AgentErrorCode,
  HarnessCapabilities,
  RuntimeProfile,
} from '@multiops/contracts';
import type { AgentHarnessHealthCheckResult } from '@multiops/stage2-spi';
import {
  defaultProcessTransportFactory,
  resolveCommandForSpawn,
  type AgentTransport,
  type TransportFactory,
} from '../process-tree.js';

export interface DriverOptions {
  transportFactory?: TransportFactory;
  fetchImpl?: typeof fetch;
}

export class JsonRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'JsonRpcError';
    this.code = code;
    this.data = data;
  }
}

export interface JsonRpcSessionOptions {
  transport: AgentTransport;
  omitJsonRpcHeader?: boolean;
  acceptUnframedJsonRpc?: boolean;
  onNotification?: (method: string, params: Record<string, unknown>) => void | Promise<void>;
  onRequest?: (
    id: string | number,
    method: string,
    params: Record<string, unknown>,
  ) => unknown | Promise<unknown>;
  onParseError?: (line: string) => void;
}

/**
 * Shared bidirectional JSON-RPC 2.0 (and unframed ZCode dialect) line session over AgentTransport.
 */
export class JsonRpcSession {
  private readonly transport: AgentTransport;
  private readonly omitJsonRpcHeader: boolean;
  private readonly acceptUnframedJsonRpc: boolean;
  private readonly pending = new Map<
    string | number,
    {
      resolve: (value: unknown) => void;
      reject: (err: unknown) => void;
    }
  >();
  private nextId = 1;
  private closed = false;
  private readonly loopDone: Promise<void>;

  constructor(private readonly options: JsonRpcSessionOptions) {
    this.transport = options.transport;
    this.omitJsonRpcHeader = options.omitJsonRpcHeader ?? false;
    this.acceptUnframedJsonRpc = options.acceptUnframedJsonRpc ?? false;
    this.loopDone = this.readLoop();
  }

  private async readLoop(): Promise<void> {
    try {
      for await (const rawLine of this.transport.stdoutLines) {
        const line = rawLine.trim();
        if (!line) continue;

        let msg: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(line);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            this.options.onParseError?.(line);
            continue;
          }
          msg = parsed as Record<string, unknown>;
        } catch {
          this.options.onParseError?.(line);
          continue;
        }

        if (!this.acceptUnframedJsonRpc && msg.jsonrpc !== undefined && msg.jsonrpc !== '2.0') {
          continue;
        }

        const hasMethod = typeof msg.method === 'string';
        const hasId = typeof msg.id === 'string' || typeof msg.id === 'number';

        if (!hasMethod && hasId) {
          // Response to an outgoing request
          const entry = this.pending.get(msg.id as string | number);
          if (!entry) continue;
          this.pending.delete(msg.id as string | number);
          if (msg.error && typeof msg.error === 'object') {
            const errObj = msg.error as Record<string, unknown>;
            const code = typeof errObj.code === 'number' ? errObj.code : -32000;
            const message =
              typeof errObj.message === 'string' ? errObj.message : 'JSON-RPC error';
            entry.reject(new JsonRpcError(code, message, errObj.data));
          } else {
            entry.resolve(msg.result);
          }
          continue;
        }

        if (hasMethod && hasId) {
          // Incoming request from server/agent
          const reqId = msg.id as string | number;
          const method = msg.method as string;
          const params =
            msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
              ? (msg.params as Record<string, unknown>)
              : {};
          void this.handleIncomingRequest(reqId, method, params);
          continue;
        }

        if (hasMethod) {
          const method = msg.method as string;
          const params =
            msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
              ? (msg.params as Record<string, unknown>)
              : {};
          await this.options.onNotification?.(method, params);
        }
      }
    } finally {
      this.closed = true;
      this.rejectAllPending(new Error('JSON-RPC transport stream closed'));
    }
  }

  private async handleIncomingRequest(
    id: string | number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    try {
      const result = this.options.onRequest
        ? await this.options.onRequest(id, method, params)
        : {};
      await this.sendRaw({
        ...(this.omitJsonRpcHeader ? {} : { jsonrpc: '2.0' }),
        id,
        result: result ?? {},
      });
    } catch (err) {
      const code = err instanceof JsonRpcError ? err.code : -32000;
      const message = err instanceof Error ? err.message : String(err);
      await this.sendRaw({
        ...(this.omitJsonRpcHeader ? {} : { jsonrpc: '2.0' }),
        id,
        error: { code, message },
      }).catch(() => {});
    }
  }

  private sendRaw(payload: Record<string, unknown>): Promise<void> {
    return this.transport.writeLine(JSON.stringify(payload));
  }

  async request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T> {
    if (this.closed) {
      throw new Error(`Cannot send JSON-RPC request "${method}": session closed`);
    }
    const id = this.nextId++;
    const payload: Record<string, unknown> = {
      ...(this.omitJsonRpcHeader ? {} : { jsonrpc: '2.0' }),
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
      });
      this.sendRaw(payload).catch((err) => {
        if (this.pending.delete(id)) {
          reject(err);
        }
      });
    });
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    if (this.closed) {
      return;
    }
    const payload: Record<string, unknown> = {
      ...(this.omitJsonRpcHeader ? {} : { jsonrpc: '2.0' }),
      method,
      ...(params !== undefined ? { params } : {}),
    };
    await this.sendRaw(payload);
  }

  waitForClose(): Promise<void> {
    return this.loopDone;
  }

  rejectAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      entry.reject(err);
    }
    this.pending.clear();
  }
}

/**
 * Derive standard HarnessCapabilities from a RuntimeProfile.
 */
export function deriveCapabilities(profile: RuntimeProfile): HarnessCapabilities {
  const resumeMode = profile.resumeStrategy?.mode ?? 'none';
  const mcpMode = profile.mcpInjection?.mode ?? 'unsupported';
  const driver = profile.protocolDriver;

  return {
    supportsSessionResume: resumeMode !== 'none',
    supportsActiveSteering:
      driver === 'acp' || driver === 'stream-json' || driver === 'app-server',
    supportsStructuredOutput: true,
    supportsMcpInjection: mcpMode !== 'unsupported',
    supportsToolApprovalHooks:
      driver === 'acp' || driver === 'stream-json' || driver === 'app-server',
  };
}

/**
 * Resolve TransportFactory with fallback to real cross-platform process spawning.
 */
export function resolveTransportFactory(options?: DriverOptions): TransportFactory {
  return options?.transportFactory ?? defaultProcessTransportFactory;
}

/**
 * Collect stderr lines in the background without blocking stdout processing.
 */
export function collectStderrLines(transport: AgentTransport): {
  lines: string[];
  done: Promise<void>;
} {
  const lines: string[] = [];
  const done = (async () => {
    for await (const line of transport.stderrLines) {
      if (line.length > 0) {
        lines.push(line);
      }
    }
  })();
  return { lines, done };
}

/**
 * Perform a lightweight executable `--version` health check for CLI-backed profiles.
 */
export async function checkCliExecutableHealth(
  profile: RuntimeProfile,
): Promise<AgentHarnessHealthCheckResult> {
  const executable = profile.executable;
  if (!executable) {
    return {
      ok: false,
      message: `Profile "${profile.profileId}" has no executable configured`,
    };
  }
  return new Promise<AgentHarnessHealthCheckResult>((resolve) => {
    const resolved = resolveCommandForSpawn(executable, ['--version'], profile.env);
    const child = spawn(resolved.command, resolved.args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: resolved.shell,
      windowsVerbatimArguments: resolved.windowsVerbatimArguments,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      resolve({
        ok: false,
        message: `Health check timed out for "${executable}"`,
      });
    }, 3000);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        message: `Executable "${executable}" unavailable: ${err.message}`,
      });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      const versionLine = (stdout || stderr).trim().split(/\r?\n/)[0];
      resolve({
        ok: code === 0,
        version: versionLine || undefined,
        message: code === 0 ? 'ok' : `Exited with code ${code ?? -1}`,
      });
    });
  });
}

export function mapTransportFailureCode(
  timedOut: boolean | undefined,
  aborted: boolean | undefined,
  fallback: AgentErrorCode = 'PROCESS_CRASHED',
): AgentErrorCode {
  if (timedOut) return 'REQUEST_TIMEOUT';
  if (aborted) return 'ABORTED';
  return fallback;
}
