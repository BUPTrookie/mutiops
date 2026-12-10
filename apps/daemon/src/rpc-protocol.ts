import {
  AgentCommsKindSchema,
  AgentCommsMessageSchema,
  AgentRoleSchema,
  HardwareMechanismEntrySchema,
  BudgetLimitSchema,
  BudgetUsageSchema,
  CoordinatorBriefingSchema,
  DeliveryModeSchema,
  DetectedHarnessInfoSchema,
  DtypeSchema,
  FrozenSpecContractSchema,
  PrimaryBottleneckSchema,
  RagCollectionNameSchema,
  RagKnowledgeSnippetSchema,
  RagRefactorCaseSchema,
  RejectionDiagnosticSchema,
  RoleHarnessBindingSchema,
  RuntimeProfileSchema,
  StageSkillSelectionSchema,
  StageSkillSummarySchema,
  TaskCheckpointSchema,
  TaskLifecycleStateSchema,
  TaskMetaSchema,
  TensorSpecSchema,
  WorkflowEventEnvelopeSchema,
  BestCandidatePointerSchema,
} from '@multiops/contracts';
import {
  Stage1ConfirmOverridesSchema,
  Stage1DesignDraftSchema,
  Stage1HumanFeedbackSchema,
} from '@multiops/stage1-design';
import { Stage2StrategyCapabilitiesSchema, Stage2PublicSnapshotSchema } from '@multiops/stage2-spi';
import { VerificationReportSchema } from '@multiops/stage3-verify';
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
  TASK_UPDATE_ROLE_BINDING: 'task.updateRoleBinding',
  TASK_COMMS_LIST: 'task.comms.list',
  TASK_COMMS_SEND: 'task.comms.send',
  TASK_EVENTS: 'task.events',

  // Stage 1
  TASK_STAGE1_RUN: 'task.stage1.run',
  TASK_STAGE1_REVISE: 'task.stage1.revise',
  TASK_STAGE1_FREEZE: 'task.stage1.freeze',

  // Execution control & HITL
  TASK_RUN: 'task.run',
  TASK_INTERRUPT: 'task.interrupt',
  TASK_RECOVER: 'task.recover',
  TASK_STEER: 'task.steer',
  HUMAN_RESPOND_ASSISTANCE: 'human.respondAssistance',

  // Stage 2 observability
  TASK_STAGE2_BRANCHES: 'task.stage2.branches',
  TASK_STAGE2_DIFF: 'task.stage2.diff',
  TASK_STAGE2_FILE_DIFF: 'task.stage2.fileDiff',
  TASK_STAGE2_STATE: 'task.stage2.state',

  // Task sandboxed filesystem & IDE reader/editor
  TASK_FS_LIST_DIR: 'task.fs.listDir',
  TASK_FS_SEARCH_FILES: 'task.fs.searchFiles',
  TASK_FS_READ_FILE: 'task.fs.readFile',
  TASK_FS_WRITE_FILE: 'task.fs.writeFile',

  // Stage 3 & delivery
  TASK_DELIVERY_INSPECT: 'task.delivery.inspect',
  TASK_DELIVERY_EXPORT: 'task.delivery.export',

  // Cross-harness sessions & native takeover
  SESSION_LIST: 'session.list',
  SESSION_GET_TRANSCRIPT: 'session.getTranscript',
  SESSION_SEND_MESSAGE: 'session.sendMessage',
  SESSION_STEER: 'session.steer',
  SESSION_ABORT: 'session.abort',
  SESSION_RESPOND_REQUEST: 'session.respondRequest',
  SESSION_HANDOFF_TO_USER: 'session.handoffToUser',
  SESSION_RECLAIM_FROM_USER: 'session.reclaimFromUser',

  // RAG knowledge base
  RAG_QUERY: 'rag.query',
  RAG_STATS: 'rag.stats',

  // Coordinator Agent briefings & Q&A
  COORDINATOR_LIST_BRIEFINGS: 'coordinator.listBriefings',
  COORDINATOR_REQUEST_BRIEFING: 'coordinator.requestBriefing',

  // Real-time WS subscriptions
  SUBSCRIBE_TASK: 'subscribe.task',
  UNSUBSCRIBE_TASK: 'unsubscribe.task',
} as const;

export type RpcMethod = (typeof RPC_METHODS)[keyof typeof RPC_METHODS];

export const NOTIFICATION_METHODS = {
  EVENT_WORKFLOW: 'event.workflow',
  EVENT_SESSION: 'event.session',
  SESSION_STREAM: 'event.session_stream',
  EVENT_ASSISTANCE_REQUESTED: 'event.assistance_requested',
  EVENT_ASSISTANCE_RESOLVED: 'event.assistance_resolved',
  COORDINATOR_BRIEFING: 'event.coordinator_briefing',
  EVENT_AGENT_MESSAGE: 'event.agent_message',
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

export const RegisteredStrategyInfoSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  version: z.string().min(1),
  capabilities: Stage2StrategyCapabilitiesSchema,
  execution: z
    .object({
      parallelBranches: z.boolean(),
      multiFidelity: z.boolean(),
      outerLoop: z.boolean(),
      optionKeys: z.array(z.string().min(1)),
    })
    .optional(),
});
export type RegisteredStrategyInfo = z.infer<typeof RegisteredStrategyInfoSchema>;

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
  state: TaskLifecycleStateSchema,
  stageRevision: z.number().int().nonnegative(),
  stage2StrategyId: z.string().min(1),
  isActive: z.boolean(),
  budgetUsage: BudgetUsageSchema,
  budgetLimit: BudgetLimitSchema,
  bestCandidate: BestCandidatePointerSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TaskSummary = z.infer<typeof TaskSummarySchema>;

export const PendingAssistanceRequestSchema = z.object({
  requestId: z.string().min(1),
  taskId: z.string().min(1),
  branchId: z.string().min(1).optional(),
  reason: z.string().min(1),
  suggestedActions: z.array(z.string()),
  contextSummary: z.string().optional(),
  requestedAt: z.string(),
});
export type PendingAssistanceRequest = z.infer<typeof PendingAssistanceRequestSchema>;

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
  demoMode: z.boolean(),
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

export const SystemInfoResultSchema = z.object({
  homeDir: z.string().min(1),
  toolchainMode: ToolchainModeSchema,
  demoMode: z.boolean(),
  npuPool: NpuLeasePoolStatusSchema,
  stage2Strategies: z.array(RegisteredStrategyInfoSchema),
  harnessPresets: z.array(RuntimeProfileSchema),
  ragStats: RagEngineStatsSchema,
  defaultRoleBindings: z.array(RoleHarnessBindingSchema),
  defaultBudgetLimit: BudgetLimitSchema,
  stageSkills: z.array(StageSkillSummarySchema).default([]),
  detectedHarnesses: z.array(DetectedHarnessInfoSchema).optional(),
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
export const TaskGetParamsSchema = z.object({
  taskId: z.string().min(1),
});
export const TaskGetResultSchema = z.object({
  taskId: z.string().min(1),
  isActive: z.boolean(),
  meta: TaskMetaSchema,
  checkpoint: TaskCheckpointSchema,
  stage1Draft: Stage1DesignDraftSchema.optional(),
  frozenSpec: FrozenSpecContractSchema.optional(),
  deliveryReport: VerificationReportSchema.optional(),
  pendingAssistance: z.array(PendingAssistanceRequestSchema).optional(),
});

// 5. task.create
export const TaskCreateParamsSchema = z.object({
  taskId: z.string().min(1).optional(),
  operatorName: z.string().min(1),
  requirementPrompt: z.string().optional().default(''),
  initialInputs: z.array(TensorSpecSchema).optional(),
  stage2StrategyId: z.string().min(1).optional(),
  roleBindings: z.array(RoleHarnessBindingSchema).min(1).optional(),
  budgetLimit: BudgetLimitSchema.optional(),
  deliveryMode: DeliveryModeSchema.optional(),
  enableRag: z.boolean().optional(),
  enableOuterLoop: z.boolean().optional(),
  stagnationWindowW: z.number().int().positive().optional(),
  parallelBranches: z.number().int().positive().optional(),
  enableMultiFidelity: z.boolean().optional(),
  enableFailureTriage: z.boolean().optional(),
  enableCrossBranchCrossover: z.boolean().optional(),
  maxDebugRetries: z.number().int().nonnegative().optional(),
  enableM0AuditOnGreen: z.boolean().optional(),
  enableCompanionPackageExemption: z.boolean().optional(),
  strategyOptions: z.record(z.unknown()).optional(),
  enableStageSkills: z.boolean().optional(),
  stageSkills: StageSkillSelectionSchema.optional(),
  skillLibraryDir: z.string().min(1).optional(),
  workspaceDir: z.string().min(1).optional(),
});
export const TaskCreateResultSchema = z.object({
  taskId: z.string().min(1),
  meta: TaskMetaSchema,
  checkpoint: TaskCheckpointSchema,
});

// 5a. task.updateRoleBinding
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

// 5b. task.comms
export const TaskCommsListParamsSchema = z.object({
  taskId: z.string().min(1),
  afterSeq: z.number().int().nonnegative().optional(),
});
export const TaskCommsListResultSchema = z.object({
  messages: z.array(AgentCommsMessageSchema),
});

export const TaskCommsSendParamsSchema = z.object({
  taskId: z.string().min(1),
  toRole: z.string().min(1),
  kind: AgentCommsKindSchema.optional(),
  subject: z.string().min(1),
  body: z.string(),
  branchId: z.string().min(1).optional(),
  replyToId: z.string().min(1).optional(),
});
export const TaskCommsSendResultSchema = z.object({
  message: AgentCommsMessageSchema,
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

// 6. task.events
export const TaskEventsParamsSchema = z.object({
  taskId: z.string().min(1),
  afterSeq: z.number().int().nonnegative().default(0),
  limit: z.number().int().positive().optional(),
});
export const TaskEventsResultSchema = z.object({
  taskId: z.string().min(1),
  events: z.array(WorkflowEventEnvelopeSchema),
  lastSeq: z.number().int().nonnegative(),
});

// 7. task.stage1.run
export const TaskStage1RunParamsSchema = z.object({
  taskId: z.string().min(1),
  requirementPrompt: z.string().min(1).optional(),
  timeoutMs: z.number().int().positive().optional(),
  maxAutoRepairRounds: z.number().int().nonnegative().optional(),
  modelOverride: z.string().min(1).optional(),
});
export const TaskStage1RunResultSchema = z.object({
  taskId: z.string().min(1),
  draft: Stage1DesignDraftSchema,
  roundsUsed: z.number().int().positive(),
  warnings: z.array(z.string()),
  draftPath: z.string().min(1),
});

// 8. task.stage1.revise
export const TaskStage1ReviseParamsSchema = z.object({
  taskId: z.string().min(1),
  feedback: z.union([z.string().min(1), Stage1HumanFeedbackSchema]),
  timeoutMs: z.number().int().positive().optional(),
  maxAutoRepairRounds: z.number().int().nonnegative().optional(),
  modelOverride: z.string().min(1).optional(),
});
export const TaskStage1ReviseResultSchema = TaskStage1RunResultSchema;

// 9. task.stage1.freeze
export const TaskStage1FreezeParamsSchema = z.object({
  taskId: z.string().min(1),
  overrides: Stage1ConfirmOverridesSchema.optional(),
});
export const TaskStage1FreezeResultSchema = z.object({
  taskId: z.string().min(1),
  frozenDir: z.string().min(1),
  manifestSha256: z.string().min(1),
  checkpoint: TaskCheckpointSchema,
});

// 10. task.run
export const TaskRunParamsSchema = z.object({
  taskId: z.string().min(1),
  warmupRuns: z.number().int().nonnegative().optional(),
  repeatRuns: z.number().int().positive().optional(),
  buildTimeoutMs: z.number().int().positive().optional(),
  auditTimeoutMs: z.number().int().positive().optional(),
  auditModelOverride: z.string().min(1).optional(),
});
export const TaskRunResultSchema = z.object({
  taskId: z.string().min(1),
  started: z.boolean(),
  state: TaskLifecycleStateSchema,
});

// 11. task.interrupt
export const TaskInterruptParamsSchema = z.object({
  taskId: z.string().min(1),
  reason: z.string().min(1).optional(),
});
export const TaskInterruptResultSchema = z.object({
  taskId: z.string().min(1),
  checkpoint: TaskCheckpointSchema,
});

// 12. task.recover
export const TaskRecoverParamsSchema = z.object({
  taskId: z.string().min(1),
  autoResume: z.boolean().optional(),
});
export const TaskRecoverResultSchema = z.object({
  taskId: z.string().min(1),
  checkpoint: TaskCheckpointSchema,
  recoveredToState: TaskLifecycleStateSchema,
  abortedOutboxCount: z.number().int().nonnegative(),
  resumed: z.boolean(),
});

// 13. task.steer
export const HumanSteeringAnnotationSchema = z.object({
  file: z.string().min(1),
  lineStart: z.number().int().positive().optional(),
  lineEnd: z.number().int().positive().optional(),
  comment: z.string().min(1),
});
export const TaskSteerParamsSchema = z.object({
  taskId: z.string().min(1),
  instruction: z.string().min(1),
  branchId: z.string().min(1).optional(),
  annotations: z.array(HumanSteeringAnnotationSchema).optional(),
});
export const TaskSteerResultSchema = z.object({
  taskId: z.string().min(1),
  delivered: z.boolean(),
  messageId: z.string().min(1),
  event: WorkflowEventEnvelopeSchema,
});

// 14. human.respondAssistance
export const HumanRespondAssistanceParamsSchema = z.object({
  requestId: z.string().min(1),
  decision: z.enum(['resume', 'abort', 'override_instruction']),
  instruction: z.string().optional(),
  selectedAction: z.string().optional(),
});
export const HumanRespondAssistanceResultSchema = z.object({
  requestId: z.string().min(1),
  accepted: z.boolean(),
  respondedAt: z.string(),
});

// 15. task.stage2.branches
export const Stage2BranchSummarySchema = z.object({
  branchId: z.string().min(1),
  worktreePath: z.string().min(1),
  branchName: z.string().min(1),
  headCommitSha: z.string().min(1),
  baseCandidateRef: z.string().optional(),
  candidates: z.array(
    z.object({
      candidateId: z.string().min(1),
      candidateRef: z.string().min(1),
      commitSha: z.string().min(1),
      summary: z.string(),
      metrics: z.unknown().optional(),
      timestamp: z.string().optional(),
    }),
  ),
});
export const TaskStage2BranchesParamsSchema = z.object({
  taskId: z.string().min(1),
});
export const TaskStage2BranchesResultSchema = z.object({
  taskId: z.string().min(1),
  branches: z.array(Stage2BranchSummarySchema),
});

// 16. task.stage2.diff
export const TaskStage2DiffParamsSchema = z.object({
  taskId: z.string().min(1),
  baseRef: z.string().min(1),
  targetRef: z.string().min(1),
});
export const TaskStage2DiffResultSchema = z.object({
  taskId: z.string().min(1),
  baseRef: z.string().min(1),
  targetRef: z.string().min(1),
  patch: z.string(),
  filesChanged: z.array(z.string()),
  insertions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
});

// 16b. task.stage2.fileDiff
export const Stage2FileDiffStatusSchema = z.enum(['M', 'A', 'D', 'R']);
export const Stage2FileDiffEntrySchema = z.object({
  path: z.string().min(1),
  oldPath: z.string().min(1).optional(),
  status: Stage2FileDiffStatusSchema,
  insertions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  isBinary: z.boolean(),
});
export const Stage2SingleFileDiffSchema = z.object({
  path: z.string().min(1),
  patch: z.string(),
  originalContent: z.string(),
  modifiedContent: z.string(),
  isBinary: z.boolean(),
  truncated: z.boolean(),
});
export const TaskStage2FileDiffParamsSchema = z
  .object({
    taskId: z.string().min(1),
    branchId: z.string().min(1).optional(),
    baseRef: z.string().min(1).optional(),
    targetRef: z.string().min(1).optional(),
    filePath: z.string().min(1).optional(),
  })
  .refine(
    (val) => Boolean(val.branchId) || (Boolean(val.baseRef) && Boolean(val.targetRef)),
    {
      message:
        'Either branchId (worktree mode) or both baseRef and targetRef (refs mode) must be provided',
    },
  );
export const TaskStage2FileDiffResultSchema = z.object({
  taskId: z.string().min(1),
  mode: z.enum(['refs', 'worktree']),
  branchId: z.string().min(1).optional(),
  baseRef: z.string().min(1),
  targetRef: z.string().min(1).optional(),
  files: z.array(Stage2FileDiffEntrySchema),
  fileDiff: Stage2SingleFileDiffSchema.optional(),
});

// 16c. task.fs.listDir, task.fs.searchFiles, task.fs.readFile, task.fs.writeFile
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

// 17. task.stage2.state
export const TaskStage2StateParamsSchema = z.object({
  taskId: z.string().min(1),
  cursor: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().max(2000).optional(),
});
export const TaskStage2StateResultSchema = z.object({
  taskId: z.string().min(1),
  snapshotSeq: z.number().int().nonnegative().optional(),
  stageRevision: z.number().int().nonnegative().optional(),
  strategyState: z.unknown().optional(),
  publicSnapshot: Stage2PublicSnapshotSchema.optional(),
  trajectoryEvents: z.array(WorkflowEventEnvelopeSchema),
});

// 18. task.delivery.inspect
export const DeliveryFileEntrySchema = z.object({
  relPath: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
});
export const TaskDeliveryInspectParamsSchema = z.object({
  taskId: z.string().min(1),
});
export const TaskDeliveryInspectResultSchema = z.object({
  taskId: z.string().min(1),
  deliveryDir: z.string().min(1),
  exists: z.boolean(),
  report: VerificationReportSchema.optional(),
  budgetStopSummary: z.unknown().optional(),
  files: z.array(DeliveryFileEntrySchema),
});

// 19. task.delivery.export
export const TaskDeliveryExportParamsSchema = z.object({
  taskId: z.string().min(1),
  targetDir: z.string().min(1),
  overwrite: z.boolean().default(true),
});
export const TaskDeliveryExportResultSchema = z.object({
  taskId: z.string().min(1),
  sourceDir: z.string().min(1),
  exportedDir: z.string().min(1),
  fileCount: z.number().int().nonnegative(),
  files: z.array(z.string()),
});

// 20. session.list
export const SessionListParamsSchema = z
  .object({
    taskId: z.string().min(1).optional(),
  })
  .optional();
export const SessionListResultSchema = z.object({
  sessions: z.array(ManagedSessionRecordSchema),
});

// 21. session.handoffToUser
export const SessionHandoffToUserParamsSchema = z.object({
  dispatchId: z.string().min(1),
});
export const SessionHandoffToUserResultSchema = z.object({
  session: ManagedSessionRecordSchema,
  nativeResumeCommand: z.string().optional(),
  nativeResumeEnv: z.record(z.string()).optional(),
  workingDirectory: z.string().min(1),
});

// 22. session.reclaimFromUser
export const SessionReclaimFromUserParamsSchema = z.object({
  dispatchId: z.string().min(1),
});
export const SessionReclaimFromUserResultSchema = z.object({
  session: ManagedSessionRecordSchema,
});

// 22b. session.getTranscript
export const SessionGetTranscriptParamsSchema = z.object({
  taskId: z.string().min(1).optional(),
  dispatchId: z.string().min(1),
  afterIndex: z.number().int().nonnegative().default(0),
});
export const SessionGetTranscriptResultSchema = z.object({
  session: ManagedSessionRecordSchema,
  entries: z.array(SessionTranscriptEntrySchema),
});

// 22c. session.sendMessage
export const SessionSendMessageParamsSchema = z.object({
  taskId: z.string().min(1).optional(),
  dispatchId: z.string().min(1),
  message: z.string().min(1),
});
export const SessionSendMessageResultSchema = z.object({
  accepted: z.literal(true),
  mode: z.enum(['steered', 'resumed_turn', 'restarted_with_message']),
  session: ManagedSessionRecordSchema,
});

// 22d. session.steer
export const SessionSteerParamsSchema = z.object({
  dispatchId: z.string().min(1),
  message: z.string().min(1),
});
export const SessionSteerResultSchema = z.object({
  accepted: z.boolean(),
  dispatchId: z.string().min(1),
  session: ManagedSessionRecordSchema,
});

// 22e. session.abort
export const SessionAbortParamsSchema = z.object({
  dispatchId: z.string().min(1),
  reason: z.string().min(1).optional(),
});
export const SessionAbortResultSchema = z.object({
  aborted: z.boolean(),
  dispatchId: z.string().min(1),
  session: ManagedSessionRecordSchema,
});

// 22f. session.respondRequest
export const SessionRespondRequestParamsSchema = z.object({
  dispatchId: z.string().min(1),
  requestId: z.string().min(1),
  answer: z.unknown(),
});
export const SessionRespondRequestResultSchema = z.object({
  accepted: z.boolean(),
  dispatchId: z.string().min(1),
  requestId: z.string().min(1),
});

// 23. rag.query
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
});
export const RagQueryResultSchema = z.object({
  kind: z.enum(['static_specs', 'refactor_cases', 'anti_patterns']),
  snippets: z.array(RagKnowledgeSnippetSchema).optional(),
  refactorCases: z.array(RagRefactorCaseSchema).optional(),
});

// 24. rag.stats
export const RagStatsParamsSchema = z.object({}).optional();
export const RagStatsResultSchema = RagEngineStatsSchema;

// 25. subscribe.task & unsubscribe.task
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

// 26. coordinator.listBriefings & coordinator.requestBriefing
export const CoordinatorListBriefingsParamsSchema = z.object({
  taskId: z.string().min(1),
});
export const CoordinatorListBriefingsResultSchema = z.object({
  briefings: z.array(CoordinatorBriefingSchema),
});

export const CoordinatorRequestBriefingParamsSchema = z.object({
  taskId: z.string().min(1),
  question: z.string().min(1).optional(),
});
export const CoordinatorRequestBriefingResultSchema = z.object({
  briefing: CoordinatorBriefingSchema,
});

// ---------------------------------------------------------------------------
// Server -> Client Notifications
// ---------------------------------------------------------------------------

export const EventWorkflowNotificationSchema = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.literal(NOTIFICATION_METHODS.EVENT_WORKFLOW),
  params: z.object({
    taskId: z.string().min(1),
    envelope: WorkflowEventEnvelopeSchema,
  }),
});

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

export const EventAssistanceRequestedNotificationSchema = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.literal(NOTIFICATION_METHODS.EVENT_ASSISTANCE_REQUESTED),
  params: PendingAssistanceRequestSchema,
});

export const EventAssistanceResolvedNotificationSchema = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.literal(NOTIFICATION_METHODS.EVENT_ASSISTANCE_RESOLVED),
  params: z.object({
    requestId: z.string().min(1),
    taskId: z.string().min(1),
    decision: z.enum(['resume', 'abort', 'override_instruction']),
    instruction: z.string().optional(),
    selectedAction: z.string().optional(),
    respondedAt: z.string(),
  }),
});

export const EventCoordinatorBriefingNotificationSchema = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.literal(NOTIFICATION_METHODS.COORDINATOR_BRIEFING),
  params: z.object({
    taskId: z.string().min(1),
    briefing: CoordinatorBriefingSchema,
  }),
});

export const EventAgentMessageNotificationSchema = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.literal(NOTIFICATION_METHODS.EVENT_AGENT_MESSAGE),
  params: z.object({
    taskId: z.string().min(1),
    message: AgentCommsMessageSchema,
  }),
});

export const DaemonNotificationSchema = z.discriminatedUnion('method', [
  EventWorkflowNotificationSchema,
  EventSessionNotificationSchema,
  EventSessionStreamNotificationSchema,
  EventAssistanceRequestedNotificationSchema,
  EventAssistanceResolvedNotificationSchema,
  EventCoordinatorBriefingNotificationSchema,
  EventAgentMessageNotificationSchema,
]);

export type DaemonNotification = z.infer<typeof DaemonNotificationSchema>;

// ---------------------------------------------------------------------------
// Method Contract Registry Map (for validation and desktop RPC client typing)
// ---------------------------------------------------------------------------

export const RPC_METHOD_SCHEMAS = {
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
  [RPC_METHODS.TASK_UPDATE_ROLE_BINDING]: {
    params: TaskUpdateRoleBindingParamsSchema,
    result: TaskUpdateRoleBindingResultSchema,
  },
  [RPC_METHODS.TASK_COMMS_LIST]: {
    params: TaskCommsListParamsSchema,
    result: TaskCommsListResultSchema,
  },
  [RPC_METHODS.TASK_COMMS_SEND]: {
    params: TaskCommsSendParamsSchema,
    result: TaskCommsSendResultSchema,
  },
  [RPC_METHODS.RAG_MECHANISMS_LIST]: {
    params: RagMechanismsListParamsSchema,
    result: RagMechanismsListResultSchema,
  },
  [RPC_METHODS.RAG_MECHANISMS_OVERRIDE]: {
    params: RagMechanismsOverrideParamsSchema,
    result: RagMechanismsOverrideResultSchema,
  },
  [RPC_METHODS.TASK_EVENTS]: {
    params: TaskEventsParamsSchema,
    result: TaskEventsResultSchema,
  },
  [RPC_METHODS.TASK_STAGE1_RUN]: {
    params: TaskStage1RunParamsSchema,
    result: TaskStage1RunResultSchema,
  },
  [RPC_METHODS.TASK_STAGE1_REVISE]: {
    params: TaskStage1ReviseParamsSchema,
    result: TaskStage1ReviseResultSchema,
  },
  [RPC_METHODS.TASK_STAGE1_FREEZE]: {
    params: TaskStage1FreezeParamsSchema,
    result: TaskStage1FreezeResultSchema,
  },
  [RPC_METHODS.TASK_RUN]: {
    params: TaskRunParamsSchema,
    result: TaskRunResultSchema,
  },
  [RPC_METHODS.TASK_INTERRUPT]: {
    params: TaskInterruptParamsSchema,
    result: TaskInterruptResultSchema,
  },
  [RPC_METHODS.TASK_RECOVER]: {
    params: TaskRecoverParamsSchema,
    result: TaskRecoverResultSchema,
  },
  [RPC_METHODS.TASK_STEER]: {
    params: TaskSteerParamsSchema,
    result: TaskSteerResultSchema,
  },
  [RPC_METHODS.HUMAN_RESPOND_ASSISTANCE]: {
    params: HumanRespondAssistanceParamsSchema,
    result: HumanRespondAssistanceResultSchema,
  },
  [RPC_METHODS.TASK_STAGE2_BRANCHES]: {
    params: TaskStage2BranchesParamsSchema,
    result: TaskStage2BranchesResultSchema,
  },
  [RPC_METHODS.TASK_STAGE2_DIFF]: {
    params: TaskStage2DiffParamsSchema,
    result: TaskStage2DiffResultSchema,
  },
  [RPC_METHODS.TASK_STAGE2_FILE_DIFF]: {
    params: TaskStage2FileDiffParamsSchema,
    result: TaskStage2FileDiffResultSchema,
  },
  [RPC_METHODS.TASK_STAGE2_STATE]: {
    params: TaskStage2StateParamsSchema,
    result: TaskStage2StateResultSchema,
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
  [RPC_METHODS.TASK_DELIVERY_INSPECT]: {
    params: TaskDeliveryInspectParamsSchema,
    result: TaskDeliveryInspectResultSchema,
  },
  [RPC_METHODS.TASK_DELIVERY_EXPORT]: {
    params: TaskDeliveryExportParamsSchema,
    result: TaskDeliveryExportResultSchema,
  },
  [RPC_METHODS.SESSION_LIST]: {
    params: SessionListParamsSchema,
    result: SessionListResultSchema,
  },
  [RPC_METHODS.SESSION_GET_TRANSCRIPT]: {
    params: SessionGetTranscriptParamsSchema,
    result: SessionGetTranscriptResultSchema,
  },
  [RPC_METHODS.SESSION_SEND_MESSAGE]: {
    params: SessionSendMessageParamsSchema,
    result: SessionSendMessageResultSchema,
  },
  [RPC_METHODS.SESSION_STEER]: {
    params: SessionSteerParamsSchema,
    result: SessionSteerResultSchema,
  },
  [RPC_METHODS.SESSION_ABORT]: {
    params: SessionAbortParamsSchema,
    result: SessionAbortResultSchema,
  },
  [RPC_METHODS.SESSION_RESPOND_REQUEST]: {
    params: SessionRespondRequestParamsSchema,
    result: SessionRespondRequestResultSchema,
  },
  [RPC_METHODS.SESSION_HANDOFF_TO_USER]: {
    params: SessionHandoffToUserParamsSchema,
    result: SessionHandoffToUserResultSchema,
  },
  [RPC_METHODS.SESSION_RECLAIM_FROM_USER]: {
    params: SessionReclaimFromUserParamsSchema,
    result: SessionReclaimFromUserResultSchema,
  },
  [RPC_METHODS.RAG_QUERY]: {
    params: RagQueryParamsSchema,
    result: RagQueryResultSchema,
  },
  [RPC_METHODS.RAG_STATS]: {
    params: RagStatsParamsSchema,
    result: RagStatsResultSchema,
  },
  [RPC_METHODS.COORDINATOR_LIST_BRIEFINGS]: {
    params: CoordinatorListBriefingsParamsSchema,
    result: CoordinatorListBriefingsResultSchema,
  },
  [RPC_METHODS.COORDINATOR_REQUEST_BRIEFING]: {
    params: CoordinatorRequestBriefingParamsSchema,
    result: CoordinatorRequestBriefingResultSchema,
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

export type RpcMethodSchemaMap = typeof RPC_METHOD_SCHEMAS;

export type RpcMethodParams<M extends RpcMethod> = z.input<RpcMethodSchemaMap[M]['params']>;
export type RpcMethodResult<M extends RpcMethod> = z.infer<RpcMethodSchemaMap[M]['result']>;
