import type { AgentErrorCode, StandardAgentEvent } from '@multiops/contracts';
import { classifyErrorText } from './utils.js';

export type ToolStartedEvent = Extract<StandardAgentEvent, { type: 'tool.started' }>;
export type ToolFinishedEvent = Extract<StandardAgentEvent, { type: 'tool.finished' }>;

export interface DialectStderrPromotion {
  errorCode: AgentErrorCode;
  message: string;
}

export interface DialectHook {
  readonly dialectId: string;
  /** Grace period (ms) to wait for async model advertisement after ACP initialize (Qoder). */
  readonly modelAdvertisementGraceMs?: number;
  /** Omit `"jsonrpc": "2.0"` on outgoing App-Server frames (ZCode unframed dialect). */
  readonly omitJsonRpcHeader?: boolean;
  /** Accept incoming App-Server frames without `"jsonrpc": "2.0"` header. */
  readonly acceptUnframedJsonRpc?: boolean;
  enrichToolStarted?(
    event: ToolStartedEvent,
    rawMeta?: Record<string, unknown>,
  ): ToolStartedEvent;
  enrichToolFinished?(
    event: ToolFinishedEvent,
    rawMeta?: Record<string, unknown>,
  ): ToolFinishedEvent;
  promoteStderrError?(stderrLines: readonly string[]): DialectStderrPromotion | undefined;
}

const HTTP_4XX_PATTERN =
  /\b(?:http(?:\/\d+(?:\.\d+)?)?\s+4\d{2}|status(?:\s*code)?\s*[:=]\s*4\d{2}|401\s+unauthorized|403\s+forbidden|404\s+not\s+found|429\s+too\s+many\s+requests|invalid_api_key|insufficient_quota|rate\s*limit)\b/i;

/**
 * Promote silent HTTP 4xx or auth/rate-limit diagnostics printed only to stderr
 * into structured AgentErrorCode failures.
 */
export function promoteStderr4xxError(
  stderrLines: readonly string[],
): DialectStderrPromotion | undefined {
  for (const line of stderrLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (HTTP_4XX_PATTERN.test(trimmed)) {
      return {
        errorCode: classifyErrorText(trimmed),
        message: trimmed,
      };
    }
  }
  return undefined;
}

export const defaultDialectHook: DialectHook = {
  dialectId: 'default',
  promoteStderrError: promoteStderr4xxError,
};

export const codebuddyDialectHook: DialectHook = {
  dialectId: 'codebuddy',
  enrichToolStarted(event, rawMeta) {
    if (!rawMeta) {
      return event;
    }
    const metaToolName =
      typeof rawMeta['codebuddy.ai/toolName'] === 'string'
        ? rawMeta['codebuddy.ai/toolName']
        : typeof rawMeta['codebuddy.ai/tool_name'] === 'string'
          ? rawMeta['codebuddy.ai/tool_name']
          : undefined;
    if (!metaToolName) {
      return event;
    }
    return {
      ...event,
      toolName: metaToolName,
    };
  },
  enrichToolFinished(event, rawMeta) {
    if (!rawMeta) {
      return event;
    }
    const rawResponse = rawMeta['codebuddy.ai/rawResponse'];
    let exitCode: number | undefined;
    if (rawResponse && typeof rawResponse === 'object' && !Array.isArray(rawResponse)) {
      const candidate = (rawResponse as Record<string, unknown>).exitCode;
      if (typeof candidate === 'number') {
        exitCode = candidate;
      }
    } else if (typeof rawMeta['codebuddy.ai/rawResponse.exitCode'] === 'number') {
      exitCode = rawMeta['codebuddy.ai/rawResponse.exitCode'];
    }

    if (exitCode === undefined) {
      return event;
    }

    const ok = exitCode === 0;
    const summaryPrefix = event.resultSummary ? `${event.resultSummary} ` : '';
    return {
      ...event,
      ok,
      resultSummary: `${summaryPrefix}(exitCode=${exitCode})`.trim(),
    };
  },
  promoteStderrError: promoteStderr4xxError,
};

export const qoderDialectHook: DialectHook = {
  dialectId: 'qoder',
  modelAdvertisementGraceMs: 1500,
  promoteStderrError: promoteStderr4xxError,
};

export const zcodeUnframedDialectHook: DialectHook = {
  dialectId: 'zcode-unframed',
  omitJsonRpcHeader: true,
  acceptUnframedJsonRpc: true,
  promoteStderrError: promoteStderr4xxError,
};

const BUILTIN_DIALECTS = new Map<string, DialectHook>([
  [defaultDialectHook.dialectId, defaultDialectHook],
  [codebuddyDialectHook.dialectId, codebuddyDialectHook],
  [qoderDialectHook.dialectId, qoderDialectHook],
  [zcodeUnframedDialectHook.dialectId, zcodeUnframedDialectHook],
]);

export function getDialectHook(dialectId?: string): DialectHook {
  if (!dialectId) {
    return defaultDialectHook;
  }
  return BUILTIN_DIALECTS.get(dialectId) ?? defaultDialectHook;
}

export function listDialectHooks(): readonly DialectHook[] {
  return Array.from(BUILTIN_DIALECTS.values());
}
