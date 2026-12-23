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
import {
  AsyncEventQueue,
  appendReadIsolationPolicy,
  buildModelCliArgs,
  buildPermissionCliArgs,
  buildReasoningEffortCliArgs,
  classifyErrorText,
  matchesAnyPattern,
  resolveReasoningEffortValue,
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

function isThreadNotFoundError(err: unknown, profile: RuntimeProfile): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const code = err instanceof JsonRpcError ? err.code : undefined;
  if (code === -32002 || code === -32004) {
    return true;
  }
  const lower = msg.toLowerCase();
  if (
    lower.includes('thread not found') ||
    lower.includes('session not found') ||
    lower.includes('unknown thread')
  ) {
    return true;
  }
  return matchesAnyPattern(msg, profile.resumeStrategy?.resumeRejectedPatterns);
}

export class AppServerProtocolDriver implements HarnessProtocolDriver {
  readonly protocolDriver = 'app-server' as const;

  constructor(private readonly options: DriverOptions = {}) {}

  createInstance(instanceId: string, profile: RuntimeProfile): AgentHarnessInstance {
    return new AppServerHarnessInstance(instanceId, profile, this.options);
  }
}

class AppServerHarnessInstance implements AgentHarnessInstance {
  readonly presetId: string;
  readonly protocolDriver = 'app-server' as const;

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
    const reasoningEffort = resolveReasoningEffortValue(this.profile);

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
      ...buildReasoningEffortCliArgs(this.profile),
      ...buildPermissionCliArgs(this.profile, envelope.permissionMode, {
        allowedTools: mcp.allowedTools,
      }),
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
    const deltaSeenItemIds = new Set<string>();
    const pendingApprovals = new Map<string, (decision: string) => void>();

    let threadId: string | undefined;
    let activeTurnId: string | undefined;
    let outputText = '';
    let latestUsage: AgentUsageMetrics | undefined;
    let abortedReason: string | undefined;

    let turnStatus: 'completed' | 'failed' | 'interrupted' | undefined;
    let turnErrorMessage: string | undefined;
    let resolveTurnDone: (() => void) | undefined;
    const turnDonePromise = new Promise<void>((resolve) => {
      resolveTurnDone = resolve;
    });

    const omitJsonRpcHeader =
      dialect.omitJsonRpcHeader ??
      this.profile.protocolOptions?.jsonRpcFraming === 'unframed';
    const acceptUnframedJsonRpc =
      dialect.acceptUnframedJsonRpc ??
      this.profile.protocolOptions?.jsonRpcFraming === 'unframed';

    const rpc = new JsonRpcSession({
      transport,
      omitJsonRpcHeader,
      acceptUnframedJsonRpc,
      onNotification: (method, params) => {
        if (method === 'item/agentMessage/delta' || method === 'item/text/delta') {
          const itemId = String(params.itemId ?? params.id ?? '');
          const delta = typeof params.delta === 'string' ? params.delta : '';
          if (delta) {
            if (itemId) deltaSeenItemIds.add(itemId);
            outputText += delta;
            events.push({ type: 'text.delta', text: delta });
          }
          return;
        }

        if (method === 'item/reasoning/delta' || method === 'item/thinking/delta') {
          const delta = typeof params.delta === 'string' ? params.delta : '';
          if (delta) {
            events.push({ type: 'thinking.delta', text: delta });
          }
          return;
        }

        if (method === 'item/started') {
          const item =
            params.item && typeof params.item === 'object'
              ? (params.item as Record<string, unknown>)
              : params;
          const itemType = typeof item.type === 'string' ? item.type : '';
          if (
            itemType === 'commandExecution' ||
            itemType === 'mcpToolCall' ||
            itemType === 'fileChange' ||
            itemType === 'toolCall'
          ) {
            const callId = String(item.id ?? item.callId ?? `item-${Date.now()}`);
            const toolName = String(
              item.tool ?? item.toolName ?? item.command ?? itemType,
            );
            toolStartTimes.set(callId, Date.now());
            events.push({
              type: 'tool.started',
              callId,
              toolName,
              argsSummary: summarizeValue(
                item.arguments ?? item.command ?? item.changes ?? item.input,
              ),
            });
          }
          return;
        }

        if (method === 'item/completed') {
          const item =
            params.item && typeof params.item === 'object'
              ? (params.item as Record<string, unknown>)
              : params;
          const itemType = typeof item.type === 'string' ? item.type : '';
          const itemId = String(item.id ?? item.callId ?? '');

          if (itemType === 'agentMessage') {
            if (!deltaSeenItemIds.has(itemId) && typeof item.text === 'string' && item.text) {
              outputText += item.text;
              events.push({ type: 'text.delta', text: item.text });
            }
            return;
          }

          if (
            itemType === 'commandExecution' ||
            itemType === 'mcpToolCall' ||
            itemType === 'fileChange' ||
            itemType === 'toolCall'
          ) {
            const startedAt = toolStartTimes.get(itemId);
            const durationMs =
              typeof item.durationMs === 'number'
                ? item.durationMs
                : startedAt !== undefined
                  ? Math.max(0, Date.now() - startedAt)
                  : 0;
            const ok =
              item.status !== 'failed' &&
              item.status !== 'error' &&
              (item.exitCode === undefined || item.exitCode === 0);
            events.push({
              type: 'tool.finished',
              callId: itemId || `item-${Date.now()}`,
              ok,
              resultSummary: summarizeValue(
                item.aggregatedOutput ?? item.output ?? item.result ?? item.status,
              ),
              durationMs,
            });
          }
          return;
        }

        if (method === 'thread/tokenUsage/updated' || method === 'turn/usage') {
          const tokenUsage =
            params.tokenUsage && typeof params.tokenUsage === 'object'
              ? (params.tokenUsage as Record<string, unknown>)
              : params;
          const total =
            tokenUsage.total && typeof tokenUsage.total === 'object'
              ? (tokenUsage.total as Record<string, unknown>)
              : tokenUsage;
          const inputTokens = Number(total.inputTokens ?? total.input_tokens ?? 0);
          const outputTokens = Number(total.outputTokens ?? total.output_tokens ?? 0);
          const cachedRaw =
            total.cachedInputTokens ?? total.cachedTokens ?? total.cached_tokens;
          const cachedTokens =
            typeof cachedRaw === 'number' ? cachedRaw : undefined;
          latestUsage = { inputTokens, outputTokens, cachedTokens };
          events.push({
            type: 'usage.updated',
            inputTokens,
            outputTokens,
            cachedTokens,
          });
          return;
        }

        if (method === 'turn/completed') {
          const turn =
            params.turn && typeof params.turn === 'object'
              ? (params.turn as Record<string, unknown>)
              : params;
          const status = typeof turn.status === 'string' ? turn.status : 'completed';
          if (status === 'failed') {
            turnStatus = 'failed';
          } else if (status === 'interrupted') {
            turnStatus = 'interrupted';
          } else {
            turnStatus = 'completed';
          }
          if (turn.error && typeof turn.error === 'object') {
            const errObj = turn.error as Record<string, unknown>;
            turnErrorMessage =
              typeof errObj.message === 'string'
                ? errObj.message
                : JSON.stringify(errObj);
          } else if (typeof turn.error === 'string') {
            turnErrorMessage = turn.error;
          }
          resolveTurnDone?.();
        }
      },
      onRequest: async (id, method, params) => {
        if (
          method === 'item/commandExecution/requestApproval' ||
          method === 'item/fileChange/requestApproval'
        ) {
          const requestId = String(id);
          events.push({
            type: 'runtime.request',
            requestId,
            kind: 'approval',
            payload: params,
          });
          if (this.profile.protocolOptions?.manualPermissionApproval === true) {
            const decision = await new Promise<string>((resolve) => {
              pendingApprovals.set(requestId, resolve);
            });
            return { decision };
          }
          const allow = envelope.permissionMode === 'workspace_write';
          return { decision: allow ? 'accept' : 'decline' };
        }
        return {};
      },
    });

    const result = (async (): Promise<AgentExecutionResult<TOutput>> => {
      try {
        await rpc.request('initialize', {
          clientInfo: { name: 'multiops', version: '0.1.0' },
        });
        await rpc.notify('initialized', {});

        const threadModel =
          envelope.modelOverride ??
          (typeof this.profile.protocolOptions?.model === 'string'
            ? this.profile.protocolOptions.model
            : undefined);
        const threadParams: Record<string, unknown> = {
          cwd: envelope.workingDirectory,
          ...(threadModel ? { model: threadModel } : {}),
          sandbox:
            envelope.permissionMode === 'read_only'
              ? 'read-only'
              : 'workspace-write',
        };

        let threadRes: Record<string, unknown>;
        if (envelope.resumeSessionId) {
          try {
            threadRes =
              (await rpc.request<Record<string, unknown>>('thread/resume', {
                threadId: envelope.resumeSessionId,
                ...threadParams,
              })) ?? {};
          } catch (err) {
            if (isThreadNotFoundError(err, this.profile)) {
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
          threadRes =
            (await rpc.request<Record<string, unknown>>('thread/start', threadParams)) ??
            {};
        }

        const threadObj =
          threadRes.thread && typeof threadRes.thread === 'object'
            ? (threadRes.thread as Record<string, unknown>)
            : threadRes;
        threadId = String(
          threadObj.id ??
            threadRes.threadId ??
            envelope.resumeSessionId ??
            envelope.dispatchId,
        );
        events.push({
          type: 'session.started',
          providerSessionId: threadId,
          pid: transport.pid,
        });

        const turnRes =
          (await rpc.request<Record<string, unknown>>('turn/start', {
            threadId,
            input: [{ type: 'text', text: brief.promptText }],
            ...(reasoningEffort ? { effort: reasoningEffort } : {}),
          })) ?? {};
        const turnObj =
          turnRes.turn && typeof turnRes.turn === 'object'
            ? (turnRes.turn as Record<string, unknown>)
            : turnRes;
        if (typeof turnObj.id === 'string') {
          activeTurnId = turnObj.id;
        } else if (typeof turnRes.turnId === 'string') {
          activeTurnId = turnRes.turnId;
        }

        await Promise.race([turnDonePromise, transport.exited]);
        await transport.closeStdin().catch(() => {});
        const exitInfo = await transport.exited;
        await stderrCollector.done;

        if (exitInfo.timedOut) {
          events.push({
            type: 'turn.terminal',
            status: 'timeout',
            errorCode: 'REQUEST_TIMEOUT',
          });
          return {
            status: 'timeout',
            outputText,
            providerSessionId: threadId,
            usage: latestUsage,
            errorCode: 'REQUEST_TIMEOUT',
            errorMessage: exitInfo.abortReason ?? 'App-Server execution timed out',
          };
        }

        if (exitInfo.aborted || abortedReason || turnStatus === 'interrupted') {
          events.push({
            type: 'turn.terminal',
            status: 'interrupted',
            errorCode: 'ABORTED',
          });
          return {
            status: 'interrupted',
            outputText,
            providerSessionId: threadId,
            usage: latestUsage,
            errorCode: 'ABORTED',
            errorMessage:
              abortedReason ??
              exitInfo.abortReason ??
              turnErrorMessage ??
              'App-Server execution aborted',
          };
        }

        const stderrPromotion = dialect.promoteStderrError?.(stderrCollector.lines);
        if (
          turnStatus === 'failed' ||
          (turnStatus === undefined && exitInfo.exitCode !== null && exitInfo.exitCode !== 0) ||
          (stderrPromotion && !outputText)
        ) {
          const msg =
            stderrPromotion?.message ??
            turnErrorMessage ??
            stderrCollector.lines.join('\n') ??
            `App-Server exited with code ${exitInfo.exitCode ?? -1}`;
          const errorCode: AgentErrorCode =
            stderrPromotion?.errorCode ??
            (msg ? classifyErrorText(msg) : 'PROCESS_CRASHED');
          events.push({
            type: 'turn.terminal',
            status: 'failed',
            errorCode,
          });
          return {
            status: 'failed',
            outputText,
            providerSessionId: threadId,
            usage: latestUsage,
            errorCode,
            errorMessage: msg,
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
            providerSessionId: threadId,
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
          providerSessionId: threadId,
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
            providerSessionId: threadId,
            usage: latestUsage,
            errorCode: 'REQUEST_TIMEOUT',
            errorMessage: exitInfo.abortReason ?? 'App-Server execution timed out',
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
            providerSessionId: threadId,
            usage: latestUsage,
            errorCode: 'ABORTED',
            errorMessage:
              abortedReason ?? exitInfo.abortReason ?? 'App-Server execution aborted',
          };
        }

        const msg = err instanceof Error ? err.message : String(err);
        const stderrPromotion = dialect.promoteStderrError?.(stderrCollector.lines);
        const errorCode =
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
          providerSessionId: threadId,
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
        if (!threadId) {
          throw new Error('Cannot steer App-Server session before thread/start');
        }
        await rpc.request('turn/start', {
          threadId,
          input: [{ type: 'text', text: guidance }],
          ...(reasoningEffort ? { effort: reasoningEffort } : {}),
        });
      },
      respondToRequest: async (requestId: string, answer: unknown) => {
        const resolver = pendingApprovals.get(requestId);
        if (resolver) {
          pendingApprovals.delete(requestId);
          resolver(
            typeof answer === 'string'
              ? answer
              : answer
                ? 'accept'
                : 'decline',
          );
        }
      },
      abort: async (reason: string) => {
        abortedReason = reason;
        if (threadId) {
          await rpc
            .notify('turn/interrupt', {
              threadId,
              ...(activeTurnId ? { turnId: activeTurnId } : {}),
            })
            .catch(() => {});
        }
        await transport.kill(reason).catch(() => {});
      },
    };
  }
}
