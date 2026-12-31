import { z } from 'zod';
import { AsmDisasmStatusSchema } from './forgekernel.js';
import { PrimaryBottleneckSchema } from './metrics.js';

/**
 * Execution mode for a MultiOps project.
 *
 * - `mesh`: Orca-style agent mesh (roster + board/direct messages + reactive router).
 * - `workflow`: legacy fixed workflow state machine kept for existing projects.
 */
export const ProjectExecutionModeSchema = z.enum(['mesh', 'workflow']);
export type ProjectExecutionMode = z.infer<typeof ProjectExecutionModeSchema>;

/** Built-in team templates selecting roster permissions, isolation and briefings. */
export const MeshTemplateIdSchema = z.enum([
  'standard-operator',
  'forgekernel-blackbox',
  'forgekernel-whitebox',
]);
export type MeshTemplateId = z.infer<typeof MeshTemplateIdSchema>;

export const MeshIterationLayerSchema = z.enum(['m0_arch', 'm1_tune', 'debug_fix']);
export type MeshIterationLayer = z.infer<typeof MeshIterationLayerSchema>;

export const MeshFidelityTierSchema = z.enum(['r0_smoke', 'r1_fast', 'r2_full']);
export type MeshFidelityTier = z.infer<typeof MeshFidelityTierSchema>;

export const MeshCandidateStatusTagSchema = z.enum([
  'active',
  'promising',
  'dead_end',
  'delivered',
]);
export type MeshCandidateStatusTag = z.infer<typeof MeshCandidateStatusTagSchema>;

/** Authoritative per-candidate record produced by mesh operator gate tools. */
export const MeshCandidateRecordSchema = z.object({
  candidateId: z.string().min(1),
  agentId: z.string().min(1),
  branchId: z.string().min(1),
  specVersion: z.number().int().positive(),
  kernelLanguage: z.string().min(1),
  buildOk: z.boolean(),
  verifyOk: z.boolean(),
  antiCheatClean: z.boolean(),
  medianLatencyUs: z.number().positive().optional(),
  /** Device-side task duration (msprof `deviceTaskDurationUs`) when available; preferred over host-event median. */
  deviceLatencyUs: z.number().positive().optional(),
  speedupVsBase: z.number().positive().optional(),
  ratioVsSealedRef: z.number().positive().optional(),
  sealedGenId: z.string().min(1).optional(),
  disasmVerdict: AsmDisasmStatusSchema.optional(),
  verificationEvidence: z.record(z.unknown()).optional(),
  parentCandidateId: z.string().min(1).optional(),
  hypothesis: z.string().min(1).optional(),
  iterationLayer: MeshIterationLayerSchema.optional(),
  fidelityTier: MeshFidelityTierSchema.optional(),
  bottleneckType: PrimaryBottleneckSchema.optional(),
  statusTag: MeshCandidateStatusTagSchema.optional(),
  notes: z.string().min(1).optional(),
  createdAt: z.string().min(1),
});
export type MeshCandidateRecord = z.infer<typeof MeshCandidateRecordSchema>;

export const MeshStagnationRecommendedActionSchema = z.enum([
  'explore_initial',
  'continue_tune',
  'outer_loop_refactor',
  'seal_and_promote',
]);
export type MeshStagnationRecommendedAction = z.infer<
  typeof MeshStagnationRecommendedActionSchema
>;

export const MeshStagnationSummarySchema = z.object({
  specVersion: z.number().int().positive().optional(),
  totalVerified: z.number().int().nonnegative(),
  bestCandidateId: z.string().min(1).optional(),
  bestLatencyUs: z.number().positive().optional(),
  /** Latency metric used for best/rounds calculation: device-side when any candidate has deviceLatencyUs. */
  latencyBasis: z.enum(['device', 'host']).optional(),
  roundsWithoutGain: z.number().int().nonnegative(),
  stagnationWindowW: z.number().int().positive(),
  minGainThreshold: z.number().nonnegative(),
  stagnated: z.boolean(),
  recommendedAction: MeshStagnationRecommendedActionSchema,
});
export type MeshStagnationSummary = z.infer<typeof MeshStagnationSummarySchema>;

/** Summary row for a frozen specification version archived in the mesh store. */
export const MeshSpecVersionSummarySchema = z.object({
  version: z.number().int().positive(),
  operatorName: z.string().min(1),
  kernelLanguage: z.string().min(1),
  frozenAt: z.string().min(1),
  frozenByAgentId: z.string().min(1),
  contractSha256: z.string().min(1),
  caseCount: z.number().int().nonnegative(),
});
export type MeshSpecVersionSummary = z.infer<typeof MeshSpecVersionSummarySchema>;

export const ProjectMemberStateSchema = z.enum([
  'working',
  'waiting',
  'paused',
  'stopped',
  'error',
]);
export type ProjectMemberState = z.infer<typeof ProjectMemberStateSchema>;

export const ProjectMemberPermissionsSchema = z.object({
  canSpawn: z.boolean().default(false),
  canFreezeSpec: z.boolean().default(false),
  canDeliver: z.boolean().default(false),
  deniedReadPaths: z.array(z.string().min(1)).optional(),
  deniedGlobs: z.array(z.string().min(1)).optional(),
  canInitWorkspace: z.boolean().optional(),
  canBuildVerify: z.boolean().optional(),
  canSealBaseline: z.boolean().optional(),
  canRecordRag: z.boolean().optional(),
  workspaceWrite: z.boolean().optional(),
  isolationLevel: z.enum(['trusted', 'blackbox']).optional(),
});
export type ProjectMemberPermissions = z.infer<typeof ProjectMemberPermissionsSchema>;

export const MeshRoleProfileSchema = z.enum([
  'coordinator',
  'spec',
  'leader',
  'coder',
  'verifier',
  'profiler',
  'custom',
]);
export type MeshRoleProfile = z.infer<typeof MeshRoleProfileSchema>;

export const MeshWorkspaceModeSchema = z.enum(['inherit', 'isolated']);
export type MeshWorkspaceMode = z.infer<typeof MeshWorkspaceModeSchema>;

export const MeshIsolationLevelSchema = z.enum(['trusted', 'blackbox']);
export type MeshIsolationLevel = z.infer<typeof MeshIsolationLevelSchema>;

export const ProjectMemberSchema = z.object({
  agentId: z.string().min(1),
  displayName: z.string().min(1),
  roleSummary: z.string().default(''),
  roleProfile: MeshRoleProfileSchema.optional(),
  workspaceMode: MeshWorkspaceModeSchema.optional(),
  harnessPresetId: z.string().min(1),
  model: z.string().min(1).optional(),
  reasoningEffort: z.string().min(1).optional(),
  worktreePath: z.string().min(1),
  branchId: z.string().min(1).optional(),
  state: ProjectMemberStateSchema.default('waiting'),
  statusLine: z.string().default(''),
  providerSessionId: z.string().min(1).optional(),
  permissions: ProjectMemberPermissionsSchema,
  parentAgentId: z.string().min(1).optional(),
  unreadCount: z.number().int().nonnegative().default(0),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type ProjectMember = z.infer<typeof ProjectMemberSchema>;

/** Input shape accepted by `MeshStore.upsertMember`. */
export const ProjectMemberInputSchema = ProjectMemberSchema.extend({
  unreadCount: z.number().int().nonnegative().optional(),
  createdAt: z.string().min(1).optional(),
  updatedAt: z.string().min(1).optional(),
});
export type ProjectMemberInput = z.infer<typeof ProjectMemberInputSchema>;

export const MeshChannelSchema = z.enum(['board', 'direct']);
export type MeshChannel = z.infer<typeof MeshChannelSchema>;

export const MeshMessageRefKindSchema = z.enum([
  'file',
  'commit',
  'branch',
  'artifact',
  'verify_result',
  'spec',
]);
export type MeshMessageRefKind = z.infer<typeof MeshMessageRefKindSchema>;

export const MeshMessageRefSchema = z.object({
  kind: MeshMessageRefKindSchema,
  id: z.string().min(1),
  label: z.string().min(1).optional(),
});
export type MeshMessageRef = z.infer<typeof MeshMessageRefSchema>;

export const MeshMessageSchema = z.object({
  messageId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  projectId: z.string().min(1),
  channel: MeshChannelSchema,
  fromAgentId: z.string().min(1),
  toAgentIds: z.array(z.string().min(1)),
  mentions: z.array(z.string().min(1)),
  subject: z.string().min(1).optional(),
  body: z.string().min(1),
  refs: z.array(MeshMessageRefSchema),
  threadId: z.string().min(1).optional(),
  replyToMessageId: z.string().min(1).optional(),
  hopCount: z.number().int().nonnegative(),
  requiresHumanReply: z.boolean().optional(),
  createdAt: z.string().min(1),
});
export type MeshMessage = z.infer<typeof MeshMessageSchema>;

/** Input shape accepted by `MeshStore.postMessage` and the mesh RPC surface. */
export const MeshPostMessageInputSchema = z.object({
  fromAgentId: z.string().min(1),
  channel: MeshChannelSchema,
  body: z.string().min(1),
  subject: z.string().min(1).optional(),
  to: z.array(z.string().min(1)).optional(),
  refs: z.array(MeshMessageRefSchema).optional(),
  threadId: z.string().min(1).optional(),
  replyToMessageId: z.string().min(1).optional(),
  hopCount: z.number().int().nonnegative().optional(),
  requiresHumanReply: z.boolean().optional(),
});
export type MeshPostMessageInput = z.infer<typeof MeshPostMessageInputSchema>;

export const MeshDeliveryStatusSchema = z.enum(['pending', 'delivered', 'acked']);
export type MeshDeliveryStatus = z.infer<typeof MeshDeliveryStatusSchema>;

export const MeshDeliverySchema = z.object({
  deliveryId: z.string().min(1),
  messageId: z.string().min(1),
  agentId: z.string().min(1),
  status: MeshDeliveryStatusSchema,
  createdAt: z.string().min(1),
  deliveredAt: z.string().min(1).optional(),
  ackedAt: z.string().min(1).optional(),
});
export type MeshDelivery = z.infer<typeof MeshDeliverySchema>;

export const MeshRouterConfigSchema = z.object({
  maxConcurrentAgents: z.number().int().positive().default(4),
  maxAutoHops: z.number().int().positive().default(16),
  paused: z.boolean().default(false),
});
export type MeshRouterConfig = z.infer<typeof MeshRouterConfigSchema>;

const meshEventBaseShape = {
  eventSeq: z.number().int().positive(),
  projectId: z.string().min(1),
  createdAt: z.string().min(1),
};

export const MeshWakeupOutcomeSchema = z.enum([
  'completed',
  'failed',
  'aborted',
  'timeout',
]);
export type MeshWakeupOutcome = z.infer<typeof MeshWakeupOutcomeSchema>;

export const MeshRecentRagCollectionSchema = z.enum([
  'refactor_experiences',
  'anti_patterns',
]);
export type MeshRecentRagCollection = z.infer<typeof MeshRecentRagCollectionSchema>;

/** Projection of a `gate.rag_recorded` event used by the snapshot and workbench. */
export const MeshRecentRagEventSchema = z.object({
  eventSeq: z.number().int().positive(),
  collection: MeshRecentRagCollectionSchema,
  docId: z.string().min(1),
  title: z.string().min(1),
  reason: z.string().min(1),
  agentId: z.string().min(1),
  candidateId: z.string().min(1).optional(),
  createdAt: z.string().min(1),
});
export type MeshRecentRagEvent = z.infer<typeof MeshRecentRagEventSchema>;

export const MeshEventSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('member.added'),
    ...meshEventBaseShape,
    member: ProjectMemberSchema,
  }),
  z.object({
    kind: z.literal('member.updated'),
    ...meshEventBaseShape,
    member: ProjectMemberSchema,
    previousState: ProjectMemberStateSchema.optional(),
  }),
  z.object({
    kind: z.literal('member.removed'),
    ...meshEventBaseShape,
    agentId: z.string().min(1),
  }),
  z.object({
    kind: z.literal('message.posted'),
    ...meshEventBaseShape,
    message: MeshMessageSchema,
    deliveries: z.array(MeshDeliverySchema),
  }),
  z.object({
    kind: z.literal('router.wakeup_queued'),
    ...meshEventBaseShape,
    agentId: z.string().min(1),
    reason: z.enum(['message', 'resume']),
    messageIds: z.array(z.string().min(1)),
  }),
  z.object({
    kind: z.literal('router.wakeup_started'),
    ...meshEventBaseShape,
    agentId: z.string().min(1),
    messageIds: z.array(z.string().min(1)),
  }),
  z.object({
    kind: z.literal('router.wakeup_completed'),
    ...meshEventBaseShape,
    agentId: z.string().min(1),
    outcome: MeshWakeupOutcomeSchema,
    providerSessionId: z.string().min(1).optional(),
    error: z.string().min(1).optional(),
  }),
  z.object({
    kind: z.literal('router.hop_limit_reached'),
    ...meshEventBaseShape,
    fromAgentId: z.string().min(1),
    toAgentIds: z.array(z.string().min(1)),
    hopCount: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal('router.progress_reset'),
    ...meshEventBaseShape,
    reason: z.string().min(1),
    agentId: z.string().min(1).optional(),
  }),
  z.object({
    kind: z.literal('router.paused'),
    ...meshEventBaseShape,
    reason: z.string().min(1).optional(),
  }),
  z.object({
    kind: z.literal('router.resumed'),
    ...meshEventBaseShape,
  }),
  z.object({
    kind: z.literal('gate.spec_frozen'),
    ...meshEventBaseShape,
    specVersion: MeshSpecVersionSummarySchema,
  }),
  z.object({
    kind: z.literal('gate.verified'),
    ...meshEventBaseShape,
    candidate: MeshCandidateRecordSchema,
  }),
  z.object({
    kind: z.literal('gate.sealed'),
    ...meshEventBaseShape,
    candidateId: z.string().min(1),
    genId: z.string().min(1),
    disasmVerdict: AsmDisasmStatusSchema.optional(),
  }),
  z.object({
    kind: z.literal('gate.delivered'),
    ...meshEventBaseShape,
    candidateId: z.string().min(1),
    agentId: z.string().min(1),
    specVersion: z.number().int().positive(),
    deliveryDir: z.string().min(1),
    exportedDir: z.string().min(1).optional(),
  }),
  z.object({
    kind: z.literal('gate.rag_recorded'),
    ...meshEventBaseShape,
    collection: MeshRecentRagCollectionSchema,
    docId: z.string().min(1),
    title: z.string().min(1),
    reason: z.string().min(1),
    agentId: z.string().min(1),
    candidateId: z.string().min(1).optional(),
  }),
]);
export type MeshEvent = z.infer<typeof MeshEventSchema>;
export type MeshEventKind = MeshEvent['kind'];

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** Event draft accepted by `MeshStore.appendEvent` before seq/project/timestamp assignment. */
export type MeshEventDraft = DistributiveOmit<MeshEvent, 'eventSeq' | 'projectId' | 'createdAt'>;
