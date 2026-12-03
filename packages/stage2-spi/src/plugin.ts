import {
  CandidateMetricsSchema,
  FailureClassSchema,
  FidelityRungStatsSchema,
  RefactorExperienceDraftSchema,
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
