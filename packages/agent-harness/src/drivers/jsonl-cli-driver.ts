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

export class JsonlCliProtocolDriver implements HarnessProtocolDriver {
  readonly protocolDriver = 'jsonl-cli' as const;

  constructor(private readonly options: DriverOptions = {}) {}

  createInstance(instanceId: string, profile: RuntimeProfile): AgentHarnessInstance {
    return new JsonlCliHarnessInstance(instanceId, profile, this.options);
  }
}

class JsonlCliHarnessInstance implements AgentHarnessInstance {
  readonly presetId: string;
  readonly protocolDriver = 'jsonl-cli' as const;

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

    const promptFlag =
      typeof this.profile.protocolOptions?.promptFlag === 'string'
        ? this.profile.protocolOptions.promptFlag
        : undefined;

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
      ...(promptFlag ? [promptFlag, brief.promptText] : []),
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
    const outputMode = this.profile.protocolOptions?.outputMode;

    let providerSessionId = envelope.resumeSessionId;
    let outputText = '';
    let latestUsage: AgentUsageMetrics | undefined;
    let jsonErrorMsg: string | undefined;
    let transientJsonErrorMsg: string | undefined;
    let abortedReason: string | undefined;

    const result = (async (): Promise<AgentExecutionResult<TOutput>> => {
      try {
        if (!promptFlag) {
          await transport.writeLine(brief.promptText).catch(() => {});
          await transport.closeStdin().catch(() => {});
        } else {
          await transport.closeStdin().catch(() => {});
        }

        for await (const rawLine of transport.stdoutLines) {
          const line = rawLine.trimEnd();
          if (!line.trim()) continue;

          let parsedObj: Record<string, unknown> | undefined;
          if (outputMode !== 'text' && line.trimStart().startsWith('{')) {
            try {
              const parsed: unknown = JSON.parse(line);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                parsedObj = parsed as Record<string, unknown>;
              }
            } catch {
              parsedObj = undefined;
            }
          }

          if (!parsedObj) {
            const textChunk = outputText ? `\n${line}` : line;
            outputText += textChunk;
            events.push({ type: 'text.delta', text: textChunk });
            continue;
          }

          const evType = String(parsedObj.type ?? parsedObj.event ?? '');
          if (
            evType === 'session.started' ||
            evType === 'thread.started' ||
            evType === 'session' ||
            evType === 'init'
          ) {
            const sid =
              typeof parsedObj.providerSessionId === 'string'
                ? parsedObj.providerSessionId
                : typeof parsedObj.sessionId === 'string'
                  ? parsedObj.sessionId
                  : typeof parsedObj.session_id === 'string'
                    ? parsedObj.session_id
                    : typeof parsedObj.thread_id === 'string'
                      ? parsedObj.thread_id
                      : typeof parsedObj.threadId === 'string'
                        ? parsedObj.threadId
                        : undefined;
            if (sid) {
              providerSessionId = sid;
              events.push({
                type: 'session.started',
                providerSessionId: sid,
                pid: transport.pid,
              });
            }
          } else if (evType === 'item.started') {
            const item =
              parsedObj.item && typeof parsedObj.item === 'object'
                ? (parsedObj.item as Record<string, unknown>)
                : undefined;
            const itemType = typeof item?.type === 'string' ? item.type : '';
            if (
              itemType === 'command_execution' ||
              itemType === 'mcp_tool_call' ||
              itemType === 'file_change' ||
              itemType === 'web_search'
            ) {
              const callId = String(item?.id ?? `item-${Date.now()}`);
              const toolName = String(
                item?.tool ?? item?.command ?? itemType,
              );
              toolStartTimes.set(callId, Date.now());
              events.push({
                type: 'tool.started',
                callId,
                toolName,
                argsSummary: summarizeValue(
                  item?.arguments ?? item?.command ?? item?.changes ?? item,
                ),
              });
            }
          } else if (evType === 'item.completed') {
            const item =
              parsedObj.item && typeof parsedObj.item === 'object'
                ? (parsedObj.item as Record<string, unknown>)
                : undefined;
            const itemType = typeof item?.type === 'string' ? item.type : '';
            if (itemType === 'agent_message' && typeof item?.text === 'string' && item.text) {
              outputText += item.text;
              events.push({ type: 'text.delta', text: item.text });
            } else if (itemType === 'reasoning' && typeof item?.text === 'string' && item.text) {
              events.push({ type: 'thinking.delta', text: item.text });
            } else if (
              itemType === 'command_execution' ||
              itemType === 'mcp_tool_call' ||
              itemType === 'file_change' ||
              itemType === 'web_search'
            ) {
              const callId = String(item?.id ?? `item-${Date.now()}`);
              const startedAt = toolStartTimes.get(callId);
              const durationMs =
                startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : 0;
              const ok =
                item?.status !== 'failed' &&
                item?.status !== 'error' &&
                (item?.exit_code === undefined || item?.exit_code === 0);
              events.push({
                type: 'tool.finished',
                callId,
                ok,
                resultSummary: summarizeValue(
                  item?.aggregated_output ?? item?.result ?? item?.status,
                ),
                durationMs,
              });
            }
          } else if (evType === 'turn.completed') {
            transientJsonErrorMsg = undefined;
            if (parsedObj.usage && typeof parsedObj.usage === 'object') {
              const u = parsedObj.usage as Record<string, unknown>;
              const inputTokens = Number(u.inputTokens ?? u.input_tokens ?? 0);
              const outputTokens = Number(u.outputTokens ?? u.output_tokens ?? 0);
              const cachedRaw =
                u.cachedTokens ?? u.cached_tokens ?? u.cached_input_tokens;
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
          } else if (evType === 'turn.failed') {
            const errObj =
              parsedObj.error && typeof parsedObj.error === 'object'
                ? (parsedObj.error as Record<string, unknown>)
                : undefined;
            jsonErrorMsg = String(
              errObj?.message ?? parsedObj.message ?? parsedObj.error ?? 'Turn failed',
            );
          } else if (
            evType === 'text.delta' ||
            evType === 'text' ||
            evType === 'message_update' ||
            evType === 'assistant'
          ) {
            const text =
              typeof parsedObj.text === 'string'
                ? parsedObj.text
                : typeof parsedObj.delta === 'string'
                  ? parsedObj.delta
                  : typeof parsedObj.content === 'string'
                    ? parsedObj.content
                    : '';
            if (text) {
              outputText += text;
              events.push({ type: 'text.delta', text });
            }
          } else if (evType === 'thinking.delta' || evType === 'thinking') {
            const text =
              typeof parsedObj.text === 'string'
                ? parsedObj.text
                : typeof parsedObj.delta === 'string'
                  ? parsedObj.delta
                  : '';
            if (text) {
              events.push({ type: 'thinking.delta', text });
            }
          } else if (
            evType === 'tool.started' ||
            evType === 'tool_start' ||
            evType === 'tool_execution_start'
          ) {
            const callId = String(
              parsedObj.callId ?? parsedObj.toolCallId ?? `tool-${Date.now()}`,
            );
            const toolName = String(parsedObj.toolName ?? parsedObj.name ?? 'tool');
            toolStartTimes.set(callId, Date.now());
            events.push({
              type: 'tool.started',
              callId,
              toolName,
              argsSummary: summarizeValue(
                parsedObj.argsSummary ?? parsedObj.args ?? parsedObj.input,
              ),
            });
          } else if (
            evType === 'tool.finished' ||
            evType === 'tool_end' ||
            evType === 'tool_execution_end'
          ) {
            const callId = String(
              parsedObj.callId ?? parsedObj.toolCallId ?? `tool-${Date.now()}`,
            );
            const startedAt = toolStartTimes.get(callId);
            const durationMs =
              typeof parsedObj.durationMs === 'number'
                ? parsedObj.durationMs
                : startedAt !== undefined
                  ? Math.max(0, Date.now() - startedAt)
                  : 0;
            events.push({
              type: 'tool.finished',
              callId,
              ok: parsedObj.ok !== false && parsedObj.isError !== true,
              resultSummary: summarizeValue(
                parsedObj.resultSummary ?? parsedObj.output ?? parsedObj.result,
              ),
              durationMs,
            });
          } else if (evType === 'usage.updated' || evType === 'usage') {
            const inputTokens = Number(
              parsedObj.inputTokens ?? parsedObj.input_tokens ?? 0,
            );
            const outputTokens = Number(
              parsedObj.outputTokens ?? parsedObj.output_tokens ?? 0,
            );
            const cachedRaw =
              parsedObj.cachedTokens ?? parsedObj.cached_tokens;
            const cachedTokens =
              typeof cachedRaw === 'number' ? cachedRaw : undefined;
            latestUsage = { inputTokens, outputTokens, cachedTokens };
            events.push({
              type: 'usage.updated',
              inputTokens,
              outputTokens,
              cachedTokens,
            });
          } else if (evType === 'error') {
            const message = String(
              parsedObj.message ?? parsedObj.error ?? 'JSONL CLI error',
            );
            if (/^Reconnecting\.\.\.\s+\d+\/\d+(?:\s|\(|$)/i.test(message)) {
              transientJsonErrorMsg = message;
            } else {
              jsonErrorMsg = message;
            }
          } else if (evType === 'result' || evType === 'done' || evType === 'turn_end') {
            if (
              !outputText &&
              typeof (parsedObj.outputText ?? parsedObj.result ?? parsedObj.text) === 'string'
            ) {
              const txt = String(
                parsedObj.outputText ?? parsedObj.result ?? parsedObj.text,
              );
              outputText = txt;
              events.push({ type: 'text.delta', text: txt });
            }
            if (parsedObj.isError === true || parsedObj.ok === false) {
              jsonErrorMsg = String(parsedObj.error ?? parsedObj.message ?? 'CLI failed');
            } else {
              transientJsonErrorMsg = undefined;
            }
          }
        }

        const exitInfo = await transport.exited;
        await stderrCollector.done;

        const effectiveJsonError = jsonErrorMsg ?? transientJsonErrorMsg;
        const combinedErr = [effectiveJsonError ?? '', ...stderrCollector.lines]
          .filter(Boolean)
          .join('\n');

        if (
          envelope.resumeSessionId &&
          (effectiveJsonError || (exitInfo.exitCode !== null && exitInfo.exitCode !== 0)) &&
          matchesAnyPattern(
            combinedErr,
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
            errorMessage: combinedErr || 'Session resume rejected',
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
            errorMessage: exitInfo.abortReason ?? 'JSONL CLI timed out',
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
              abortedReason ?? exitInfo.abortReason ?? 'JSONL CLI aborted',
          };
        }

        const stderrPromotion = dialect.promoteStderrError?.(stderrCollector.lines);
        if (
          effectiveJsonError ||
          (exitInfo.exitCode !== null && exitInfo.exitCode !== 0) ||
          (stderrPromotion && !outputText)
        ) {
          const errorCode: AgentErrorCode =
            stderrPromotion?.errorCode ??
            (combinedErr
              ? classifyErrorText(combinedErr)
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
              (combinedErr || `Process exited with code ${exitInfo.exitCode ?? -1}`),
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
      abort: async (reason: string) => {
        abortedReason = reason;
        await transport.kill(reason).catch(() => {});
      },
    };
  }
}
