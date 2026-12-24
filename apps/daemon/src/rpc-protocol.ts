import {
  AgentRoleSchema,
  BaselineDeclarationSchema,
  BestCandidatePointerSchema,
  BudgetLimitSchema,
  BudgetUsageSchema,
  DetectedHarnessInfoSchema,
  DtypeSchema,
  FrozenSpecContractSchema,
  HardwareMechanismEntrySchema,
  MeshCandidateRecordSchema,
  MeshChannelSchema,
  MeshDeliverySchema,
  MeshEventSchema,
  MeshMessageRefSchema,
  MeshMessageSchema,
  MeshRecentRagEventSchema,
  MeshRoleProfileSchema,
  MeshRouterConfigSchema,
  MeshSpecVersionSummarySchema,
  MeshStagnationSummarySchema,
  MeshTemplateIdSchema,
  MeshWorkspaceModeSchema,
  PrimaryBottleneckSchema,
  ProjectExecutionModeSchema,
  ProjectMemberSchema,
  RagCollectionNameSchema,
  RagKnowledgeSnippetSchema,
  RagRefactorCaseSchema,
  RoleHarnessBindingSchema,
  RuntimeProfileSchema,
  TaskCheckpointSchema,
  TaskLifecycleStateSchema,
  TaskMetaSchema,
  TensorSpecSchema,
} from '@multiops/contracts';
import { VerificationReportSchema } from '@multiops/ascend-toolchain';
import { z } from 'zod';
import { ToolchainModeSchema } from './config.js';
import { SessionTranscriptEntrySchema } from './session-store.js';

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 Wire Primitives & Constants
// ---------------------------------------------------------------------------

export const JSON_RPC_VERSION = '2.0' as const;

export const JSON_RPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  NOT_FOUND: -32001,
  CONFLICT: -32002,
  INVALID_STATE: -32003,
  UNAUTHORIZED: -32004,
  FORBIDDEN: -32005,
} as const;

export const RPC_METHODS = {
  // System & capabilities
  SYSTEM_HEALTH: 'system.health',
  SYSTEM_INFO: 'system.info',
  SYSTEM_REFRESH_HARNESSES: 'system.refreshHarnesses',
  SYSTEM_LIST_DIRECTORIES: 'system.listDirectories',
  SYSTEM_PICK_DIRECTORY: 'system.pickDirectory',
  RAG_MECHANISMS_LIST: 'rag.mechanisms.list',
  RAG_MECHANISMS_OVERRIDE: 'rag.mechanisms.override',

  // Task lifecycle
  TASK_LIST: 'task.list',
  TASK_GET: 'task.get',
  TASK_CREATE: 'task.create',
  TASK_DELETE: 'task.delete',
  TASK_UPDATE_ROLE_BINDING: 'task.updateRoleBinding',

  // Task sandboxed filesystem & IDE reader/editor
  TASK_FS_LIST_DIR: 'task.fs.listDir',
  TASK_FS_SEARCH_FILES: 'task.fs.searchFiles',
  TASK_FS_READ_FILE: 'task.fs.readFile',
  TASK_FS_WRITE_FILE: 'task.fs.writeFile',

  // Cross-harness sessions
  SESSION_LIST: 'session.list',
  SESSION_GET_TRANSCRIPT: 'session.getTranscript',
  SESSION_ABORT: 'session.abort',

  // RAG knowledge base
  RAG_QUERY: 'rag.query',
  RAG_STATS: 'rag.stats',

  // Agent Mesh (project-level multi-agent collaborative workspace)
  MESH_SNAPSHOT: 'mesh.snapshot',
  MESH_ROSTER: 'mesh.roster',
  MESH_POST: 'mesh.post',
  MESH_MEMBER_SPAWN: 'mesh.member.spawn',
  MESH_MEMBER_STOP: 'mesh.member.stop',
  MESH_MEMBER_UPDATE: 'mesh.member.update',
  MESH_ROUTER_EXTEND: 'mesh.router.extend',
  MESH_PAUSE: 'mesh.pause',
  MESH_RESUME: 'mesh.resume',

  // Real-time WS subscriptions
  SUBSCRIBE_TASK: 'subscribe.task',
  UNSUBSCRIBE_TASK: 'unsubscribe.task',
} as const;

export type RpcMethod = (typeof RPC_METHODS)[keyof typeof RPC_METHODS];

export const NOTIFICATION_METHODS = {
  EVENT_SESSION: 'event.session',
  SESSION_STREAM: 'event.session_stream',
  EVENT_MESH: 'event.mesh',
} as const;

export type NotificationMethod =
  (typeof NOTIFICATION_METHODS)[keyof typeof NOTIFICATION_METHODS];

export const JsonRpcIdSchema = z.union([z.string(), z.number().int(), z.null()]);
export type JsonRpcId = z.infer<typeof JsonRpcIdSchema>;

export const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: JsonRpcIdSchema.optional(),
  method: z.string().min(1),
  params: z.unknown().optional(),
});
export type JsonRpcRequest = z.infer<typeof JsonRpcRequestSchema>;

export const JsonRpcErrorObjectSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
});
export type JsonRpcErrorObject = z.infer<typeof JsonRpcErrorObjectSchema>;

export const JsonRpcSuccessResponseSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: JsonRpcIdSchema,
  result: z.unknown(),
});
export type JsonRpcSuccessResponse<TResult = unknown> = {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result: TResult;
};

export const JsonRpcErrorResponseSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: JsonRpcIdSchema,
  error: JsonRpcErrorObjectSchema,
});
export type JsonRpcErrorResponse = z.infer<typeof JsonRpcErrorResponseSchema>;

export const JsonRpcResponseSchema = z.union([
  JsonRpcSuccessResponseSchema,
  JsonRpcErrorResponseSchema,
]);
export type JsonRpcResponse<TResult = unknown> =
  | JsonRpcSuccessResponse<TResult>
  | JsonRpcErrorResponse;

// ---------------------------------------------------------------------------
// Shared Sub-Schemas
// ---------------------------------------------------------------------------

export const NpuLeaseActiveEntrySchema = z.object({
  leaseId: z.string().min(1),
  deviceId: z.number().int().nonnegative(),
  ownerTag: z.string().min(1),
  acquiredAt: z.string(),
});

export const NpuLeasePoolStatusSchema = z.object({
  totalDevices: z.number().int().nonnegative(),
  freeDeviceIds: z.array(z.number().int().nonnegative()),
  activeLeases: z.array(NpuLeaseActiveEntrySchema),
  waitingCount: z.number().int().nonnegative(),
  waitingOwners: z.array(z.string()),
});

export const RagEngineStatsSchema = z.object({
  enabled: z.boolean(),
  providerId: z.string().min(1),
  dimension: z.number().int().positive(),
  vectorCount: z.number().int().nonnegative(),
  collections: z.record(RagCollectionNameSchema, z.number().int().nonnegative()),
});

export const SessionOwnershipStateSchema = z.enum([
  'managed_running',
  'managed_idle',
  'handed_off_to_user',
  'closed',
]);

export const ManagedSessionRecordSchema = z.object({
  dispatchId: z.string().min(1),
  parentDispatchId: z.string().min(1).optional(),
  taskId: z.string().min(1).optional(),
  branchId: z.string().min(1).optional(),
  role: z.string().min(1),
  instanceId: z.string().min(1),
  presetId: z.string().min(1),
  protocolDriver: z.enum([
    'acp',
    'stream-json',
    'app-server',
    'jsonl-cli',
    'direct-llm-api',
    'custom',
  ]),
  workingDirectory: z.string().min(1),
  providerSessionId: z.string().min(1).optional(),
  ownershipState: SessionOwnershipStateSchema,
  nativeResumeCommand: z.string().min(1).optional(),
  nativeResumeEnv: z.record(z.string()).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const TaskSummarySchema = z.object({
  taskId: z.string().min(1),
  operatorName: z.string().min(1),
  state: TaskLifecycleStateSchema.default('S1_SPEC_DESIGNING'),
  stageRevision: z.number().int().nonnegative().default(0),
  executionMode: ProjectExecutionModeSchema.default('mesh'),
  meshTemplate: MeshTemplateIdSchema.default('standard-operator'),
  kernelLanguage: z.string().min(1).default('ascendc'),
  isActive: z.boolean(),
  budgetUsage: BudgetUsageSchema,
  budgetLimit: BudgetLimitSchema,
  bestCandidate: BestCandidatePointerSchema.optional(),
  workspaceDir: z.string().min(1).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TaskSummary = z.infer<typeof TaskSummarySchema>;

// ---------------------------------------------------------------------------
// Method Params & Result Schemas
// ---------------------------------------------------------------------------

// 1. system.health
export const SystemHealthParamsSchema = z.object({}).optional();
export const SystemHealthResultSchema = z.object({
  ok: z.boolean(),
  status: z.enum(['ready', 'shutting_down']),
  uptimeMs: z.number().nonnegative(),
  version: z.string().min(1),
  toolchainMode: ToolchainModeSchema,
  activeTaskCount: z.number().int().nonnegative(),
  wsClientCount: z.number().int().nonnegative(),
  mcpRelayActiveEndpoints: z.number().int().nonnegative(),
  mcpRelayUrl: z.string().optional(),
});

// 2. system.info
export const SystemInfoParamsSchema = z.object({}).optional();
export const SystemRefreshHarnessesParamsSchema = z.object({}).optional();
export const SystemRefreshHarnessesResultSchema = z.object({
  detectedHarnesses: z.array(DetectedHarnessInfoSchema),
});

export const KernelLanguageInfoSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  revision: z.string().min(1),
  description: z.string(),
  invocationAdapter: z.enum(['abi-so', 'python-callable']),
  sanitizerMode: z.enum(['required', 'unavailable']),
  sealingMode: z.enum(['abi-so', 'source-bundle', 'unavailable']),
  runtimeProfileId: z.string().min(1),
  isDefault: z.boolean(),
});
export type KernelLanguageInfo = z.infer<typeof KernelLanguageInfoSchema>;

export const SystemInfoResultSchema = z.object({
  homeDir: z.string().min(1),
  toolchainMode: ToolchainModeSchema,
  npuDeviceIds: z.array(z.number().int().nonnegative()).default([]),
  npuPool: NpuLeasePoolStatusSchema,
  harnessPresets: z.array(RuntimeProfileSchema),
  ragStats: RagEngineStatsSchema,
  defaultRoleBindings: z.array(RoleHarnessBindingSchema),
  defaultBudgetLimit: BudgetLimitSchema,
  detectedHarnesses: z.array(DetectedHarnessInfoSchema).optional(),
  kernelLanguages: z.array(KernelLanguageInfoSchema).default([]),
});

export const SystemListDirectoriesParamsSchema = z.object({
  path: z.string().min(1).optional(),
});
export const SystemListDirectoriesResultSchema = z.object({
  currentPath: z.string().min(1),
  parentPath: z.string().min(1).optional(),
  roots: z.array(z.string().min(1)),
  directories: z.array(
    z.object({
      name: z.string().min(1),
      path: z.string().min(1),
    }),
  ),
});

export const SystemPickDirectoryParamsSchema = z.object({
  initialPath: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
});
export const SystemPickDirectoryResultSchema = z.object({
  path: z.string().min(1).nullable(),
  cancelled: z.boolean(),
});

// 3. task.list
export const TaskListParamsSchema = z.object({}).optional();
export const TaskListResultSchema = z.object({
  tasks: z.array(TaskSummarySchema),
});

// 4. task.get
export const TokenUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cachedTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

export const TaskGetParamsSchema = z.object({
  taskId: z.string().min(1),
});
export const TaskGetResultSchema = z.object({
  taskId: z.string().min(1),
  isActive: z.boolean(),
  meta: TaskMetaSchema,
  checkpoint: TaskCheckpointSchema,
  frozenSpec: FrozenSpecContractSchema.optional(),
  deliveryReport: VerificationReportSchema.optional(),
  tokenUsage: TokenUsageSchema.optional(),
});

// 5. task.create
export const TaskCreateParamsSchema = z.object({
  taskId: z.string().min(1).optional(),
  operatorName: z.string().min(1),
  requirementPrompt: z.string().optional().default(''),
  initialInputs: z.array(TensorSpecSchema).optional(),
  roleBindings: z.array(RoleHarnessBindingSchema).min(1).optional(),
  budgetLimit: BudgetLimitSchema.optional(),
  enableRag: z.boolean().optional(),
  workspaceDir: z.string().min(1).optional(),
  /** Kernel authoring backend; omitted keeps the legacy Ascend C pipeline. */
  kernelLanguage: z.string().min(1).optional(),
  kernelLanguageOptions: z.record(z.unknown()).optional(),
  competitorBaselines: z.array(BaselineDeclarationSchema).optional(),
  /** Built-in mesh team template; historical clients default to standard-operator. */
  meshTemplate: MeshTemplateIdSchema.optional(),
  /** Mesh template options such as `referenceMode`; legacy clients may omit it. */
  strategyOptions: z.record(z.unknown()).optional(),
});
export const TaskCreateResultSchema = z.object({
  taskId: z.string().min(1),
  meta: TaskMetaSchema,
  checkpoint: TaskCheckpointSchema,
});

// 5a. task.delete
export const TaskDeleteParamsSchema = z.object({
  taskId: z.string().min(1),
});
export const TaskDeleteResultSchema = z.object({
  taskId: z.string().min(1),
  deleted: z.boolean(),
});

// 5b. task.updateRoleBinding
export const TaskUpdateRoleBindingParamsSchema = z.object({
  taskId: z.string().min(1),
  role: AgentRoleSchema,
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
});
export const TaskUpdateRoleBindingResultSchema = z.object({
  taskId: z.string().min(1),
  meta: TaskMetaSchema,
});

// 5c. hardware mechanisms KB
export const RagMechanismsListParamsSchema = z.object({
  status: z.enum(['candidate', 'certified', 'quarantined']).optional(),
});
export const RagMechanismsListResultSchema = z.object({
  mechanisms: z.array(HardwareMechanismEntrySchema),
});
export const RagMechanismsOverrideParamsSchema = z.object({
  id: z.string().min(1),
  status: z.enum(['certified', 'quarantined']),
  reason: z.string().min(1),
  reviewer: z.enum(['llm', 'human']).optional(),
});
export const RagMechanismsOverrideResultSchema = z.object({
  mechanism: HardwareMechanismEntrySchema,
});

// 6. task.fs.listDir, task.fs.searchFiles, task.fs.readFile, task.fs.writeFile
export const TaskFileCategorySchema = z.enum(['frozen', 'stage2', 'delivery', 'meta', 'other']);
export const TaskFsSearchScopeSchema = z.enum(['all', 'frozen', 'stage2', 'delivery']);
export const TaskFileLanguageSchema = z.enum([
  'cpp',
  'python',
  'json',
  'cmake',
  'markdown',
  'shell',
  'text',
]);

export const TaskFsDirEntrySchema = z.object({
  name: z.string().min(1),
  relPath: z.string().min(1),
  kind: z.enum(['dir', 'file']),
  sizeBytes: z.number().int().nonnegative().optional(),
  mtimeMs: z.number().nonnegative().optional(),
  readOnly: z.boolean(),
  category: TaskFileCategorySchema,
});
export const TaskFsListDirParamsSchema = z.object({
  taskId: z.string().min(1),
  relPath: z.string().default(''),
});
export const TaskFsListDirResultSchema = z.object({
  taskId: z.string().min(1),
  relPath: z.string(),
  entries: z.array(TaskFsDirEntrySchema),
});

export const TaskFsSearchFileEntrySchema = z.object({
  relPath: z.string().min(1),
  name: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  readOnly: z.boolean(),
  category: TaskFileCategorySchema,
});
export const TaskFsSearchFilesParamsSchema = z.object({
  taskId: z.string().min(1),
  query: z.string(),
  scope: TaskFsSearchScopeSchema.default('all'),
  limit: z.number().int().positive().max(1000).default(100),
});
export const TaskFsSearchFilesResultSchema = z.object({
  taskId: z.string().min(1),
  query: z.string(),
  scope: TaskFsSearchScopeSchema,
  files: z.array(TaskFsSearchFileEntrySchema),
  truncated: z.boolean(),
});

export const TaskFsReadFileParamsSchema = z.object({
  taskId: z.string().min(1),
  relPath: z.string().min(1),
  maxBytes: z.number().int().positive().max(4 * 1024 * 1024).default(512 * 1024),
});
export const TaskFsReadFileResultSchema = z.object({
  taskId: z.string().min(1),
  relPath: z.string().min(1),
  content: z.string(),
  isBinary: z.boolean(),
  truncated: z.boolean(),
  totalBytes: z.number().int().nonnegative(),
  lineCount: z.number().int().nonnegative(),
  readOnly: z.boolean(),
  language: TaskFileLanguageSchema,
});

export const TaskFsWriteFileParamsSchema = z.object({
  taskId: z.string().min(1),
  relPath: z.string().min(1),
  content: z.string(),
});
export const TaskFsWriteFileResultSchema = z.object({
  taskId: z.string().min(1),
  relPath: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  lineCount: z.number().int().nonnegative(),
});

// 7. session.list
export const SessionListParamsSchema = z
  .object({
    taskId: z.string().min(1).optional(),
  })
  .optional();
export const SessionListResultSchema = z.object({
  sessions: z.array(ManagedSessionRecordSchema),
});

// 7a. session.getTranscript
export const SessionGetTranscriptParamsSchema = z.object({
  taskId: z.string().min(1).optional(),
  dispatchId: z.string().min(1),
  afterIndex: z.number().int().nonnegative().default(0),
});
export const SessionGetTranscriptResultSchema = z.object({
  session: ManagedSessionRecordSchema,
  entries: z.array(SessionTranscriptEntrySchema),
});

// 7b. session.abort
export const SessionAbortParamsSchema = z.object({
  dispatchId: z.string().min(1),
  reason: z.string().min(1).optional(),
});
export const SessionAbortResultSchema = z.object({
  aborted: z.boolean(),
  dispatchId: z.string().min(1),
  session: ManagedSessionRecordSchema,
});

// 8. rag.query
export const RagQueryParamsSchema = z.object({
  kind: z.enum(['static_specs', 'refactor_cases', 'anti_patterns']).default('static_specs'),
  queryText: z.string().min(1),
  operatorCategory: z.string().min(1).optional(),
  dtypes: z.array(DtypeSchema).optional(),
  dominantUnit: z.enum(['cube', 'vector']).optional(),
  bottleneckType: PrimaryBottleneckSchema.optional(),
  topK: z.number().int().positive().max(50).default(5),
  includeAntiPatterns: z.boolean().default(true),
  targetSoc: z.string().min(1).optional(),
  cannVersion: z.string().min(1).optional(),
  kernelLanguage: z.string().min(1).optional(),
});
export const RagQueryResultSchema = z.object({
  kind: z.enum(['static_specs', 'refactor_cases', 'anti_patterns']),
  snippets: z.array(RagKnowledgeSnippetSchema).optional(),
  refactorCases: z.array(RagRefactorCaseSchema).optional(),
});

// 9. rag.stats
export const RagStatsParamsSchema = z.object({}).optional();
export const RagStatsResultSchema = RagEngineStatsSchema;

// 10. subscribe.task & unsubscribe.task
export const SubscribeTaskParamsSchema = z.object({
  taskId: z.string().min(1),
  afterSeq: z.number().int().nonnegative().default(0),
});
export const SubscribeTaskResultSchema = z.object({
  subscribed: z.boolean(),
  taskId: z.string().min(1),
  afterSeq: z.number().int().nonnegative(),
});

export const UnsubscribeTaskParamsSchema = z.object({
  taskId: z.string().min(1),
});
export const UnsubscribeTaskResultSchema = z.object({
  unsubscribed: z.boolean(),
  taskId: z.string().min(1),
});

// ---------------------------------------------------------------------------
// Server -> Client Notifications
// ---------------------------------------------------------------------------

export const EventSessionNotificationSchema = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.literal(NOTIFICATION_METHODS.EVENT_SESSION),
  params: z.object({
    action: z.enum(['registered', 'pinned', 'updated', 'handed_off', 'reclaimed', 'closed']),
    session: ManagedSessionRecordSchema,
  }),
});

export const EventSessionStreamNotificationSchema = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.literal(NOTIFICATION_METHODS.SESSION_STREAM),
  params: z.object({
    taskId: z.string().min(1).optional(),
    dispatchId: z.string().min(1),
    role: z.string().min(1),
    entry: SessionTranscriptEntrySchema,
  }),
});

// ---------------------------------------------------------------------------
// Agent Mesh RPC contracts
// ---------------------------------------------------------------------------

export const MeshProjectParamsSchema = z.object({
  projectId: z.string().min(1),
});

export const MeshSnapshotParamsSchema = MeshProjectParamsSchema.extend({
  afterSeq: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().max(500).optional(),
});
export const MeshSpecDetailSchema = z.object({
  mathSpec: z.string().optional(),
  inputs: z.array(
    z.object({
      name: z.string(),
      dtype: z.string(),
      targetShapes: z.array(z.array(z.number())),
    }),
  ),
  outputs: z.array(
    z.object({
      name: z.string(),
      dtype: z.string(),
      targetShapes: z.array(z.array(z.number())),
    }),
  ),
  testShapes: z.array(z.string()).default([]),
});
export type MeshSpecDetail = z.infer<typeof MeshSpecDetailSchema>;

export const MeshSnapshotResultSchema = z.object({
  projectId: z.string().min(1),
  routerState: MeshRouterConfigSchema,
  members: z.array(ProjectMemberSchema),
  messages: z.array(MeshMessageSchema),
  nextSeq: z.number().int().nonnegative(),
  templateId: MeshTemplateIdSchema,
  latestSpecVersion: MeshSpecVersionSummarySchema.optional(),
  candidates: z.array(MeshCandidateRecordSchema),
  bestCandidate: MeshCandidateRecordSchema.optional(),
  stagnation: MeshStagnationSummarySchema.optional(),
  recentRagEvents: z.array(MeshRecentRagEventSchema).optional(),
  specDetail: MeshSpecDetailSchema.optional(),
});

export const MeshRosterParamsSchema = MeshProjectParamsSchema;
export const MeshRosterResultSchema = z.object({
  projectId: z.string().min(1),
  members: z.array(ProjectMemberSchema),
});

export const MeshPostParamsSchema = MeshProjectParamsSchema.extend({
  /** Defaults to the human `user` when omitted. */
  fromAgentId: z.string().min(1).optional(),
  channel: MeshChannelSchema.default('board'),
  body: z.string().min(1),
  subject: z.string().min(1).optional(),
  to: z.array(z.string().min(1)).optional(),
  refs: z.array(MeshMessageRefSchema).optional(),
  replyToMessageId: z.string().min(1).optional(),
  requiresHumanReply: z.boolean().optional(),
});
export const MeshPostResultSchema = z.object({
  message: MeshMessageSchema,
  deliveries: z.array(MeshDeliverySchema),
});

const MeshPermissionPatchSchema = z.object({
  canSpawn: z.boolean().optional(),
  canFreezeSpec: z.boolean().optional(),
  canDeliver: z.boolean().optional(),
  canInitWorkspace: z.boolean().optional(),
  canBuildVerify: z.boolean().optional(),
  canSealBaseline: z.boolean().optional(),
  canRecordRag: z.boolean().optional(),
  workspaceWrite: z.boolean().optional(),
  isolationLevel: z.enum(['trusted', 'blackbox']).optional(),
  deniedReadPaths: z.array(z.string().min(1)).optional(),
  deniedGlobs: z.array(z.string().min(1)).optional(),
});

export const MeshMemberSpawnParamsSchema = MeshProjectParamsSchema.extend({
  agentId: z.string().min(1),
  displayName: z.string().min(1).optional(),
  roleSummary: z.string().min(1),
  roleProfile: MeshRoleProfileSchema.optional(),
  workspaceMode: MeshWorkspaceModeSchema.optional(),
  harnessPresetId: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  reasoningEffort: z.string().min(1).optional(),
  branchId: z.string().min(1).optional(),
  brief: z.string().min(1),
  parentAgentId: z.string().min(1).optional(),
  /** Member or `'user'` performing the spawn; non-user actors must have `canSpawn`. */
  actorAgentId: z.string().min(1).optional(),
  permissions: MeshPermissionPatchSchema.optional(),
});
export const MeshMemberSpawnResultSchema = z.object({
  member: ProjectMemberSchema,
  message: MeshMessageSchema.optional(),
});

export const MeshMemberStopParamsSchema = MeshProjectParamsSchema.extend({
  agentId: z.string().min(1),
  reason: z.string().min(1).optional(),
  actorAgentId: z.string().min(1).optional(),
});
export const MeshMemberStopResultSchema = z.object({
  member: ProjectMemberSchema,
});

export const MeshMemberUpdateParamsSchema = MeshProjectParamsSchema.extend({
  agentId: z.string().min(1),
  harnessPresetId: z.string().min(1).optional(),
  model: z.string().nullable().optional(),
  reasoningEffort: z.string().nullable().optional(),
  roleProfile: MeshRoleProfileSchema.optional(),
  workspaceMode: MeshWorkspaceModeSchema.optional(),
  permissions: MeshPermissionPatchSchema.optional(),
  actorAgentId: z.string().min(1).optional(),
});
export const MeshMemberUpdateResultSchema = z.object({
  member: ProjectMemberSchema,
});

export const MeshRouterExtendParamsSchema = MeshProjectParamsSchema.extend({
  additionalHops: z.number().int().nonnegative().optional(),
  reason: z.string().min(1).optional(),
});
export const MeshRouterExtendResultSchema = z.object({
  projectId: z.string().min(1),
  routerState: MeshRouterConfigSchema,
  awakenedAgentIds: z.array(z.string().min(1)),
});

export const MeshPauseParamsSchema = MeshProjectParamsSchema.extend({
  reason: z.string().min(1).optional(),
});
export const MeshPauseResultSchema = z.object({
  projectId: z.string().min(1),
  routerState: MeshRouterConfigSchema,
});

export const MeshResumeParamsSchema = MeshProjectParamsSchema;
export const MeshResumeResultSchema = z.object({
  projectId: z.string().min(1),
  routerState: MeshRouterConfigSchema,
});

export const EventMeshNotificationSchema = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.literal(NOTIFICATION_METHODS.EVENT_MESH),
  params: z.object({
    projectId: z.string().min(1),
    event: MeshEventSchema,
  }),
});
export type EventMeshNotificationParams = z.infer<typeof EventMeshNotificationSchema>['params'];

export const DaemonNotificationSchema = z.discriminatedUnion('method', [
  EventSessionNotificationSchema,
  EventSessionStreamNotificationSchema,
  EventMeshNotificationSchema,
]);

export type DaemonNotification = z.infer<typeof DaemonNotificationSchema>;

// ---------------------------------------------------------------------------
// Method Contract Registry Map (for validation and desktop RPC client typing)
// ---------------------------------------------------------------------------

export interface RpcMethodSchemaMap {
  'system.health': {
    params: typeof SystemHealthParamsSchema;
    result: typeof SystemHealthResultSchema;
  };
  'system.info': {
    params: typeof SystemInfoParamsSchema;
    result: typeof SystemInfoResultSchema;
  };
  'system.refreshHarnesses': {
    params: typeof SystemRefreshHarnessesParamsSchema;
    result: typeof SystemRefreshHarnessesResultSchema;
  };
  'system.listDirectories': {
    params: typeof SystemListDirectoriesParamsSchema;
    result: typeof SystemListDirectoriesResultSchema;
  };
  'system.pickDirectory': {
    params: typeof SystemPickDirectoryParamsSchema;
    result: typeof SystemPickDirectoryResultSchema;
  };
  'task.list': {
    params: typeof TaskListParamsSchema;
    result: typeof TaskListResultSchema;
  };
  'task.get': {
    params: typeof TaskGetParamsSchema;
    result: typeof TaskGetResultSchema;
  };
  'task.create': {
    params: typeof TaskCreateParamsSchema;
    result: typeof TaskCreateResultSchema;
  };
  'task.delete': {
    params: typeof TaskDeleteParamsSchema;
    result: typeof TaskDeleteResultSchema;
  };
  'task.updateRoleBinding': {
    params: typeof TaskUpdateRoleBindingParamsSchema;
    result: typeof TaskUpdateRoleBindingResultSchema;
  };
  'rag.mechanisms.list': {
    params: typeof RagMechanismsListParamsSchema;
    result: typeof RagMechanismsListResultSchema;
  };
  'rag.mechanisms.override': {
    params: typeof RagMechanismsOverrideParamsSchema;
    result: typeof RagMechanismsOverrideResultSchema;
  };
  'task.fs.listDir': {
    params: typeof TaskFsListDirParamsSchema;
    result: typeof TaskFsListDirResultSchema;
  };
  'task.fs.searchFiles': {
    params: typeof TaskFsSearchFilesParamsSchema;
    result: typeof TaskFsSearchFilesResultSchema;
  };
  'task.fs.readFile': {
    params: typeof TaskFsReadFileParamsSchema;
    result: typeof TaskFsReadFileResultSchema;
  };
  'task.fs.writeFile': {
    params: typeof TaskFsWriteFileParamsSchema;
    result: typeof TaskFsWriteFileResultSchema;
  };
  'session.list': {
    params: typeof SessionListParamsSchema;
    result: typeof SessionListResultSchema;
  };
  'session.getTranscript': {
    params: typeof SessionGetTranscriptParamsSchema;
    result: typeof SessionGetTranscriptResultSchema;
  };
  'session.abort': {
    params: typeof SessionAbortParamsSchema;
    result: typeof SessionAbortResultSchema;
  };
  'rag.query': {
    params: typeof RagQueryParamsSchema;
    result: typeof RagQueryResultSchema;
  };
  'rag.stats': {
    params: typeof RagStatsParamsSchema;
    result: typeof RagStatsResultSchema;
  };
  'mesh.snapshot': {
    params: typeof MeshSnapshotParamsSchema;
    result: typeof MeshSnapshotResultSchema;
  };
  'mesh.roster': {
    params: typeof MeshRosterParamsSchema;
    result: typeof MeshRosterResultSchema;
  };
  'mesh.post': {
    params: typeof MeshPostParamsSchema;
    result: typeof MeshPostResultSchema;
  };
  'mesh.member.spawn': {
    params: typeof MeshMemberSpawnParamsSchema;
    result: typeof MeshMemberSpawnResultSchema;
  };
  'mesh.member.stop': {
    params: typeof MeshMemberStopParamsSchema;
    result: typeof MeshMemberStopResultSchema;
  };
  'mesh.member.update': {
    params: typeof MeshMemberUpdateParamsSchema;
    result: typeof MeshMemberUpdateResultSchema;
  };
  'mesh.router.extend': {
    params: typeof MeshRouterExtendParamsSchema;
    result: typeof MeshRouterExtendResultSchema;
  };
  'mesh.pause': {
    params: typeof MeshPauseParamsSchema;
    result: typeof MeshPauseResultSchema;
  };
  'mesh.resume': {
    params: typeof MeshResumeParamsSchema;
    result: typeof MeshResumeResultSchema;
  };
  'subscribe.task': {
    params: typeof SubscribeTaskParamsSchema;
    result: typeof SubscribeTaskResultSchema;
  };
  'unsubscribe.task': {
    params: typeof UnsubscribeTaskParamsSchema;
    result: typeof UnsubscribeTaskResultSchema;
  };
}

export const RPC_METHOD_SCHEMAS: RpcMethodSchemaMap = {
  [RPC_METHODS.SYSTEM_HEALTH]: {
    params: SystemHealthParamsSchema,
    result: SystemHealthResultSchema,
  },
  [RPC_METHODS.SYSTEM_INFO]: {
    params: SystemInfoParamsSchema,
    result: SystemInfoResultSchema,
  },
  [RPC_METHODS.SYSTEM_REFRESH_HARNESSES]: {
    params: SystemRefreshHarnessesParamsSchema,
    result: SystemRefreshHarnessesResultSchema,
  },
  [RPC_METHODS.SYSTEM_LIST_DIRECTORIES]: {
    params: SystemListDirectoriesParamsSchema,
    result: SystemListDirectoriesResultSchema,
  },
  [RPC_METHODS.SYSTEM_PICK_DIRECTORY]: {
    params: SystemPickDirectoryParamsSchema,
    result: SystemPickDirectoryResultSchema,
  },
  [RPC_METHODS.TASK_LIST]: {
    params: TaskListParamsSchema,
    result: TaskListResultSchema,
  },
  [RPC_METHODS.TASK_GET]: {
    params: TaskGetParamsSchema,
    result: TaskGetResultSchema,
  },
  [RPC_METHODS.TASK_CREATE]: {
    params: TaskCreateParamsSchema,
    result: TaskCreateResultSchema,
  },
  [RPC_METHODS.TASK_DELETE]: {
    params: TaskDeleteParamsSchema,
    result: TaskDeleteResultSchema,
  },
  [RPC_METHODS.TASK_UPDATE_ROLE_BINDING]: {
    params: TaskUpdateRoleBindingParamsSchema,
    result: TaskUpdateRoleBindingResultSchema,
  },
  [RPC_METHODS.RAG_MECHANISMS_LIST]: {
    params: RagMechanismsListParamsSchema,
    result: RagMechanismsListResultSchema,
  },
  [RPC_METHODS.RAG_MECHANISMS_OVERRIDE]: {
    params: RagMechanismsOverrideParamsSchema,
    result: RagMechanismsOverrideResultSchema,
  },
  [RPC_METHODS.TASK_FS_LIST_DIR]: {
    params: TaskFsListDirParamsSchema,
    result: TaskFsListDirResultSchema,
  },
  [RPC_METHODS.TASK_FS_SEARCH_FILES]: {
    params: TaskFsSearchFilesParamsSchema,
    result: TaskFsSearchFilesResultSchema,
  },
  [RPC_METHODS.TASK_FS_READ_FILE]: {
    params: TaskFsReadFileParamsSchema,
    result: TaskFsReadFileResultSchema,
  },
  [RPC_METHODS.TASK_FS_WRITE_FILE]: {
    params: TaskFsWriteFileParamsSchema,
    result: TaskFsWriteFileResultSchema,
  },
  [RPC_METHODS.SESSION_LIST]: {
    params: SessionListParamsSchema,
    result: SessionListResultSchema,
  },
  [RPC_METHODS.SESSION_GET_TRANSCRIPT]: {
    params: SessionGetTranscriptParamsSchema,
    result: SessionGetTranscriptResultSchema,
  },
  [RPC_METHODS.SESSION_ABORT]: {
    params: SessionAbortParamsSchema,
    result: SessionAbortResultSchema,
  },
  [RPC_METHODS.RAG_QUERY]: {
    params: RagQueryParamsSchema,
    result: RagQueryResultSchema,
  },
  [RPC_METHODS.RAG_STATS]: {
    params: RagStatsParamsSchema,
    result: RagStatsResultSchema,
  },
  [RPC_METHODS.MESH_SNAPSHOT]: {
    params: MeshSnapshotParamsSchema,
    result: MeshSnapshotResultSchema,
  },
  [RPC_METHODS.MESH_ROSTER]: {
    params: MeshRosterParamsSchema,
    result: MeshRosterResultSchema,
  },
  [RPC_METHODS.MESH_POST]: {
    params: MeshPostParamsSchema,
    result: MeshPostResultSchema,
  },
  [RPC_METHODS.MESH_MEMBER_SPAWN]: {
    params: MeshMemberSpawnParamsSchema,
    result: MeshMemberSpawnResultSchema,
  },
  [RPC_METHODS.MESH_MEMBER_STOP]: {
    params: MeshMemberStopParamsSchema,
    result: MeshMemberStopResultSchema,
  },
  [RPC_METHODS.MESH_MEMBER_UPDATE]: {
    params: MeshMemberUpdateParamsSchema,
    result: MeshMemberUpdateResultSchema,
  },
  [RPC_METHODS.MESH_ROUTER_EXTEND]: {
    params: MeshRouterExtendParamsSchema,
    result: MeshRouterExtendResultSchema,
  },
  [RPC_METHODS.MESH_PAUSE]: {
    params: MeshPauseParamsSchema,
    result: MeshPauseResultSchema,
  },
  [RPC_METHODS.MESH_RESUME]: {
    params: MeshResumeParamsSchema,
    result: MeshResumeResultSchema,
  },
  [RPC_METHODS.SUBSCRIBE_TASK]: {
    params: SubscribeTaskParamsSchema,
    result: SubscribeTaskResultSchema,
  },
  [RPC_METHODS.UNSUBSCRIBE_TASK]: {
    params: UnsubscribeTaskParamsSchema,
    result: UnsubscribeTaskResultSchema,
  },
} as const;

export type RpcMethodParams<M extends RpcMethod> = z.input<RpcMethodSchemaMap[M]['params']>;
export type RpcMethodResult<M extends RpcMethod> = z.infer<RpcMethodSchemaMap[M]['result']>;
