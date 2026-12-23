import type { AgentErrorCode, RuntimeProfile } from '@multiops/contracts';
import type { AgentPermissionMode } from '@multiops/stage2-spi';
import type { ZodTypeAny } from 'zod';

/**
 * Buffered single/multi-push async iterable queue for streaming StandardAgentEvent instances
 * without losing early events emitted before a consumer begins iterating.
 */
export class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly buffer: T[] = [];
  private readonly waiters: Array<{
    resolve: (result: IteratorResult<T>) => void;
    reject: (err: unknown) => void;
  }> = [];
  private closed = false;
  private failure: unknown = undefined;
  private hasFailure = false;

  push(item: T): void {
    if (this.closed || this.hasFailure) {
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ value: item, done: false });
    } else {
      this.buffer.push(item);
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter?.resolve({ value: undefined as unknown as T, done: true });
    }
  }

  fail(err: unknown): void {
    if (this.closed || this.hasFailure) {
      return;
    }
    this.hasFailure = true;
    this.failure = err;
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter?.reject(err);
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.buffer.length > 0) {
          const value = this.buffer.shift() as T;
          return Promise.resolve({ value, done: false });
        }
        if (this.hasFailure) {
          return Promise.reject(this.failure);
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as unknown as T, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve, reject) => {
          this.waiters.push({ resolve, reject });
        });
      },
    };
  }
}

export interface CombinedAbortController {
  readonly signal: AbortSignal;
  isTimedOut(): boolean;
  isAborted(): boolean;
  getReason(): string | undefined;
  abortExternal(reason: string): void;
  cleanup(): void;
}

/**
 * Combines an external AbortSignal, manual handle.abort(reason), and a step timeoutMs
 * into a single deterministic AbortSignal with clear cause tracking.
 */
export function createCombinedAbort(
  parentSignal: AbortSignal | undefined,
  timeoutMs?: number,
): CombinedAbortController {
  const controller = new AbortController();
  let timedOut = false;
  let reasonText: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const triggerAbort = (reason: string, isTimeout: boolean): void => {
    if (controller.signal.aborted) {
      return;
    }
    timedOut = isTimeout;
    reasonText = reason;
    controller.abort(new Error(reason));
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const onParentAbort = (): void => {
    const raw = parentSignal?.reason;
    const msg = raw instanceof Error ? raw.message : typeof raw === 'string' ? raw : 'Aborted by caller';
    triggerAbort(msg, false);
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  if (
    typeof timeoutMs === 'number' &&
    Number.isFinite(timeoutMs) &&
    timeoutMs > 0 &&
    !controller.signal.aborted
  ) {
    timer = setTimeout(() => {
      triggerAbort(`Execution timed out after ${timeoutMs}ms`, true);
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    isAborted: () => controller.signal.aborted && !timedOut,
    getReason: () => reasonText,
    abortExternal: (reason: string) => triggerAbort(reason, false),
    cleanup: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    },
  };
}

/**
 * Check whether text matches any configured case-insensitive pattern (regex or substring fallback).
 */
export function matchesAnyPattern(text: string, patterns?: readonly string[]): boolean {
  if (!text || !patterns || patterns.length === 0) {
    return false;
  }
  for (const pattern of patterns) {
    if (!pattern) continue;
    try {
      const re = new RegExp(pattern, 'i');
      if (re.test(text)) {
        return true;
      }
    } catch {
      if (text.toLowerCase().includes(pattern.toLowerCase())) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Extract JSON payload from raw text or fenced markdown JSON blocks.
 */
export function extractJsonFromText(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error('Empty output cannot be parsed as JSON');
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to fenced / substring extraction
  }

  const fenceRegex = /```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/gi;
  let lastFenceMatch: string | undefined;
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(trimmed)) !== null) {
    if (match[1] !== undefined) {
      lastFenceMatch = match[1].trim();
    }
  }
  if (lastFenceMatch) {
    try {
      return JSON.parse(lastFenceMatch);
    } catch {
      // Fall through to balanced scan
    }
  }

  // Try scanning for the last balanced JSON object or array
  for (let start = trimmed.length - 1; start >= 0; start -= 1) {
    const ch = trimmed[start];
    if (ch !== '{' && ch !== '[') continue;
    const candidate = trimmed.slice(start);
    try {
      return JSON.parse(candidate);
    } catch {
      // Ignore partial tail
    }
  }

  // Forward scan for first balanced JSON object/array
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch !== '{' && ch !== '[') continue;
    const close = ch === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < trimmed.length; j += 1) {
      const c = trimmed[j];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (c === '\\') {
          escaped = true;
        } else if (c === '"') {
          inString = false;
        }
        continue;
      }
      if (c === '"') {
        inString = true;
      } else if (c === ch) {
        depth += 1;
      } else if (c === close) {
        depth -= 1;
        if (depth === 0) {
          const slice = trimmed.slice(i, j + 1);
          try {
            return JSON.parse(slice);
          } catch {
            break;
          }
        }
      }
    }
  }

  throw new Error('No valid JSON structure found in agent output');
}

export type StructuredOutputValidationResult<TOutput> =
  | { ok: true; value: TOutput }
  | { ok: false; errorMessage: string };

/**
 * Parse and validate agent output against an optional Zod schema.
 */
export function validateStructuredOutput<TOutput>(
  outputText: string,
  schema: ZodTypeAny | undefined,
): StructuredOutputValidationResult<TOutput | undefined> {
  if (!schema) {
    return { ok: true, value: undefined };
  }
  let parsed: unknown;
  try {
    parsed = extractJsonFromText(outputText);
  } catch (err) {
    return {
      ok: false,
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    return {
      ok: false,
      errorMessage: `Output schema validation failed: ${result.error.issues
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ')}`,
    };
  }
  return { ok: true, value: result.data as TOutput };
}

/**
 * Build CLI arguments for model override according to RuntimeProfile.
 */
export function buildModelCliArgs(profile: RuntimeProfile, modelOverride?: string): string[] {
  const model = modelOverride ?? (typeof profile.protocolOptions?.model === 'string' ? profile.protocolOptions.model : undefined);
  if (!model || !profile.modelFlag) {
    return [];
  }
  return [profile.modelFlag, model];
}

export interface ReasoningEffortCliDeclaration {
  flag?: string;
  configKey?: string;
}

/**
 * Append a deterministic, host-enforced read-deny policy to a static brief.
 * The prompt is advisory; the strategy/host also performs deterministic scans.
 */
export function appendReadIsolationPolicy(
  staticBriefMarkdown: string,
  envelope: { deniedReadPaths?: readonly string[]; deniedGlobs?: readonly string[] },
): string {
  const paths = envelope.deniedReadPaths ?? [];
  const globs = envelope.deniedGlobs ?? [];
  if (paths.length === 0 && globs.length === 0) {
    return staticBriefMarkdown;
  }
  if (staticBriefMarkdown.includes('## Host-Enforced Anti-Read Policy')) {
    return staticBriefMarkdown;
  }
  const sections = [
    '## Host-Enforced Anti-Read Policy',
    'You MUST NOT read, copy, inspect, link, dlopen, or otherwise access:',
    ...paths.map((entry) => `- Path: ${entry}`),
    ...globs.map((entry) => `- Glob: ${entry}`),
    'Do not attempt to recover reference source, golden outputs, or sealed binaries through shell commands.',
  ];
  return `${staticBriefMarkdown}\n\n${sections.join('\n')}`;
}

function executableStem(executable: string | undefined): string {
  const base = (executable ?? '').split(/[\\/]/).pop() ?? '';
  return base.replace(/\.[^.]+$/, '').toLowerCase();
}

/**
 * Infer the transport for reasoning effort when an older custom profile overrides a
 * built-in preset but omits the declarative fields.
 */
export function inferReasoningEffortDeclaration(
  profile: RuntimeProfile,
): ReasoningEffortCliDeclaration {
  const id = profile.profileId.toLowerCase();
  const stem = executableStem(profile.executable);
  if (id === 'claude-code' || stem === 'claude') {
    return { flag: '--effort' };
  }
  if (id === 'codex' || id === 'codex-exec' || stem === 'codex') {
    return { configKey: 'model_reasoning_effort' };
  }
  return {};
}

export function resolveReasoningEffortValue(
  profile: RuntimeProfile,
  reasoningEffortOverride?: string,
): string | undefined {
  const explicit = reasoningEffortOverride?.trim();
  if (explicit) return explicit;
  const configured = profile.protocolOptions?.reasoningEffort;
  return typeof configured === 'string' && configured.trim()
    ? configured.trim()
    : undefined;
}

/**
 * Build CLI arguments used to pass reasoning effort to a CLI runtime.
 * Explicit profile declarations win; known profile families are inferred for legacy
 * custom profiles that predate the declarative fields.
 */
export function buildReasoningEffortCliArgs(
  profile: RuntimeProfile,
  reasoningEffortOverride?: string,
): string[] {
  const effort = resolveReasoningEffortValue(profile, reasoningEffortOverride);
  if (!effort) return [];
  const inferred = inferReasoningEffortDeclaration(profile);
  const flag = profile.reasoningEffortFlag ?? inferred.flag;
  const configKey = profile.reasoningEffortConfigKey ?? inferred.configKey;
  if (flag) return [flag, effort];
  if (configKey) return ['-c', `${configKey}=${effort}`];
  return [];
}

/**
 * Build CLI arguments for permission mode & disallowedTools according to RuntimeProfile.
 */
export function buildPermissionCliArgs(
  profile: RuntimeProfile,
  permissionMode: AgentPermissionMode,
  options: { allowedTools?: readonly string[] } = {},
): string[] {
  const policy = profile.permissionPolicy;
  if (!policy) {
    return [];
  }
  const args: string[] = [];
  if (permissionMode === 'read_only' && policy.readOnlyFlags) {
    args.push(...policy.readOnlyFlags);
  } else if (permissionMode === 'workspace_write' && policy.workspaceWriteFlags) {
    args.push(...policy.workspaceWriteFlags);
  }
  if (policy.disallowedTools && policy.disallowedTools.length > 0 && policy.disallowedToolsFlag) {
    args.push(policy.disallowedToolsFlag, policy.disallowedTools.join(','));
  }
  // Auto-deny (dontAsk) modes reject MCP tools unless they are explicitly pre-approved.
  // Only the tools actually exposed by this session's scoped relay endpoints are allowed.
  if (
    permissionMode === 'read_only' &&
    policy.allowedToolsFlag &&
    options.allowedTools &&
    options.allowedTools.length > 0
  ) {
    args.push(policy.allowedToolsFlag, options.allowedTools.join(','));
  }
  return args;
}

/**
 * Build CLI arguments for cli-flag / thread-resume strategies when resumeSessionId is supplied.
 */
export function buildResumeCliArgs(profile: RuntimeProfile, resumeSessionId?: string): string[] {
  if (!resumeSessionId || !profile.resumeStrategy) {
    return [];
  }
  if (profile.resumeStrategy.mode === 'cli-flag') {
    return [profile.resumeStrategy.flag ?? '--resume', resumeSessionId];
  }
  return [];
}

/**
 * Map a generic error message or text snippet to a fine-grained AgentErrorCode.
 */
export function classifyErrorText(text: string): AgentErrorCode {
  const lower = text.toLowerCase();
  if (
    lower.includes('anti-abuse') ||
    text.includes('反滥用') ||
    text.includes('偏离了正常') ||
    lower.includes('429') ||
    lower.includes('rate limit') ||
    lower.includes('too many requests')
  ) {
    return 'RATE_LIMITED';
  }
  if (lower.includes('401') || lower.includes('unauthorized') || lower.includes('invalid_api_key') || lower.includes('authentication')) {
    return 'AUTH_FAILED';
  }
  if (lower.includes('403') || lower.includes('forbidden') || lower.includes('permission denied')) {
    return 'PERMISSION_DENIED';
  }
  if (lower.includes('quota') || lower.includes('insufficient_quota') || lower.includes('billing')) {
    return 'QUOTA_EXCEEDED';
  }
  if (lower.includes('context') && (lower.includes('length') || lower.includes('overflow') || lower.includes('too long'))) {
    return 'CONTEXT_OVERFLOW';
  }
  if (lower.includes('timed out') || lower.includes('timeout') || lower.includes('408') || lower.includes('504')) {
    return 'REQUEST_TIMEOUT';
  }
  if (lower.includes('econnreset') || lower.includes('enotfound') || lower.includes('econnrefused') || lower.includes('502') || lower.includes('503') || lower.includes('500')) {
    return 'TRANSIENT_NETWORK';
  }
  return 'UNKNOWN';
}

/**
 * Produce a safe short summary string for tool args or outputs in StandardAgentEvent.
 */
export function summarizeValue(value: unknown, maxLength = 240): string {
  if (value === undefined || value === null) {
    return '';
  }
  const str = typeof value === 'string' ? value : JSON.stringify(value);
  if (str.length <= maxLength) {
    return str;
  }
  return `${str.slice(0, Math.max(0, maxLength - 3))}...`;
}
