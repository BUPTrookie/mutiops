import { randomUUID } from 'node:crypto';
import type { AgentErrorCode, AgentRole, StandardAgentEvent } from '@multiops/contracts';
import type {
  AgentExecutionStatus,
  AgentHarnessInstance,
  AgentHarnessRegistry,
  AgentPermissionMode,
  AgentTaskEnvelope,
  AgentUsageMetrics,
  ScopedMcpEndpoint,
  ScopedMcpToolCall,
  ScopedMcpToolResult,
} from '@multiops/stage2-spi';
import { z, type ZodTypeAny } from 'zod';
import { HarnessSessionRegistry } from './session-registry.js';

export const MULTIOPS_DELEGATE_HARNESS_TOOL_NAME = 'multiops_delegate_harness';

export const DelegateHarnessArgsSchema = z
  .object({
    targetInstanceId: z.string().min(1).optional(),
    targetPresetId: z.string().min(1).optional(),
    targetRole: z.string().min(1).optional(),
    prompt: z.string().min(1),
    staticBriefMarkdown: z.string().optional(),
    workingDirectory: z.string().min(1).optional(),
    permissionMode: z.enum(['read_only', 'workspace_write']).optional(),
    readOnlyPaths: z.array(z.string()).optional(),
    modelOverride: z.string().min(1).optional(),
    resumeSessionId: z.string().min(1).optional(),
    timeoutMs: z.number().int().positive().optional(),
    branchId: z.string().min(1).optional(),
  })
  .refine(
    (v) => Boolean(v.targetInstanceId || v.targetPresetId || v.targetRole),
    {
      message:
        'At least one of targetInstanceId, targetPresetId, or targetRole must be provided',
    },
  );

export type DelegateHarnessArgs = z.infer<typeof DelegateHarnessArgsSchema>;

export interface DelegationCallerContext {
  parentDispatchId: string;
  taskId?: string;
  branchId?: string;
  role?: AgentRole | string;
  workingDirectory: string;
  permissionMode: AgentPermissionMode;
  readOnlyPaths?: string[];
  abortSignal: AbortSignal;
  mcpEndpoints?: ScopedMcpEndpoint[];
  onChildEvent?: (childDispatchId: string, event: StandardAgentEvent) => void;
}

export interface CrossHarnessDelegationResult<TOutput = unknown> {
  dispatchId: string;
  providerSessionId?: string;
  status: AgentExecutionStatus;
  outputText: string;
  structuredOutput?: TOutput;
  usage?: AgentUsageMetrics;
  errorCode?: AgentErrorCode;
  errorMessage?: string;
}

export type DelegationGuardErrorCode =
  | 'MAX_DEPTH_EXCEEDED'
  | 'PERMISSION_ESCALATION_DENIED'
  | 'TARGET_HARNESS_NOT_FOUND'
  | 'INVALID_ARGUMENTS'
  | 'ABORTED';

export class DelegationGuardError extends Error {
  readonly code: DelegationGuardErrorCode;
  readonly agentErrorCode: AgentErrorCode;

  constructor(
    code: DelegationGuardErrorCode,
    message: string,
    agentErrorCode: AgentErrorCode = 'PERMISSION_DENIED',
  ) {
    super(message);
    this.name = 'DelegationGuardError';
    this.code = code;
    this.agentErrorCode = agentErrorCode;
  }
}

export interface CrossHarnessDelegationToolOptions {
  harnessRegistry: AgentHarnessRegistry;
  sessionRegistry: HarnessSessionRegistry;
  maxDepth?: number;
  defaultTimeoutMs?: number;
  idGenerator?: () => string;
}

/**
 * Host-managed cross-harness delegation tool (`multiops_delegate_harness`).
 * Allows an agent running on Harness A to delegate a bounded sub-task to Harness B
 * while enforcing max nesting depth, monotonic permission narrowing, parent abort inheritance,
 * and session lineage registration in HarnessSessionRegistry.
 */
export class CrossHarnessDelegationTool {
  private readonly harnessRegistry: AgentHarnessRegistry;
  private readonly sessionRegistry: HarnessSessionRegistry;
  private readonly maxDepth: number;
  private readonly defaultTimeoutMs?: number;
  private readonly idGenerator: () => string;

  constructor(options: CrossHarnessDelegationToolOptions) {
    this.harnessRegistry = options.harnessRegistry;
    this.sessionRegistry = options.sessionRegistry;
    this.maxDepth = options.maxDepth ?? 3;
    this.defaultTimeoutMs = options.defaultTimeoutMs;
    this.idGenerator = options.idGenerator ?? (() => `disp-${randomUUID()}`);
  }

  private resolveTargetHarness(args: DelegateHarnessArgs): AgentHarnessInstance {
    if (args.targetInstanceId) {
      const instance = this.harnessRegistry.get(args.targetInstanceId);
      if (instance) {
        return instance;
      }
    }
    if (args.targetPresetId) {
      const byPreset = this.harnessRegistry
        .list()
        .find((inst) => inst.presetId === args.targetPresetId);
      if (byPreset) {
        return byPreset;
      }
    }
    if (args.targetRole) {
      try {
        return this.harnessRegistry.resolveForRole(args.targetRole);
      } catch {
        // Fall through to explicit error
      }
    }
    throw new DelegationGuardError(
      'TARGET_HARNESS_NOT_FOUND',
      `No target harness found for instanceId="${args.targetInstanceId ?? ''}" presetId="${args.targetPresetId ?? ''}" role="${args.targetRole ?? ''}"`,
      'UNKNOWN',
    );
  }

  private computeNextDepth(parentDispatchId: string): number {
    const parentRecord = this.sessionRegistry.get(parentDispatchId);
    if (!parentRecord) {
      return 1;
    }
    const lineage = this.sessionRegistry.getLineage(parentDispatchId);
    // Root has depth 0; its direct child has depth 1.
    return lineage.length;
  }

  async delegate<TOutput = unknown>(
    rawArgs: DelegateHarnessArgs,
    caller: DelegationCallerContext,
    outputSchema?: ZodTypeAny,
  ): Promise<CrossHarnessDelegationResult<TOutput>> {
    const parsed = DelegateHarnessArgsSchema.safeParse(rawArgs);
    if (!parsed.success) {
      throw new DelegationGuardError(
        'INVALID_ARGUMENTS',
        `Invalid delegation arguments: ${parsed.error.message}`,
        'SCHEMA_VALIDATION_FAILED',
      );
    }
    const args = parsed.data;

    if (caller.abortSignal.aborted) {
      throw new DelegationGuardError(
        'ABORTED',
        'Cannot delegate: parent dispatch abortSignal is already aborted',
        'ABORTED',
      );
    }

    if (this.sessionRegistry.get(caller.parentDispatchId)) {
      this.sessionRegistry.assertCanExecute(caller.parentDispatchId);
    }

    const nextDepth = this.computeNextDepth(caller.parentDispatchId);
    if (nextDepth > this.maxDepth) {
      throw new DelegationGuardError(
        'MAX_DEPTH_EXCEEDED',
        `Cross-harness delegation depth ${nextDepth} exceeds maximum allowed depth ${this.maxDepth}`,
        'PERMISSION_DENIED',
      );
    }

    const requestedPermission: AgentPermissionMode =
      args.permissionMode ?? caller.permissionMode;
    if (
      caller.permissionMode === 'read_only' &&
      requestedPermission === 'workspace_write'
    ) {
      throw new DelegationGuardError(
        'PERMISSION_ESCALATION_DENIED',
        `Permission escalation denied: parent dispatch "${caller.parentDispatchId}" is read_only and cannot delegate workspace_write`,
        'PERMISSION_DENIED',
      );
    }

    const target = this.resolveTargetHarness(args);
    const childDispatchId = this.idGenerator();
    const childWorkDir = args.workingDirectory ?? caller.workingDirectory;
    const childRole = (args.targetRole ?? caller.role ?? 'stage2_subagent') as AgentRole;

    this.sessionRegistry.registerDispatch({
      dispatchId: childDispatchId,
      parentDispatchId: caller.parentDispatchId,
      taskId: caller.taskId,
      branchId: args.branchId ?? caller.branchId,
      role: childRole,
      instanceId: target.instanceId,
      presetId: target.presetId,
      protocolDriver: target.protocolDriver,
      workingDirectory: childWorkDir,
      providerSessionId: args.resumeSessionId,
      profile: target.profile,
    });

    const childAbortController = new AbortController();
    const onParentAbort = (): void => {
      childAbortController.abort(
        caller.abortSignal.reason ?? new Error('Parent dispatch aborted'),
      );
    };
    caller.abortSignal.addEventListener('abort', onParentAbort, { once: true });

    const envelope: AgentTaskEnvelope = {
      dispatchId: childDispatchId,
      role: childRole,
      workingDirectory: childWorkDir,
      readOnlyPaths: args.readOnlyPaths ?? caller.readOnlyPaths ?? [],
      permissionMode: requestedPermission,
      modelOverride: args.modelOverride,
      resumeSessionId: args.resumeSessionId,
      staticBriefMarkdown: args.staticBriefMarkdown ?? '',
      perTurnPrompt: args.prompt,
      mcpEndpoints: caller.mcpEndpoints,
      outputSchema,
      ...(args.timeoutMs ?? this.defaultTimeoutMs) !== undefined
        ? { timeoutMs: args.timeoutMs ?? this.defaultTimeoutMs }
        : {},
      abortSignal: childAbortController.signal,
    };

    try {
      const handle = await target.execute<TOutput>(envelope);
      let pinnedSessionId = args.resumeSessionId;

      const drainEvents = (async () => {
        for await (const event of handle.events) {
          if (event.type === 'session.started') {
            pinnedSessionId = event.providerSessionId;
            this.sessionRegistry.pinProviderSession(
              childDispatchId,
              event.providerSessionId,
              target.profile,
            );
          }
          caller.onChildEvent?.(childDispatchId, event);
        }
      })();

      const [execResult] = await Promise.all([handle.result, drainEvents]);
      const finalSessionId = execResult.providerSessionId ?? pinnedSessionId;
      if (finalSessionId) {
        this.sessionRegistry.pinProviderSession(
          childDispatchId,
          finalSessionId,
          target.profile,
        );
      }

      const currentRecord = this.sessionRegistry.get(childDispatchId);
      if (currentRecord && currentRecord.ownershipState === 'managed_running') {
        this.sessionRegistry.markIdle(childDispatchId);
      }

      return {
        dispatchId: childDispatchId,
        providerSessionId: finalSessionId,
        status: execResult.status,
        outputText: execResult.outputText,
        structuredOutput: execResult.structuredOutput,
        usage: execResult.usage,
        errorCode: execResult.errorCode,
        errorMessage: execResult.errorMessage,
      };
    } catch (err) {
      const currentRecord = this.sessionRegistry.get(childDispatchId);
      if (currentRecord && currentRecord.ownershipState === 'managed_running') {
        this.sessionRegistry.markIdle(childDispatchId);
      }
      throw err;
    } finally {
      caller.abortSignal.removeEventListener('abort', onParentAbort);
    }
  }

  /**
   * Create a ScopedMcpEndpoint-compatible tool handler for host MCP relay integration.
   */
  asScopedMcpHandler(
    caller: DelegationCallerContext,
  ): (call: ScopedMcpToolCall) => Promise<ScopedMcpToolResult> {
    return async (call: ScopedMcpToolCall): Promise<ScopedMcpToolResult> => {
      const startedAt = Date.now();
      if (call.toolName !== MULTIOPS_DELEGATE_HARNESS_TOOL_NAME) {
        return {
          ok: false,
          errorCode: 'UNKNOWN',
          errorMessage: `Unexpected tool "${call.toolName}" routed to CrossHarnessDelegationTool`,
          durationMs: Date.now() - startedAt,
        };
      }
      try {
        const result = await this.delegate(
          call.arguments as DelegateHarnessArgs,
          caller,
        );
        return {
          ok: result.status === 'completed',
          output: result,
          textSummary: result.outputText,
          errorCode: result.errorCode,
          errorMessage: result.errorMessage,
          durationMs: Date.now() - startedAt,
        };
      } catch (err) {
        if (err instanceof DelegationGuardError) {
          return {
            ok: false,
            errorCode: err.agentErrorCode,
            errorMessage: err.message,
            durationMs: Date.now() - startedAt,
          };
        }
        return {
          ok: false,
          errorCode: 'UNKNOWN',
          errorMessage: err instanceof Error ? err.message : String(err),
          durationMs: Date.now() - startedAt,
        };
      }
    };
  }
}
