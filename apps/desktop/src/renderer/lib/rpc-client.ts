import type {
  BudgetLimit,
  CampaignState,
  BinaryInspectionResult,
  CollaborationArtifact,
  CollaborationArtifactRef,
  CollaborationDelivery,
  CollaborationDeliveryStatus,
  CollaborationDispatchAttempt,
  CollaborationEvent,
  CollaborationGate,
  CollaborationMessage,
  CollaborationMessageKind,
  CollaborationMessageOrigin,
  CollaborationRun,
  CollaborationSender,
  CollaborationTarget,
  CoordinatorBriefing,
  CoordinatorBriefingKind,
  DeliveryMode,
  AgentCommsKind,
  AgentCommsMessage,
  DetectedHarnessInfo,
  DetectedModelInfo,
  Dtype,
  FailureClass,
  FidelityRungStats,
  FrozenSpecContract,
  HardwareMechanismEntry,
  HardwareMechanismDraft,
  HumanGateDecision,
  MeshCandidateRecord,
  MeshChannel,
  MeshDelivery,
  MeshEvent,
  MeshMessage,
  MeshMessageRef,
  MeshMessageRefKind,
  MeshRecentRagEvent,
  MeshRoleProfile,
  MeshRouterConfig,
  MeshSpecVersionSummary,
  MeshStagnationSummary,
  MeshTemplateId,
  MeshWorkspaceMode,
  PrimaryBottleneck,
  ProfilingBottleneckSummary,
  ProjectExecutionMode,
  ProjectMember,
  ProjectMemberInput,
  ProjectMemberPermissions,
  ProjectMemberState,
  RagKnowledgeSnippet,
  RagRefactorCase,
  RoleHarnessBinding,
  RooflineMetrics,
  RuntimeProfile,
  Stage2DomainEvent,
  TaskCheckpoint,
  TaskLifecycleState,
  TaskMeta,
  TensorSpec,
  TriageAction,
  WorkflowEventEnvelope,
} from '@multiops/contracts';
import type {
  DaemonNotification,
  PendingAssistanceRequest,
  RegisteredStrategyInfo,
  RpcMethod,
  RpcMethodParams,
  RpcMethodResult,
  SessionTranscriptEntry,
  SessionTranscriptKind,
  TaskSummary,
  TokenUsage,
} from '@multiops/daemon';
import type {
  Stage1ConfirmOverrides,
  Stage1DesignDraft,
  Stage1HumanFeedback,
} from '@multiops/stage1-design';
import type { VerificationReport } from '@multiops/stage3-verify';

export type {
  AgentCommsKind,
  AgentCommsMessage,
  BudgetLimit,
  CampaignState,
  BinaryInspectionResult,
  CollaborationArtifact,
  CollaborationArtifactRef,
  CollaborationDelivery,
  CollaborationDeliveryStatus,
  CollaborationDispatchAttempt,
  CollaborationEvent,
  CollaborationGate,
  CollaborationMessage,
  CollaborationMessageKind,
  CollaborationMessageOrigin,
  CollaborationRun,
  CollaborationSender,
  CollaborationTarget,
  CoordinatorBriefing,
  CoordinatorBriefingKind,
  DaemonNotification,
  DeliveryMode,
  DetectedHarnessInfo,
  DetectedModelInfo,
  Dtype,
  FailureClass,
  FidelityRungStats,
  FrozenSpecContract,
  HardwareMechanismEntry,
  HardwareMechanismDraft,
  HumanGateDecision,
  MeshCandidateRecord,
  MeshChannel,
  MeshDelivery,
  MeshEvent,
  MeshMessage,
  MeshMessageRef,
  MeshMessageRefKind,
  MeshRecentRagEvent,
  MeshRoleProfile,
  MeshRouterConfig,
  MeshSpecVersionSummary,
  MeshStagnationSummary,
  MeshTemplateId,
  MeshWorkspaceMode,
  PendingAssistanceRequest,
  PrimaryBottleneck,
  ProjectExecutionMode,
  ProjectMember,
  ProjectMemberInput,
  ProjectMemberPermissions,
  ProjectMemberState,
  ProfilingBottleneckSummary,
  RagKnowledgeSnippet,
  RagRefactorCase,
  RegisteredStrategyInfo,
  RoleHarnessBinding,
  RooflineMetrics,
  RpcMethod,
  RpcMethodParams,
  RpcMethodResult,
  RuntimeProfile,
  SessionTranscriptEntry,
  SessionTranscriptKind,
  Stage1ConfirmOverrides,
  Stage1DesignDraft,
  Stage1HumanFeedback,
  Stage2DomainEvent,
  TaskCheckpoint,
  TaskLifecycleState,
  TaskMeta,
  TaskSummary,
  TensorSpec,
  TokenUsage,
  TriageAction,
  VerificationReport,
  WorkflowEventEnvelope,
};

/**
 * Per-branch public status summary aligned with `@multiops/stage2-spi` `Stage2PublicBranchSnapshot`.
 */
export interface Stage2PublicBranchSnapshot {
  branchId: string;
  status: string;
  priorityScore?: number;
  bestLatencyUs?: number;
  bestCandidateRef?: string;
  stagnationCount?: number;
  bottleneck?: string;
  mechanismSummary?: string;
}

/**
 * Dead-end direction summary aligned with `@multiops/stage2-spi` `Stage2PublicDeadEnd`.
 */
export interface Stage2PublicDeadEnd {
  direction: string;
  reason: string;
  round?: number;
}

/**
 * Decision DAG node summary aligned with `@multiops/stage2-spi` `Stage2PublicDagNode`.
 */
export interface Stage2PublicDagNode {
  id: string;
  title: string;
  status: string;
  milestoneType?: string;
  dependsOn?: string[];
  outcome?: string;
}

/**
 * DRDebug failure triage history entry aligned with `@multiops/stage2-spi` `Stage2PublicTriageEntry`.
 */
export interface Stage2PublicTriageEntry {
  round: number;
  branchId: string;
  failureClass: FailureClass;
  action: TriageAction;
  summary: string;
}

/**
 * Unified public Stage 2 snapshot aligned with `@multiops/stage2-spi` `Stage2PublicSnapshot`.
 */
export interface Stage2PublicSnapshot {
  strategyId?: string;
  activeBranchId?: string;
  branches?: Stage2PublicBranchSnapshot[];
  rungStats?: FidelityRungStats;
  deadEnds?: Stage2PublicDeadEnd[];
  dagNodes?: Stage2PublicDagNode[];
  triageHistory?: Stage2PublicTriageEntry[];
  campaign?: CampaignState;
  m0Status?: {
    frozen: boolean;
    version: number;
    audited: boolean;
    lastAuditVerdict?: string;
    contractSummary?: string;
  };
  refInspection?: BinaryInspectionResult;
  monitorStatus?: {
    verdict: 'Info' | 'Warn' | 'Alarm';
    checkedProfiles: string[];
    alarms: string[];
    warnings: string[];
    checkedAt: string;
  };
}

export interface Stage2CreateOptions {
  parallelBranches?: number;
  enableMultiFidelity?: boolean;
  enableFailureTriage?: boolean;
  enableCrossBranchCrossover?: boolean;
  maxDebugRetries?: number;
  enableM0AuditOnGreen?: boolean;
  enableCompanionPackageExemption?: boolean;
}

export const RPC_METHODS = {
  SYSTEM_HEALTH: 'system.health',
  SYSTEM_INFO: 'system.info',
  SYSTEM_REFRESH_HARNESSES: 'system.refreshHarnesses',
  SYSTEM_LIST_DIRECTORIES: 'system.listDirectories',
  SYSTEM_PICK_DIRECTORY: 'system.pickDirectory',
  RAG_MECHANISMS_LIST: 'rag.mechanisms.list',
  RAG_MECHANISMS_OVERRIDE: 'rag.mechanisms.override',
  TASK_LIST: 'task.list',
  TASK_GET: 'task.get',
  TASK_CREATE: 'task.create',
  TASK_UPDATE_ROLE_BINDING: 'task.updateRoleBinding',
  TASK_COMMS_LIST: 'task.comms.list',
  TASK_COMMS_SEND: 'task.comms.send',
  TASK_COLLABORATION_SNAPSHOT: 'task.collaboration.snapshot',
  TASK_COLLABORATION_LIST: 'task.collaboration.list',
  TASK_COLLABORATION_SEND: 'task.collaboration.send',
  TASK_COLLABORATION_ARTIFACT: 'task.collaboration.artifact',
  TASK_COLLABORATION_INTERACTIONS: 'task.collaboration.interactions',
  TASK_COLLABORATION_ANSWER_QUESTION: 'task.collaboration.answerQuestion',
  TASK_COLLABORATION_RESOLVE_GATE: 'task.collaboration.resolveGate',
  TASK_COLLABORATION_POST_STEERING: 'task.collaboration.postSteering',
  TASK_EVENTS: 'task.events',
  TASK_STAGE1_RUN: 'task.stage1.run',
  TASK_STAGE1_REVISE: 'task.stage1.revise',
  TASK_STAGE1_FREEZE: 'task.stage1.freeze',
  TASK_STAGE1_REOPEN: 'task.stage1.reopen',
  TASK_RUN: 'task.run',
  TASK_INTERRUPT: 'task.interrupt',
  TASK_RECOVER: 'task.recover',
  TASK_STEER: 'task.steer',
  HUMAN_RESPOND_ASSISTANCE: 'human.respondAssistance',
  TASK_STAGE2_BRANCHES: 'task.stage2.branches',
  TASK_STAGE2_DIFF: 'task.stage2.diff',
  TASK_STAGE2_FILE_DIFF: 'task.stage2.fileDiff',
  TASK_STAGE2_STATE: 'task.stage2.state',
  TASK_FS_LIST_DIR: 'task.fs.listDir',
  TASK_FS_SEARCH_FILES: 'task.fs.searchFiles',
  TASK_FS_READ_FILE: 'task.fs.readFile',
  TASK_FS_WRITE_FILE: 'task.fs.writeFile',
  TASK_DELIVERY_INSPECT: 'task.delivery.inspect',
  TASK_DELIVERY_EXPORT: 'task.delivery.export',
  SESSION_LIST: 'session.list',
  SESSION_GET_TRANSCRIPT: 'session.getTranscript',
  SESSION_SEND_MESSAGE: 'session.sendMessage',
  SESSION_STEER: 'session.steer',
  SESSION_ABORT: 'session.abort',
  SESSION_RESPOND_REQUEST: 'session.respondRequest',
  SESSION_HANDOFF_TO_USER: 'session.handoffToUser',
  SESSION_RECLAIM_FROM_USER: 'session.reclaimFromUser',
  RAG_QUERY: 'rag.query',
  RAG_STATS: 'rag.stats',
  COORDINATOR_LIST_BRIEFINGS: 'coordinator.listBriefings',
  COORDINATOR_REQUEST_BRIEFING: 'coordinator.requestBriefing',
  MESH_SNAPSHOT: 'mesh.snapshot',
  MESH_ROSTER: 'mesh.roster',
  MESH_POST: 'mesh.post',
  MESH_MEMBER_SPAWN: 'mesh.member.spawn',
  MESH_MEMBER_STOP: 'mesh.member.stop',
  MESH_MEMBER_UPDATE: 'mesh.member.update',
  MESH_ROUTER_EXTEND: 'mesh.router.extend',
  MESH_PAUSE: 'mesh.pause',
  MESH_RESUME: 'mesh.resume',
  SUBSCRIBE_TASK: 'subscribe.task',
  UNSUBSCRIBE_TASK: 'unsubscribe.task',
} as const satisfies Record<string, RpcMethod>;

export const NOTIFICATION_METHODS = {
  EVENT_WORKFLOW: 'event.workflow',
  EVENT_SESSION: 'event.session',
  SESSION_STREAM: 'event.session_stream',
  EVENT_MESH: 'event.mesh',
  EVENT_ASSISTANCE_REQUESTED: 'event.assistance_requested',
  EVENT_ASSISTANCE_RESOLVED: 'event.assistance_resolved',
  COORDINATOR_BRIEFING: 'event.coordinator_briefing',
  EVENT_AGENT_MESSAGE: 'event.agent_message',
  EVENT_COLLABORATION: 'event.collaboration',
} as const;

export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'close' | 'error' | 'message', listener: (event: unknown) => void): void;
  removeEventListener?(
    type: 'open' | 'close' | 'error' | 'message',
    listener: (event: unknown) => void,
  ): void;
}

export type WebSocketConstructor = new (url: string) => WebSocketLike;

export interface MultiOpsRpcClientOptions {
  baseUrl?: string;
  WebSocketCtor?: WebSocketConstructor;
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  autoReconnect?: boolean;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
}

export class RpcClientError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'RpcClientError';
    this.code = code;
    this.data = data;
  }
}

export type SystemHealthResult = RpcMethodResult<'system.health'>;
export type SystemInfoResult = RpcMethodResult<'system.info'>;
export type CollaborationCapability = NonNullable<SystemInfoResult['collaboration']>;
export type EventCollaborationNotification = Extract<
  DaemonNotification,
  { method: 'event.collaboration' }
>;
export type EventCollaborationNotificationParams = EventCollaborationNotification['params'];
export type EventAgentMessageNotification = Extract<
  DaemonNotification,
  { method: 'event.agent_message' }
>;
export type EventMeshNotification = Extract<DaemonNotification, { method: 'event.mesh' }>;
export type EventMeshNotificationParams = EventMeshNotification['params'];
export type MeshSnapshotParams = RpcMethodParams<'mesh.snapshot'>;
export type MeshSnapshotResult = RpcMethodResult<'mesh.snapshot'>;
export type MeshRosterResult = RpcMethodResult<'mesh.roster'>;
export type MeshPostParams = RpcMethodParams<'mesh.post'>;
export type MeshPostResult = RpcMethodResult<'mesh.post'>;
export type MeshMemberSpawnParams = RpcMethodParams<'mesh.member.spawn'> & {
  roleProfile?: MeshRoleProfile;
  workspaceMode?: MeshWorkspaceMode;
  permissions?: ProjectMemberPermissions;
};
export type MeshMemberSpawnResult = RpcMethodResult<'mesh.member.spawn'>;
export type MeshMemberStopParams = RpcMethodParams<'mesh.member.stop'>;
export type MeshMemberStopResult = RpcMethodResult<'mesh.member.stop'>;
export type MeshMemberUpdateParams = RpcMethodParams<'mesh.member.update'>;
export type MeshMemberUpdateResult = RpcMethodResult<'mesh.member.update'>;
export type MeshRouterExtendParams = RpcMethodParams<'mesh.router.extend'>;
export type MeshRouterExtendResult = RpcMethodResult<'mesh.router.extend'>;
export type MeshPauseParams = RpcMethodParams<'mesh.pause'>;
export type MeshPauseResult = RpcMethodResult<'mesh.pause'>;
export type MeshResumeParams = RpcMethodParams<'mesh.resume'>;
export type MeshResumeResult = RpcMethodResult<'mesh.resume'>;
export type TaskCollaborationSnapshotParams = RpcMethodParams<'task.collaboration.snapshot'>;
export type TaskCollaborationSnapshotResult = RpcMethodResult<'task.collaboration.snapshot'>;
export type TaskCollaborationListParams = RpcMethodParams<'task.collaboration.list'>;
export type TaskCollaborationListResult = RpcMethodResult<'task.collaboration.list'>;
export type TaskCollaborationSendParams = RpcMethodParams<'task.collaboration.send'>;
export type TaskCollaborationSendResult = RpcMethodResult<'task.collaboration.send'>;
export type TaskCollaborationArtifactParams = RpcMethodParams<'task.collaboration.artifact'>;
export type TaskCollaborationArtifactResult = RpcMethodResult<'task.collaboration.artifact'>;
export type TaskCollaborationInteractionsParams =
  RpcMethodParams<'task.collaboration.interactions'>;
export type TaskCollaborationInteractionsResult =
  RpcMethodResult<'task.collaboration.interactions'>;
export type TaskCollaborationAnswerQuestionParams =
  RpcMethodParams<'task.collaboration.answerQuestion'>;
export type TaskCollaborationAnswerQuestionResult =
  RpcMethodResult<'task.collaboration.answerQuestion'>;
export type TaskCollaborationResolveGateParams = RpcMethodParams<'task.collaboration.resolveGate'>;
export type TaskCollaborationResolveGateResult = RpcMethodResult<'task.collaboration.resolveGate'>;
export type TaskCollaborationPostSteeringParams =
  RpcMethodParams<'task.collaboration.postSteering'>;
export type TaskCollaborationPostSteeringResult =
  RpcMethodResult<'task.collaboration.postSteering'>;
export type Stage2CollabInteractionEntry =
  TaskCollaborationInteractionsResult['interactions'][number];
export type Stage2CollabHumanGateEntry = NonNullable<Stage2CollabInteractionEntry['gate']>;
export type Stage2CollabInteractionKind = Stage2CollabInteractionEntry['kind'];
export type Stage2CollabInteractionState = Stage2CollabInteractionEntry['state'];
export type Stage2CollabResolveGateReceipt = TaskCollaborationResolveGateResult['receipt'];
export type Stage2CollabAnswerReceipt = TaskCollaborationAnswerQuestionResult['receipt'];
export type Stage2CollabSteeringReceipt = TaskCollaborationPostSteeringResult['receipt'];

export interface SystemListDirectoriesResult {
  currentPath: string;
  parentPath?: string;
  roots: string[];
  directories: Array<{ name: string; path: string }>;
}

export interface SystemPickDirectoryParams {
  initialPath?: string;
  title?: string;
}

export interface SystemPickDirectoryResult {
  path: string | null;
  cancelled: boolean;
}
export type TaskListResult = RpcMethodResult<'task.list'>;
export type TaskGetResult = RpcMethodResult<'task.get'>;
export type TaskCreateParams = RpcMethodParams<'task.create'> & Stage2CreateOptions;
export type TaskCreateResult = RpcMethodResult<'task.create'>;
export type TaskUpdateRoleBindingParams = RpcMethodParams<'task.updateRoleBinding'>;
export type TaskUpdateRoleBindingResult = RpcMethodResult<'task.updateRoleBinding'>;
export type TaskEventsResult = RpcMethodResult<'task.events'>;
export type TaskStage1RunParams = RpcMethodParams<'task.stage1.run'>;
export type TaskStage1RunResult = RpcMethodResult<'task.stage1.run'>;
export type TaskStage1ReviseParams = RpcMethodParams<'task.stage1.revise'>;
export type TaskStage1ReviseResult = RpcMethodResult<'task.stage1.revise'>;
export type TaskStage1FreezeParams = RpcMethodParams<'task.stage1.freeze'>;
export type TaskStage1FreezeResult = RpcMethodResult<'task.stage1.freeze'>;
export type TaskStage1ReopenParams = RpcMethodParams<'task.stage1.reopen'>;
export type TaskStage1ReopenResult = RpcMethodResult<'task.stage1.reopen'>;
export type TaskRunParams = RpcMethodParams<'task.run'>;
export type TaskRunResult = RpcMethodResult<'task.run'>;
export type TaskInterruptResult = RpcMethodResult<'task.interrupt'>;
export type TaskRecoverResult = RpcMethodResult<'task.recover'>;
export type TaskSteerParams = RpcMethodParams<'task.steer'>;
export type TaskSteerResult = RpcMethodResult<'task.steer'>;
export type HumanRespondAssistanceParams = RpcMethodParams<'human.respondAssistance'>;
export type HumanRespondAssistanceResult = RpcMethodResult<'human.respondAssistance'>;
export type TaskStage2BranchesResult = RpcMethodResult<'task.stage2.branches'>;
export type Stage2BranchSummary = TaskStage2BranchesResult['branches'][number];
export type TaskStage2DiffResult = RpcMethodResult<'task.stage2.diff'>;
export type TaskStage2FileDiffParams = RpcMethodParams<'task.stage2.fileDiff'>;
export type TaskStage2FileDiffResult = RpcMethodResult<'task.stage2.fileDiff'>;
export type Stage2FileDiffEntry = TaskStage2FileDiffResult['files'][number];
export type Stage2FileDiffStatus = Stage2FileDiffEntry['status'];
export type Stage2SingleFileDiff = NonNullable<TaskStage2FileDiffResult['fileDiff']>;
export type TaskFsListDirParams = RpcMethodParams<'task.fs.listDir'>;
export type TaskFsListDirResult = RpcMethodResult<'task.fs.listDir'>;
export type TaskFsDirEntry = TaskFsListDirResult['entries'][number];
export type TaskFileCategory = TaskFsDirEntry['category'];
export type TaskFsSearchFilesParams = RpcMethodParams<'task.fs.searchFiles'>;
export type TaskFsSearchFilesResult = RpcMethodResult<'task.fs.searchFiles'>;
export type TaskFsSearchFileEntry = TaskFsSearchFilesResult['files'][number];
export type TaskFsSearchScope = TaskFsSearchFilesResult['scope'];
export type TaskFsReadFileParams = RpcMethodParams<'task.fs.readFile'>;
export type TaskFsReadFileResult = RpcMethodResult<'task.fs.readFile'>;
export type TaskFileLanguage = TaskFsReadFileResult['language'];
export type TaskFsWriteFileParams = RpcMethodParams<'task.fs.writeFile'>;
export type TaskFsWriteFileResult = RpcMethodResult<'task.fs.writeFile'>;
export type TaskStage2StateResult = RpcMethodResult<'task.stage2.state'> & {
  publicSnapshot?: Stage2PublicSnapshot;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Safely extract `Stage2PublicSnapshot` from `task.stage2.state` RPC responses,
 * supporting both top-level `res.publicSnapshot` and nested `res.strategyState.publicSnapshot`.
 */
export function extractStage2PublicSnapshot(
  res?: TaskStage2StateResult | null,
): Stage2PublicSnapshot | undefined {
  if (!res || !isRecord(res)) return undefined;
  const strategyState = isRecord(res.strategyState) ? res.strategyState : undefined;
  const raw = isRecord(res.publicSnapshot)
    ? res.publicSnapshot
    : strategyState && isRecord(strategyState.publicSnapshot)
      ? strategyState.publicSnapshot
      : undefined;
  if (!raw) return undefined;

  const snapshot: Stage2PublicSnapshot = {};
  if (typeof raw.strategyId === 'string' && raw.strategyId.trim()) {
    snapshot.strategyId = raw.strategyId;
  }
  if (typeof raw.activeBranchId === 'string' && raw.activeBranchId.trim()) {
    snapshot.activeBranchId = raw.activeBranchId;
  }
  if (Array.isArray(raw.branches)) {
    const branches = raw.branches.filter(
      (b): b is Stage2PublicBranchSnapshot =>
        isRecord(b) && typeof b.branchId === 'string' && typeof b.status === 'string',
    );
    if (branches.length > 0) snapshot.branches = branches;
  }
  if (isRecord(raw.rungStats) && typeof raw.rungStats.rung0Attempted === 'number') {
    snapshot.rungStats = raw.rungStats as unknown as FidelityRungStats;
  }
  if (Array.isArray(raw.deadEnds)) {
    const deadEnds = raw.deadEnds.filter(
      (d): d is Stage2PublicDeadEnd =>
        isRecord(d) && typeof d.direction === 'string' && typeof d.reason === 'string',
    );
    if (deadEnds.length > 0) snapshot.deadEnds = deadEnds;
  }
  if (Array.isArray(raw.dagNodes)) {
    const dagNodes = raw.dagNodes.filter(
      (n): n is Stage2PublicDagNode =>
        isRecord(n) &&
        typeof n.id === 'string' &&
        typeof n.title === 'string' &&
        typeof n.status === 'string',
    );
    if (dagNodes.length > 0) snapshot.dagNodes = dagNodes;
  }
  if (isRecord(raw.campaign) && typeof raw.campaign.campaignId === 'string') {
    snapshot.campaign = raw.campaign as unknown as CampaignState;
  }
  if (
    isRecord(raw.m0Status) &&
    typeof raw.m0Status.frozen === 'boolean' &&
    typeof raw.m0Status.version === 'number' &&
    typeof raw.m0Status.audited === 'boolean'
  ) {
    snapshot.m0Status = raw.m0Status as unknown as NonNullable<Stage2PublicSnapshot['m0Status']>;
  }
  if (isRecord(raw.refInspection) && typeof raw.refInspection.verdict === 'string') {
    snapshot.refInspection = raw.refInspection as unknown as BinaryInspectionResult;
  }
  if (
    isRecord(raw.monitorStatus) &&
    typeof raw.monitorStatus.verdict === 'string' &&
    Array.isArray(raw.monitorStatus.checkedProfiles)
  ) {
    snapshot.monitorStatus =
      raw.monitorStatus as unknown as NonNullable<Stage2PublicSnapshot['monitorStatus']>;
  }
  if (Array.isArray(raw.triageHistory)) {
    const triageHistory = raw.triageHistory.filter(
      (t): t is Stage2PublicTriageEntry =>
        isRecord(t) &&
        typeof t.round === 'number' &&
        typeof t.branchId === 'string' &&
        typeof t.failureClass === 'string' &&
        typeof t.action === 'string' &&
        typeof t.summary === 'string',
    );
    if (triageHistory.length > 0) snapshot.triageHistory = triageHistory;
  }

  return Object.keys(snapshot).length > 0 ? snapshot : undefined;
}
export type TaskDeliveryInspectResult = RpcMethodResult<'task.delivery.inspect'>;
export type TaskDeliveryExportParams = RpcMethodParams<'task.delivery.export'>;
export type TaskDeliveryExportResult = RpcMethodResult<'task.delivery.export'>;
export type SessionListResult = RpcMethodResult<'session.list'>;
export type ManagedSessionRecord = SessionListResult['sessions'][number];
export type SessionGetTranscriptParams = RpcMethodParams<'session.getTranscript'>;
export type SessionGetTranscriptResult = RpcMethodResult<'session.getTranscript'>;
export type SessionSendMessageParams = RpcMethodParams<'session.sendMessage'>;
export type SessionSendMessageResult = RpcMethodResult<'session.sendMessage'>;
export type SessionSteerParams = RpcMethodParams<'session.steer'>;
export type SessionSteerResult = RpcMethodResult<'session.steer'>;
export type SessionAbortParams = RpcMethodParams<'session.abort'>;
export type SessionAbortResult = RpcMethodResult<'session.abort'>;
export type SessionRespondRequestParams = RpcMethodParams<'session.respondRequest'>;
export type SessionRespondRequestResult = RpcMethodResult<'session.respondRequest'>;
export type SessionHandoffToUserResult = RpcMethodResult<'session.handoffToUser'>;
export type SessionReclaimFromUserResult = RpcMethodResult<'session.reclaimFromUser'>;
export type SessionStreamNotification = Extract<
  DaemonNotification,
  { method: 'event.session_stream' }
>;
export type RagQueryParams = RpcMethodParams<'rag.query'>;
export type RagQueryResult = RpcMethodResult<'rag.query'>;
export type RagStatsResult = RpcMethodResult<'rag.stats'>;
export type CoordinatorListBriefingsResult = RpcMethodResult<'coordinator.listBriefings'>;
export type CoordinatorRequestBriefingParams = RpcMethodParams<'coordinator.requestBriefing'>;
export type CoordinatorRequestBriefingResult = RpcMethodResult<'coordinator.requestBriefing'>;
export type SubscribeTaskResult = RpcMethodResult<'subscribe.task'>;
export type UnsubscribeTaskResult = RpcMethodResult<'unsubscribe.task'>;

interface PendingRpcCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

const WS_OPEN = 1;

export function normalizeDaemonUrls(rawUrl: string): { httpUrl: string; wsUrl: string } {
  const trimmed = (rawUrl || 'http://127.0.0.1:4210').trim().replace(/\/+$/, '');
  const withScheme = /^[a-z]+:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  const parsed = new URL(withScheme);

  if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
    const httpProto = parsed.protocol === 'wss:' ? 'https:' : 'http:';
    const baseOrigin = `${httpProto}//${parsed.host}`;
    const wsPath = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '/ws';
    return {
      httpUrl: baseOrigin,
      wsUrl: `${parsed.protocol}//${parsed.host}${wsPath}`,
    };
  }

  const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  const basePath = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
  return {
    httpUrl: `${parsed.protocol}//${parsed.host}${basePath}`,
    wsUrl: `${wsProto}//${parsed.host}${basePath}/ws`,
  };
}

function decodeWsMessageData(data: unknown): string {
  if (typeof data === 'string') {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(data);
  }
  if (Array.isArray(data)) {
    return data.map((part) => decodeWsMessageData(part)).join('');
  }
  return String(data ?? '');
}

/**
 * Strongly-typed JSON-RPC 2.0 WebSocket + HTTP client for MultiOps Daemon (`multiopsd`).
 * Works identically in Electron/browser (`globalThis.WebSocket`) and Node tests (`ws`).
 */
export class MultiOpsRpcClient {
  private httpUrl: string;
  private wsUrl: string;
  private readonly wsCtor?: WebSocketConstructor;
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly autoReconnect: boolean;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;

  private ws: WebSocketLike | null = null;
  private connectPromise: Promise<void> | null = null;
  private connectionState: ConnectionState = 'disconnected';
  private intentionalClose = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  private nextId = 1;
  private readonly pending = new Map<number, PendingRpcCall>();
  private readonly taskLastSeq = new Map<string, number>();

  private readonly notificationListeners = new Set<(notif: DaemonNotification) => void>();
  private readonly stateListeners = new Set<(state: ConnectionState) => void>();

  constructor(options: MultiOpsRpcClientOptions = {}) {
    const urls = normalizeDaemonUrls(options.baseUrl ?? 'http://127.0.0.1:4210');
    this.httpUrl = urls.httpUrl;
    this.wsUrl = urls.wsUrl;
    this.wsCtor = options.WebSocketCtor ?? (globalThis.WebSocket as unknown as WebSocketConstructor | undefined);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.requestTimeoutMs = options.requestTimeoutMs ?? 45_000;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000;
    this.autoReconnect = options.autoReconnect ?? true;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 400;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 12_000;
  }

  getHttpUrl(): string {
    return this.httpUrl;
  }

  getWsUrl(): string {
    return this.wsUrl;
  }

  getConnectionState(): ConnectionState {
    return this.connectionState;
  }

  getTaskLastSeq(taskId: string): number {
    return this.taskLastSeq.get(taskId) ?? 0;
  }

  getTrackedSubscriptions(): ReadonlyMap<string, number> {
    return this.taskLastSeq;
  }

  onNotification(listener: (notif: DaemonNotification) => void): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  onConnectionStateChange(listener: (state: ConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  async setBaseUrl(newBaseUrl: string): Promise<void> {
    const urls = normalizeDaemonUrls(newBaseUrl);
    if (urls.httpUrl === this.httpUrl && urls.wsUrl === this.wsUrl) {
      return;
    }
    this.disconnect();
    this.httpUrl = urls.httpUrl;
    this.wsUrl = urls.wsUrl;
    this.taskLastSeq.clear();
  }

  private setConnectionState(next: ConnectionState): void {
    if (this.connectionState === next) {
      return;
    }
    this.connectionState = next;
    for (const listener of this.stateListeners) {
      try {
        listener(next);
      } catch {
        // Isolate subscriber listener errors
      }
    }
  }

  async connect(): Promise<void> {
    if (this.ws && this.ws.readyState === WS_OPEN) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    const WsCtor = this.wsCtor;
    if (!WsCtor) {
      throw new Error('No WebSocket implementation available in current runtime');
    }

    this.intentionalClose = false;
    this.clearReconnectTimer();
    this.setConnectionState(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

    this.connectPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = new WsCtor(this.wsUrl);
      this.ws = ws;

      const onOpen = () => {
        if (this.ws !== ws) {
          return;
        }
        this.connectPromise = null;
        this.reconnectAttempt = 0;
        this.setConnectionState('connected');
        this.startHeartbeat();
        settled = true;
        resolve();
        void this.resubscribeAllTrackedTasks();
      };

      const onMessage = (ev: unknown) => {
        if (this.ws !== ws) {
          return;
        }
        const payload =
          typeof ev === 'object' && ev !== null && 'data' in ev
            ? (ev as { data: unknown }).data
            : ev;
        this.handleRawWsMessage(decodeWsMessageData(payload));
      };

      const onError = (ev: unknown) => {
        if (!settled) {
          settled = true;
          this.connectPromise = null;
          const errMsg =
            typeof ev === 'object' && ev !== null && 'message' in ev
              ? String((ev as { message: unknown }).message)
              : `WebSocket connection failed (${this.wsUrl})`;
          reject(new Error(errMsg));
        }
      };

      const onClose = () => {
        if (this.ws !== ws) {
          return;
        }
        this.stopHeartbeat();
        this.ws = null;
        this.connectPromise = null;
        this.rejectAllPending(new Error('WebSocket connection closed'));

        if (!settled) {
          settled = true;
          reject(new Error(`WebSocket closed before opening (${this.wsUrl})`));
        }

        if (this.intentionalClose) {
          this.setConnectionState('disconnected');
        } else {
          this.scheduleReconnect();
        }
      };

      ws.addEventListener('open', onOpen);
      ws.addEventListener('message', onMessage);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);
    });

    return this.connectPromise;
  }

  disconnect(): void {
    this.intentionalClose = true;
    this.clearReconnectTimer();
    this.stopHeartbeat();
    this.connectPromise = null;

    const currentWs = this.ws;
    this.ws = null;
    if (currentWs) {
      try {
        currentWs.close(1000, 'Client disconnected');
      } catch {
        // Ignore close errors
      }
    }
    this.rejectAllPending(new Error('Client disconnected'));
    this.setConnectionState('disconnected');
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    if (this.heartbeatIntervalMs <= 0) {
      return;
    }
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WS_OPEN) {
        return;
      }
      void this.callWs(RPC_METHODS.SYSTEM_HEALTH, undefined, Math.min(5000, this.requestTimeoutMs)).catch(
        () => {
          // Force close to trigger reconnect when heartbeat fails
          if (this.ws && !this.intentionalClose) {
            try {
              this.ws.close(4000, 'Heartbeat timeout');
            } catch {
              // Ignore
            }
          }
        },
      );
    }, this.heartbeatIntervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (!this.autoReconnect || this.intentionalClose) {
      this.setConnectionState('disconnected');
      return;
    }
    this.clearReconnectTimer();
    this.setConnectionState('reconnecting');
    const delay = Math.min(
      this.reconnectMaxDelayMs,
      this.reconnectBaseDelayMs * Math.pow(2, this.reconnectAttempt),
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.intentionalClose) {
        return;
      }
      void this.connect().catch(() => {
        if (!this.intentionalClose) {
          this.scheduleReconnect();
        }
      });
    }, delay);
  }

  private async resubscribeAllTrackedTasks(): Promise<void> {
    const entries = Array.from(this.taskLastSeq.entries());
    for (const [taskId, lastSeq] of entries) {
      try {
        await this.callWs(RPC_METHODS.SUBSCRIBE_TASK, { taskId, afterSeq: lastSeq });
      } catch {
        // Keep tracked entry so future reconnects can retry
      }
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      if (entry.timer !== undefined) {
        clearTimeout(entry.timer);
      }
      this.pending.delete(id);
      entry.reject(err);
    }
  }

  private handleRawWsMessage(text: string): void {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }

    if ('id' in parsed && parsed.id !== undefined && parsed.id !== null) {
      const id = parsed.id as number;
      const entry = this.pending.get(id);
      if (!entry) {
        return;
      }
      this.pending.delete(id);
      if (entry.timer !== undefined) {
        clearTimeout(entry.timer);
      }

      if ('error' in parsed && parsed.error && typeof parsed.error === 'object') {
        const errObj = parsed.error as { code?: number; message?: string; data?: unknown };
        entry.reject(
          new RpcClientError(
            errObj.code ?? -32603,
            errObj.message ?? 'Unknown JSON-RPC error',
            errObj.data,
          ),
        );
      } else {
        entry.resolve(parsed.result);
      }
      return;
    }

    if ('method' in parsed && typeof parsed.method === 'string') {
      const notif = parsed as unknown as DaemonNotification;
      if (notif.method === NOTIFICATION_METHODS.EVENT_WORKFLOW) {
        const { taskId, envelope } = notif.params;
        const prevSeq = this.taskLastSeq.get(taskId) ?? 0;
        if (envelope.seq <= prevSeq) {
          return;
        }
        this.taskLastSeq.set(taskId, envelope.seq);
      }
      for (const listener of this.notificationListeners) {
        try {
          listener(notif);
        } catch {
          // Isolate listener errors
        }
      }
    }
  }

  async callWs<M extends RpcMethod>(
    method: M,
    params?: RpcMethodParams<M>,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<RpcMethodResult<M>> {
    if (!this.ws || this.ws.readyState !== WS_OPEN) {
      await this.connect();
    }
    const ws = this.ws;
    if (!ws || ws.readyState !== WS_OPEN) {
      throw new Error(`WebSocket is not open (${this.wsUrl})`);
    }

    const id = this.nextId++;
    return new Promise<RpcMethodResult<M>>((resolve, reject) => {
      // timeoutMs <= 0 disables the client-side deadline (agent turns can run indefinitely).
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`RPC call "${method}" timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : undefined;

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        ...(timer !== undefined ? { timer } : {}),
      });

      try {
        ws.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            method,
            ...(params !== undefined ? { params } : {}),
          }),
        );
      } catch (err) {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async callHttp<M extends RpcMethod>(
    method: M,
    params?: RpcMethodParams<M>,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<RpcMethodResult<M>> {
    const id = this.nextId++;
    const timeoutEnabled = timeoutMs > 0;
    const controller = timeoutEnabled ? new AbortController() : undefined;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;

    try {
      const res = await this.fetchImpl(`${this.httpUrl}/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        }),
        ...(controller ? { signal: controller.signal } : {}),
      });

      const body = (await res.json()) as {
        result?: RpcMethodResult<M>;
        error?: { code?: number; message?: string; data?: unknown };
      };

      if (body.error) {
        throw new RpcClientError(
          body.error.code ?? -32603,
          body.error.message ?? `HTTP RPC failed (${res.status})`,
          body.error.data,
        );
      }
      if (!res.ok) {
        throw new Error(`HTTP RPC returned status ${res.status}`);
      }
      return body.result as RpcMethodResult<M>;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  async call<M extends RpcMethod>(
    method: M,
    params?: RpcMethodParams<M>,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<RpcMethodResult<M>> {
    if (this.ws && this.ws.readyState === WS_OPEN) {
      return this.callWs(method, params, timeoutMs);
    }
    if (method === RPC_METHODS.SUBSCRIBE_TASK || method === RPC_METHODS.UNSUBSCRIBE_TASK) {
      return this.callWs(method, params, timeoutMs);
    }
    return this.callHttp(method, params, timeoutMs);
  }

  async fetchHealth(timeoutMs = 5000): Promise<SystemHealthResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.httpUrl}/health`, {
        method: 'GET',
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Health check failed with HTTP ${res.status}`);
      }
      return (await res.json()) as SystemHealthResult;
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------------------------------------------------------------------------
  // Strongly-Typed RPC Methods
  // ---------------------------------------------------------------------------

  systemHealth(): Promise<SystemHealthResult> {
    return this.call(RPC_METHODS.SYSTEM_HEALTH);
  }

  systemInfo(): Promise<SystemInfoResult> {
    return this.call(RPC_METHODS.SYSTEM_INFO);
  }

  refreshHarnesses(): Promise<RpcMethodResult<'system.refreshHarnesses'>> {
    return this.call(RPC_METHODS.SYSTEM_REFRESH_HARNESSES);
  }

  listDirectories(path?: string): Promise<SystemListDirectoriesResult> {
    return this.call(
      RPC_METHODS.SYSTEM_LIST_DIRECTORIES,
      path !== undefined ? { path } : {},
    );
  }

  pickDirectory(
    params: SystemPickDirectoryParams = {},
  ): Promise<SystemPickDirectoryResult> {
    return this.call(
      RPC_METHODS.SYSTEM_PICK_DIRECTORY,
      params,
      Math.max(this.requestTimeoutMs, 180_000),
    );
  }

  listHardwareMechanisms(params: {
    status?: 'candidate' | 'certified' | 'quarantined';
  } = {}): Promise<{ mechanisms: HardwareMechanismEntry[] }> {
    return this.call(RPC_METHODS.RAG_MECHANISMS_LIST, params);
  }

  overrideHardwareMechanism(params: {
    id: string;
    status: 'certified' | 'quarantined';
    reason: string;
    reviewer?: 'llm' | 'human';
  }): Promise<{ mechanism: HardwareMechanismEntry }> {
    return this.call(RPC_METHODS.RAG_MECHANISMS_OVERRIDE, params);
  }

  listTasks(): Promise<TaskListResult> {
    return this.call(RPC_METHODS.TASK_LIST);
  }

  getTask(taskId: string): Promise<TaskGetResult> {
    return this.call(RPC_METHODS.TASK_GET, { taskId });
  }

  createTask(params: TaskCreateParams): Promise<TaskCreateResult> {
    return this.call(RPC_METHODS.TASK_CREATE, params);
  }

  updateRoleBinding(
    params: TaskUpdateRoleBindingParams,
  ): Promise<TaskUpdateRoleBindingResult> {
    return this.call(RPC_METHODS.TASK_UPDATE_ROLE_BINDING, params);
  }

  listAgentComms(
    taskId: string,
    afterSeq = 0,
  ): Promise<{ messages: AgentCommsMessage[] }> {
    return this.call(RPC_METHODS.TASK_COMMS_LIST, { taskId, afterSeq });
  }

  sendAgentComms(params: {
    taskId: string;
    toRole: string;
    kind?: AgentCommsKind;
    subject: string;
    body: string;
    branchId?: string;
    replyToId?: string;
  }): Promise<{ message: AgentCommsMessage }> {
    return this.call(RPC_METHODS.TASK_COMMS_SEND, params);
  }

  collaborationSnapshot(
    params: TaskCollaborationSnapshotParams,
  ): Promise<TaskCollaborationSnapshotResult> {
    return this.call(RPC_METHODS.TASK_COLLABORATION_SNAPSHOT, params);
  }

  collaborationList(params: TaskCollaborationListParams): Promise<TaskCollaborationListResult> {
    return this.call(RPC_METHODS.TASK_COLLABORATION_LIST, params);
  }

  collaborationSend(params: TaskCollaborationSendParams): Promise<TaskCollaborationSendResult> {
    return this.call(RPC_METHODS.TASK_COLLABORATION_SEND, params);
  }

  collaborationArtifact(
    params: TaskCollaborationArtifactParams,
  ): Promise<TaskCollaborationArtifactResult> {
    return this.call(
      RPC_METHODS.TASK_COLLABORATION_ARTIFACT,
      params,
      Math.max(this.requestTimeoutMs, 60_000),
    );
  }

  collaborationInteractions(
    params: TaskCollaborationInteractionsParams,
  ): Promise<TaskCollaborationInteractionsResult> {
    return this.call(RPC_METHODS.TASK_COLLABORATION_INTERACTIONS, params);
  }

  collaborationAnswerQuestion(
    params: TaskCollaborationAnswerQuestionParams,
  ): Promise<TaskCollaborationAnswerQuestionResult> {
    return this.call(RPC_METHODS.TASK_COLLABORATION_ANSWER_QUESTION, params);
  }

  collaborationResolveGate(
    params: TaskCollaborationResolveGateParams,
  ): Promise<TaskCollaborationResolveGateResult> {
    return this.call(RPC_METHODS.TASK_COLLABORATION_RESOLVE_GATE, params);
  }

  collaborationPostSteering(
    params: TaskCollaborationPostSteeringParams,
  ): Promise<TaskCollaborationPostSteeringResult> {
    return this.call(RPC_METHODS.TASK_COLLABORATION_POST_STEERING, params);
  }

  getTaskEvents(taskId: string, afterSeq = 0, limit?: number): Promise<TaskEventsResult> {
    return this.call(RPC_METHODS.TASK_EVENTS, {
      taskId,
      afterSeq,
      ...(limit !== undefined ? { limit } : {}),
    });
  }

  runStage1(params: TaskStage1RunParams): Promise<TaskStage1RunResult> {
    return this.call(RPC_METHODS.TASK_STAGE1_RUN, params, 0);
  }

  reviseStage1(params: TaskStage1ReviseParams): Promise<TaskStage1ReviseResult> {
    return this.call(RPC_METHODS.TASK_STAGE1_REVISE, params, 0);
  }

  freezeStage1(params: TaskStage1FreezeParams): Promise<TaskStage1FreezeResult> {
    return this.call(RPC_METHODS.TASK_STAGE1_FREEZE, params, 0);
  }

  reopenStage1(params: TaskStage1ReopenParams): Promise<TaskStage1ReopenResult> {
    return this.call(RPC_METHODS.TASK_STAGE1_REOPEN, params, 0);
  }

  runTask(params: TaskRunParams): Promise<TaskRunResult> {
    return this.call(RPC_METHODS.TASK_RUN, params);
  }

  interruptTask(taskId: string, reason?: string): Promise<TaskInterruptResult> {
    return this.call(RPC_METHODS.TASK_INTERRUPT, {
      taskId,
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  recoverTask(taskId: string, autoResume?: boolean): Promise<TaskRecoverResult> {
    return this.call(RPC_METHODS.TASK_RECOVER, {
      taskId,
      ...(autoResume !== undefined ? { autoResume } : {}),
    });
  }

  steerTask(params: TaskSteerParams): Promise<TaskSteerResult> {
    return this.call(RPC_METHODS.TASK_STEER, params);
  }

  listBranches(taskId: string): Promise<TaskStage2BranchesResult> {
    return this.call(RPC_METHODS.TASK_STAGE2_BRANCHES, { taskId });
  }

  diffCandidates(taskId: string, baseRef: string, targetRef: string): Promise<TaskStage2DiffResult> {
    return this.call(RPC_METHODS.TASK_STAGE2_DIFF, { taskId, baseRef, targetRef });
  }

  getStage2FileDiff(params: TaskStage2FileDiffParams): Promise<TaskStage2FileDiffResult> {
    return this.call(RPC_METHODS.TASK_STAGE2_FILE_DIFF, params);
  }

  listTaskDir(taskId: string, relPath = ''): Promise<TaskFsListDirResult> {
    return this.call(RPC_METHODS.TASK_FS_LIST_DIR, { taskId, relPath });
  }

  searchTaskFiles(params: TaskFsSearchFilesParams): Promise<TaskFsSearchFilesResult> {
    return this.call(RPC_METHODS.TASK_FS_SEARCH_FILES, params);
  }

  readTaskFile(params: TaskFsReadFileParams): Promise<TaskFsReadFileResult> {
    return this.call(RPC_METHODS.TASK_FS_READ_FILE, params);
  }

  writeTaskFile(params: TaskFsWriteFileParams): Promise<TaskFsWriteFileResult> {
    return this.call(RPC_METHODS.TASK_FS_WRITE_FILE, params);
  }

  getStage2State(taskId: string): Promise<TaskStage2StateResult> {
    return this.call(RPC_METHODS.TASK_STAGE2_STATE, { taskId });
  }

  inspectDelivery(taskId: string): Promise<TaskDeliveryInspectResult> {
    return this.call(RPC_METHODS.TASK_DELIVERY_INSPECT, { taskId });
  }

  exportDelivery(params: TaskDeliveryExportParams): Promise<TaskDeliveryExportResult> {
    return this.call(RPC_METHODS.TASK_DELIVERY_EXPORT, params);
  }

  listSessions(taskId?: string): Promise<SessionListResult> {
    return this.call(RPC_METHODS.SESSION_LIST, taskId ? { taskId } : {});
  }

  getSessionTranscript(params: SessionGetTranscriptParams): Promise<SessionGetTranscriptResult> {
    return this.call(RPC_METHODS.SESSION_GET_TRANSCRIPT, params);
  }

  sendSessionMessage(params: SessionSendMessageParams): Promise<SessionSendMessageResult> {
    return this.call(RPC_METHODS.SESSION_SEND_MESSAGE, params, 0);
  }

  steerSession(params: SessionSteerParams): Promise<SessionSteerResult> {
    return this.call(RPC_METHODS.SESSION_STEER, params);
  }

  abortSession(params: SessionAbortParams): Promise<SessionAbortResult> {
    return this.call(RPC_METHODS.SESSION_ABORT, params);
  }

  respondSessionRequest(
    params: SessionRespondRequestParams,
  ): Promise<SessionRespondRequestResult> {
    return this.call(RPC_METHODS.SESSION_RESPOND_REQUEST, params);
  }

  handoffSessionToUser(dispatchId: string): Promise<SessionHandoffToUserResult> {
    return this.call(RPC_METHODS.SESSION_HANDOFF_TO_USER, { dispatchId });
  }

  reclaimSessionFromUser(dispatchId: string): Promise<SessionReclaimFromUserResult> {
    return this.call(RPC_METHODS.SESSION_RECLAIM_FROM_USER, { dispatchId });
  }

  queryRag(params: RagQueryParams): Promise<RagQueryResult> {
    return this.call(RPC_METHODS.RAG_QUERY, params);
  }

  ragStats(): Promise<RagStatsResult> {
    return this.call(RPC_METHODS.RAG_STATS);
  }

  respondAssistance(params: HumanRespondAssistanceParams): Promise<HumanRespondAssistanceResult> {
    return this.call(RPC_METHODS.HUMAN_RESPOND_ASSISTANCE, params);
  }

  listCoordinatorBriefings(taskId: string): Promise<CoordinatorListBriefingsResult> {
    return this.call(RPC_METHODS.COORDINATOR_LIST_BRIEFINGS, { taskId });
  }

  requestCoordinatorBriefing(
    taskId: string,
    question?: string,
  ): Promise<CoordinatorRequestBriefingResult> {
    return this.call(
      RPC_METHODS.COORDINATOR_REQUEST_BRIEFING,
      {
        taskId,
        ...(question !== undefined && question.trim().length > 0
          ? { question: question.trim() }
          : {}),
      },
      0,
    );
  }

  meshSnapshot(
    projectId: string,
    options: { afterSeq?: number; limit?: number } = {},
  ): Promise<MeshSnapshotResult> {
    return this.call(RPC_METHODS.MESH_SNAPSHOT, {
      projectId,
      ...(options.afterSeq !== undefined ? { afterSeq: options.afterSeq } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    });
  }

  meshRoster(projectId: string): Promise<MeshRosterResult> {
    return this.call(RPC_METHODS.MESH_ROSTER, { projectId });
  }

  meshPost(params: MeshPostParams): Promise<MeshPostResult> {
    return this.call(RPC_METHODS.MESH_POST, params);
  }

  meshSpawnMember(params: MeshMemberSpawnParams): Promise<MeshMemberSpawnResult> {
    return this.call(RPC_METHODS.MESH_MEMBER_SPAWN, params);
  }

  meshStopMember(params: MeshMemberStopParams): Promise<MeshMemberStopResult> {
    return this.call(RPC_METHODS.MESH_MEMBER_STOP, params);
  }

  meshUpdateMember(params: MeshMemberUpdateParams): Promise<MeshMemberUpdateResult> {
    return this.call(RPC_METHODS.MESH_MEMBER_UPDATE, params);
  }

  meshExtendRouter(params: MeshRouterExtendParams): Promise<MeshRouterExtendResult> {
    return this.call(RPC_METHODS.MESH_ROUTER_EXTEND, params);
  }

  meshPause(projectId: string, reason?: string): Promise<MeshPauseResult> {
    return this.call(RPC_METHODS.MESH_PAUSE, {
      projectId,
      ...(reason !== undefined && reason.length > 0 ? { reason } : {}),
    });
  }

  meshResume(projectId: string): Promise<MeshResumeResult> {
    return this.call(RPC_METHODS.MESH_RESUME, { projectId });
  }

  async subscribeTask(taskId: string, afterSeq?: number): Promise<SubscribeTaskResult> {
    const seq = afterSeq ?? this.taskLastSeq.get(taskId) ?? 0;
    this.taskLastSeq.set(taskId, seq);
    return this.callWs(RPC_METHODS.SUBSCRIBE_TASK, { taskId, afterSeq: seq });
  }

  async unsubscribeTask(taskId: string): Promise<UnsubscribeTaskResult> {
    this.taskLastSeq.delete(taskId);
    if (!this.ws || this.ws.readyState !== WS_OPEN) {
      return { unsubscribed: false, taskId };
    }
    return this.callWs(RPC_METHODS.UNSUBSCRIBE_TASK, { taskId });
  }
}
