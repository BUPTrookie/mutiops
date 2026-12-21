import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { BudgetExhaustedError } from './budget.js';
import { McpRelayError, type McpToolName, type ScopedMcpToolDispatcher } from './mcp-relay.js';
import type { ScopedMcpEndpoint } from './ports.js';

export interface HttpMcpServerAddress {
  host: string;
  port: number;
  baseUrl: string;
}

export interface HttpScopedMcpToolCall {
  callId?: string;
  toolName: string;
  arguments: Record<string, unknown>;
}

export interface HttpScopedMcpToolResult {
  ok: boolean;
  output?: unknown;
  textSummary?: string;
  errorCode?: string;
  errorMessage?: string;
  durationMs?: number;
}

/**
 * Live HTTP-backed scoped MCP endpoint returned by `HttpMcpRelayServer.mountDispatcher`.
 * Structurally compatible with both `@multiops/ascend-toolchain` and `@multiops/stage2-spi`.
 */
export interface HttpScopedMcpEndpoint extends ScopedMcpEndpoint {
  readonly url: string;
  readonly bearerToken: string;
  invokeTool(call: HttpScopedMcpToolCall): Promise<HttpScopedMcpToolResult>;
  revoke(reason?: string): Promise<void>;
}

interface McpToolDescriptor {
  name: McpToolName;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** Generic MCP tool descriptor mounted via `HttpMcpRelayServer.mountToolSet`. */
export interface HttpMcpCustomToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface HttpMcpToolSetOptions {
  /** Human-readable label used in logs and MCP `serverInfo.name`. */
  label?: string;
  endpointId?: string;
  tools: readonly HttpMcpCustomToolDescriptor[];
  invoke: (
    toolName: string,
    args: Record<string, unknown>,
  ) => unknown | Promise<unknown>;
  /** Optional fixed Bearer token; generated when omitted. */
  token?: string;
  branchId?: string;
  maxEvalQuota?: number;
  allowRag?: boolean;
  onRevoke?: (reason?: string) => void;
}

/**
 * Live HTTP-backed generic toolset endpoint returned by `mountToolSet`.
 * Structurally compatible with `ScopedMcpEndpoint` / `HttpScopedMcpEndpoint`.
 */
export interface HttpMcpToolSetEndpoint {
  readonly endpointId: string;
  readonly label: string;
  readonly url: string;
  readonly bearerToken: string;
  readonly branchId: string;
  readonly allowedTools: string[];
  readonly maxEvalQuota: number;
  readonly allowRag: boolean;
  invokeTool(call: HttpScopedMcpToolCall): Promise<HttpScopedMcpToolResult>;
  revoke(reason?: string): Promise<void>;
}

interface MountedToolSet {
  label: string;
  endpointId: string;
  token: string;
  branchId: string;
  maxEvalQuota: number;
  allowRag: boolean;
  tools: HttpMcpCustomToolDescriptor[];
  toolsByName: Map<string, HttpMcpCustomToolDescriptor>;
  invoke: (
    toolName: string,
    args: Record<string, unknown>,
  ) => unknown | Promise<unknown>;
  onRevoke?: (reason?: string) => void;
  revoked: boolean;
}

interface McpJsonRpcAdapter {
  serverName: string;
  listTools(): Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }>;
  invoke(toolName: string, args: unknown): Promise<unknown>;
  describeError(err: unknown): { errorCode: string; message: string };
}

const MCP_TOOL_CATALOG: Readonly<Record<McpToolName, McpToolDescriptor>> = {
  ascend_build: {
    name: 'ascend_build',
    description:
      'Compile the Ascend C operator project in the scoped worktree using cmake/bisheng.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        clean: { type: 'boolean', description: 'Perform a clean rebuild without ccache.' },
        useCcache: { type: 'boolean', description: 'Whether to enable ccache compiler launcher.' },
        timeoutMs: { type: 'integer', minimum: 1, description: 'Optional build timeout in ms.' },
      },
    },
  },
  ascend_verify: {
    name: 'ascend_verify',
    description:
      'Run double-golden accuracy verification and msSanitizer memory/race checks on an exclusive NPU lease.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        frozenDirPath: { type: 'string', minLength: 1 },
        runSanitizer: { type: 'boolean' },
        smokeOnly: { type: 'boolean' },
        maxRung: {
          type: 'string',
          enum: ['rung0_compile', 'rung1_smoke', 'rung2_full_verify', 'rung3_profile'],
        },
        skipSanitizer: { type: 'boolean' },
        timeoutMs: { type: 'integer', minimum: 1 },
      },
    },
  },
  ascend_profile: {
    name: 'ascend_profile',
    description:
      'Benchmark stream-synchronized kernel latency and parse msprof hardware bottleneck counters + Roofline metrics.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        baselineLatencyUs: { type: 'number', exclusiveMinimum: 0 },
        firstCandidateLatencyUs: { type: 'number', exclusiveMinimum: 0 },
        warmupRuns: { type: 'integer', minimum: 0 },
        repeatRuns: { type: 'integer', minimum: 1 },
        smokeOnly: { type: 'boolean' },
        maxRung: {
          type: 'string',
          enum: ['rung0_compile', 'rung1_smoke', 'rung2_full_verify', 'rung3_profile'],
        },
        skipSanitizer: { type: 'boolean' },
        timeoutMs: { type: 'integer', minimum: 1 },
      },
    },
  },
  ascend_rag_query: {
    name: 'ascend_rag_query',
    description:
      'Query Ascend C static hardware specs, historical kernel optimization refactor cases, or failure anti-patterns.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['queryText'],
      properties: {
        queryText: { type: 'string', minLength: 1 },
        collection: {
          type: 'string',
          enum: ['static_specs', 'refactor_cases', 'anti_patterns'],
          default: 'static_specs',
        },
        kind: {
          type: 'string',
          enum: ['static_specs', 'refactor_cases', 'anti_patterns'],
        },
        operatorCategory: { type: 'string', minLength: 1 },
        includeAntiPatterns: { type: 'boolean' },
        targetSoc: { type: 'string', minLength: 1 },
        cannVersion: { type: 'string', minLength: 1 },
        failureClass: {
          type: 'string',
          enum: [
            'compile_error',
            'near_miss_accuracy',
            'systematic_accuracy',
            'memory_violation',
            'perf_regression',
            'timeout',
            'audit_rejected',
          ],
        },
        topK: { type: 'integer', minimum: 1, maximum: 20, default: 5 },
      },
    },
  },
};

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const providedBuf = Buffer.from(provided, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(providedBuf, expectedBuf);
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(payload));
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new Error('Request body exceeds maximum size');
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw.length === 0) {
    throw new SyntaxError('Empty JSON request body');
  }
  return JSON.parse(raw) as unknown;
}

/**
 * Zero-dependency local HTTP MCP JSON-RPC 2.0 server backed by `node:http`.
 * Routes per-branch bearer-authenticated `/mcp/:endpointId` traffic into
 * `ScopedMcpToolDispatcher` instances while respecting `revoke()`, `allowedTools`,
 * local `maxEvalQuota`, global budget B, and NPU leases.
 */
export class HttpMcpRelayServer {
  private server?: http.Server;
  private address?: HttpMcpServerAddress;
  private readonly dispatchers = new Map<string, ScopedMcpToolDispatcher>();
  private readonly toolSets = new Map<string, MountedToolSet>();

  async start(opts: { host?: string; port?: number } = {}): Promise<HttpMcpServerAddress> {
    if (this.server && this.address) {
      return this.address;
    }

    const host = opts.host ?? '127.0.0.1';
    const port = opts.port ?? 0;

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });

    const bound = server.address() as AddressInfo | null;
    if (!bound) {
      server.close();
      throw new Error('HttpMcpRelayServer failed to obtain bound socket address');
    }

    const publicHost = bound.address === '0.0.0.0' || bound.address === '::' ? '127.0.0.1' : bound.address;
    const baseUrl = `http://${publicHost}:${bound.port}`;
    this.server = server;
    this.address = {
      host: publicHost,
      port: bound.port,
      baseUrl,
    };

    return this.address;
  }

  getAddress(): HttpMcpServerAddress | undefined {
    return this.address;
  }

  mountDispatcher(dispatcher: ScopedMcpToolDispatcher): HttpScopedMcpEndpoint {
    if (!this.address) {
      throw new Error('HttpMcpRelayServer must be started before mounting dispatchers');
    }
    if (dispatcher.isRevoked()) {
      throw new McpRelayError(
        'DISPATCH_REVOKED',
        `Cannot mount already-revoked dispatcher '${dispatcher.endpointId}'`,
      );
    }

    const descriptor = dispatcher.getEndpoint();
    this.dispatchers.set(descriptor.endpointId, dispatcher);

    const url = `${this.address.baseUrl}/mcp/${descriptor.endpointId}`;

    return {
      ...descriptor,
      url,
      bearerToken: descriptor.token,
      invokeTool: async (call: HttpScopedMcpToolCall): Promise<HttpScopedMcpToolResult> => {
        const startedMs = Date.now();
        try {
          const output = await dispatcher.invoke(call.toolName, call.arguments);
          return {
            ok: true,
            output,
            textSummary: typeof output === 'string' ? output : JSON.stringify(output),
            durationMs: Math.max(0, Date.now() - startedMs),
          };
        } catch (err) {
          const errorCode =
            err instanceof McpRelayError
              ? err.code
              : err instanceof BudgetExhaustedError
                ? 'GLOBAL_BUDGET_EXHAUSTED'
                : 'EXECUTION_ERROR';
          const errorMessage = err instanceof Error ? err.message : String(err);
          return {
            ok: false,
            errorCode,
            errorMessage,
            durationMs: Math.max(0, Date.now() - startedMs),
          };
        }
      },
      revoke: async (reason?: string): Promise<void> => {
        dispatcher.revoke(reason);
        this.unmount(descriptor.endpointId);
      },
    };
  }

  /**
   * Mount a generic custom toolset (e.g. Agent Mesh `team_*` collaboration tools) on the
   * same authenticated Streamable HTTP JSON-RPC relay used by `mountDispatcher`.
   */
  mountToolSet(options: HttpMcpToolSetOptions): HttpMcpToolSetEndpoint {
    if (!this.address) {
      throw new Error('HttpMcpRelayServer must be started before mounting toolsets');
    }
    if (!Array.isArray(options.tools) || options.tools.length === 0) {
      throw new Error('mountToolSet requires at least one tool descriptor');
    }
    const toolsByName = new Map<string, HttpMcpCustomToolDescriptor>();
    for (const tool of options.tools) {
      if (
        typeof tool.name !== 'string' ||
        tool.name.length === 0 ||
        !/^[A-Za-z0-9._-]+$/.test(tool.name)
      ) {
        throw new Error(`Invalid custom MCP tool name: "${String(tool.name)}"`);
      }
      if (toolsByName.has(tool.name)) {
        throw new Error(`Duplicate custom MCP tool name: "${tool.name}"`);
      }
      toolsByName.set(tool.name, {
        name: tool.name,
        description: tool.description ?? '',
        inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
      });
    }

    const endpointId = options.endpointId ?? `toolset-${randomUUID()}`;
    if (this.dispatchers.has(endpointId) || this.toolSets.has(endpointId)) {
      throw new Error(`MCP endpoint "${endpointId}" is already mounted`);
    }
    const token = options.token ?? randomBytes(24).toString('hex');
    const label = options.label ?? endpointId;
    const record: MountedToolSet = {
      label,
      endpointId,
      token,
      branchId: options.branchId ?? label,
      maxEvalQuota: options.maxEvalQuota ?? 0,
      allowRag: options.allowRag ?? false,
      tools: Array.from(toolsByName.values()),
      toolsByName,
      invoke: options.invoke,
      onRevoke: options.onRevoke,
      revoked: false,
    };
    this.toolSets.set(endpointId, record);

    const url = `${this.address.baseUrl}/mcp/${endpointId}`;
    const allowedTools = record.tools.map((tool) => tool.name);

    return {
      endpointId,
      label,
      url,
      bearerToken: token,
      branchId: record.branchId,
      allowedTools,
      maxEvalQuota: record.maxEvalQuota,
      allowRag: record.allowRag,
      invokeTool: async (call: HttpScopedMcpToolCall): Promise<HttpScopedMcpToolResult> => {
        const startedMs = Date.now();
        try {
          if (record.revoked) {
            return {
              ok: false,
              errorCode: 'DISPATCH_REVOKED',
              errorMessage: `MCP toolset endpoint revoked: ${endpointId}`,
              durationMs: Math.max(0, Date.now() - startedMs),
            };
          }
          if (!record.toolsByName.has(call.toolName)) {
            return {
              ok: false,
              errorCode: 'UNKNOWN_TOOL',
              errorMessage: `Tool "${call.toolName}" is not mounted on endpoint "${endpointId}"`,
              durationMs: Math.max(0, Date.now() - startedMs),
            };
          }
          const output = await record.invoke(call.toolName, call.arguments ?? {});
          return {
            ok: true,
            output,
            textSummary: typeof output === 'string' ? output : JSON.stringify(output),
            durationMs: Math.max(0, Date.now() - startedMs),
          };
        } catch (err) {
          return {
            ok: false,
            errorCode: 'EXECUTION_ERROR',
            errorMessage: err instanceof Error ? err.message : String(err),
            durationMs: Math.max(0, Date.now() - startedMs),
          };
        }
      },
      revoke: async (reason?: string): Promise<void> => {
        if (record.revoked) return;
        record.revoked = true;
        try {
          record.onRevoke?.(reason);
        } catch {
          // Ignore revoke listener failures.
        }
        this.unmount(endpointId);
      },
    };
  }

  unmount(endpointId: string): boolean {
    const removedDispatcher = this.dispatchers.delete(endpointId);
    const removedToolSet = this.toolSets.delete(endpointId);
    return removedDispatcher || removedToolSet;
  }

  getActiveEndpointCount(): number {
    for (const [id, dispatcher] of this.dispatchers.entries()) {
      if (dispatcher.isRevoked()) {
        this.dispatchers.delete(id);
      }
    }
    for (const [id, record] of this.toolSets.entries()) {
      if (record.revoked) {
        this.toolSets.delete(id);
      }
    }
    return this.dispatchers.size + this.toolSets.size;
  }

  async close(): Promise<void> {
    this.dispatchers.clear();
    this.toolSets.clear();
    const server = this.server;
    this.server = undefined;
    this.address = undefined;

    if (!server) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? '/';
    const pathname = rawUrl.split('?')[0] ?? '/';
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'GET' && pathname === '/health') {
      sendJson(res, 200, {
        ok: true,
        activeEndpoints: this.getActiveEndpointCount(),
      });
      return;
    }

    const mcpMatch = /^\/mcp\/([^/]+)$/.exec(pathname);
    if (!mcpMatch) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    if (method !== 'POST') {
      res.setHeader('Allow', 'POST');
      sendJson(res, 405, { error: 'Method Not Allowed' });
      return;
    }

    const endpointId = decodeURIComponent(mcpMatch[1]!);
    const dispatcher = this.dispatchers.get(endpointId);
    const toolSet = dispatcher ? undefined : this.toolSets.get(endpointId);
    if (!dispatcher && !toolSet) {
      sendJson(res, 404, { error: `Unknown or unmounted MCP endpoint: ${endpointId}` });
      return;
    }

    if (dispatcher) {
      if (dispatcher.isRevoked()) {
        this.dispatchers.delete(endpointId);
        sendJson(res, 401, { error: `MCP endpoint revoked: ${endpointId}` });
        return;
      }
    } else if (toolSet?.revoked) {
      this.toolSets.delete(endpointId);
      sendJson(res, 401, { error: `MCP endpoint revoked: ${endpointId}` });
      return;
    }

    const expectedToken = dispatcher ? dispatcher.token : (toolSet as MountedToolSet).token;
    const authHeader = req.headers.authorization;
    const bearerMatch = typeof authHeader === 'string' ? /^Bearer\s+(.+)$/i.exec(authHeader) : null;
    if (!bearerMatch?.[1] || !constantTimeTokenMatch(bearerMatch[1].trim(), expectedToken)) {
      sendJson(res, 401, { error: 'Unauthorized: missing or invalid Bearer token' });
      return;
    }

    let parsedBody: unknown;
    try {
      parsedBody = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32700,
          message: err instanceof Error ? err.message : 'Parse error',
        },
      });
      return;
    }

    if (typeof parsedBody !== 'object' || parsedBody === null || Array.isArray(parsedBody)) {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      });
      return;
    }

    const rpcReq = parsedBody as Record<string, unknown>;
    const hasId = 'id' in rpcReq && rpcReq.id !== undefined;
    const rpcId = (rpcReq.id as string | number | null | undefined) ?? null;
    const rpcMethod = rpcReq.method;

    if (rpcReq.jsonrpc !== '2.0' || typeof rpcMethod !== 'string') {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id: rpcId,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
      });
      return;
    }

    // Notifications (no id) require no response payload
    if (!hasId) {
      res.statusCode = 202;
      res.end();
      return;
    }

    try {
      const adapter = dispatcher
        ? this.buildDispatcherAdapter(dispatcher)
        : this.buildToolSetAdapter(toolSet as MountedToolSet);
      const result = await this.dispatchJsonRpcMethod(adapter, rpcMethod, rpcReq.params);
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id: rpcId,
        result,
      });
    } catch (err) {
      const code =
        err instanceof RpcMethodNotFoundError
          ? -32601
          : err instanceof RpcInvalidParamsError
            ? -32602
            : -32603;
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id: rpcId,
        error: {
          code,
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  }

  private buildDispatcherAdapter(dispatcher: ScopedMcpToolDispatcher): McpJsonRpcAdapter {
    return {
      serverName: 'multiops-ascend-mcp-relay',
      listTools: () => {
        const endpoint = dispatcher.getEndpoint();
        return endpoint.allowedTools
          .filter((name): name is McpToolName => name in MCP_TOOL_CATALOG)
          .map((name) => MCP_TOOL_CATALOG[name]);
      },
      invoke: (toolName, args) => dispatcher.invoke(toolName, args),
      describeError: (err) => {
        const errorCode =
          err instanceof McpRelayError
            ? err.code
            : err instanceof BudgetExhaustedError
              ? 'GLOBAL_BUDGET_EXHAUSTED'
              : 'EXECUTION_ERROR';
        return { errorCode, message: err instanceof Error ? err.message : String(err) };
      },
    };
  }

  private buildToolSetAdapter(record: MountedToolSet): McpJsonRpcAdapter {
    const safeLabel = record.label.replace(/[^A-Za-z0-9_-]+/g, '-');
    return {
      serverName: `multiops-${safeLabel}`,
      listTools: () =>
        record.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      invoke: async (toolName, args) => {
        if (!record.toolsByName.has(toolName)) {
          throw new RpcInvalidParamsError(
            `Unknown tool "${toolName}" on endpoint "${record.endpointId}"`,
          );
        }
        if (typeof args !== 'object' || args === null || Array.isArray(args)) {
          throw new RpcInvalidParamsError('tools/call requires object params.arguments');
        }
        return record.invoke(toolName, args as Record<string, unknown>);
      },
      describeError: (err) => ({
        errorCode: 'EXECUTION_ERROR',
        message: err instanceof Error ? err.message : String(err),
      }),
    };
  }

  private async dispatchJsonRpcMethod(
    adapter: McpJsonRpcAdapter,
    method: string,
    params: unknown,
  ): Promise<unknown> {
    switch (method) {
      case 'initialize': {
        return {
          protocolVersion: '2024-11-05',
          capabilities: {
            tools: {
              listChanged: false,
            },
          },
          serverInfo: {
            name: adapter.serverName,
            version: '0.1.0',
          },
        };
      }
      case 'ping': {
        return {};
      }
      case 'tools/list': {
        return { tools: adapter.listTools() };
      }
      case 'tools/call': {
        if (typeof params !== 'object' || params === null || Array.isArray(params)) {
          throw new RpcInvalidParamsError('tools/call requires an object params payload');
        }
        const paramsObj = params as Record<string, unknown>;
        if (typeof paramsObj.name !== 'string' || paramsObj.name.length === 0) {
          throw new RpcInvalidParamsError('tools/call requires non-empty string params.name');
        }
        const toolName = paramsObj.name;
        const toolArgs = paramsObj.arguments ?? {};

        try {
          const output = await adapter.invoke(toolName, toolArgs);
          return {
            content: [
              {
                type: 'text',
                text: typeof output === 'string' ? output : JSON.stringify(output),
              },
            ],
            structuredContent: output,
            isError: false,
          };
        } catch (err) {
          if (err instanceof RpcMethodNotFoundError || err instanceof RpcInvalidParamsError) {
            throw err;
          }
          const { errorCode, message } = adapter.describeError(err);
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ errorCode, message }),
              },
            ],
            isError: true,
          };
        }
      }
      default: {
        throw new RpcMethodNotFoundError(`Method not found: ${method}`);
      }
    }
  }
}

class RpcMethodNotFoundError extends Error {}
class RpcInvalidParamsError extends Error {}
