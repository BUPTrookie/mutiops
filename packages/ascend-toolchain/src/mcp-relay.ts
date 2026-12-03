import { randomUUID } from 'node:crypto';
import {
  FailureClassSchema,
  FidelityRungSchema,
  type FailureClass,
  type FrozenSpecContract,
  type PrimaryBottleneck,
  type RagBottleneckQuery,
  type RagBottleneckQueryInput,
  type RagKnowledgeSnippet,
  type RagRefactorCase,
  type RagSnippet,
  type RagSpecQuery,
} from '@multiops/contracts';
import { z } from 'zod';
import { BudgetExhaustedError, type BudgetReservation, type BudgetTracker } from './budget.js';
import {
  newEvalOperationId,
  runChargedOperation,
  type EvalOperationKind,
  type EvalOperationLedger,
} from './eval-operation.js';
import type { NpuDeviceLeaseManager } from './npu-lease.js';
import type {
  AscendToolchainPort,
  BuildResult,
  ProfileResult,
  ScopedMcpEndpoint,
  VerifyResult,
} from './ports.js';

export type McpToolName =
  | 'ascend_build'
  | 'ascend_verify'
  | 'ascend_profile'
  | 'ascend_rag_query';

export type McpRelayErrorCode =
  | 'DISPATCH_REVOKED'
  | 'LOCAL_QUOTA_EXCEEDED'
  | 'GLOBAL_BUDGET_EXHAUSTED'
  | 'RAG_NOT_ALLOWED'
  | 'RAG_UNAVAILABLE'
  | 'UNKNOWN_TOOL'
  | 'INVALID_ARGS';

export class McpRelayError extends Error {
  readonly code: McpRelayErrorCode;

  constructor(code: McpRelayErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'McpRelayError';
    this.code = code;
  }
}

export const AscendBuildToolArgsSchema = z
  .object({
    clean: z.boolean().optional(),
    useCcache: z.boolean().optional(),
    timeoutMs: z.number().int().positive().optional(),
  })
  .default({});

export const AscendVerifyToolArgsSchema = z
  .object({
    frozenDirPath: z.string().min(1).optional(),
    runSanitizer: z.boolean().optional(),
    smokeOnly: z.boolean().optional(),
    maxRung: FidelityRungSchema.optional(),
    skipSanitizer: z.boolean().optional(),
    timeoutMs: z.number().int().positive().optional(),
  })
  .default({});

export const AscendProfileToolArgsSchema = z
  .object({
    baselineLatencyUs: z.number().positive().optional(),
    firstCandidateLatencyUs: z.number().positive().optional(),
    warmupRuns: z.number().int().nonnegative().optional(),
    repeatRuns: z.number().int().positive().optional(),
    smokeOnly: z.boolean().optional(),
    maxRung: FidelityRungSchema.optional(),
    skipSanitizer: z.boolean().optional(),
    timeoutMs: z.number().int().positive().optional(),
  })
  .default({});

export const AscendRagCollectionSchema = z.enum([
  'static_specs',
  'refactor_cases',
  'anti_patterns',
]);

export type AscendRagCollection = z.infer<typeof AscendRagCollectionSchema>;

export const AscendRagQueryToolArgsSchema = z
  .object({
    queryText: z.string().min(1),
    collection: AscendRagCollectionSchema.optional(),
    kind: AscendRagCollectionSchema.optional(),
    operatorCategory: z.string().min(1).optional(),
    includeAntiPatterns: z.boolean().optional(),
    targetSoc: z.string().min(1).optional(),
    cannVersion: z.string().min(1).optional(),
    failureClass: FailureClassSchema.optional(),
    topK: z.number().int().positive().max(20).default(5),
  })
  .transform((val) => {
    const resolved: AscendRagCollection = val.collection ?? val.kind ?? 'static_specs';
    return {
      ...val,
      collection: resolved,
      kind: resolved,
    };
  });

export type AscendRagQueryToolArgs = z.infer<typeof AscendRagQueryToolArgsSchema>;

export interface McpRagAntiPatternQuery {
  operatorName: string;
  queryText: string;
  operatorCategory?: string;
  failureClass?: FailureClass;
  bottleneck?: PrimaryBottleneck;
  targetSoc?: string;
  cannVersion?: string;
  includeAntiPatterns?: boolean;
  topK?: number;
}

export interface McpRagPort {
  readonly enabled?: boolean;
  queryStaticSpecs(query: RagSpecQuery): Promise<RagKnowledgeSnippet[]>;
  queryRefactorCases(
    query: RagBottleneckQuery | RagBottleneckQueryInput,
  ): Promise<RagRefactorCase[]>;
  queryAntiPatterns?(query: McpRagAntiPatternQuery): Promise<RagSnippet[]>;
}

export type McpRagQueryHandler = (args: AscendRagQueryToolArgs) => Promise<unknown>;

export interface McpToolAuditEntry {
  seq: number;
  timestamp: string;
  taskId: string;
  branchId: string;
  toolName: string;
  ok: boolean;
  durationMs: number;
  budgetConsumed: number;
  deviceId?: number;
  errorCode?: string;
  summary: string;
}

export interface ScopedMcpDispatcherConfig {
  taskId: string;
  branchId: string;
  worktreePath: string;
  contract: FrozenSpecContract;
  maxEvalQuota: number;
  allowRag: boolean;
  port: AscendToolchainPort;
  leaseManager: NpuDeviceLeaseManager;
  budget: BudgetTracker;
  ragQuery?: McpRagQueryHandler;
  ragPort?: McpRagPort;
  evalLedger?: EvalOperationLedger;
  frozenDirPath?: string;
  baselineLatencyUs?: number;
  firstCandidateLatencyUs?: number;
  pPeakOpsPerSec?: number;
  bPeakBytesPerSec?: number;
  now?: () => number;
}

export interface ScopedMcpQuotaStatus {
  maxEvalQuota: number;
  localEvalsUsed: number;
  remainingLocalQuota: number;
  revoked: boolean;
}

function combineSignals(
  ...signals: Array<AbortSignal | undefined>
): AbortSignal | undefined {
  const present = signals.filter((s): s is AbortSignal => s !== undefined);
  if (present.length === 0) {
    return undefined;
  }
  if (present.length === 1) {
    return present[0];
  }
  return AbortSignal.any(present);
}

/**
 * In-process scoped MCP tool gateway bound to a single (taskId, branchId, worktreePath)
 * dispatch. Enforces dispatch revocation, per-dispatch eval quota, global budget B,
 * exclusive NPU device leases, and records a complete audit trail.
 */
export class ScopedMcpToolDispatcher {
  readonly endpointId: string;
  readonly token: string;
  readonly taskId: string;
  readonly branchId: string;
  readonly worktreePath: string;
  readonly maxEvalQuota: number;
  readonly allowRag: boolean;

  private readonly contract: FrozenSpecContract;
  private readonly port: AscendToolchainPort;
  private readonly leaseManager: NpuDeviceLeaseManager;
  private readonly budget: BudgetTracker;
  private readonly ragQuery?: McpRagQueryHandler;
  private readonly ragPort?: McpRagPort;
  private readonly evalLedger?: EvalOperationLedger;
  private readonly frozenDirPath?: string;
  private readonly baselineLatencyUs?: number;
  private readonly firstCandidateLatencyUs?: number;
  private readonly pPeakOpsPerSec?: number;
  private readonly bPeakBytesPerSec?: number;
  private readonly now: () => number;
  private readonly revokeController = new AbortController();
  private readonly auditLog: McpToolAuditEntry[] = [];

  private localEvalsUsed = 0;
  private localReserved = 0;
  private lastEvalDeviceId: number | undefined;
  private revoked = false;
  private revokeReason?: string;

  constructor(config: ScopedMcpDispatcherConfig) {
    if (!Number.isInteger(config.maxEvalQuota) || config.maxEvalQuota <= 0) {
      throw new RangeError(
        `ScopedMcpToolDispatcher requires positive integer maxEvalQuota, got ${config.maxEvalQuota}`,
      );
    }
    this.endpointId = `mcp-relay-${randomUUID()}`;
    this.token = randomUUID();
    this.taskId = config.taskId;
    this.branchId = config.branchId;
    this.worktreePath = config.worktreePath;
    this.contract = config.contract;
    this.maxEvalQuota = config.maxEvalQuota;
    this.allowRag = config.allowRag;
    this.port = config.port;
    this.leaseManager = config.leaseManager;
    this.budget = config.budget;
    this.ragQuery = config.ragQuery;
    this.ragPort = config.ragPort;
    this.evalLedger = config.evalLedger;
    this.frozenDirPath = config.frozenDirPath;
    this.baselineLatencyUs = config.baselineLatencyUs;
    this.firstCandidateLatencyUs = config.firstCandidateLatencyUs;
    this.pPeakOpsPerSec = config.pPeakOpsPerSec;
    this.bPeakBytesPerSec = config.bPeakBytesPerSec;
    this.now = config.now ?? Date.now;
  }

  /**
   * Return the public endpoint descriptor exposed to coding agent harnesses.
   */
  getEndpoint(): ScopedMcpEndpoint {
    const allowedTools: McpToolName[] = ['ascend_build', 'ascend_verify', 'ascend_profile'];
    if (this.allowRag) {
      allowedTools.push('ascend_rag_query');
    }
    return {
      endpointId: this.endpointId,
      token: this.token,
      taskId: this.taskId,
      branchId: this.branchId,
      worktreePath: this.worktreePath,
      allowedTools,
      maxEvalQuota: this.maxEvalQuota,
      allowRag: this.allowRag,
    };
  }

  /**
   * Revoke this dispatch endpoint immediately so no further tool invocations can succeed.
   */
  revoke(reason = 'Dispatch revoked by host'): void {
    if (this.revoked) {
      return;
    }
    this.revoked = true;
    this.revokeReason = reason;
    this.revokeController.abort(new McpRelayError('DISPATCH_REVOKED', reason));
  }

  isRevoked(): boolean {
    return this.revoked;
  }

  getQuotaStatus(): ScopedMcpQuotaStatus {
    return {
      maxEvalQuota: this.maxEvalQuota,
      localEvalsUsed: this.localEvalsUsed,
      remainingLocalQuota: Math.max(0, this.maxEvalQuota - this.localEvalsUsed),
      revoked: this.revoked,
    };
  }

  /** Sum of chargeable MCP verify/profile operations already started. */
  getEvalBudgetConsumed(): number {
    return this.auditLog.reduce((sum, entry) => sum + entry.budgetConsumed, 0);
  }

  getAuditLog(): readonly McpToolAuditEntry[] {
    return this.auditLog.map((entry) => ({ ...entry }));
  }

  /**
   * Invoke a scoped Ascend toolchain or RAG tool with full policy, quota, lease, and audit enforcement.
   */
  async invoke(toolName: string, args: unknown = {}): Promise<unknown> {
    const startedMs = this.now();

    if (this.revoked) {
      const err = new McpRelayError(
        'DISPATCH_REVOKED',
        `MCP relay '${this.endpointId}' has been revoked: ${this.revokeReason ?? 'revoked'}`,
      );
      this.recordAudit(toolName, false, startedMs, 0, undefined, err.code, err.message);
      throw err;
    }

    switch (toolName) {
      case 'ascend_build':
        return this.handleBuild(args, startedMs);
      case 'ascend_verify':
        return this.handleVerify(args, startedMs);
      case 'ascend_profile':
        return this.handleProfile(args, startedMs);
      case 'ascend_rag_query':
        return this.handleRagQuery(args, startedMs);
      default: {
        const err = new McpRelayError('UNKNOWN_TOOL', `Unsupported MCP tool: ${toolName}`);
        this.recordAudit(toolName, false, startedMs, 0, undefined, err.code, err.message);
        throw err;
      }
    }
  }

  private async handleBuild(args: unknown, startedMs: number): Promise<BuildResult> {
    const parsed = AscendBuildToolArgsSchema.safeParse(args);
    if (!parsed.success) {
      const err = new McpRelayError('INVALID_ARGS', parsed.error.message);
      this.recordAudit('ascend_build', false, startedMs, 0, undefined, err.code, err.message);
      throw err;
    }

    if (this.budget.wallClockSignal.aborted) {
      const snapshot = this.budget.getSnapshot();
      const err = new BudgetExhaustedError('wall_clock', snapshot);
      this.recordAudit(
        'ascend_build',
        false,
        startedMs,
        0,
        undefined,
        'GLOBAL_BUDGET_EXHAUSTED',
        err.message,
      );
      throw err;
    }

    const signal = combineSignals(this.revokeController.signal, this.budget.wallClockSignal);
    const result = await this.port.build({
      workDir: this.worktreePath,
      operatorName: this.contract.operatorName,
      clean: parsed.data.clean,
      useCcache: parsed.data.useCcache,
      timeoutMs: parsed.data.timeoutMs,
      signal,
    });

    const summary = result.ok
      ? `Build succeeded (${result.durationMs}ms)`
      : `Build failed with ${result.diagnostics.length} diagnostic(s)`;
    this.recordAudit('ascend_build', result.ok, startedMs, 0, undefined, undefined, summary);
    return result;
  }

  private async runEvalTool<T>(
    toolName: 'ascend_verify' | 'ascend_profile',
    kind: EvalOperationKind,
    startedMs: number,
    fn: (
      lease: { env: Readonly<Record<string, string>>; deviceId: number },
      signal: AbortSignal | undefined,
    ) => Promise<T>,
  ): Promise<T> {
    if (this.localEvalsUsed + this.localReserved + 1 > this.maxEvalQuota) {
      const err = new McpRelayError(
        'LOCAL_QUOTA_EXCEEDED',
        `Local dispatch eval quota exceeded for branch '${this.branchId}': ${this.localEvalsUsed}/${this.maxEvalQuota}`,
      );
      this.recordAudit(toolName, false, startedMs, 0, undefined, err.code, err.message);
      throw err;
    }
    this.localReserved += 1;
    let started = false;
    let localReleased = false;
    const releaseLocal = (): void => {
      if (!localReleased) {
        localReleased = true;
        this.localReserved = Math.max(0, this.localReserved - 1);
      }
    };
    const signal = combineSignals(this.revokeController.signal, this.budget.wallClockSignal);
    let deviceId: number | undefined;
    try {
      return await runChargedOperation({
        operationId: newEvalOperationId(kind, `${this.taskId}:${this.branchId}`),
        kind,
        ownerTag: `${this.taskId}:${this.branchId}:${kind}`,
        budget: this.budget,
        leaseManager: this.leaseManager,
        ...(this.evalLedger !== undefined ? { evalLedger: this.evalLedger } : {}),
        ...(signal !== undefined ? { signal } : {}),
        onStarted: () => {
          started = true;
          releaseLocal();
          this.localEvalsUsed += 1;
        },
        onCancelled: releaseLocal,
        fn: (lease) => {
          deviceId = lease.deviceId;
          this.lastEvalDeviceId = lease.deviceId;
          return fn(lease, signal);
        },
      });
    } catch (err) {
      releaseLocal();
      const message = err instanceof Error ? err.message : String(err);
      this.recordAudit(
        toolName,
        false,
        startedMs,
        started ? 1 : 0,
        deviceId,
        err instanceof BudgetExhaustedError ? 'GLOBAL_BUDGET_EXHAUSTED' : 'EXECUTION_ERROR',
        message,
      );
      throw err;
    }
  }

  private async handleVerify(args: unknown, startedMs: number): Promise<VerifyResult> {
    const parsed = AscendVerifyToolArgsSchema.safeParse(args);
    if (!parsed.success) {
      const err = new McpRelayError('INVALID_ARGS', parsed.error.message);
      this.recordAudit('ascend_verify', false, startedMs, 0, undefined, err.code, err.message);
      throw err;
    }

    const result = await this.runEvalTool(
      'ascend_verify',
      'mcp_verify',
      startedMs,
      (lease, signal) =>
        this.port.verifyAccuracyAndMemory({
          workDir: this.worktreePath,
          contract: this.contract,
          frozenDirPath: parsed.data.frozenDirPath ?? this.frozenDirPath,
          runSanitizer: parsed.data.runSanitizer,
          smokeOnly: parsed.data.smokeOnly,
          maxRung: parsed.data.maxRung,
          skipSanitizer: parsed.data.skipSanitizer,
          timeoutMs: parsed.data.timeoutMs,
          deviceEnv: lease.env,
          signal,
        }),
    );
    const summary = result.ok
      ? `Verify passed (maxRelErr=${result.accuracy.worstMaxRelError.toExponential(2)}, sanitizerZeroError=${result.sanitizer.zeroError})`
      : `Verify failed (accuracyPassed=${result.accuracy.passed}, sanitizerZeroError=${result.sanitizer.zeroError})`;
    this.recordAudit('ascend_verify', result.ok, startedMs, 1, this.lastEvalDeviceId, undefined, summary);
    return result;
  }

  private async handleProfile(args: unknown, startedMs: number): Promise<ProfileResult> {
    const parsed = AscendProfileToolArgsSchema.safeParse(args);
    if (!parsed.success) {
      const err = new McpRelayError('INVALID_ARGS', parsed.error.message);
      this.recordAudit('ascend_profile', false, startedMs, 0, undefined, err.code, err.message);
      throw err;
    }

    const result = await this.runEvalTool(
      'ascend_profile',
      'mcp_profile',
      startedMs,
      (lease, signal) =>
        this.port.benchmarkAndProfile({
          workDir: this.worktreePath,
          contract: this.contract,
          ...(this.frozenDirPath !== undefined ? { frozenDirPath: this.frozenDirPath } : {}),
          baselineLatencyUs: parsed.data.baselineLatencyUs ?? this.baselineLatencyUs,
          firstCandidateLatencyUs:
            parsed.data.firstCandidateLatencyUs ?? this.firstCandidateLatencyUs,
          pPeakOpsPerSec: this.pPeakOpsPerSec,
          bPeakBytesPerSec: this.bPeakBytesPerSec,
          warmupRuns: parsed.data.warmupRuns,
          repeatRuns: parsed.data.repeatRuns,
          smokeOnly: parsed.data.smokeOnly,
          maxRung: parsed.data.maxRung,
          skipSanitizer: parsed.data.skipSanitizer,
          timeoutMs: parsed.data.timeoutMs,
          deviceEnv: lease.env,
          signal,
        }),
    );
    const summary =
      `Profile median=${result.profiling.medianLatencyUs.toFixed(2)}us, ` +
      `speedup=${result.roofline.speedup.toFixed(2)}x, etaHw=${result.roofline.etaHw.toFixed(3)}, ` +
      `bottleneck=${result.profiling.primaryBottleneck}`;
    this.recordAudit('ascend_profile', result.ok, startedMs, 1, this.lastEvalDeviceId, undefined, summary);
    return result;
  }

  private async handleRagQuery(args: unknown, startedMs: number): Promise<unknown> {
    if (!this.allowRag) {
      const err = new McpRelayError(
        'RAG_NOT_ALLOWED',
        `RAG query is disabled for branch '${this.branchId}' dispatch`,
      );
      this.recordAudit('ascend_rag_query', false, startedMs, 0, undefined, err.code, err.message);
      throw err;
    }

    const parsed = AscendRagQueryToolArgsSchema.safeParse(args);
    if (!parsed.success) {
      const err = new McpRelayError('INVALID_ARGS', parsed.error.message);
      this.recordAudit('ascend_rag_query', false, startedMs, 0, undefined, err.code, err.message);
      throw err;
    }

    if (this.ragPort) {
      if (this.ragPort.enabled === false) {
        this.recordAudit(
          'ascend_rag_query',
          true,
          startedMs,
          0,
          undefined,
          undefined,
          `RAG query(${parsed.data.collection}) skipped because ragPort is disabled`,
        );
        return [];
      }

      if (parsed.data.collection === 'anti_patterns') {
        if (parsed.data.includeAntiPatterns === false) {
          this.recordAudit(
            'ascend_rag_query',
            true,
            startedMs,
            0,
            undefined,
            undefined,
            `RAG query(anti_patterns) skipped (includeAntiPatterns=false)`,
          );
          return [];
        }
        if (typeof this.ragPort.queryAntiPatterns === 'function') {
          const result = await this.ragPort.queryAntiPatterns({
            operatorName: this.contract.operatorName,
            queryText: parsed.data.queryText,
            operatorCategory: parsed.data.operatorCategory,
            failureClass: parsed.data.failureClass,
            targetSoc: parsed.data.targetSoc,
            cannVersion: parsed.data.cannVersion,
            includeAntiPatterns: parsed.data.includeAntiPatterns ?? true,
            topK: parsed.data.topK,
          });
          this.recordAudit(
            'ascend_rag_query',
            true,
            startedMs,
            0,
            undefined,
            undefined,
            `RAG query(anti_patterns) executed via ragPort.queryAntiPatterns for "${parsed.data.queryText}"`,
          );
          return result;
        }
        // Graceful degradation when queryAntiPatterns is not injected on ragPort
        this.recordAudit(
          'ascend_rag_query',
          true,
          startedMs,
          0,
          undefined,
          undefined,
          `RAG query(anti_patterns) gracefully degraded to [] (queryAntiPatterns not provided)`,
        );
        return [];
      }

      if (parsed.data.collection === 'refactor_cases') {
        const result = await this.ragPort.queryRefactorCases({
          queryText: parsed.data.queryText,
          operatorCategory: parsed.data.operatorCategory,
          topK: parsed.data.topK,
          includeAntiPatterns: parsed.data.includeAntiPatterns ?? true,
          targetSoc: parsed.data.targetSoc,
          cannVersion: parsed.data.cannVersion,
        });
        this.recordAudit(
          'ascend_rag_query',
          true,
          startedMs,
          0,
          undefined,
          undefined,
          `RAG query(refactor_cases) executed via ragPort.queryRefactorCases for "${parsed.data.queryText}"`,
        );
        return result;
      }

      const result = await this.ragPort.queryStaticSpecs({
        queryText: parsed.data.queryText,
        operatorCategory: parsed.data.operatorCategory,
        topK: parsed.data.topK,
      });
      this.recordAudit(
        'ascend_rag_query',
        true,
        startedMs,
        0,
        undefined,
        undefined,
        `RAG query(static_specs) executed via ragPort.queryStaticSpecs for "${parsed.data.queryText}"`,
      );
      return result;
    }

    if (!this.ragQuery) {
      const err = new McpRelayError(
        'RAG_UNAVAILABLE',
        'No RAG query handler was provided to ScopedMcpToolDispatcher',
      );
      this.recordAudit('ascend_rag_query', false, startedMs, 0, undefined, err.code, err.message);
      throw err;
    }

    const result = await this.ragQuery(parsed.data);
    this.recordAudit(
      'ascend_rag_query',
      true,
      startedMs,
      0,
      undefined,
      undefined,
      `RAG query(${parsed.data.collection}) executed for "${parsed.data.queryText}"`,
    );
    return result;
  }

  private recordAudit(
    toolName: string,
    ok: boolean,
    startedMs: number,
    budgetConsumed: number,
    deviceId: number | undefined,
    errorCode: string | undefined,
    summary: string,
  ): void {
    const finishedMs = this.now();
    this.auditLog.push({
      seq: this.auditLog.length + 1,
      timestamp: new Date(finishedMs).toISOString(),
      taskId: this.taskId,
      branchId: this.branchId,
      toolName,
      ok,
      durationMs: Math.max(0, finishedMs - startedMs),
      budgetConsumed,
      ...(deviceId !== undefined ? { deviceId } : {}),
      ...(errorCode !== undefined ? { errorCode } : {}),
      summary,
    });
  }
}
