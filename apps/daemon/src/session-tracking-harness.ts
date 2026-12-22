import {
  getBuiltinPreset,
  HarnessSessionRegistry,
  type ManagedSessionRecord,
} from '@multiops/agent-harness';
import type {
  AgentRole,
  StandardAgentEvent,
  TaskMeta,
} from '@multiops/contracts';
import type {
  AgentExecutionResult,
  AgentHarnessHealthCheckResult,
  AgentHarnessInstance,
  AgentHarnessRegistry,
  AgentSessionHandle,
  AgentTaskEnvelope,
} from '@multiops/stage2-spi';

export type SessionNotificationAction =
  | 'registered'
  | 'pinned'
  | 'updated'
  | 'handed_off'
  | 'reclaimed'
  | 'closed';

export type SessionChangeListener = (
  action: SessionNotificationAction,
  record: ManagedSessionRecord,
) => void;

export interface ActiveSessionStartInfo {
  dispatchId: string;
  taskId?: string;
  role: string;
  harness: AgentHarnessInstance;
  handle: AgentSessionHandle<unknown>;
  envelope: AgentTaskEnvelope;
}

export interface SessionTrackingWrapperOptions {
  sessionRegistry: HarnessSessionRegistry;
  onSessionChange?: SessionChangeListener;
  onSessionStarted?: (info: ActiveSessionStartInfo) => void | Promise<void>;
  onAgentEvent?: (info: {
    dispatchId: string;
    taskId?: string;
    role: string;
    event: StandardAgentEvent;
  }) => void | Promise<void>;
  onSessionEnded?: (dispatchId: string, handle: AgentSessionHandle<unknown>) => void;
}

export function inferTaskIdFromEnvelope(envelope: AgentTaskEnvelope): string {
  const briefMatch = /Task ID:\s*([a-zA-Z0-9._-]+)/.exec(envelope.staticBriefMarkdown);
  if (briefMatch?.[1]) {
    return briefMatch[1];
  }
  const promptMatch = /\*\*taskId\*\*:\s*`([^`]+)`/.exec(envelope.perTurnPrompt);
  if (promptMatch?.[1]) {
    return promptMatch[1];
  }
  const normalized = envelope.workingDirectory.replaceAll('\\', '/');
  const tasksMatch = /\/tasks\/([^/]+)(?:\/|$)/.exec(normalized);
  if (tasksMatch?.[1]) {
    return tasksMatch[1];
  }
  return 'default-task';
}

export function inferBranchIdFromEnvelope(envelope: AgentTaskEnvelope): string | undefined {
  const normalized = envelope.workingDirectory.replaceAll('\\', '/');
  const branchMatch = /\/stage2\/branches\/([^/]+)(?:\/|$)/.exec(normalized);
  if (branchMatch?.[1]) {
    return branchMatch[1];
  }
  const promptBranch = /- Branch:\s*([a-zA-Z0-9._-]+)/.exec(envelope.perTurnPrompt);
  return promptBranch?.[1];
}

/**
 * Wrap any `AgentHarnessInstance` so every dispatch is automatically recorded in
 * `HarnessSessionRegistry`, providerSessionId is pinned early from `session.started`,
 * and session ownership transitions to `managed_idle` upon completion.
 */
export function wrapHarnessWithSessionTracking(
  inner: AgentHarnessInstance,
  opts: SessionTrackingWrapperOptions,
): AgentHarnessInstance {
  const { sessionRegistry, onSessionChange, onSessionStarted, onAgentEvent, onSessionEnded } = opts;

  const wrappedSelf: AgentHarnessInstance = {
    get instanceId() {
      return inner.instanceId;
    },
    get presetId() {
      return inner.presetId;
    },
    get protocolDriver() {
      return inner.protocolDriver;
    },
    get profile() {
      return inner.profile;
    },
    getCapabilities() {
      return inner.getCapabilities();
    },
    healthCheck(): Promise<AgentHarnessHealthCheckResult> {
      return inner.healthCheck();
    },
    async execute<TOutput = unknown>(
      envelope: AgentTaskEnvelope,
    ): Promise<AgentSessionHandle<TOutput>> {
      const existing = sessionRegistry.get(envelope.dispatchId);
      const taskId = existing?.taskId ?? inferTaskIdFromEnvelope(envelope);
      const branchId = existing?.branchId ?? inferBranchIdFromEnvelope(envelope);
      const profile = inner.profile ?? getBuiltinPreset(inner.presetId);

      let registered: ManagedSessionRecord;
      if (existing) {
        sessionRegistry.assertCanExecute(envelope.dispatchId);
        registered = sessionRegistry.markRunning(envelope.dispatchId);
        onSessionChange?.('updated', registered);
      } else {
        registered = sessionRegistry.registerDispatch({
          dispatchId: envelope.dispatchId,
          taskId,
          branchId,
          role: envelope.role,
          instanceId: inner.instanceId,
          presetId: inner.presetId,
          protocolDriver: inner.protocolDriver,
          workingDirectory: envelope.workingDirectory,
          profile,
        });
        onSessionChange?.('registered', registered);
      }

      let innerHandle: AgentSessionHandle<TOutput>;
      try {
        innerHandle = await inner.execute<TOutput>(envelope);
      } catch (err) {
        const current = sessionRegistry.get(envelope.dispatchId);
        if (current && current.ownershipState === 'managed_running') {
          const idle = sessionRegistry.markIdle(envelope.dispatchId);
          onSessionChange?.('updated', idle);
        }
        throw err;
      }

      async function* trackedEvents(): AsyncIterable<StandardAgentEvent> {
        for await (const ev of innerHandle.events) {
          if (ev.type === 'session.started' && ev.providerSessionId) {
            const current = sessionRegistry.get(envelope.dispatchId);
            if (current && current.providerSessionId !== ev.providerSessionId) {
              const pinned = sessionRegistry.pinProviderSession(
                envelope.dispatchId,
                ev.providerSessionId,
                profile,
              );
              onSessionChange?.('pinned', pinned);
            }
          }
          await onAgentEvent?.({
            dispatchId: envelope.dispatchId,
            taskId: registered.taskId,
            role: envelope.role,
            event: ev,
          });
          yield ev;
        }
      }

      let wrappedHandle!: AgentSessionHandle<TOutput>;

      const trackedResult: Promise<AgentExecutionResult<TOutput>> = innerHandle.result.then(
        (res) => {
          if (res.providerSessionId) {
            const current = sessionRegistry.get(envelope.dispatchId);
            if (current && current.providerSessionId !== res.providerSessionId) {
              const pinned = sessionRegistry.pinProviderSession(
                envelope.dispatchId,
                res.providerSessionId,
                profile,
              );
              onSessionChange?.('pinned', pinned);
            }
          }
          const current = sessionRegistry.get(envelope.dispatchId);
          if (current && current.ownershipState === 'managed_running') {
            const idle = sessionRegistry.markIdle(envelope.dispatchId);
            onSessionChange?.('updated', idle);
          }
          onSessionEnded?.(envelope.dispatchId, wrappedHandle as AgentSessionHandle<unknown>);
          return res;
        },
        (err) => {
          const current = sessionRegistry.get(envelope.dispatchId);
          if (current && current.ownershipState === 'managed_running') {
            const idle = sessionRegistry.markIdle(envelope.dispatchId);
            onSessionChange?.('updated', idle);
          }
          onSessionEnded?.(envelope.dispatchId, wrappedHandle as AgentSessionHandle<unknown>);
          throw err;
        },
      );

      wrappedHandle = {
        dispatchId: innerHandle.dispatchId,
        events: trackedEvents(),
        result: trackedResult,
        ...(innerHandle.steer ? { steer: innerHandle.steer.bind(innerHandle) } : {}),
        ...(innerHandle.respondToRequest
          ? { respondToRequest: innerHandle.respondToRequest.bind(innerHandle) }
          : {}),
        abort: innerHandle.abort.bind(innerHandle),
      };

      await onSessionStarted?.({
        dispatchId: envelope.dispatchId,
        taskId: registered.taskId,
        role: envelope.role,
        harness: wrappedSelf,
        handle: wrappedHandle as AgentSessionHandle<unknown>,
        envelope,
      });

      return wrappedHandle;
    },
  };

  return wrappedSelf;
}

/**
 * Wrap all instances of an existing `AgentHarnessRegistry` with `HarnessSessionRegistry` tracking.
 */
export function wrapHarnessRegistryWithSessionTracking(
  registry: AgentHarnessRegistry,
  opts: SessionTrackingWrapperOptions,
): AgentHarnessRegistry {
  const wrappedByInstance = new WeakMap<AgentHarnessInstance, AgentHarnessInstance>();
  const wrap = (inst: AgentHarnessInstance): AgentHarnessInstance => {
    let wrapped = wrappedByInstance.get(inst);
    if (!wrapped) {
      wrapped = wrapHarnessWithSessionTracking(inst, opts);
      wrappedByInstance.set(inst, wrapped);
    }
    return wrapped;
  };

  for (const inst of registry.list()) {
    wrap(inst);
  }

  const taskAware = registry as AgentHarnessRegistry & {
    resolveForTaskRole?: (taskMeta: TaskMeta, role: AgentRole | (string & {})) => AgentHarnessInstance;
  };

  return {
    ...(typeof taskAware.resolveForTaskRole === 'function'
      ? {
          resolveForTaskRole(
            taskMeta: TaskMeta,
            role: AgentRole | (string & {}),
          ): AgentHarnessInstance {
            return wrap(taskAware.resolveForTaskRole!(taskMeta, role));
          },
        }
      : {}),
    resolveForRole(role: AgentRole | (string & {})): AgentHarnessInstance {
      return wrap(registry.resolveForRole(role));
    },
    get(instanceId: string): AgentHarnessInstance | undefined {
      const raw = registry.get(instanceId);
      return raw ? wrap(raw) : undefined;
    },
    require(instanceId: string): AgentHarnessInstance {
      return wrap(registry.require(instanceId));
    },
    list(): readonly AgentHarnessInstance[] {
      return registry.list().map(wrap);
    },
  };
}
