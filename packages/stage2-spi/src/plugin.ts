import {
  BinaryInspectionResultSchema,
  CampaignStateSchema,
  CandidateMetricsSchema,
  FailureClassSchema,
  FidelityRungStatsSchema,
  RefactorExperienceDraftSchema,
  Stage2CoordinatorFeedbackCategorySchema,
  Stage2CoordinatorFeedbackFromRoleSchema,
  TriageActionSchema,
} from '@multiops/contracts';
import { z, type ZodType, type ZodTypeDef } from 'zod';
import type { AbortReason, HumanSteeringMessage, Stage2HostContext } from './host-context.js';

/**
 * Declared capability flags for a Stage 2 strategy plugin, used for UI rendering and host checks.
 */
export const Stage2StrategyCapabilitiesSchema = z.object({
  supportsReworkResume: z.boolean(),
  supportsMultiBranch: z.boolean(),
  supportsLiveSteering: z.boolean(),
  supportsCheckpointResume: z.boolean(),
  supportsRagToggle: z.boolean(),
  supportsOuterLoopToggle: z.boolean(),
  supportsMultiFidelity: z.boolean().optional(),
  supportsParallelExecution: z.boolean().optional(),
});

export type Stage2StrategyCapabilities = z.infer<typeof Stage2StrategyCapabilitiesSchema>;

/**
 * Strongly-typed terminal outcomes returned by a Stage 2 strategy plugin execution.
 */
export const Stage2OutcomeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('candidate_ready'),
    candidateId: z.string().min(1),
    branchId: z.string().min(1),
    candidateRef: z.string().min(1),
    metricsSummary: CandidateMetricsSchema,
    experienceDraft: RefactorExperienceDraftSchema.optional(),
  }),
  z.object({
    kind: z.literal('budget_exhausted'),
    bestCandidateRef: z.string().min(1).optional(),
    candidateId: z.string().min(1).optional(),
    branchId: z.string().min(1).optional(),
    metrics: CandidateMetricsSchema.optional(),
    summary: z.string().min(1),
  }),
  z.object({
    kind: z.literal('blocked_needs_human'),
    reason: z.string().min(1),
    suggestedActions: z.array(z.string()),
  }),
  z.object({
    kind: z.literal('interrupted'),
    checkpointSaved: z.boolean(),
  }),
  z.object({
    kind: z.literal('failed'),
    errorCode: z.string().min(1),
    retryable: z.boolean(),
    message: z.string().min(1),
  }),
  z.object({
    kind: z.literal('escalated_to_coordinator'),
    feedbackId: z.string().min(1),
    fromRole: Stage2CoordinatorFeedbackFromRoleSchema,
    category: Stage2CoordinatorFeedbackCategorySchema,
    reason: z.string().min(1),
    details: z.string().optional(),
    branchId: z.string().min(1).optional(),
    suggestedActions: z.array(z.string()).default([]),
  }),
]);

export type Stage2Outcome = z.infer<typeof Stage2OutcomeSchema>;

/**
 * Per-branch public status summary exposed via `Stage2PublicSnapshot`.
 */
export const Stage2PublicBranchSnapshotSchema = z.object({
  branchId: z.string().min(1),
  status: z.string().min(1),
  priorityScore: z.number().optional(),
  bestLatencyUs: z.number().nonnegative().optional(),
  bestCandidateRef: z.string().min(1).optional(),
  stagnationCount: z.number().int().nonnegative().optional(),
  bottleneck: z.string().min(1).optional(),
  mechanismSummary: z.string().optional(),
});

export type Stage2PublicBranchSnapshot = z.infer<typeof Stage2PublicBranchSnapshotSchema>;

/**
 * Dead-end direction summary exposed via `Stage2PublicSnapshot`.
 */
export const Stage2PublicDeadEndSchema = z.object({
  direction: z.string().min(1),
  reason: z.string().min(1),
  round: z.number().int().nonnegative().optional(),
});

export type Stage2PublicDeadEnd = z.infer<typeof Stage2PublicDeadEndSchema>;

/**
 * Decision DAG node summary exposed via `Stage2PublicSnapshot`.
 */
export const Stage2PublicDagNodeSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  status: z.string().min(1),
  milestoneType: z.string().min(1).optional(),
  dependsOn: z.array(z.string().min(1)).optional(),
  outcome: z.string().optional(),
});

export type Stage2PublicDagNode = z.infer<typeof Stage2PublicDagNodeSchema>;

/**
 * DRDebug failure triage history entry exposed via `Stage2PublicSnapshot`.
 */
export const Stage2PublicTriageEntrySchema = z.object({
  round: z.number().int().nonnegative(),
  branchId: z.string().min(1),
  failureClass: FailureClassSchema,
  action: TriageActionSchema,
  summary: z.string().min(1),
});

export type Stage2PublicTriageEntry = z.infer<typeof Stage2PublicTriageEntrySchema>;

/**
 * Unified public Stage 2 state snapshot consumed by UI `getStage2State` and coordinator summaries.
 */
export const Stage2PublicSnapshotSchema = z.object({
  strategyId: z.string().min(1).optional(),
  activeBranchId: z.string().min(1).optional(),
  branches: z.array(Stage2PublicBranchSnapshotSchema).optional(),
  rungStats: FidelityRungStatsSchema.optional(),
  deadEnds: z.array(Stage2PublicDeadEndSchema).optional(),
  dagNodes: z.array(Stage2PublicDagNodeSchema).optional(),
  triageHistory: z.array(Stage2PublicTriageEntrySchema).optional(),
  campaign: CampaignStateSchema.optional(),
  m0Status: z
    .object({
      frozen: z.boolean(),
      version: z.number().int().nonnegative(),
      audited: z.boolean(),
      lastAuditVerdict: z.string().optional(),
      contractSummary: z.string().optional(),
    })
    .optional(),
  refInspection: BinaryInspectionResultSchema.optional(),
  monitorStatus: z
    .object({
      verdict: z.enum(['Info', 'Warn', 'Alarm']),
      checkedProfiles: z.array(z.string()),
      alarms: z.array(z.string()),
      warnings: z.array(z.string()),
      checkedAt: z.string(),
    })
    .optional(),
});

export type Stage2PublicSnapshot = z.infer<typeof Stage2PublicSnapshotSchema>;

/**
 * Layer 1 stable SPI contract implemented by all Stage 2 strategy plugins.
 */
export interface Stage2StrategyPlugin<TConfig = Record<string, unknown>> {
  readonly id: string;
  readonly displayName: string;
  readonly version: string;
  readonly capabilities: Stage2StrategyCapabilities;
  readonly configSchema?: ZodType<TConfig, ZodTypeDef, unknown>;
  /** Option keys accepted by this strategy, used by the shared resolver. */
  readonly optionKeys?: readonly string[];
  execute(ctx: Stage2HostContext, config: TConfig): Promise<Stage2Outcome>;
  /** Produce an isolated execution instance; defaults to the registered plugin itself. */
  createInstance?(): Stage2StrategyPlugin<TConfig>;
  onHumanSteering?(message: HumanSteeringMessage): Promise<void>;
  onAbort?(reason: AbortReason): Promise<void>;
}

const DefaultEmptyConfigSchema = z.record(z.unknown()).default({});

/**
 * In-process registry managing Stage 2 strategy plugins with capability consistency checks
 * and Zod-backed configuration validation.
 */
export class Stage2StrategyRegistry {
  // Store plugins erased over their concrete TConfig so heterogeneous strategies coexist cleanly.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly plugins = new Map<string, Stage2StrategyPlugin<any>>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly factories = new Map<string, () => Stage2StrategyPlugin<any>>();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(initialPlugins?: Iterable<Stage2StrategyPlugin<any>>) {
    if (initialPlugins) {
      for (const plugin of initialPlugins) {
        this.register(plugin);
      }
    }
  }

  /**
   * Register a Stage 2 strategy plugin after enforcing ID uniqueness and capability consistency.
   */
  register<TConfig = Record<string, unknown>>(plugin: Stage2StrategyPlugin<TConfig>): this {
    if (typeof plugin.id !== 'string' || plugin.id.trim().length === 0) {
      throw new Error('Stage2StrategyPlugin id must be a non-empty string');
    }
    if (plugin.id !== plugin.id.trim()) {
      throw new Error(`Stage2StrategyPlugin id "${plugin.id}" must not have leading/trailing whitespace`);
    }
    if (typeof plugin.displayName !== 'string' || plugin.displayName.trim().length === 0) {
      throw new Error(`Stage2StrategyPlugin "${plugin.id}" displayName must be a non-empty string`);
    }
    if (typeof plugin.version !== 'string' || plugin.version.trim().length === 0) {
      throw new Error(`Stage2StrategyPlugin "${plugin.id}" version must be a non-empty string`);
    }
    if (typeof plugin.execute !== 'function') {
      throw new Error(`Stage2StrategyPlugin "${plugin.id}" must implement execute(ctx, config)`);
    }

    const parsedCaps = Stage2StrategyCapabilitiesSchema.safeParse(plugin.capabilities);
    if (!parsedCaps.success) {
      throw new Error(
        `Stage2StrategyPlugin "${plugin.id}" has invalid capabilities: ${parsedCaps.error.message}`,
      );
    }

    if (parsedCaps.data.supportsLiveSteering && typeof plugin.onHumanSteering !== 'function') {
      throw new Error(
        `Stage2StrategyPlugin "${plugin.id}" declares supportsLiveSteering=true but does not implement onHumanSteering()`,
      );
    }

    if (this.plugins.has(plugin.id)) {
      throw new Error(`Stage2StrategyPlugin "${plugin.id}" is already registered`);
    }

    this.plugins.set(plugin.id, plugin);
    this.factories.set(
      plugin.id,
      plugin.createInstance !== undefined
        ? () => plugin.createInstance!()
        : () => plugin,
    );
    return this;
  }

  /**
   * Unregister a strategy plugin by ID. Returns true if an entry was removed.
   */
  unregister(id: string): boolean {
    this.factories.delete(id);
    return this.plugins.delete(id);
  }

  /**
   * Create a fresh strategy instance for one task revision. Display/validation callers keep
   * using `get/list/validateConfig`; execution never shares mutable strategy state.
   */
  createForExecution<TConfig = Record<string, unknown>>(id: string): Stage2StrategyPlugin<TConfig> {
    const factory = this.factories.get(id);
    if (factory === undefined) {
      throw new Error(`Stage2StrategyPlugin "${id}" is not registered`);
    }
    return factory() as Stage2StrategyPlugin<TConfig>;
  }

  /**
   * Retrieve a registered plugin by ID, or undefined if not registered.
   */
  get<TConfig = Record<string, unknown>>(id: string): Stage2StrategyPlugin<TConfig> | undefined {
    return this.plugins.get(id) as Stage2StrategyPlugin<TConfig> | undefined;
  }

  /**
   * Retrieve a registered plugin by ID, throwing if it does not exist.
   */
  require<TConfig = Record<string, unknown>>(id: string): Stage2StrategyPlugin<TConfig> {
    const plugin = this.get<TConfig>(id);
    if (!plugin) {
      throw new Error(`Stage2StrategyPlugin "${id}" is not registered`);
    }
    return plugin;
  }

  /**
   * List all currently registered Stage 2 strategy plugins in registration order.
   */
  list(): readonly Stage2StrategyPlugin<unknown>[] {
    return Array.from(this.plugins.values()) as Stage2StrategyPlugin<unknown>[];
  }

  /**
   * Validate and materialize raw strategy options against the target plugin's configSchema.
   */
  validateConfig<TConfig = Record<string, unknown>>(id: string, rawConfig: unknown): TConfig {
    const plugin = this.require<TConfig>(id);
    if (!plugin.configSchema) {
      const parsed = DefaultEmptyConfigSchema.safeParse(rawConfig);
      if (!parsed.success) {
        throw new Error(
          `Invalid config for Stage2StrategyPlugin "${id}" (expected object or undefined): ${parsed.error.message}`,
        );
      }
      return parsed.data as TConfig;
    }

    const parsed = plugin.configSchema.safeParse(rawConfig);
    if (!parsed.success) {
      throw new Error(
        `Invalid config for Stage2StrategyPlugin "${id}": ${parsed.error.message}`,
      );
    }
    return parsed.data;
  }
}


export interface Stage2ConfigInput {
  strategyOptions?: Record<string, unknown>;
  enableRag?: boolean;
  enableOuterLoop?: boolean;
  stagnationWindowW?: number;
  parallelBranches?: number;
  enableMultiFidelity?: boolean;
  enableFailureTriage?: boolean;
  enableCrossBranchCrossover?: boolean;
  maxDebugRetries?: number;
  enableM0AuditOnGreen?: boolean;
  enableCompanionPackageExemption?: boolean;
  maxBranchesK?: number;
}

export interface ResolvedStage2Config<T = Record<string, unknown>> {
  requested: Record<string, unknown>;
  effective: T;
  adjustments: string[];
}

const TOP_LEVEL_KEYS = [
  'enableRag',
  'enableOuterLoop',
  'stagnationWindowW',
  'parallelBranches',
  'enableMultiFidelity',
  'enableFailureTriage',
  'enableCrossBranchCrossover',
  'maxDebugRetries',
  'enableM0AuditOnGreen',
  'enableCompanionPackageExemption',
  'maxBranchesK',
] as const;

/** Strict creation/benchmark mode throws; compat mode reads historical task.json. */
export function resolveStage2Config<TConfig = Record<string, unknown>>(
  registry: Stage2StrategyRegistry,
  strategyId: string,
  input: Stage2ConfigInput,
  mode: 'strict' | 'compat' = 'compat',
): ResolvedStage2Config<TConfig> {
  const plugin = registry.require<TConfig>(strategyId);
  const requested: Record<string, unknown> = { ...(input.strategyOptions ?? {}) };
  const explicitKeys = new Set(Object.keys(requested));
  const explicitOptionKeys = new Set(Object.keys(input.strategyOptions ?? {}));
  for (const key of TOP_LEVEL_KEYS) {
    const value = input[key];
    if (value !== undefined) {
      requested[key] = value;
      explicitKeys.add(key);
    }
  }
  if (requested['parallelBranches'] === undefined) requested['parallelBranches'] = 1;
  if (requested['enableMultiFidelity'] === undefined) requested['enableMultiFidelity'] = false;
  // Keep an untouched snapshot of the caller's request. Filtering and K clamping below
  // operate on a separate working copy so reports can always show requested vs effective.
  const requestedOriginal: Record<string, unknown> = { ...requested };

  const adjustments: string[] = [];
  const optionKeys = new Set(plugin.optionKeys ?? []);
  for (const key of Object.keys(requested)) {
    if (optionKeys.size > 0 && !optionKeys.has(key)) {
      if (mode === 'strict' && explicitOptionKeys.has(key)) {
        throw new Error(`Unsupported Stage 2 option "${key}" for strategy ${strategyId}`);
      }
      adjustments.push(`ignored unsupported option "${key}" for ${strategyId}`);
      delete requested[key];
    }
  }
  const parallel = requested['parallelBranches'];
  const supportsParallel =
    plugin.capabilities.supportsMultiBranch &&
    plugin.capabilities.supportsParallelExecution !== false &&
    strategyId !== 'forge-ascend-loop';
  if (typeof parallel === 'number' && parallel > 1) {
    if (!supportsParallel) {
      if (mode === 'strict' && explicitOptionKeys.has('parallelBranches')) {
        throw new Error(`Strategy ${strategyId} does not support parallel execution`);
      }
      requested['parallelBranches'] = 1;
      adjustments.push(`parallelBranches clamped to 1 for serial strategy ${strategyId}`);
    } else if (input.maxBranchesK !== undefined && parallel > input.maxBranchesK) {
      requested['parallelBranches'] = input.maxBranchesK;
      adjustments.push(
        `parallelBranches clamped to maxBranchesK=${input.maxBranchesK} for ${strategyId}`,
      );
    } else if (
      typeof requested['maxBranchesK'] === 'number' &&
      parallel > requested['maxBranchesK']
    ) {
      requested['parallelBranches'] = requested['maxBranchesK'];
      adjustments.push(
        `parallelBranches clamped to maxBranchesK=${requested['maxBranchesK']} for ${strategyId}`,
      );
    }
  }
  if (!plugin.capabilities.supportsOuterLoopToggle && requested['enableOuterLoop'] === true) {
    if (mode === 'strict' && explicitOptionKeys.has('enableOuterLoop')) {
      throw new Error(`Strategy ${strategyId} does not support the outer loop`);
    }
    requested['enableOuterLoop'] = false;
    adjustments.push(`enableOuterLoop disabled for ${strategyId}`);
  }
  if (
    plugin.capabilities.supportsMultiFidelity === false &&
    requested['enableMultiFidelity'] === true
  ) {
    if (mode === 'strict' && explicitOptionKeys.has('enableMultiFidelity')) {
      throw new Error(`Strategy ${strategyId} does not support multi-fidelity evaluation`);
    }
    requested['enableMultiFidelity'] = false;
    adjustments.push(`enableMultiFidelity disabled for ${strategyId}`);
  }

  const effective = registry.validateConfig<TConfig>(strategyId, requested);
  return { requested: requestedOriginal, effective, adjustments };
}
