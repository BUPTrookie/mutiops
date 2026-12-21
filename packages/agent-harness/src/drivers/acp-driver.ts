import type {
  AgentErrorCode,
  RuntimeProfile,
  StandardAgentEvent,
} from '@multiops/contracts';
import type {
  AgentExecutionResult,
  AgentHarnessHealthCheckResult,
  AgentHarnessInstance,
  AgentPermissionMode,
  AgentSessionHandle,
  AgentTaskEnvelope,
  AgentUsageMetrics,
  HarnessProtocolDriver,
} from '@multiops/stage2-spi';
import { prepareBriefDelivery } from '../brief-delivery.js';
import { getDialectHook, type DialectHook } from '../dialects.js';
import { prepareMcpInjection } from '../mcp-config.js';
import {
  AsyncEventQueue,
  appendReadIsolationPolicy,
  buildModelCliArgs,
  classifyErrorText,
  matchesAnyPattern,
  summarizeValue,
  validateStructuredOutput,
} from '../utils.js';
import {
  checkCliExecutableHealth,
  collectStderrLines,
  deriveCapabilities,
  JsonRpcError,
  JsonRpcSession,
  mapTransportFailureCode,
  resolveTransportFactory,
  type DriverOptions,
} from './base.js';

export function isAcpSessionNotFound(
  error: unknown,
  profile: RuntimeProfile,
): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof JsonRpcError ? error.code : undefined;

  if (code === -32002 || code === -32004) {
    return true;
  }
  const lower = message.toLowerCase();
  if (
    lower.includes('session not found') ||
    lower.includes('resource not found') ||
    lower.includes('unknown session')
  ) {
    return true;
  }
  return matchesAnyPattern(message, profile.resumeStrategy?.resumeRejectedPatterns);
}

function selectPermissionOptionId(
  params: Record<string, unknown>,
  permissionMode: AgentPermissionMode,
): string {
  const options = Array.isArray(params.options)
    ? (params.options as Array<Record<string, unknown>>)
    : [];
  const toolCall =
    params.toolCall && typeof params.toolCall === 'object'
      ? (params.toolCall as Record<string, unknown>)
      : {};
  const kind = typeof toolCall.kind === 'string' ? toolCall.kind.toLowerCase() : '';
  const isReadKind =
    kind === 'read' || kind === 'search' || kind === 'fetch' || kind === 'think';

  const allow = permissionMode === 'workspace_write' || isReadKind;
  if (allow) {
    const match = options.find(
      (o) =>
        o.kind === 'allow_once' ||
        o.kind === 'allow_always' ||
        o.optionId === 'allow_once' ||
        o.optionId === 'allow',
    );
    return typeof match?.optionId === 'string' ? match.optionId : 'allow_once';
  }
  const rejectMatch = options.find(
    (o) =>
      o.kind === 'reject_once' ||
      o.kind === 'reject_always' ||
      o.optionId === 'reject_once' ||
      o.optionId === 'deny',
  );
  return typeof rejectMatch?.optionId === 'string'
    ? rejectMatch.optionId
    : 'reject_once';
}

function extractAcpText(update: Record<string, unknown>): string {
  if (typeof update.text === 'string') {
    return update.text;
  }
  const content = update.content;
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    const text = (content as Record<string, unknown>).text;
    if (typeof text === 'string') {
      return text;
    }
  }
  if (Array.isArray(content)) {
    return content
      .map((item) =>
        item && typeof item === 'object' && typeof (item as Record<string, unknown>).text === 'string'
          ? ((item as Record<string, unknown>).text as string)
          : '',
      )
      .join('');
  }
  return '';
}

export class AcpProtocolDriver implements HarnessProtocolDriver {
  readonly protocolDriver = 'acp' as const;

  constructor(private readonly options: DriverOptions = {}) {}

  createInstance(instanceId: string, profile: RuntimeProfile): AgentHarnessInstance {
    return new AcpHarnessInstance(instanceId, profile, this.options);
  }
}

class AcpHarnessInstance implements AgentHarnessInstance {
  readonly presetId: string;
  readonly protocolDriver = 'acp' as const;

  constructor(
    readonly instanceId: string,
    readonly profile: Readonly<RuntimeProfile>,
    private readonly options: DriverOptions,
  ) {
    this.presetId = profile.profileId;
  }

  getCapabilities() {
    return deriveCapabilities(this.profile);
  }

  async healthCheck(): Promise<AgentHarnessHealthCheckResult> {
    if (this.options.transportFactory) {
      return { ok: true, message: 'Using injected TransportFactory' };
    }
    return checkCliExecutableHealth(this.profile);
  }

  async execute<TOutput = unknown>(
    envelope: AgentTaskEnvelope,
  ): Promise<AgentSessionHandle<TOutput>> {
    const dialect: DialectHook = getDialectHook(this.profile.dialectId);
    const transportFactory = resolveTransportFactory(this.options);

    const brief = await prepareBriefDelivery({
      config: this.profile.briefDelivery,
      staticBriefMarkdown: appendReadIsolationPolicy(
        envelope.staticBriefMarkdown,
        envelope,
      ),
      perTurnPrompt: envelope.perTurnPrompt,
      workingDirectory: envelope.workingDirectory,
      dispatchId: envelope.dispatchId,
    });

    let mcp;
    try {
      mcp = await prepareMcpInjection({
        profileId: this.profile.profileId,
        config: this.profile.mcpInjection,
        endpoints: envelope.mcpEndpoints,
        dispatchId: envelope.dispatchId,
      });
    } catch (err) {
      await brief.cleanup();
      throw err;
    }

    const command = this.profile.executable ?? this.profile.profileId;
    const args = [
      ...this.profile.fixedArgs,
      ...buildModelCliArgs(this.profile, envelope.modelOverride),
      ...brief.cliArgs,
      ...mcp.cliArgs,
    ];
    const env = {
      ...(this.profile.env ?? {}),
      ...mcp.env,
      ...(envelope.envOverrides ?? {}),
    };

    const transport = await transportFactory({
      command,
      args,
      cwd: envelope.workingDirectory,
      env,
      abortSignal: envelope.abortSignal,
      timeoutMs: envelope.timeoutMs,
    });

    const events = new AsyncEventQueue<StandardAgentEvent>();
    const stderrCollector = collectStderrLines(transport);
    const toolStartTimes = new Map<string, number>();
    const pendingApprovals = new Map<
      string,
      (outcome: { outcome: string; optionId?: string }) => void
    >();

    let activeSessionId: string | undefined;
    let outputText = '';
    let latestUsage: AgentUsageMetrics | undefined;
    let abortedReason: string | undefined;
    let modelCatalogArrived = false;
    let resolveModelCatalog: (() => void) | undefined;
    const modelCatalogPromise = new Promise<void>((resolve) => {
      resolveModelCatalog = resolve;
    });

    const rpc = new JsonRpcSession({
      transport,
      onNotification: (method, params) => {
        if (method === 'session/model_catalog' || method === 'models/advertised') {
          modelCatalogArrived = true;
          resolveModelCatalog?.();
          return;
        }
        if (method !== 'session/update') {
          return;
        }
        const update =
          params.update && typeof params.update === 'object' && !Array.isArray(params.update)
            ? (params.update as Record<string, unknown>)
            : params;
        const kind =
          typeof update.sessionUpdate === 'string'
            ? update.sessionUpdate
            : typeof update.type === 'string'
              ? update.type
              : '';
        const rawMeta =
          update._meta && typeof update._meta === 'object' && !Array.isArray(update._meta)
            ? (update._meta as Record<string, unknown>)
            : params._meta && typeof params._meta === 'object' && !Array.isArray(params._meta)
              ? (params._meta as Record<string, unknown>)
              : undefined;

        if (kind === 'agent_message_chunk' || kind === 'content') {
          const text = extractAcpText(update);
          if (text) {
            outputText += text;
            events.push({ type: 'text.delta', text });
          }
        } else if (kind === 'agent_thought_chunk' || kind === 'thought') {
          const text = extractAcpText(update);
          if (text) {
            events.push({ type: 'thinking.delta', text });
          }
        } else if (kind === 'tool_call') {
          const callId = String(update.toolCallId ?? update.callId ?? update.id ?? `tool-${Date.now()}`);
          const toolName = String(update.title ?? update.name ?? update.kind ?? 'tool');
          toolStartTimes.set(callId, Date.now());
          const baseEvent: Extract<StandardAgentEvent, { type: 'tool.started' }> = {
            type: 'tool.started',
            callId,
            toolName,
            argsSummary: summarizeValue(update.rawInput ?? update.input),
          };
          events.push(
            dialect.enrichToolStarted
              ? dialect.enrichToolStarted(baseEvent, rawMeta)
              : baseEvent,
          );
        } else if (kind === 'tool_call_update') {
          const status = typeof update.status === 'string' ? update.status : '';
          if (status === 'completed' || status === 'failed' || status === 'error') {
            const callId = String(update.toolCallId ?? update.callId ?? update.id ?? '');
            const startedAt = toolStartTimes.get(callId);
            const durationMs =
              typeof update.durationMs === 'number'
                ? update.durationMs
                : startedAt !== undefined
                  ? Math.max(0, Date.now() - startedAt)
                  : 0;
            const baseEvent: Extract<StandardAgentEvent, { type: 'tool.finished' }> = {
              type: 'tool.finished',
              callId: callId || `tool-${Date.now()}`,
              ok: status === 'completed',
              resultSummary: summarizeValue(update.rawOutput ?? update.output ?? status),
              durationMs,
            };
            events.push(
              dialect.enrichToolFinished
                ? dialect.enrichToolFinished(baseEvent, rawMeta)
                : baseEvent,
            );
          }
        } else if (kind === 'usage_update' || kind === 'usage') {
          const inputTokens = Number(update.inputTokens ?? update.input_tokens ?? 0);
          const outputTokens = Number(update.outputTokens ?? update.output_tokens ?? 0);
          const cachedRaw = update.cachedTokens ?? update.cached_tokens;
          const cachedTokens =
            typeof cachedRaw === 'number' ? cachedRaw : undefined;
          latestUsage = { inputTokens, outputTokens, cachedTokens };
          events.push({
            type: 'usage.updated',
            inputTokens,
            outputTokens,
            cachedTokens,
          });
        }
      },
      onRequest: async (id, method, params) => {
        if (method === 'session/request_permission') {
          const requestId = String(id);
          events.push({
            type: 'runtime.request',
            requestId,
            kind: 'approval',
            payload: params,
          });
          if (this.profile.protocolOptions?.manualPermissionApproval === true) {
            const outcome = await new Promise<{ outcome: string; optionId?: string }>(
              (resolve) => {
                pendingApprovals.set(requestId, resolve);
              },
            );
            return { outcome };
          }
          const optionId = selectPermissionOptionId(params, envelope.permissionMode);
          return {
            outcome: {
              outcome: 'selected',
              optionId,
            },
          };
        }
        return {};
      },
    });

    const result = (async (): Promise<AgentExecutionResult<TOutput>> => {
      try {
        const initRes = (await rpc.request<Record<string, unknown>>('initialize', {
          protocolVersion: 1,
          clientInfo: { name: 'multiops', version: '0.1.0' },
          clientCapabilities: {},
        })) ?? {};

        if (Array.isArray(initRes.models) || initRes.modelCatalog !== undefined) {
          modelCatalogArrived = true;
        }

        const configuredGrace =
          typeof this.profile.protocolOptions?.modelAdvertisementGraceMs === 'number'
            ? this.profile.protocolOptions.modelAdvertisementGraceMs
            : dialect.modelAdvertisementGraceMs;
        if (
          configuredGrace &&
          configuredGrace > 0 &&
          !modelCatalogArrived &&
          envelope.modelOverride &&
          this.profile.protocolOptions?.waitForModelCatalog === true
        ) {
          await Promise.race([
            modelCatalogPromise,
            new Promise<void>((r) => setTimeout(r, configuredGrace)),
          ]);
        }

        const modeId =
          envelope.permissionMode === 'read_only'
            ? this.profile.permissionPolicy?.acpReadOnlyModeId
            : this.profile.permissionPolicy?.acpWriteModeId;

        let sessionRes: Record<string, unknown>;
        if (envelope.resumeSessionId) {
          const resumeMethod =
            this.profile.resumeStrategy?.mode === 'acp-load'
              ? 'session/load'
              : 'session/resume';
          try {
            sessionRes =
              (await rpc.request<Record<string, unknown>>(resumeMethod, {
                sessionId: envelope.resumeSessionId,
                cwd: envelope.workingDirectory,
                mcpServers: mcp.acpMcpServers,
                ...(modeId ? { modeId } : {}),
                ...(brief.acpMeta ? { _meta: brief.acpMeta } : {}),
              })) ?? {};
          } catch (err) {
            if (isAcpSessionNotFound(err, this.profile)) {
              const msg = err instanceof Error ? err.message : String(err);
              events.push({
                type: 'turn.terminal',
                status: 'failed',
                errorCode: 'RESUME_REJECTED',
              });
              await transport.kill('resume_rejected').catch(() => {});
              return {
                status: 'failed',
                outputText: '',
                resumeRejected: true,
                errorCode: 'RESUME_REJECTED',
                errorMessage: msg,
              };
            }
            throw err;
          }
        } else {
          sessionRes =
            (await rpc.request<Record<string, unknown>>('session/new', {
              cwd: envelope.workingDirectory,
              mcpServers: mcp.acpMcpServers,
              ...(modeId ? { modeId } : {}),
              ...(brief.acpMeta ? { _meta: brief.acpMeta } : {}),
            })) ?? {};
        }

        activeSessionId = String(
          sessionRes.sessionId ??
            sessionRes.session_id ??
            envelope.resumeSessionId ??
            envelope.dispatchId,
        );
        events.push({
          type: 'session.started',
          providerSessionId: activeSessionId,
          pid: transport.pid,
        });

        const promptRes =
          (await rpc.request<Record<string, unknown>>('session/prompt', {
            sessionId: activeSessionId,
            prompt: [{ type: 'text', text: brief.promptText }],
          })) ?? {};

        if (!outputText && typeof promptRes.outputText === 'string') {
          outputText = promptRes.outputText;
        }
        if (!latestUsage && promptRes.usage && typeof promptRes.usage === 'object') {
          const u = promptRes.usage as Record<string, unknown>;
          latestUsage = {
            inputTokens: Number(u.inputTokens ?? u.input_tokens ?? 0),
            outputTokens: Number(u.outputTokens ?? u.output_tokens ?? 0),
            cachedTokens:
              typeof u.cachedTokens === 'number'
                ? u.cachedTokens
                : typeof u.cached_tokens === 'number'
                  ? u.cached_tokens
                  : undefined,
          };
          events.push({
            type: 'usage.updated',
            inputTokens: latestUsage.inputTokens,
            outputTokens: latestUsage.outputTokens,
            cachedTokens: latestUsage.cachedTokens,
          });
        }

        await transport.closeStdin().catch(() => {});
        const exitInfo = await transport.exited;
        await stderrCollector.done;

        const stderrPromotion = dialect.promoteStderrError?.(stderrCollector.lines);
        if (stderrPromotion && !outputText) {
          events.push({
            type: 'turn.terminal',
            status: 'failed',
            errorCode: stderrPromotion.errorCode,
          });
          return {
            status: 'failed',
            outputText,
            providerSessionId: activeSessionId,
            usage: latestUsage,
            errorCode: stderrPromotion.errorCode,
            errorMessage: stderrPromotion.message,
          };
        }

        if (exitInfo.timedOut) {
          events.push({
            type: 'turn.terminal',
            status: 'timeout',
            errorCode: 'REQUEST_TIMEOUT',
          });
          return {
            status: 'timeout',
            outputText,
            providerSessionId: activeSessionId,
            usage: latestUsage,
            errorCode: 'REQUEST_TIMEOUT',
            errorMessage: exitInfo.abortReason ?? 'ACP execution timed out',
          };
        }

        if (exitInfo.aborted || abortedReason) {
          events.push({
            type: 'turn.terminal',
            status: 'interrupted',
            errorCode: 'ABORTED',
          });
          return {
            status: 'interrupted',
            outputText,
            providerSessionId: activeSessionId,
            usage: latestUsage,
            errorCode: 'ABORTED',
            errorMessage: abortedReason ?? exitInfo.abortReason ?? 'ACP execution aborted',
          };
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
            providerSessionId: activeSessionId,
            usage: latestUsage,
            errorCode: 'SCHEMA_VALIDATION_FAILED',
            errorMessage: validation.errorMessage,
          };
        }

        events.push({ type: 'turn.terminal', status: 'completed' });
        return {
          status: 'completed',
          outputText,
          structuredOutput: validation.value,
          providerSessionId: activeSessionId,
          usage: latestUsage,
        };
      } catch (err) {
        const exitInfo = await transport.exited.catch(() => ({
          exitCode: null,
          signal: null,
          timedOut: false,
          aborted: false,
          abortReason: undefined,
        }));
        await stderrCollector.done.catch(() => {});

        if (exitInfo.timedOut) {
          events.push({
            type: 'turn.terminal',
            status: 'timeout',
            errorCode: 'REQUEST_TIMEOUT',
          });
          return {
            status: 'timeout',
            outputText,
            providerSessionId: activeSessionId,
            usage: latestUsage,
            errorCode: 'REQUEST_TIMEOUT',
            errorMessage: exitInfo.abortReason ?? 'ACP execution timed out',
          };
        }

        if (exitInfo.aborted || abortedReason || envelope.abortSignal.aborted) {
          events.push({
            type: 'turn.terminal',
            status: 'interrupted',
            errorCode: 'ABORTED',
          });
          return {
            status: 'interrupted',
            outputText,
            providerSessionId: activeSessionId,
            usage: latestUsage,
            errorCode: 'ABORTED',
            errorMessage: abortedReason ?? exitInfo.abortReason ?? 'ACP execution aborted',
          };
        }

        const stderrPromotion = dialect.promoteStderrError?.(stderrCollector.lines);
        const msg = err instanceof Error ? err.message : String(err);
        const errorCode: AgentErrorCode =
          stderrPromotion?.errorCode ??
          (classifyErrorText(msg) !== 'UNKNOWN'
            ? classifyErrorText(msg)
            : mapTransportFailureCode(exitInfo.timedOut, exitInfo.aborted));

        events.push({
          type: 'turn.terminal',
          status: 'failed',
          errorCode,
        });
        return {
          status: 'failed',
          outputText,
          providerSessionId: activeSessionId,
          usage: latestUsage,
          errorCode,
          errorMessage: stderrPromotion?.message ?? msg,
        };
      } finally {
        await rpc.waitForClose().catch(() => {});
        events.close();
        await brief.cleanup().catch(() => {});
        await mcp.cleanup().catch(() => {});
      }
    })();

    return {
      dispatchId: envelope.dispatchId,
      events,
      result,
      steer: async (guidance: string) => {
        if (!activeSessionId) {
          throw new Error('Cannot steer ACP session before session.started');
        }
        await rpc.request('session/prompt', {
          sessionId: activeSessionId,
          prompt: [{ type: 'text', text: guidance }],
        });
      },
      respondToRequest: async (requestId: string, answer: unknown) => {
        const resolver = pendingApprovals.get(requestId);
        if (resolver) {
          pendingApprovals.delete(requestId);
          resolver(
            answer && typeof answer === 'object'
              ? (answer as { outcome: string; optionId?: string })
              : { outcome: 'selected', optionId: String(answer) },
          );
        }
      },
      abort: async (reason: string) => {
        abortedReason = reason;
        if (activeSessionId) {
          await rpc
            .notify('session/cancel', { sessionId: activeSessionId })
            .catch(() => {});
        }
        await transport.kill(reason).catch(() => {});
      },
    };
  }
}
