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
} from '@multiops/stage2-spi';
import { prepareBriefDelivery } from '../brief-delivery.js';
import { getDialectHook } from '../dialects.js';
import { prepareMcpInjection } from '../mcp-config.js';
import { resolveWindowsExecutable } from '../process-tree.js';
import {
  AsyncEventQueue,
  appendReadIsolationPolicy,
  buildModelCliArgs,
  buildPermissionCliArgs,
  buildReasoningEffortCliArgs,
  buildResumeCliArgs,
  classifyErrorText,
  matchesAnyPattern,
  summarizeValue,
  validateStructuredOutput,
} from '../utils.js';
import {
  checkCliExecutableHealth,
  collectStderrLines,
  deriveCapabilities,
  mapTransportFailureCode,
  resolveTransportFactory,
  type DriverOptions,
} from './base.js';

export class StreamJsonProtocolDriver implements HarnessProtocolDriver {
  readonly protocolDriver = 'stream-json' as const;

  constructor(private readonly options: DriverOptions = {}) {}

  createInstance(instanceId: string, profile: RuntimeProfile): AgentHarnessInstance {
    return new StreamJsonHarnessInstance(instanceId, profile, this.options);
  }
}

class StreamJsonHarnessInstance implements AgentHarnessInstance {
  readonly presetId: string;
  readonly protocolDriver = 'stream-json' as const;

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
    const dialect = getDialectHook(this.profile.dialectId);
    const transportFactory = resolveTransportFactory(this.options);

    const command = this.profile.executable ?? this.profile.profileId;
    const isWindowsBatch =
      !this.options.transportFactory &&
      resolveWindowsExecutable(command, this.profile.env).isBatch;

    const brief = await prepareBriefDelivery({
      config: this.profile.briefDelivery,
      staticBriefMarkdown: appendReadIsolationPolicy(
        envelope.staticBriefMarkdown,
        envelope,
      ),
      perTurnPrompt: envelope.perTurnPrompt,
      workingDirectory: envelope.workingDirectory,
      dispatchId: envelope.dispatchId,
      avoidInlineNewlines: isWindowsBatch,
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

    const args = [
      ...this.profile.fixedArgs,
      ...buildModelCliArgs(this.profile, envelope.modelOverride),
      ...buildReasoningEffortCliArgs(this.profile),
      ...buildPermissionCliArgs(this.profile, envelope.permissionMode, {
        allowedTools: mcp.allowedTools,
      }),
      ...buildResumeCliArgs(this.profile, envelope.resumeSessionId),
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
    const usesStreamJsonInput = args.includes('stream-json') && args.includes('--input-format');

    let providerSessionId = envelope.resumeSessionId;
    let outputText = '';
    let finalResultText: string | undefined;
    let resultIsError = false;
    let resultErrors: string[] = [];
    let latestUsage: AgentUsageMetrics | undefined;
    let abortedReason: string | undefined;

    const sendUserInput = async (text: string): Promise<void> => {
      if (usesStreamJsonInput) {
        await transport.writeLine(
          JSON.stringify({
            type: 'user',
            message: { role: 'user', content: text },
          }),
        );
      } else {
        await transport.writeLine(text);
        await transport.closeStdin();
      }
    };

    const pendingControlRequests = new Map<string, (allow: boolean) => void>();

    const sendControlResponse = async (
      requestId: string,
      allow: boolean,
    ): Promise<void> => {
      await transport.writeLine(
        JSON.stringify({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: requestId,
            response: {
              behavior: allow ? 'allow' : 'deny',
            },
          },
        }),
      );
    };

    const result = (async (): Promise<AgentExecutionResult<TOutput>> => {
      try {
        await sendUserInput(brief.promptText);

        for await (const rawLine of transport.stdoutLines) {
          const line = rawLine.trim();
          if (!line) continue;

          let msg: Record<string, unknown>;
          try {
            const parsed: unknown = JSON.parse(line);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              continue;
            }
            msg = parsed as Record<string, unknown>;
          } catch {
            continue;
          }

          const msgType = typeof msg.type === 'string' ? msg.type : '';

          if (msgType === 'system') {
            const sid =
              typeof msg.session_id === 'string'
                ? msg.session_id
                : typeof msg.sessionId === 'string'
                  ? msg.sessionId
                  : undefined;
            if (sid && sid !== providerSessionId) {
              providerSessionId = sid;
              events.push({
                type: 'session.started',
                providerSessionId: sid,
                pid: transport.pid,
              });
            }
            continue;
          }

          if (msgType === 'stream_event') {
            const ev =
              msg.event && typeof msg.event === 'object'
                ? (msg.event as Record<string, unknown>)
                : undefined;
            const delta =
              ev?.delta && typeof ev.delta === 'object'
                ? (ev.delta as Record<string, unknown>)
                : undefined;
            if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
              outputText += delta.text;
              events.push({ type: 'text.delta', text: delta.text });
            } else if (
              delta?.type === 'thinking_delta' &&
              typeof delta.thinking === 'string'
            ) {
              events.push({ type: 'thinking.delta', text: delta.thinking });
            }
            continue;
          }

          if (msgType === 'assistant') {
            if (!providerSessionId && typeof msg.session_id === 'string') {
              providerSessionId = msg.session_id;
              events.push({
                type: 'session.started',
                providerSessionId,
                pid: transport.pid,
              });
            }
            const message =
              msg.message && typeof msg.message === 'object'
                ? (msg.message as Record<string, unknown>)
                : {};
            const content = Array.isArray(message.content)
              ? (message.content as Array<Record<string, unknown>>)
              : [];
            for (const block of content) {
              const blockType = typeof block.type === 'string' ? block.type : '';
              if (blockType === 'text' && typeof block.text === 'string') {
                outputText += block.text;
                events.push({ type: 'text.delta', text: block.text });
              } else if (
                blockType === 'thinking' &&
                typeof block.thinking === 'string' &&
                block.thinking.length > 0
              ) {
                events.push({ type: 'thinking.delta', text: block.thinking });
              } else if (blockType === 'tool_use') {
                const callId = String(block.id ?? `tool-${Date.now()}`);
                const toolName = String(block.name ?? 'tool');
                toolStartTimes.set(callId, Date.now());
                events.push({
                  type: 'tool.started',
                  callId,
                  toolName,
                  argsSummary: summarizeValue(block.input),
                });
              }
            }
            continue;
          }

          if (msgType === 'user') {
            const message =
              msg.message && typeof msg.message === 'object'
                ? (msg.message as Record<string, unknown>)
                : {};
            const content = Array.isArray(message.content)
              ? (message.content as Array<Record<string, unknown>>)
              : [];
            for (const block of content) {
              if (block.type === 'tool_result') {
                const callId = String(block.tool_use_id ?? `tool-${Date.now()}`);
                const startedAt = toolStartTimes.get(callId);
                const durationMs =
                  startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : 0;
                events.push({
                  type: 'tool.finished',
                  callId,
                  ok: block.is_error !== true,
                  resultSummary: summarizeValue(block.content),
                  durationMs,
                });
              }
            }
            continue;
          }

          if (msgType === 'control_request') {
            const requestId = String(msg.request_id ?? `req-${Date.now()}`);
            const requestPayload = msg.request ?? msg;
            events.push({
              type: 'runtime.request',
              requestId,
              kind: 'approval',
              payload: requestPayload,
            });
            if (this.profile.protocolOptions?.manualPermissionApproval === true) {
              const allow = await new Promise<boolean>((resolve) => {
                pendingControlRequests.set(requestId, resolve);
              });
              await sendControlResponse(requestId, allow).catch(() => {});
            } else {
              const reqObj =
                requestPayload && typeof requestPayload === 'object'
                  ? (requestPayload as Record<string, unknown>)
                  : {};
              const toolName = String(reqObj.tool_name ?? reqObj.toolName ?? '').toLowerCase();
              const isReadTool =
                toolName === 'read' || toolName === 'glob' || toolName === 'grep';
              const allow = envelope.permissionMode === 'workspace_write' || isReadTool;
              await sendControlResponse(requestId, allow).catch(() => {});
            }
            continue;
          }

          if (msgType === 'result') {
            if (!providerSessionId && typeof msg.session_id === 'string') {
              providerSessionId = msg.session_id;
              events.push({
                type: 'session.started',
                providerSessionId,
                pid: transport.pid,
              });
            }
            if (typeof msg.result === 'string') {
              finalResultText = msg.result;
            }
            resultIsError = msg.is_error === true || msg.subtype === 'error';
            if (Array.isArray(msg.errors)) {
              resultErrors = msg.errors.map((e) => String(e));
            }
            if (msg.usage && typeof msg.usage === 'object') {
              const u = msg.usage as Record<string, unknown>;
              const inputTokens = Number(u.input_tokens ?? u.inputTokens ?? 0);
              const outputTokens = Number(u.output_tokens ?? u.outputTokens ?? 0);
              const cachedRaw =
                u.cache_read_input_tokens ?? u.cached_tokens ?? u.cachedTokens;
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
            if (usesStreamJsonInput) {
              await transport.closeStdin().catch(() => {});
            }
          }
        }

        const exitInfo = await transport.exited;
        await stderrCollector.done;

        if (!outputText && finalResultText) {
          outputText = finalResultText;
        }

        const combinedFailureText = [
          ...resultErrors,
          finalResultText ?? '',
          ...stderrCollector.lines,
        ]
          .filter(Boolean)
          .join('\n');

        if (
          envelope.resumeSessionId &&
          (resultIsError || (exitInfo.exitCode !== null && exitInfo.exitCode !== 0)) &&
          matchesAnyPattern(
            combinedFailureText,
            this.profile.resumeStrategy?.resumeRejectedPatterns,
          )
        ) {
          events.push({
            type: 'turn.terminal',
            status: 'failed',
            errorCode: 'RESUME_REJECTED',
          });
          return {
            status: 'failed',
            outputText,
            providerSessionId,
            resumeRejected: true,
            usage: latestUsage,
            errorCode: 'RESUME_REJECTED',
            errorMessage: combinedFailureText || 'Session resume rejected',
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
            providerSessionId,
            usage: latestUsage,
            errorCode: 'REQUEST_TIMEOUT',
            errorMessage: exitInfo.abortReason ?? 'Stream-JSON execution timed out',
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
            providerSessionId,
            usage: latestUsage,
            errorCode: 'ABORTED',
            errorMessage:
              abortedReason ?? exitInfo.abortReason ?? 'Stream-JSON execution aborted',
          };
        }

        const stderrPromotion = dialect.promoteStderrError?.(stderrCollector.lines);
        if (
          resultIsError ||
          (exitInfo.exitCode !== null && exitInfo.exitCode !== 0) ||
          (stderrPromotion && !outputText)
        ) {
          const errorCode: AgentErrorCode =
            stderrPromotion?.errorCode ??
            (combinedFailureText
              ? classifyErrorText(combinedFailureText)
              : mapTransportFailureCode(exitInfo.timedOut, exitInfo.aborted));
          events.push({
            type: 'turn.terminal',
            status: 'failed',
            errorCode,
          });
          return {
            status: 'failed',
            outputText,
            providerSessionId,
            usage: latestUsage,
            errorCode,
            errorMessage:
              stderrPromotion?.message ??
              (combinedFailureText || `Process exited with code ${exitInfo.exitCode ?? -1}`),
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
            providerSessionId,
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
          providerSessionId,
          usage: latestUsage,
        };
      } catch (err) {
        await transport.kill('error').catch(() => {});
        await stderrCollector.done.catch(() => {});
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
          usage: latestUsage,
          errorCode,
          errorMessage: msg,
        };
      } finally {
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
        if (!usesStreamJsonInput) {
          throw new Error(
            `Profile "${this.profile.profileId}" does not have --input-format stream-json enabled for active steering`,
          );
        }
        await transport.writeLine(
          JSON.stringify({
            type: 'user',
            message: { role: 'user', content: guidance },
          }),
        );
      },
      respondToRequest: async (requestId: string, answer: unknown) => {
        const resolver = pendingControlRequests.get(requestId);
        if (resolver) {
          pendingControlRequests.delete(requestId);
          resolver(Boolean(answer));
        } else {
          await sendControlResponse(requestId, Boolean(answer)).catch(() => {});
        }
      },
      abort: async (reason: string) => {
        abortedReason = reason;
        await transport.kill(reason).catch(() => {});
      },
    };
  }
}
