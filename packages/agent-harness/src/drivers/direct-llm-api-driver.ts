import type {
  AgentErrorCode,
  RuntimeProfile,
  StandardAgentEvent,
} from '@multiops/contracts';
import type {
  AgentExecutionResult,
  AgentHarnessHealthCheckResult,
  AgentHarnessInstance,
  AgentSessionHandle,
  AgentTaskEnvelope,
  AgentUsageMetrics,
  HarnessProtocolDriver,
  ScopedMcpEndpoint,
} from '@multiops/stage2-spi';
import {
  AsyncEventQueue,
  appendReadIsolationPolicy,
  classifyErrorText,
  createCombinedAbort,
  resolveReasoningEffortValue,
  summarizeValue,
  validateStructuredOutput,
} from '../utils.js';
import { deriveCapabilities, type DriverOptions } from './base.js';

interface RegisteredToolEntry {
  toolName: string;
  endpoint: ScopedMcpEndpoint;
}

const ANTHROPIC_REASONING_BUDGETS: Readonly<Record<string, number>> = {
  low: 2_048,
  medium: 8_192,
  high: 16_384,
  xhigh: 24_576,
  max: 32_768,
};

function buildToolIndex(
  endpoints?: readonly ScopedMcpEndpoint[],
): Map<string, RegisteredToolEntry> {
  const index = new Map<string, RegisteredToolEntry>();
  if (!endpoints) {
    return index;
  }
  for (const endpoint of endpoints) {
    for (const toolName of endpoint.allowedTools) {
      if (!index.has(toolName)) {
        index.set(toolName, { toolName, endpoint });
      }
    }
  }
  return index;
}

function resolveApiConfig(profile: RuntimeProfile, modelOverride?: string): {
  apiFormat: 'openai' | 'anthropic';
  baseUrl: string;
  model: string;
  apiKey: string;
  maxToolRounds: number;
  maxTokens: number;
  temperature?: number;
  reasoningEffort?: string;
} {
  const opts = profile.protocolOptions ?? {};
  const apiFormat =
    opts.apiFormat === 'anthropic' ? 'anthropic' : 'openai';
  const defaultBaseUrl =
    apiFormat === 'anthropic'
      ? 'https://api.anthropic.com'
      : 'https://api.openai.com/v1';
  const baseUrl =
    typeof opts.baseUrl === 'string'
      ? opts.baseUrl.replace(/\/+$/, '')
      : defaultBaseUrl;
  const model =
    modelOverride ??
    (typeof opts.model === 'string'
      ? opts.model
      : apiFormat === 'anthropic'
        ? 'claude-sonnet-4-20250514'
        : 'gpt-4o');
  const apiKeyEnvVar =
    typeof opts.apiKeyEnvVar === 'string'
      ? opts.apiKeyEnvVar
      : apiFormat === 'anthropic'
        ? 'ANTHROPIC_API_KEY'
        : 'OPENAI_API_KEY';
  const apiKey =
    (typeof opts.apiKey === 'string' ? opts.apiKey : undefined) ??
    profile.env?.[apiKeyEnvVar] ??
    process.env[apiKeyEnvVar] ??
    '';
  const maxToolRounds =
    typeof opts.maxToolRounds === 'number' && opts.maxToolRounds > 0
      ? opts.maxToolRounds
      : 16;
  const maxTokens =
    typeof opts.maxTokens === 'number' && opts.maxTokens > 0
      ? opts.maxTokens
      : 4096;
  const temperature =
    typeof opts.temperature === 'number' ? opts.temperature : undefined;
  const reasoningEffort = resolveReasoningEffortValue(profile);

  return {
    apiFormat,
    baseUrl,
    model,
    apiKey,
    maxToolRounds,
    maxTokens,
    temperature,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

function mapHttpStatusToErrorCode(status: number, bodyText: string): AgentErrorCode {
  if (status === 401 || status === 403) {
    return status === 401 ? 'AUTH_FAILED' : 'PERMISSION_DENIED';
  }
  if (status === 429) {
    return bodyText.toLowerCase().includes('quota')
      ? 'QUOTA_EXCEEDED'
      : 'RATE_LIMITED';
  }
  if (status === 408 || status === 504) {
    return 'REQUEST_TIMEOUT';
  }
  if (status >= 500) {
    return 'TRANSIENT_NETWORK';
  }
  return classifyErrorText(bodyText);
}

export class DirectLlmApiProtocolDriver implements HarnessProtocolDriver {
  readonly protocolDriver = 'direct-llm-api' as const;

  constructor(private readonly options: DriverOptions = {}) {}

  createInstance(instanceId: string, profile: RuntimeProfile): AgentHarnessInstance {
    return new DirectLlmApiHarnessInstance(instanceId, profile, this.options);
  }
}

class DirectLlmApiHarnessInstance implements AgentHarnessInstance {
  readonly presetId: string;
  readonly protocolDriver = 'direct-llm-api' as const;

  constructor(
    readonly instanceId: string,
    readonly profile: Readonly<RuntimeProfile>,
    private readonly options: DriverOptions,
  ) {
    this.presetId = profile.profileId;
  }

  getCapabilities() {
    return {
      ...deriveCapabilities(this.profile),
      supportsActiveSteering: false,
      supportsToolApprovalHooks: false,
    };
  }

  async healthCheck(): Promise<AgentHarnessHealthCheckResult> {
    const cfg = resolveApiConfig(this.profile);
    if (!cfg.apiKey && !this.options.fetchImpl) {
      return {
        ok: false,
        message: `Missing API key for Direct LLM API profile "${this.profile.profileId}"`,
      };
    }
    return { ok: true, message: `${cfg.apiFormat} (${cfg.baseUrl})` };
  }

  async execute<TOutput = unknown>(
    envelope: AgentTaskEnvelope,
  ): Promise<AgentSessionHandle<TOutput>> {
    const fetchImpl = this.options.fetchImpl ?? globalThis.fetch;
    const cfg = resolveApiConfig(this.profile, envelope.modelOverride);
    const staticBriefMarkdown = appendReadIsolationPolicy(
      envelope.staticBriefMarkdown,
      envelope,
    );
    const events = new AsyncEventQueue<StandardAgentEvent>();
    const combinedAbort = createCombinedAbort(envelope.abortSignal, envelope.timeoutMs);
    const toolIndex = buildToolIndex(envelope.mcpEndpoints);
    const providerSessionId = `direct-${envelope.dispatchId}`;

    const accumulateUsage = (
      current: AgentUsageMetrics | undefined,
      delta: AgentUsageMetrics,
    ): AgentUsageMetrics => ({
      inputTokens: (current?.inputTokens ?? 0) + delta.inputTokens,
      outputTokens: (current?.outputTokens ?? 0) + delta.outputTokens,
      cachedTokens:
        delta.cachedTokens !== undefined || current?.cachedTokens !== undefined
          ? (current?.cachedTokens ?? 0) + (delta.cachedTokens ?? 0)
          : undefined,
    });

    const invokeScopedTool = async (
      callId: string,
      toolName: string,
      rawArgs: unknown,
    ): Promise<string> => {
      const argsObj =
        rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {};
      events.push({
        type: 'tool.started',
        callId,
        toolName,
        argsSummary: summarizeValue(argsObj),
      });

      const entry = toolIndex.get(toolName);
      if (!entry) {
        const errorMsg = `Tool "${toolName}" is not permitted or not registered in scoped MCP endpoints`;
        events.push({
          type: 'tool.finished',
          callId,
          ok: false,
          resultSummary: errorMsg,
          durationMs: 0,
        });
        return JSON.stringify({ ok: false, errorMessage: errorMsg });
      }

      const started = Date.now();
      try {
        const res = await entry.endpoint.invokeTool({
          callId,
          toolName,
          arguments: argsObj,
        });
        const durationMs = res.durationMs ?? Math.max(0, Date.now() - started);
        events.push({
          type: 'tool.finished',
          callId,
          ok: res.ok,
          resultSummary: summarizeValue(
            res.textSummary ?? res.output ?? res.errorMessage ?? '',
          ),
          durationMs,
        });
        return JSON.stringify(res.output ?? res);
      } catch (err) {
        const durationMs = Math.max(0, Date.now() - started);
        const msg = err instanceof Error ? err.message : String(err);
        events.push({
          type: 'tool.finished',
          callId,
          ok: false,
          resultSummary: msg,
          durationMs,
        });
        return JSON.stringify({ ok: false, errorMessage: msg });
      }
    };

    const result = (async (): Promise<AgentExecutionResult<TOutput>> => {
      let totalUsage: AgentUsageMetrics | undefined;
      let outputText = '';

      try {
        events.push({
          type: 'session.started',
          providerSessionId,
        });

        if (cfg.apiFormat === 'openai') {
          const messages: Array<Record<string, unknown>> = [];
          if (staticBriefMarkdown.trim()) {
            messages.push({
              role: 'system',
              content: staticBriefMarkdown,
            });
          }
          messages.push({
            role: 'user',
            content: envelope.perTurnPrompt,
          });

          const tools = Array.from(toolIndex.values()).map((entry) => ({
            type: 'function',
            function: {
              name: entry.toolName,
              description: `Scoped MCP relay tool ${entry.toolName}`,
              parameters: {
                type: 'object',
                additionalProperties: true,
              },
            },
          }));

          for (let round = 0; round < cfg.maxToolRounds; round += 1) {
            const body: Record<string, unknown> = {
              model: cfg.model,
              messages,
              ...(cfg.temperature !== undefined ? { temperature: cfg.temperature } : {}),
              ...(cfg.reasoningEffort
                ? { reasoning_effort: cfg.reasoningEffort }
                : {}),
              ...(tools.length > 0 ? { tools } : {}),
              ...(envelope.outputSchema && tools.length === 0
                ? { response_format: { type: 'json_object' } }
                : {}),
            };

            const res = await fetchImpl(`${cfg.baseUrl}/chat/completions`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
              },
              body: JSON.stringify(body),
              signal: combinedAbort.signal,
            });

            if (!res.ok) {
              const errBody = await res.text().catch(() => res.statusText);
              const errorCode = mapHttpStatusToErrorCode(res.status, errBody);
              events.push({
                type: 'turn.terminal',
                status: 'failed',
                errorCode,
              });
              return {
                status: 'failed',
                outputText,
                providerSessionId,
                usage: totalUsage,
                errorCode,
                errorMessage: `HTTP ${res.status}: ${errBody}`,
              };
            }

            const data = (await res.json()) as Record<string, unknown>;
            if (data.usage && typeof data.usage === 'object') {
              const u = data.usage as Record<string, unknown>;
              const promptDetails =
                u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object'
                  ? (u.prompt_tokens_details as Record<string, unknown>)
                  : undefined;
              const deltaUsage: AgentUsageMetrics = {
                inputTokens: Number(u.prompt_tokens ?? u.input_tokens ?? 0),
                outputTokens: Number(u.completion_tokens ?? u.output_tokens ?? 0),
                cachedTokens:
                  typeof promptDetails?.cached_tokens === 'number'
                    ? promptDetails.cached_tokens
                    : undefined,
              };
              totalUsage = accumulateUsage(totalUsage, deltaUsage);
              events.push({
                type: 'usage.updated',
                inputTokens: deltaUsage.inputTokens,
                outputTokens: deltaUsage.outputTokens,
                cachedTokens: deltaUsage.cachedTokens,
              });
            }

            const choices = Array.isArray(data.choices)
              ? (data.choices as Array<Record<string, unknown>>)
              : [];
            const firstChoice = choices[0];
            const message =
              firstChoice?.message && typeof firstChoice.message === 'object'
                ? (firstChoice.message as Record<string, unknown>)
                : {};

            if (typeof message.reasoning_content === 'string' && message.reasoning_content) {
              events.push({ type: 'thinking.delta', text: message.reasoning_content });
            }

            if (typeof message.content === 'string' && message.content) {
              outputText += message.content;
              events.push({ type: 'text.delta', text: message.content });
            }

            const toolCalls = Array.isArray(message.tool_calls)
              ? (message.tool_calls as Array<Record<string, unknown>>)
              : [];
            if (toolCalls.length === 0) {
              break;
            }

            messages.push(message);
            for (const tc of toolCalls) {
              const callId = String(tc.id ?? `call-${Date.now()}`);
              const fn =
                tc.function && typeof tc.function === 'object'
                  ? (tc.function as Record<string, unknown>)
                  : {};
              const toolName = String(fn.name ?? 'tool');
              let parsedArgs: unknown = {};
              if (typeof fn.arguments === 'string' && fn.arguments.trim()) {
                try {
                  parsedArgs = JSON.parse(fn.arguments);
                } catch {
                  parsedArgs = { raw: fn.arguments };
                }
              } else if (fn.arguments && typeof fn.arguments === 'object') {
                parsedArgs = fn.arguments;
              }
              const toolResultStr = await invokeScopedTool(
                callId,
                toolName,
                parsedArgs,
              );
              messages.push({
                role: 'tool',
                tool_call_id: callId,
                content: toolResultStr,
              });
            }
          }
        } else {
          // Anthropic /v1/messages
          const messages: Array<Record<string, unknown>> = [
            { role: 'user', content: envelope.perTurnPrompt },
          ];
          const tools = Array.from(toolIndex.values()).map((entry) => ({
            name: entry.toolName,
            description: `Scoped MCP relay tool ${entry.toolName}`,
            input_schema: {
              type: 'object',
              additionalProperties: true,
            },
          }));

          for (let round = 0; round < cfg.maxToolRounds; round += 1) {
            const thinkingBudget = cfg.reasoningEffort
              ? ANTHROPIC_REASONING_BUDGETS[cfg.reasoningEffort.toLowerCase()]
              : undefined;
            const effectiveMaxTokens = thinkingBudget
              ? Math.max(cfg.maxTokens, thinkingBudget + 2_048)
              : cfg.maxTokens;
            const body: Record<string, unknown> = {
              model: cfg.model,
              max_tokens: effectiveMaxTokens,
              ...(staticBriefMarkdown.trim()
                ? { system: staticBriefMarkdown }
                : {}),
              messages,
              ...(tools.length > 0 ? { tools } : {}),
              ...(thinkingBudget
                ? {
                    thinking: {
                      type: 'enabled',
                      budget_tokens: thinkingBudget,
                    },
                  }
                : {}),
              ...(cfg.temperature !== undefined && !thinkingBudget
                ? { temperature: cfg.temperature }
                : {}),
            };

            const res = await fetchImpl(`${cfg.baseUrl}/v1/messages`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'anthropic-version': '2023-06-01',
                ...(cfg.apiKey ? { 'x-api-key': cfg.apiKey } : {}),
              },
              body: JSON.stringify(body),
              signal: combinedAbort.signal,
            });

            if (!res.ok) {
              const errBody = await res.text().catch(() => res.statusText);
              const errorCode = mapHttpStatusToErrorCode(res.status, errBody);
              events.push({
                type: 'turn.terminal',
                status: 'failed',
                errorCode,
              });
              return {
                status: 'failed',
                outputText,
                providerSessionId,
                usage: totalUsage,
                errorCode,
                errorMessage: `HTTP ${res.status}: ${errBody}`,
              };
            }

            const data = (await res.json()) as Record<string, unknown>;
            if (data.usage && typeof data.usage === 'object') {
              const u = data.usage as Record<string, unknown>;
              const deltaUsage: AgentUsageMetrics = {
                inputTokens: Number(u.input_tokens ?? 0),
                outputTokens: Number(u.output_tokens ?? 0),
                cachedTokens:
                  typeof u.cache_read_input_tokens === 'number'
                    ? u.cache_read_input_tokens
                    : undefined,
              };
              totalUsage = accumulateUsage(totalUsage, deltaUsage);
              events.push({
                type: 'usage.updated',
                inputTokens: deltaUsage.inputTokens,
                outputTokens: deltaUsage.outputTokens,
                cachedTokens: deltaUsage.cachedTokens,
              });
            }

            const contentBlocks = Array.isArray(data.content)
              ? (data.content as Array<Record<string, unknown>>)
              : [];
            const toolUses: Array<Record<string, unknown>> = [];

            for (const block of contentBlocks) {
              if (block.type === 'thinking' && typeof block.thinking === 'string') {
                events.push({ type: 'thinking.delta', text: block.thinking });
              } else if (block.type === 'text' && typeof block.text === 'string') {
                outputText += block.text;
                events.push({ type: 'text.delta', text: block.text });
              } else if (block.type === 'tool_use') {
                toolUses.push(block);
              }
            }

            if (toolUses.length === 0) {
              break;
            }

            messages.push({ role: 'assistant', content: contentBlocks });
            const toolResultsContent: Array<Record<string, unknown>> = [];
            for (const tu of toolUses) {
              const callId = String(tu.id ?? `call-${Date.now()}`);
              const toolName = String(tu.name ?? 'tool');
              const toolResultStr = await invokeScopedTool(
                callId,
                toolName,
                tu.input,
              );
              toolResultsContent.push({
                type: 'tool_result',
                tool_use_id: callId,
                content: toolResultStr,
              });
            }
            messages.push({ role: 'user', content: toolResultsContent });
          }
        }

        const validation = validateStructuredOutput<TOutput>(
          outputText,
          envelope.outputSchema,
        );
        if (!validation.ok) {
          events.push({
            type: 'turn.terminal',
            status: 'failed',
            errorCode: 'SCHEMA_VALIDATION_FAILED',
          });
          return {
            status: 'failed',
            outputText,
            providerSessionId,
            usage: totalUsage,
            errorCode: 'SCHEMA_VALIDATION_FAILED',
            errorMessage: validation.errorMessage,
          };
        }

        events.push({ type: 'turn.terminal', status: 'completed' });
        return {
          status: 'completed',
          outputText,
          structuredOutput: validation.value,
          providerSessionId,
          usage: totalUsage,
        };
      } catch (err) {
        if (combinedAbort.isTimedOut()) {
          events.push({
            type: 'turn.terminal',
            status: 'timeout',
            errorCode: 'REQUEST_TIMEOUT',
          });
          return {
            status: 'timeout',
            outputText,
            providerSessionId,
            usage: totalUsage,
            errorCode: 'REQUEST_TIMEOUT',
            errorMessage: combinedAbort.getReason() ?? 'Direct LLM API request timed out',
          };
        }
        if (combinedAbort.isAborted()) {
          events.push({
            type: 'turn.terminal',
            status: 'interrupted',
            errorCode: 'ABORTED',
          });
          return {
            status: 'interrupted',
            outputText,
            providerSessionId,
            usage: totalUsage,
            errorCode: 'ABORTED',
            errorMessage: combinedAbort.getReason() ?? 'Direct LLM API request aborted',
          };
        }
        const msg = err instanceof Error ? err.message : String(err);
        const errorCode = classifyErrorText(msg);
        events.push({
          type: 'turn.terminal',
          status: 'failed',
          errorCode,
        });
        return {
          status: 'failed',
          outputText,
          providerSessionId,
          usage: totalUsage,
          errorCode,
          errorMessage: msg,
        };
      } finally {
        combinedAbort.cleanup();
        events.close();
      }
    })();

    return {
      dispatchId: envelope.dispatchId,
      events,
      result,
      abort: async (reason: string) => {
        combinedAbort.abortExternal(reason);
      },
    };
  }
}
