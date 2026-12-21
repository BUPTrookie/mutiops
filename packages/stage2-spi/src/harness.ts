import type {
  AgentErrorCode,
  AgentRole,
  HarnessCapabilities,
  ProtocolDriverType,
  RuntimeProfile,
  StandardAgentEvent,
} from '@multiops/contracts';
import type { ZodTypeAny } from 'zod';

/**
 * Filesystem write permissions granted to an isolated agent harness dispatch.
 */
export type AgentPermissionMode = 'read_only' | 'workspace_write';

/**
 * Terminal outcome status of a single agent harness execution turn.
 */
export type AgentExecutionStatus = 'completed' | 'failed' | 'interrupted' | 'timeout';

/**
 * Token consumption reported by an agent harness adapter.
 */
export interface AgentUsageMetrics {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
}

/**
 * Controlled tool invocation request routed through a per-dispatch local MCP relay.
 */
export interface ScopedMcpToolCall {
  callId?: string;
  toolName: string;
  arguments: Record<string, unknown>;
}

/**
 * Structured result returned from a scoped local MCP relay tool invocation.
 */
export interface ScopedMcpToolResult {
  ok: boolean;
  output?: unknown;
  textSummary?: string;
  errorCode?: AgentErrorCode;
  errorMessage?: string;
  durationMs?: number;
}

/**
 * Short-lived, branch-scoped MCP relay endpoint issued by the host for hybrid-mode agents.
 */
export interface ScopedMcpEndpoint {
  readonly endpointId: string;
  readonly url: string;
  readonly bearerToken: string;
  readonly branchId: string;
  readonly allowedTools: readonly string[];
  readonly maxEvalQuota: number;
  readonly allowRag: boolean;
  /** Charged verify/profile operations on this embedded MCP endpoint. */
  readonly evalsConsumed?: number;
  readonly expiresAt?: string;
  invokeTool(call: ScopedMcpToolCall): Promise<ScopedMcpToolResult>;
  revoke(): Promise<void>;
}

/**
 * Only real HTTP(S) relay endpoints can be injected into child CLI/ACP runtimes.
 * `mcp://local-relay/...` is an in-process descriptor used by demo/tests/host invokeTool.
 */
export function isInjectableHttpMcpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Unified task input envelope passed into Layer 2 heterogeneous agent harness adapters.
 */
export interface AgentTaskEnvelope {
  dispatchId: string;
  role: AgentRole;
  workingDirectory: string;
  readOnlyPaths: string[];
  /** Explicit host-enforced deny-list for source/config paths that must never be read. */
  deniedReadPaths?: string[];
  /** Glob-style deny-list applied by harness prompts and host-side anti-cheat scans. */
  deniedGlobs?: string[];
  permissionMode: AgentPermissionMode;
  modelOverride?: string;
  resumeSessionId?: string;
  /** Immutable rules and architecture instructions kept stable for prompt caching. */
  staticBriefMarkdown: string;
  /** Dynamic per-turn error diagnostics, profiling summaries, or steering instructions. */
  perTurnPrompt: string;
  mcpEndpoints?: ScopedMcpEndpoint[];
  /** Extra environment variables passed to CLI harness processes (e.g. MULTIOPS_* mesh context). */
  envOverrides?: Record<string, string>;
  outputSchema?: ZodTypeAny;
  /** Optional execution deadline; omit to run without a timeout. */
  timeoutMs?: number;
  abortSignal: AbortSignal;
}

/**
 * Normalized final result resolved once an agent dispatch finishes.
 */
export interface AgentExecutionResult<TOutput = unknown> {
  status: AgentExecutionStatus;
  outputText: string;
  structuredOutput?: TOutput;
  providerSessionId?: string;
  resumeRejected?: boolean;
  usage?: AgentUsageMetrics;
  errorCode?: AgentErrorCode;
  errorMessage?: string;
}

/**
 * Live handle to an executing agent dispatch, supporting streaming events, steering, and abort.
 */
export interface AgentSessionHandle<TOutput = unknown> {
  readonly dispatchId: string;
  readonly events: AsyncIterable<StandardAgentEvent>;
  readonly result: Promise<AgentExecutionResult<TOutput>>;
  steer?(guidance: string): Promise<void>;
  respondToRequest?(requestId: string, answer: unknown): Promise<void>;
  abort(reason: string): Promise<void>;
}

/**
 * Health check outcome reported by a configured agent harness instance.
 */
export interface AgentHarnessHealthCheckResult {
  ok: boolean;
  version?: string;
  message?: string;
}

/**
 * Configured heterogeneous agent harness instance (built-in preset or zero-code custom RuntimeProfile).
 */
export interface AgentHarnessInstance {
  readonly instanceId: string;
  readonly presetId: string;
  readonly protocolDriver: ProtocolDriverType;
  readonly profile?: Readonly<RuntimeProfile>;
  getCapabilities(): HarnessCapabilities;
  execute<TOutput = unknown>(envelope: AgentTaskEnvelope): Promise<AgentSessionHandle<TOutput>>;
  healthCheck(): Promise<AgentHarnessHealthCheckResult>;
}

/**
 * Extensible protocol driver interface for registering built-in or custom underlying protocol transports.
 */
export interface HarnessProtocolDriver {
  readonly protocolDriver: ProtocolDriverType;
  createInstance(instanceId: string, profile: RuntimeProfile): AgentHarnessInstance;
}

/**
 * Registry resolving configured agent harness instances by instance ID or workflow role.
 */
export interface AgentHarnessRegistry {
  resolveForRole(role: AgentRole | (string & {})): AgentHarnessInstance;
  get(instanceId: string): AgentHarnessInstance | undefined;
  require(instanceId: string): AgentHarnessInstance;
  list(): readonly AgentHarnessInstance[];
}
