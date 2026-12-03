import { timingSafeEqual } from 'node:crypto';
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

  unmount(endpointId: string): boolean {
    return this.dispatchers.delete(endpointId);
  }

  getActiveEndpointCount(): number {
    for (const [id, dispatcher] of this.dispatchers.entries()) {
      if (dispatcher.isRevoked()) {
        this.dispatchers.delete(id);
      }
    }
    return this.dispatchers.size;
  }

  async close(): Promise<void> {
    this.dispatchers.clear();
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
    if (!dispatcher) {
      sendJson(res, 404, { error: `Unknown or unmounted MCP endpoint: ${endpointId}` });
      return;
    }

    if (dispatcher.isRevoked()) {
      this.dispatchers.delete(endpointId);
      sendJson(res, 401, { error: `MCP endpoint revoked: ${endpointId}` });
      return;
    }

    const authHeader = req.headers.authorization;
    const bearerMatch = typeof authHeader === 'string' ? /^Bearer\s+(.+)$/i.exec(authHeader) : null;
    if (!bearerMatch?.[1] || !constantTimeTokenMatch(bearerMatch[1].trim(), dispatcher.token)) {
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
      const result = await this.dispatchJsonRpcMethod(dispatcher, rpcMethod, rpcReq.params);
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

  private async dispatchJsonRpcMethod(
    dispatcher: ScopedMcpToolDispatcher,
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
            name: 'multiops-ascend-mcp-relay',
            version: '0.1.0',
          },
        };
      }
      case 'ping': {
        return {};
      }
      case 'tools/list': {
        const endpoint = dispatcher.getEndpoint();
        const tools = endpoint.allowedTools
          .filter((name): name is McpToolName => name in MCP_TOOL_CATALOG)
          .map((name) => MCP_TOOL_CATALOG[name]);
        return { tools };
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
          const output = await dispatcher.invoke(toolName, toolArgs);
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
          const errorCode =
            err instanceof McpRelayError
              ? err.code
              : err instanceof BudgetExhaustedError
                ? 'GLOBAL_BUDGET_EXHAUSTED'
                : 'EXECUTION_ERROR';
          const message = err instanceof Error ? err.message : String(err);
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
