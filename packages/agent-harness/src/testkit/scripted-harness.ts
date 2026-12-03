import type {
  HarnessCapabilities,
  ProtocolDriverType,
  RuntimeProfile,
  StandardAgentEvent,
} from '@multiops/contracts';
import type {
  AgentExecutionResult,
  AgentHarnessHealthCheckResult,
  AgentHarnessInstance,
  AgentSessionHandle,
  AgentTaskEnvelope,
  HarnessProtocolDriver,
} from '@multiops/stage2-spi';
import { AsyncEventQueue, createCombinedAbort, validateStructuredOutput } from '../utils.js';

export interface ScriptedTurn<TOutput = unknown> {
  events?: StandardAgentEvent[];
  result: Partial<AgentExecutionResult<TOutput>> & {
    outputText: string;
  };
  delayMs?: number;
  onSteer?: (guidance: string) => void | Promise<void>;
  onAbort?: (reason: string) => void | Promise<void>;
}

export type ScriptedTurnProducer<TOutput = unknown> = (
  envelope: AgentTaskEnvelope,
  callIndex: number,
) => ScriptedTurn<TOutput> | Promise<ScriptedTurn<TOutput>>;

export interface ScriptedHarnessOptions {
  instanceId: string;
  presetId?: string;
  protocolDriver?: ProtocolDriverType;
  profile?: RuntimeProfile;
  capabilities?: Partial<HarnessCapabilities>;
  healthCheckResult?: AgentHarnessHealthCheckResult;
  turns: readonly ScriptedTurn[] | ScriptedTurnProducer;
}

/**
 * Deterministic scripted AgentHarnessInstance for Stage 1 / Stage 2 / Stage 3
 * workflow and delegation unit tests.
 */
export class ScriptedHarnessInstance implements AgentHarnessInstance {
  readonly instanceId: string;
  readonly presetId: string;
  readonly protocolDriver: ProtocolDriverType;
  readonly profile?: Readonly<RuntimeProfile>;
  readonly recordedEnvelopes: AgentTaskEnvelope[] = [];
  readonly recordedSteers: Array<{ dispatchId: string; guidance: string }> = [];
  readonly recordedAborts: Array<{ dispatchId: string; reason: string }> = [];

  private readonly capabilities: HarnessCapabilities;
  private readonly healthCheckResult: AgentHarnessHealthCheckResult;
  private readonly turns: readonly ScriptedTurn[] | ScriptedTurnProducer;
  private callCounter = 0;

  constructor(options: ScriptedHarnessOptions) {
    this.instanceId = options.instanceId;
    this.presetId = options.presetId ?? 'scripted';
    this.protocolDriver = options.protocolDriver ?? 'custom';
    this.profile = options.profile;
    this.capabilities = {
      supportsSessionResume: true,
      supportsActiveSteering: true,
      supportsStructuredOutput: true,
      supportsMcpInjection: true,
      supportsToolApprovalHooks: false,
      ...options.capabilities,
    };
    this.healthCheckResult = options.healthCheckResult ?? {
      ok: true,
      version: 'scripted-1.0.0',
      message: 'ok',
    };
    this.turns = options.turns;
  }

  getCapabilities(): HarnessCapabilities {
    return { ...this.capabilities };
  }

  async healthCheck(): Promise<AgentHarnessHealthCheckResult> {
    return { ...this.healthCheckResult };
  }

  async execute<TOutput = unknown>(
    envelope: AgentTaskEnvelope,
  ): Promise<AgentSessionHandle<TOutput>> {
    this.recordedEnvelopes.push(envelope);
    const index = this.callCounter++;
    const turn =
      typeof this.turns === 'function'
        ? await this.turns(envelope, index)
        : this.turns[index] ?? this.turns[this.turns.length - 1];

    if (!turn) {
      throw new Error(
        `ScriptedHarnessInstance "${this.instanceId}" has no scripted turn for call #${index}`,
      );
    }

    const events = new AsyncEventQueue<StandardAgentEvent>();
    const combinedAbort = createCombinedAbort(envelope.abortSignal, envelope.timeoutMs);

    const result = (async (): Promise<AgentExecutionResult<TOutput>> => {
      try {
        if (turn.delayMs && turn.delayMs > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, turn.delayMs);
            if (typeof timer.unref === 'function') {
              timer.unref();
            }
            combinedAbort.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true },
            );
          });
        }

        if (combinedAbort.isTimedOut()) {
          events.push({
            type: 'turn.terminal',
            status: 'timeout',
            errorCode: 'REQUEST_TIMEOUT',
          });
          return {
            status: 'timeout',
            outputText: '',
            providerSessionId: turn.result.providerSessionId,
            errorCode: 'REQUEST_TIMEOUT',
            errorMessage: combinedAbort.getReason(),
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
            outputText: '',
            providerSessionId: turn.result.providerSessionId,
            errorCode: 'ABORTED',
            errorMessage: combinedAbort.getReason(),
          };
        }

        const scriptedEvents = turn.events ?? [];
        const hasSessionStarted = scriptedEvents.some(
          (e) => e.type === 'session.started',
        );
        if (!hasSessionStarted && turn.result.providerSessionId) {
          events.push({
            type: 'session.started',
            providerSessionId: turn.result.providerSessionId,
          });
        }

        for (const ev of scriptedEvents) {
          events.push(ev);
        }

        const status = turn.result.status ?? 'completed';
        let structuredOutput = turn.result.structuredOutput as TOutput | undefined;

        if (
          status === 'completed' &&
          envelope.outputSchema &&
          structuredOutput === undefined
        ) {
          const validation = validateStructuredOutput<TOutput>(
            turn.result.outputText,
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
              outputText: turn.result.outputText,
              providerSessionId: turn.result.providerSessionId,
              usage: turn.result.usage,
              errorCode: 'SCHEMA_VALIDATION_FAILED',
              errorMessage: validation.errorMessage,
            };
          }
          structuredOutput = validation.value;
        }

        const hasTerminal = scriptedEvents.some((e) => e.type === 'turn.terminal');
        if (!hasTerminal) {
          events.push({
            type: 'turn.terminal',
            status,
            errorCode: turn.result.errorCode,
          });
        }

        return {
          status,
          outputText: turn.result.outputText,
          structuredOutput,
          providerSessionId: turn.result.providerSessionId,
          resumeRejected: turn.result.resumeRejected,
          usage: turn.result.usage,
          errorCode: turn.result.errorCode,
          errorMessage: turn.result.errorMessage,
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
      steer: async (guidance: string) => {
        this.recordedSteers.push({ dispatchId: envelope.dispatchId, guidance });
        await turn.onSteer?.(guidance);
      },
      abort: async (reason: string) => {
        this.recordedAborts.push({ dispatchId: envelope.dispatchId, reason });
        combinedAbort.abortExternal(reason);
        await turn.onAbort?.(reason);
      },
    };
  }
}

export class ScriptedProtocolDriver implements HarnessProtocolDriver {
  readonly protocolDriver = 'custom' as const;

  constructor(private readonly turns: readonly ScriptedTurn[] | ScriptedTurnProducer) {}

  createInstance(instanceId: string, profile: RuntimeProfile): AgentHarnessInstance {
    return new ScriptedHarnessInstance({
      instanceId,
      presetId: profile.profileId,
      protocolDriver: profile.protocolDriver,
      profile,
      turns: this.turns,
    });
  }
}
