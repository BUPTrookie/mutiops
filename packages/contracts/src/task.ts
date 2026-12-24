import { z } from 'zod';
import { TensorSpecSchema } from './metrics.js';
import { AgentRoleSchema, BudgetLimitSchema, DeliveryModeSchema } from './states.js';
import { GenerationStartModeSchema, ReferenceModeSchema } from './forgekernel.js';
import { BaselineDeclarationSchema } from './baselines.js';
import { MeshTemplateIdSchema, ProjectExecutionModeSchema } from './mesh.js';

/** Canonical relative install directory owned by a runtime profile (e.g. `.claude/skills`). */
export const SkillInstallDirSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !value.startsWith('/') &&
      !value.startsWith('\\') &&
      !/^[A-Za-z]:/.test(value) &&
      !value.split(/[\\/]+/).some((part) => part === '..'),
    'skillInstallDir must be a relative path without parent traversal',
  );

/**
 * Underlying protocol driver families for heterogeneous coding agent execution.
 */
export const ProtocolDriverTypeSchema = z.enum([
  'acp',
  'stream-json',
  'app-server',
  'jsonl-cli',
  'direct-llm-api',
  'custom',
]);

export type ProtocolDriverType = z.infer<typeof ProtocolDriverTypeSchema>;

/**
 * @deprecated Use ProtocolDriverTypeSchema instead.
 */
export const HarnessDriverTypeSchema = ProtocolDriverTypeSchema;

/**
 * @deprecated Use ProtocolDriverType instead.
 */
export type HarnessDriverType = ProtocolDriverType;

/**
 * Strategy for delivering static architecture briefs and constraints into an agent runtime.
 */
export const BriefDeliveryConfigSchema = z.object({
  mode: z.enum(['inline-flag', 'temp-file-flag', 'workspace-file', 'prompt-prefix', 'acp-meta']),
  flag: z.string().min(1).optional(),
  filename: z.string().min(1).optional(),
  markerId: z.string().min(1).optional(),
});

export type BriefDeliveryConfig = z.infer<typeof BriefDeliveryConfigSchema>;

/**
 * Strategy for injecting scoped local MCP relay endpoints into an agent runtime.
 */
export const McpInjectionConfigSchema = z.object({
  mode: z.enum(['acp-session-servers', 'cli-json-file', 'home-config-toml', 'unsupported']),
  flag: z.string().min(1).optional(),
  strictFlag: z.string().min(1).optional(),
  homeEnvVar: z.string().min(1).optional(),
});

export type McpInjectionConfig = z.infer<typeof McpInjectionConfigSchema>;

/**
 * Declarative mapping of logical read-only vs workspace-write permission modes to runtime flags or ACP modes.
 */
export const PermissionPolicyConfigSchema = z.object({
  readOnlyFlags: z.array(z.string()).optional(),
  workspaceWriteFlags: z.array(z.string()).optional(),
  acpReadOnlyModeId: z.string().min(1).optional(),
  acpWriteModeId: z.string().min(1).optional(),
  disallowedTools: z.array(z.string().min(1)).optional(),
  disallowedToolsFlag: z.string().min(1).optional(),
  /** Flag used to pre-approve injected MCP tools in read-only (auto-deny) modes. */
  allowedToolsFlag: z.string().min(1).optional(),
});

export type PermissionPolicyConfig = z.infer<typeof PermissionPolicyConfigSchema>;

/**
 * Declarative session resumption strategy and rejection detection patterns.
 */
export const ResumeStrategyConfigSchema = z.object({
  mode: z.enum(['acp-resume', 'acp-load', 'cli-flag', 'thread-resume', 'none']),
  flag: z.string().min(1).optional(),
  resumeRejectedPatterns: z.array(z.string().min(1)).optional(),
});

export type ResumeStrategyConfig = z.infer<typeof ResumeStrategyConfigSchema>;

/**
 * Six-dimensional orthogonal declarative runtime profile describing any built-in preset or zero-code custom CLI/API.
 */
export const RuntimeProfileSchema = z.object({
  profileId: z.string().min(1),
  displayName: z.string().min(1).optional(),
  protocolDriver: ProtocolDriverTypeSchema,
  executable: z.string().min(1).optional(),
  fixedArgs: z.array(z.string()).default([]),
  blockedArgs: z.array(z.string()).default([]),
  env: z.record(z.string()).optional(),
  modelFlag: z.string().min(1).optional(),
  /** CLI flag pair used to pass reasoning effort, e.g. Claude Code `--effort`. */
  reasoningEffortFlag: z.string().min(1).optional(),
  /** Config key passed through `-c <key>=<value>`, e.g. Codex model_reasoning_effort. */
  reasoningEffortConfigKey: z.string().min(1).optional(),
  briefDelivery: BriefDeliveryConfigSchema.optional(),
  mcpInjection: McpInjectionConfigSchema.optional(),
  permissionPolicy: PermissionPolicyConfigSchema.optional(),
  resumeStrategy: ResumeStrategyConfigSchema.optional(),
  dialectId: z.string().min(1).optional(),
  protocolOptions: z.record(z.unknown()).optional(),
  /** Workspace-relative directory where this runtime discovers Agent Skills natively. */
  skillInstallDir: SkillInstallDirSchema.optional(),
});

export type RuntimeProfile = z.infer<typeof RuntimeProfileSchema>;

/**
 * Per-role model and agent harness routing binding configured for a task.
 */
export const RoleHarnessBindingSchema = z
  .object({
    role: AgentRoleSchema,
    instanceId: z.string().min(1),
    presetId: z.string().min(1).optional(),
    protocolDriver: ProtocolDriverTypeSchema.optional(),
    customProfile: RuntimeProfileSchema.optional(),
    model: z.string().min(1).optional(),
    reasoningEffort: z.string().min(1).optional(),
    executableOverride: z.string().min(1).optional(),
    extraArgs: z.array(z.string()).optional(),
    envOverrides: z.record(z.string()).optional(),
  })
  .refine((v) => Boolean(v.presetId || v.customProfile), {
    message: 'RoleHarnessBinding must specify at least one of presetId or customProfile',
  });

export type RoleHarnessBinding = z.infer<typeof RoleHarnessBindingSchema>;

/**
 * Ascend hardware and software stack fingerprint recorded for reproducible verification.
 */
export const EnvironmentFingerprintSchema = z.object({
  osPlatform: z.string().min(1),
  arch: z.string().min(1),
  nodeVersion: z.string().min(1),
  cannVersion: z.string().min(1),
  torchVersion: z.string().min(1).optional(),
  torchNpuVersion: z.string().min(1).optional(),
  npuDeviceName: z.string().min(1),
  pPeakOpsPerSec: z.number().positive(),
  bPeakBytesPerSec: z.number().positive(),
  isMockToolchain: z.boolean(),
});

export type EnvironmentFingerprint = z.infer<typeof EnvironmentFingerprintSchema>;

/**
 * Reusable ablation toggles controlling Stage 2 search, triage, and RAG behaviors.
 */
export const AblationFlagsSchema = z.object({
  enableRag: z.boolean().optional(),
  enableOuterLoop: z.boolean().optional(),
  enableMultiFidelity: z.boolean().optional(),
  enableFailureTriage: z.boolean().optional(),
  enableCrossBranchCrossover: z.boolean().optional(),
  enableM0AuditOnGreen: z.boolean().optional(),
  enableCompanionPackageExemption: z.boolean().optional(),
});

export type AblationFlags = z.infer<typeof AblationFlagsSchema>;

/**
 * Strongly-typed Stage 2 strategy execution options with backward-compatible defaults.
 */
export const Stage2StrategyOptionsSchema = z
  .object({
    parallelBranches: z.number().int().positive().default(1),
    enableMultiFidelity: z.boolean().default(true),
    enableFailureTriage: z.boolean().default(true),
    enableCrossBranchCrossover: z.boolean().default(true),
    maxDebugRetries: z.number().int().nonnegative().default(2),
    enableM0AuditOnGreen: z.boolean().default(true),
    enableCompanionPackageExemption: z.boolean().default(true),
    referenceMode: ReferenceModeSchema.default('source'),
    generationStartMode: GenerationStartModeSchema.default('clean-slate'),
    enableM0HardFreeze: z.boolean().default(true),
    maxGenerations: z.number().int().positive().default(1),
    stepRatio: z.number().gt(1).default(1.05),
    noiseFloorPct: z.number().nonnegative().default(1.5),
  })
  .passthrough();

export type Stage2StrategyOptions = z.infer<typeof Stage2StrategyOptionsSchema>;
export type Stage2StrategyOptionsInput = z.input<typeof Stage2StrategyOptionsSchema>;

/**
 * Task-level runtime configuration including Stage 2 strategy plugin and ablation toggles.
 */
export const TaskConfigSchema = z.object({
  /** Project execution mode; new projects default to `mesh`, legacy projects stay `workflow`. */
  executionMode: ProjectExecutionModeSchema.default('workflow'),
  /** Built-in mesh team template; historical tasks default to `standard-operator`. */
  meshTemplate: MeshTemplateIdSchema.default('standard-operator'),
  stage2StrategyId: z.string().min(1).default('leader-subagent-dual-loop'),
  roleBindings: z.array(RoleHarnessBindingSchema).min(1),
  /** User-selected workspace directory; empty means daemon homeDir. */
  workspaceDir: z.string().min(1).optional(),
  budgetLimit: BudgetLimitSchema,
  deliveryMode: DeliveryModeSchema,
  enableRag: z.boolean().default(true),
  enableOuterLoop: z.boolean().default(true),
  stagnationWindowW: z.number().int().positive().default(3),
  parallelBranches: z.number().int().positive().optional(),
  enableMultiFidelity: z.boolean().optional(),
  enableFailureTriage: z.boolean().optional(),
  enableCrossBranchCrossover: z.boolean().optional(),
  maxDebugRetries: z.number().int().nonnegative().optional(),
  enableM0AuditOnGreen: z.boolean().optional(),
  enableCompanionPackageExemption: z.boolean().optional(),
  strategyOptions: z.record(z.unknown()).optional(),
  /** Additional task-scoped skill library, resolved on the daemon host. */
  skillLibraryDir: z.string().min(1).optional(),
  /** Kernel authoring backend; defaults to the legacy Ascend C pipeline. */
  kernelLanguage: z.string().min(1).default('ascendc'),
  kernelLanguageOptions: z.record(z.unknown()).optional(),
  /** Competitor baselines declared for this task (staged into immutable revisions). */
  competitorBaselines: z.array(BaselineDeclarationSchema).optional(),
});

export type TaskConfig = z.infer<typeof TaskConfigSchema>;

/**
 * Static task metadata persisted in ~/.multiops/tasks/<taskId>/task.json.
 */
export const TaskMetaSchema = z.object({
  schemaVersion: z.literal('1.0'),
  taskId: z.string().min(1),
  operatorName: z.string().min(1),
  requirementPrompt: z.string().default(''),
  initialInputs: z.array(TensorSpecSchema).optional(),
  config: TaskConfigSchema,
  environment: EnvironmentFingerprintSchema,
  createdAt: z.string().datetime(),
});

export type TaskMeta = z.infer<typeof TaskMetaSchema>;

/**
 * One locally detectable model exposed by a harness CLI/runtime.
 */
export const DetectedModelInfoSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).optional(),
  source: z.enum(['config', 'cache', 'env', 'probe', 'catalog']),
  isDefault: z.boolean().optional(),
  reasoningEffort: z.string().min(1).optional(),
  supportedReasoningEfforts: z.array(z.string().min(1)).optional(),
});

export type DetectedModelInfo = z.infer<typeof DetectedModelInfoSchema>;

/**
 * Result of a bounded local harness executable/model discovery pass.
 */
export const DetectedHarnessInfoSchema = z.object({
  profileId: z.string().min(1),
  displayName: z.string().min(1),
  protocolDriver: ProtocolDriverTypeSchema,
  available: z.boolean(),
  executable: z.string().optional(),
  executablePath: z.string().optional(),
  defaultModel: z.string().optional(),
  defaultReasoningEffort: z.string().min(1).optional(),
  supportedReasoningEfforts: z.array(z.string().min(1)).optional(),
  models: z.array(DetectedModelInfoSchema).default([]),
  detectedFrom: z.array(z.string()).default([]),
  statusMessage: z.string().optional(),
  checkedAt: z.string(),
});

export type DetectedHarnessInfo = z.infer<typeof DetectedHarnessInfoSchema>;
