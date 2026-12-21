import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  BudgetTracker,
  MeteredToolchainService,
  type AscendToolchainPort,
  type HttpMcpRelayServer,
  type NpuDeviceLeaseManager,
} from '@multiops/ascend-toolchain';
import {
  isTerminalState,
  RefactorExperienceDraftSchema,
  AgentCommsMessageSchema,
  Stage2CoordinatorFeedbackEventSchema,
  TaskCheckpointSchema,
  TaskMetaSchema,
  type AgentCommsMessage,
  type BudgetLimit,
  type BudgetSnapshot,
  type BudgetUsage,
  type EnvironmentFingerprint,
  type OutboxEntry,
  type RefactorExperienceDraft,
  type AntiPatternDraft,
  type RejectionDiagnostic,
  type StandardAgentEvent,
  type Stage2CoordinatorFeedbackCategory,
  type Stage2CoordinatorFeedbackEvent,
  type TaskCheckpoint,
  type TaskLifecycleState,
  type TaskMeta,
  type WorkflowEventEnvelope,
  type WorkflowEventType,
} from '@multiops/contracts';
import type { LocalHybridRagEngine } from '@multiops/rag-engine';
import {
  DesignStageRunner,
  DRAFT_FILENAME,
  Stage1DesignDraftSchema,
  type DesignDraftResult,
  type DesignStageRunnerOptions,
  type Stage1ConfirmOverrides,
  type Stage1DesignDraft,
  type Stage1HumanFeedback,
  type Stage1RagPort,
} from '@multiops/stage1-design';
import {
  Stage2OutcomeSchema,
  resolveStage2Config,
  type AgentHarnessInstance,
  type AgentHarnessRegistry,
  type HumanAssistanceRequest,
  type HumanAssistanceResponse,
  type HumanSteeringAnnotation,
  type HumanSteeringMessage,
  type Stage2Outcome,
  type Stage2StrategyPlugin,
  type Stage2StrategyRegistry,
} from '@multiops/stage2-spi';
import {
  Stage3VerificationRunner,
  VERIFICATION_REPORT_FILENAME,
  type Stage3RagPort,
  type Stage3VerificationResult,
} from '@multiops/stage3-verify';
import {
  loadFrozenSpec,
  readJsonFile,
  Stage2GitWorkspace,
  writeJsonAtomic,
  type CollaborationStore,
  type FreezeSpecResult,
  type TaskWorkspaceManager,
} from '@multiops/workspace-manager';
import { WorkflowEventHub, type WorkflowEventListener } from './event-bus.js';
import { createStage2HostContext } from './host-context-factory.js';
import { runForgeCampaign } from './campaign-runner.js';
import { StageSkillLoader } from './stage-skills.js';
import {
  EvalOutboxLedger,
  reconcileEvalOutbox,
  reconcileEvalUsage,
  startedEvalOperationIds,
} from './eval-ledger.js';
import { projectTaskJournal } from './task-journal.js';
import {
  buildOutboxEntry,
  findUnsettledProcessBoundEntries,
  InvalidStateTransitionError,
  projectLatestOutboxEntries,
  settleOutboxEntry,
  transitionState,
} from './state-machine.js';

const HOST_LATENCY_FILENAME = 'host_latency.json';

export interface HostLatencyState {
  baselineLatencyUs?: number;
  firstCandidateLatencyUs?: number;
  timingProtocolVersion?: string;
  primaryCaseId?: string;
  device?: string;
}

/**
 * Legacy baselines (no timing protocol marker or a different protocol) remain on disk for
 * historical display but must never become the denominator of a new-protocol measurement.
 */
export function compatibleLatencyBaseline(state: HostLatencyState): {
  baselineLatencyUs?: number;
  firstCandidateLatencyUs?: number;
} {
  if (state.timingProtocolVersion !== '2') {
    return {};
  }
  return {
    ...(state.baselineLatencyUs !== undefined
      ? { baselineLatencyUs: state.baselineLatencyUs }
      : {}),
    ...(state.firstCandidateLatencyUs !== undefined
      ? { firstCandidateLatencyUs: state.firstCandidateLatencyUs }
      : {}),
  };
}

interface PendingStage2CheckpointPayload {
  pendingCandidateId: string;
  pendingBranchId: string;
  pendingCandidateRef: string;
  pendingExperienceDraft?: RefactorExperienceDraft;
}

interface ActiveTaskExecution {
  taskId: string;
  abortController: AbortController;
  activeStrategy?: Stage2StrategyPlugin<unknown>;
  budgetTracker?: BudgetTracker;
  interruptReason?: string;
  completionPromise: Promise<void>;
}

export interface DurableWorkflowEngineDeps {
  workspaceManager: TaskWorkspaceManager;
  ragEngine: LocalHybridRagEngine;
  toolchainPort: AscendToolchainPort;
  leaseManager: NpuDeviceLeaseManager;
  strategyRegistry: Stage2StrategyRegistry;
  harnessRegistry: AgentHarnessRegistry;
  mcpRelayServer?: HttpMcpRelayServer;
  onHumanAssistanceRequest?: (req: HumanAssistanceRequest) => Promise<HumanAssistanceResponse>;
  onAgentMessage?: (taskId: string, message: AgentCommsMessage) => void;
  environmentDefaults?: Partial<EnvironmentFingerprint>;
  eventHub?: WorkflowEventHub;
  designRunnerOptions?: DesignStageRunnerOptions;
  /** Optional shared loader so daemon `system.info` and workflow dispatch see the same discovery. */
  stageSkillLoader?: StageSkillLoader;
  /**
   * Stage 2 v2 durable mailbox. When a store is provided for a task, the Stage 2
   * Leader/Student dispatch + report flow runs through `CollaborationStore`;
   * without it (or with `collaborationV2Enabled: false`) the strategy keeps the
   * legacy v1 JSONL mailbox.
   */
  collaborationStoreProvider?: (taskId: string) => CollaborationStore | undefined;
  collaborationV2Enabled?: boolean;
  /** Called after the engine writes to the shared store (daemon WS event pump hook). */
  onCollaborationActivity?: (
    taskId: string,
    info: { runId: string; operation: string },
  ) => void | Promise<void>;
  auditOnDeterministicFailure?: boolean;
  /** Legacy compatibility option; budgets are advisory and never arm wall-clock timers. */
  armWallClockTimer?: boolean;
  now?: () => number;
}

export interface RunStage1Options {
  timeoutMs?: number;
  maxAutoRepairRounds?: number;
  readOnlyPaths?: string[];
  modelOverride?: string;
  signal?: AbortSignal;
  /** Persisted to `task.json` before generating the draft when provided. */
  requirementPrompt?: string;
}

export interface RunWorkflowOptions {
  warmupRuns?: number;
  repeatRuns?: number;
  buildTimeoutMs?: number;
  auditTimeoutMs?: number;
  auditModelOverride?: string;
  signal?: AbortSignal;
}

export interface SteerStage2Input {
  instruction: string;
  branchId?: string;
  annotations?: HumanSteeringAnnotation[];
  messageId?: string;
  createdAt?: string;
}

export interface SteerStage2Result {
  delivered: boolean;
  message: HumanSteeringMessage;
  event: WorkflowEventEnvelope;
}

export interface RecoverTaskResult {
  checkpoint: TaskCheckpoint;
  recoveredToState: TaskLifecycleState;
  abortedOutboxEntries: OutboxEntry[];
}

export interface ReopenStage1Result {
  taskId: string;
  checkpoint: TaskCheckpoint;
  reopenedFromState: TaskLifecycleState;
  archivedDirs: string[];
  abortedOutboxEntryIds: string[];
}

export interface TaskSnapshot {
  taskId: string;
  state: TaskLifecycleState;
  stageRevision: number;
  taskMeta: TaskMeta;
  checkpoint: TaskCheckpoint;
  outbox: OutboxEntry[];
  events: WorkflowEventEnvelope[];
  isActive: boolean;
}

export interface ConfirmFreezeTaskResult extends FreezeSpecResult {
  checkpoint: TaskCheckpoint;
}

export interface BudgetStopSummary {
  schemaVersion: '1.0';
  taskId: string;
  operatorName: string;
  state: 'S8_BUDGET_STOP';
  deliveryMode: TaskMeta['config']['deliveryMode'];
  budgetLimit: BudgetLimit;
  budgetUsage: BudgetUsage;
  bestCandidateRef?: string;
  bestCandidate?: TaskCheckpoint['bestCandidate'];
  latestRejection?: RejectionDiagnostic;
  summary: string;
  archivedAt: string;
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === 'object' && err !== null && 'code' in err;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.stat(targetPath);
    return true;
  } catch (err) {
    if (isErrnoException(err) && err.code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

async function movePathWithRetry(sourcePath: string, destinationPath: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      await fs.rename(sourcePath, destinationPath);
      return;
    } catch (err) {
      lastError = err;
      if (isErrnoException(err) && err.code === 'EXDEV') {
        await fs.cp(sourcePath, destinationPath, { recursive: true, force: true });
        await fs.rm(sourcePath, { recursive: true, force: true });
        return;
      }
      const retryable =
        isErrnoException(err) &&
        (err.code === 'EBUSY' ||
          err.code === 'EPERM' ||
          err.code === 'EACCES' ||
          err.code === 'ENOTEMPTY');
      if (!retryable || attempt === 7) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  throw lastError;
}

export interface TaskAwareHarnessRegistry extends AgentHarnessRegistry {
  resolveForTaskRole?(taskMeta: TaskMeta, role: string): AgentHarnessInstance;
}

function resolveHarnessForRole(
  taskMeta: TaskMeta,
  harnessRegistry: AgentHarnessRegistry,
  role: string,
): AgentHarnessInstance {
  const taskAware = harnessRegistry as TaskAwareHarnessRegistry;
  if (typeof taskAware.resolveForTaskRole === 'function') {
    return taskAware.resolveForTaskRole(taskMeta, role);
  }
  const binding = taskMeta.config.roleBindings.find((b) => b.role === role);
  if (binding) {
    const instance = harnessRegistry.get(binding.instanceId);
    if (instance) {
      return instance;
    }
  }
  return harnessRegistry.resolveForRole(role);
}

/** Resolve an optional Stage 2 role without forcing strategies to bind unused roles. */
function tryResolveHarnessForRole(
  taskMeta: TaskMeta,
  harnessRegistry: AgentHarnessRegistry,
  role: string,
): AgentHarnessInstance | undefined {
  try {
    return resolveHarnessForRole(taskMeta, harnessRegistry, role);
  } catch {
    return undefined;
  }
}

function toBudgetUsage(snapshot: BudgetSnapshot): BudgetUsage {
  return {
    evalsUsed: snapshot.usedEvals,
    wallClockElapsedMs: snapshot.elapsedWallClockMs,
    branchesCreated: snapshot.branchesCreated,
  };
}

function parsePendingStage2Payload(raw: unknown): PendingStage2CheckpointPayload | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj['pendingCandidateRef'] !== 'string' || obj['pendingCandidateRef'].length === 0) {
    return undefined;
  }
  const parsedDraft =
    obj['pendingExperienceDraft'] !== undefined
      ? RefactorExperienceDraftSchema.safeParse(obj['pendingExperienceDraft'])
      : undefined;

  return {
    pendingCandidateId:
      typeof obj['pendingCandidateId'] === 'string' && obj['pendingCandidateId'].length > 0
        ? obj['pendingCandidateId']
        : 'candidate',
    pendingBranchId:
      typeof obj['pendingBranchId'] === 'string' && obj['pendingBranchId'].length > 0
        ? obj['pendingBranchId']
        : 'arch-0',
    pendingCandidateRef: obj['pendingCandidateRef'],
    ...(parsedDraft?.success ? { pendingExperienceDraft: parsedDraft.data } : {}),
  };
}

function inferStage2FeedbackCategory(
  text: string,
  fallback: Stage2CoordinatorFeedbackCategory = 'other',
): Stage2CoordinatorFeedbackCategory {
  const lower = text.toLowerCase();
  if (
    /(outputshapes|output_shapes|test[_\s-]?manifest|case[_\s-]?manifest|manifest|test[_\s-]?case|测试用例|输出形状)/.test(
      lower,
    )
  ) {
    return 'test_manifest';
  }
  if (
    /(spec|contract|frozen|shape mismatch|规格|契约|冻结)/.test(lower)
  ) {
    return 'spec_contract';
  }
  if (
    /(toolchain|bisheng|cann|compiler|compil|msopgen|ascendc|build error|链接|编译器|工具链)/.test(
      lower,
    )
  ) {
    return 'toolchain';
  }
  if (
    /(harness|session|agent.*(crash|fail|timeout)|provider|mcp|子代理|会话)/.test(lower)
  ) {
    return 'harness';
  }
  if (
    /(npu|device|lease|environment|enospc|disk|permission|环境|设备)/.test(lower)
  ) {
    return 'environment';
  }
  if (
    /(verif|sanitiz|accuracy|benchmark|correctness|eval|msprof|profil|golden|验证|精度|基准)/.test(
      lower,
    )
  ) {
    return 'verification';
  }
  if (/(blocked|block|strategy|stagnat|plateau|budget|卡死|阻塞)/.test(lower)) {
    return 'strategy_blocked';
  }
  return fallback;
}

function defaultFeedbackSuggestedActions(
  category: Stage2CoordinatorFeedbackCategory,
): string[] {
  if (category === 'spec_contract' || category === 'test_manifest') {
    return [
      '重新打开 Stage 1，按反馈修订规格契约/测试用例（例如显式补全 outputShapes）后重新冻结',
      '核对冻结规格与平台 case-manifest 生成规则后恢复 Stage 2',
    ];
  }
  if (
    category === 'toolchain' ||
    category === 'environment' ||
    category === 'harness'
  ) {
    return [
      '修复工具链/环境/Harness 问题后执行 task.recover 恢复 Stage 2',
      '若问题源于规格契约，重新打开 Stage 1 修订并重新冻结',
    ];
  }
  if (category === 'verification') {
    return [
      '检查验证器/基准测试与输出形状声明，必要时重新打开 Stage 1 修订规格并重新冻结',
      '若为平台缺陷，记录证据并在契约中规避后恢复 Stage 2',
    ];
  }
  return [
    '查看反馈详情并决定：修复环境后执行 task.recover，或重新打开 Stage 1 修订规格后重新冻结',
  ];
}

function createRuntimeCoordinatorFeedback(input: {
  taskId: string;
  stageRevision: number;
  summary: string;
  category?: Stage2CoordinatorFeedbackCategory;
  details?: string;
  branchId?: string;
  suggestedActions?: string[];
  fallbackCategory?: Stage2CoordinatorFeedbackCategory;
}): Stage2CoordinatorFeedbackEvent {
  const category =
    input.category ??
    inferStage2FeedbackCategory(
      `${input.summary}\n${input.details ?? ''}`,
      input.fallbackCategory ?? 'other',
    );
  const suggestedActions =
    input.suggestedActions && input.suggestedActions.length > 0
      ? input.suggestedActions
      : defaultFeedbackSuggestedActions(category);
  return Stage2CoordinatorFeedbackEventSchema.parse({
    kind: 'coordinator.feedback',
    feedbackId: `fb-rt-${input.taskId}-r${input.stageRevision}-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`,
    fromRole: 'stage2_runtime',
    category,
    summary: input.summary,
    ...(input.details !== undefined ? { details: input.details } : {}),
    ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
    blocking: true,
    suggestedActions,
    createdAt: new Date().toISOString(),
  });
}

/**
 * Durable L2 workflow orchestrator managing the S1-S8 lifecycle, transactional Outbox,
 * atomic checkpoints, cumulative budget B enforcement, incremental event streaming,
 * and crash recovery.
 */
export class DurableWorkflowEngine {
  readonly workspaceManager: TaskWorkspaceManager;
  readonly ragEngine: LocalHybridRagEngine;
  readonly toolchainPort: AscendToolchainPort;
  readonly leaseManager: NpuDeviceLeaseManager;
  readonly strategyRegistry: Stage2StrategyRegistry;
  readonly harnessRegistry: AgentHarnessRegistry;
  readonly eventHub: WorkflowEventHub;
  readonly stageSkillLoader: StageSkillLoader;

  private readonly mcpRelayServer?: HttpMcpRelayServer;
  private readonly onHumanAssistanceRequest?: (
    req: HumanAssistanceRequest,
  ) => Promise<HumanAssistanceResponse>;
  private readonly environmentDefaults?: Partial<EnvironmentFingerprint>;
  private readonly designRunner: DesignStageRunner;
  private readonly stage1RagBase?: Stage1RagPort;
  private readonly auditOnDeterministicFailure: boolean;
  private readonly now: () => number;
  private readonly onAgentMessage?: (taskId: string, message: AgentCommsMessage) => void;
  private readonly collaborationStoreProvider?: (taskId: string) => CollaborationStore | undefined;
  private readonly collaborationV2Enabled?: boolean;
  private readonly onCollaborationActivity?: (
    taskId: string,
    info: { runId: string; operation: string },
  ) => void | Promise<void>;

  private readonly activeTasks = new Map<string, ActiveTaskExecution>();

  constructor(deps: DurableWorkflowEngineDeps) {
    this.workspaceManager = deps.workspaceManager;
    this.ragEngine = deps.ragEngine;
    this.toolchainPort = deps.toolchainPort;
    this.leaseManager = deps.leaseManager;
    this.strategyRegistry = deps.strategyRegistry;
    this.harnessRegistry = deps.harnessRegistry;
    this.mcpRelayServer = deps.mcpRelayServer;
    this.onHumanAssistanceRequest = deps.onHumanAssistanceRequest;
    this.onAgentMessage = deps.onAgentMessage;
    this.collaborationStoreProvider = deps.collaborationStoreProvider;
    this.collaborationV2Enabled = deps.collaborationV2Enabled;
    this.onCollaborationActivity = deps.onCollaborationActivity;
    this.environmentDefaults = deps.environmentDefaults;
    this.eventHub = deps.eventHub ?? new WorkflowEventHub(deps.workspaceManager);
    this.stageSkillLoader =
      deps.stageSkillLoader ??
      new StageSkillLoader({ homeDir: deps.workspaceManager.baseDir });
    // Preserve an explicitly injected Stage 1 RAG port; otherwise adapt the shared RAG engine.
    this.stage1RagBase =
      deps.designRunnerOptions?.ragEngine ?? this.createGlobalStage1RagPort();
    this.designRunner = new DesignStageRunner({
      ...deps.designRunnerOptions,
      ragEngine: this.stage1RagBase,
    });
    this.auditOnDeterministicFailure = deps.auditOnDeterministicFailure ?? false;
    this.now = deps.now ?? Date.now;
  }

  /**
   * Initialize task workspace directories, initial `S1_SPEC_DESIGNING` checkpoint,
   * and emit the `task.created` event.
   */
  async createTask(taskMetaInput: TaskMeta | Record<string, unknown>): Promise<TaskSnapshot> {
    const taskMeta = TaskMetaSchema.parse(taskMetaInput);
    const initialCheckpoint = TaskCheckpointSchema.parse({
      schemaVersion: '1.0',
      taskId: taskMeta.taskId,
      lastSeq: 0,
      stageRevision: 0,
      state: 'S1_SPEC_DESIGNING',
      budgetUsage: {
        evalsUsed: 0,
        wallClockElapsedMs: 0,
        branchesCreated: 0,
      },
      evalLedgerBaseUsed: 0,
      reworkAttempt: 0,
      updatedAt: taskMeta.createdAt,
    });

    await this.workspaceManager.createTaskWorkspace(taskMeta, initialCheckpoint);

    const createdEvent = await this.emitEvent(taskMeta.taskId, 0, 'task.created', {
      taskId: taskMeta.taskId,
      operatorName: taskMeta.operatorName,
      state: 'S1_SPEC_DESIGNING',
      stage2StrategyId: taskMeta.config.stage2StrategyId,
    });

    const updatedCheckpoint = TaskCheckpointSchema.parse({
      ...initialCheckpoint,
      lastSeq: createdEvent.seq,
      updatedAt: createdEvent.timestamp,
    });
    await this.workspaceManager.saveCheckpoint(taskMeta.taskId, updatedCheckpoint);

    return this.getTaskSnapshot(taskMeta.taskId);
  }

  /**
   * Execute Stage 1 specification design in `S1_SPEC_DESIGNING`, streaming agent events
   * and persisting `stage1/draft.json` for human review.
   */
  async runStage1(taskId: string, opts: RunStage1Options = {}): Promise<DesignDraftResult> {
    return this.withActiveTask(taskId, opts.signal, async (active) => {
      const checkpoint = await this.workspaceManager.loadCheckpoint(taskId);

      if (checkpoint.state !== 'S1_SPEC_DESIGNING') {
        throw new InvalidStateTransitionError(checkpoint.state, 'S1_SPEC_DESIGNING', taskId);
      }

      const providedPrompt = opts.requirementPrompt?.trim();
      if (providedPrompt) {
        await this.workspaceManager.updateTaskMeta(taskId, (meta) => ({
          ...meta,
          requirementPrompt: providedPrompt,
        }));
      }
      const taskMeta = await this.workspaceManager.loadTaskMeta(taskId);
      if (!taskMeta.requirementPrompt.trim()) {
        throw new Error('请先在 Stage 1 输入算子需求描述后再运行规格设计。');
      }

      const layout = this.workspaceManager.getLayout(taskId);
      const harness = resolveHarnessForRole(taskMeta, this.harnessRegistry, 'stage1_design');
      const stage1Skills = await this.stageSkillLoader.prepareStage1(
        taskMeta,
        taskMeta.environment,
        layout.stage1Dir,
        harness,
      );
      const eventQueue = this.createSerialEventQueue(taskId, checkpoint.stageRevision);

      try {
        const result = await this.designRunner.generateDraft({
          taskMeta,
          stage1Dir: layout.stage1Dir,
          harness,
          abortSignal: active.abortController.signal,
          timeoutMs: opts.timeoutMs,
          maxAutoRepairRounds: opts.maxAutoRepairRounds,
          readOnlyPaths: opts.readOnlyPaths,
          modelOverride: opts.modelOverride,
          stageSkillPrompt: stage1Skills.promptSuffix,
          ragEngine: this.createStage1RagPort(taskMeta),
          onEvent: (agentEvent: StandardAgentEvent) => {
            eventQueue.enqueue('agent.event', { role: 'stage1_design', event: agentEvent });
          },
        });
        await eventQueue.flush();
        await this.syncCheckpointSeq(taskId);
        return result;
      } catch (err) {
        await eventQueue.flush().catch(() => undefined);
        if (active.interruptReason !== undefined) {
          await this.persistInterruptedState(taskId, active.interruptReason);
        } else {
          await this.emitEvent(taskId, checkpoint.stageRevision, 'error.recorded', {
            stage: 'stage1',
            message: err instanceof Error ? err.message : String(err),
          });
          await this.syncCheckpointSeq(taskId);
        }
        throw err;
      }
    });
  }

  /**
   * Revise an existing Stage 1 draft using human Batch annotations or free-form feedback.
   */
  async reviseStage1Draft(
    taskId: string,
    feedback: Stage1HumanFeedback | string,
    opts: RunStage1Options = {},
  ): Promise<DesignDraftResult> {
    return this.withActiveTask(taskId, opts.signal, async (active) => {
      const taskMeta = await this.workspaceManager.loadTaskMeta(taskId);
      const checkpoint = await this.workspaceManager.loadCheckpoint(taskId);

      if (checkpoint.state !== 'S1_SPEC_DESIGNING') {
        throw new InvalidStateTransitionError(checkpoint.state, 'S1_SPEC_DESIGNING', taskId);
      }

      const layout = this.workspaceManager.getLayout(taskId);
      const currentDraft: Stage1DesignDraft = await readJsonFile(
        path.join(layout.stage1Dir, DRAFT_FILENAME),
        Stage1DesignDraftSchema,
      );
      const harness = resolveHarnessForRole(taskMeta, this.harnessRegistry, 'stage1_design');
      const stage1Skills = await this.stageSkillLoader.prepareStage1(
        taskMeta,
        taskMeta.environment,
        layout.stage1Dir,
        harness,
      );
      const eventQueue = this.createSerialEventQueue(taskId, checkpoint.stageRevision);

      try {
        const result = await this.designRunner.reviseDraft({
          taskMeta,
          currentDraft,
          humanFeedback: feedback,
          stage1Dir: layout.stage1Dir,
          harness,
          abortSignal: active.abortController.signal,
          timeoutMs: opts.timeoutMs,
          maxAutoRepairRounds: opts.maxAutoRepairRounds,
          readOnlyPaths: opts.readOnlyPaths,
          modelOverride: opts.modelOverride,
          stageSkillPrompt: stage1Skills.promptSuffix,
          ragEngine: this.createStage1RagPort(taskMeta),
          onEvent: (agentEvent: StandardAgentEvent) => {
            eventQueue.enqueue('agent.event', { role: 'stage1_design', event: agentEvent });
          },
        });
        await eventQueue.flush();
        await this.syncCheckpointSeq(taskId);
        return result;
      } catch (err) {
        await eventQueue.flush().catch(() => undefined);
        if (active.interruptReason !== undefined) {
          await this.persistInterruptedState(taskId, active.interruptReason);
        }
        throw err;
      }
    });
  }

  /**
   * Confirm and freeze Stage 1 draft into read-only `frozen/` with SHA-256 manifest,
   * and atomically advance `S1_SPEC_DESIGNING -> S2_SPEC_FROZEN`.
   */
  private async appendAgentComms(
    taskId: string,
    stageRevision: number,
    input: Omit<AgentCommsMessage, 'messageId' | 'seq' | 'taskId' | 'stageRevision' | 'timestamp'>,
  ): Promise<AgentCommsMessage> {
    const message = await this.workspaceManager.appendAgentCommsMessage(taskId, {
      messageId: `msg-${crypto.randomUUID()}`,
      taskId,
      stageRevision,
      timestamp: new Date().toISOString(),
      ...input,
    });
    this.onAgentMessage?.(taskId, message);
    return message;
  }

  private async emitAutoAgentComms(
    taskId: string,
    stageRevision: number,
    input: Omit<AgentCommsMessage, 'messageId' | 'seq' | 'taskId' | 'stageRevision' | 'timestamp'>,
  ): Promise<void> {
    try {
      await this.appendAgentComms(taskId, stageRevision, input);
    } catch {
      // The mailbox must never fail the underlying workflow.
    }
  }

  /** Post a mailbox message and mirror Stage 2 steering into the live strategy. */
  async postAgentCommsMessage(
    taskId: string,
    input: {
      fromRole?: string;
      toRole: string;
      kind: AgentCommsMessage['kind'];
      subject: string;
      body: string;
      branchId?: string;
      replyToId?: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<AgentCommsMessage> {
    const checkpoint = await this.workspaceManager.loadCheckpoint(taskId);
    const message = await this.appendAgentComms(taskId, checkpoint.stageRevision, {
      fromRole: input.fromRole ?? 'user',
      toRole: input.toRole,
      kind: input.kind,
      subject: input.subject,
      body: input.body,
      ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
      ...(input.replyToId !== undefined ? { replyToId: input.replyToId } : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    });
    if (
      (input.kind === 'steering' || input.kind === 'reply') &&
      (input.toRole === 'all' ||
        input.toRole === 'stage2_leader' ||
        input.toRole === 'stage2_subagent')
    ) {
      await this.steerActiveStage2(taskId, {
        instruction: input.body,
        ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
      }).catch(() => undefined);
    }
    return message;
  }

  async confirmAndFreezeSpec(
    taskId: string,
    overrides?: Stage1ConfirmOverrides,
  ): Promise<ConfirmFreezeTaskResult> {
    if (this.activeTasks.has(taskId)) {
      throw new Error(`Task "${taskId}" already has an active execution in progress`);
    }

    const checkpoint = await this.workspaceManager.loadCheckpoint(taskId);
    if (checkpoint.state !== 'S1_SPEC_DESIGNING') {
      throw new InvalidStateTransitionError(checkpoint.state, 'S2_SPEC_FROZEN', taskId);
    }

    const layout = this.workspaceManager.getLayout(taskId);
    const draft = await readJsonFile(
      path.join(layout.stage1Dir, DRAFT_FILENAME),
      Stage1DesignDraftSchema,
    );

    const taskMeta = await this.workspaceManager.loadTaskMeta(taskId);
    const freezeResult = await this.designRunner.confirmAndFreeze({
      frozenDir: layout.frozenDir,
      draft,
      taskId,
      ...(overrides !== undefined ? { overrides } : {}),
      kernelLanguage: taskMeta.config.kernelLanguage,
      kernelLanguageOptions: taskMeta.config.kernelLanguageOptions,
    });

    const freezeOutbox = buildOutboxEntry({
      taskId,
      stageRevision: checkpoint.stageRevision,
      actionType: 'stage1.freeze_spec',
      replayClass: 'REPLAY_SAFE',
      status: 'completed',
      payload: {
        manifestSha256: freezeResult.manifestSha256,
        frozenDir: layout.frozenDir,
      },
    });
    await this.workspaceManager.appendOutbox(taskId, freezeOutbox);

    const frozenEvent = await this.emitEvent(taskId, checkpoint.stageRevision, 'spec.frozen', {
      manifestSha256: freezeResult.manifestSha256,
      frozenDir: layout.frozenDir,
    });
    await this.emitAutoAgentComms(taskId, checkpoint.stageRevision, {
      fromRole: 'stage1_design',
      toRole: 'coordinator',
      kind: 'handoff',
      subject: 'Stage 1 specification frozen',
      body: `Frozen manifest ${freezeResult.manifestSha256} is ready for Stage 2.`,
      metadata: {
        manifestSha256: freezeResult.manifestSha256,
        frozenDir: layout.frozenDir,
      },
    });

    const nextCheckpoint = await this.commitStateTransition(
      checkpoint,
      'S2_SPEC_FROZEN',
      {
        frozenManifestSha256: freezeResult.manifestSha256,
        lastSeq: frozenEvent.seq,
      },
      { reason: 'Stage 1 specification confirmed and frozen' },
    );

    return {
      ...freezeResult,
      checkpoint: nextCheckpoint,
    };
  }

  /**
   * Drive the persistent S2 -> S3 -> S6 -> (S5 -> S3 | S7 | S8) workflow loop from the
   * task's current checkpoint state until reaching a terminal or interrupted state.
   */
  async runFromCurrentState(
    taskId: string,
    opts: RunWorkflowOptions = {},
  ): Promise<TaskSnapshot> {
    await this.withActiveTask(taskId, opts.signal, async (active) => {
      const taskMeta = await this.workspaceManager.loadTaskMeta(taskId);
      let checkpoint = await this.reconcileEvalCheckpoint(
        taskId,
        await this.workspaceManager.loadCheckpoint(taskId),
      );
      checkpoint = await this.hydrateBestCandidateFromOutbox(taskId, checkpoint);

      if (checkpoint.state === 'S1_SPEC_DESIGNING') {
        throw new Error(
          `Task "${taskId}" is still in S1_SPEC_DESIGNING; run Stage 1 and confirmAndFreezeSpec() first`,
        );
      }

      while (!isTerminalState(checkpoint.state) && checkpoint.state !== 'S4_INTERRUPTED') {
        if (active.interruptReason !== undefined || active.abortController.signal.aborted) {
          checkpoint = await this.persistInterruptedState(
            taskId,
            active.interruptReason ?? 'Workflow execution interrupted',
          );
          break;
        }

        if (checkpoint.state === 'S2_SPEC_FROZEN') {
          checkpoint = await this.commitStateTransition(checkpoint, 'S3_SELF_ITERATING', undefined, {
            reason: 'Starting Stage 2 optimization loop from frozen specification',
          });
          continue;
        }

        if (checkpoint.state === 'S3_SELF_ITERATING') {
          checkpoint = await this.executeStage2Iteration(taskMeta, checkpoint, active);
          continue;
        }

        if (checkpoint.state === 'S6_VERIFYING') {
          checkpoint = await this.executeStage3Verification(taskMeta, checkpoint, active, opts);
          continue;
        }

        if (checkpoint.state === 'S5_REJECTED_REWORK') {
          checkpoint = await this.handleRejectedRework(taskMeta, checkpoint);
          continue;
        }
      }
    });

    return this.getTaskSnapshot(taskId);
  }

  isTaskActive(taskId: string): boolean {
    return this.activeTasks.has(taskId);
  }

  /**
   * Forward a live human steering instruction into an active Stage 2 strategy (if supported)
   * and persist the `human.steering` event.
   */
  async steerActiveStage2(
    taskId: string,
    input: SteerStage2Input | HumanSteeringMessage | string,
  ): Promise<SteerStage2Result> {
    const checkpoint = await this.workspaceManager.loadCheckpoint(taskId);
    const normalized: HumanSteeringMessage =
      typeof input === 'string'
        ? {
            messageId: `steer-${crypto.randomUUID().slice(0, 8)}`,
            taskId,
            instruction: input,
            createdAt: new Date().toISOString(),
          }
        : {
            messageId: input.messageId ?? `steer-${crypto.randomUUID().slice(0, 8)}`,
            taskId,
            ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
            instruction: input.instruction,
            ...(input.annotations !== undefined ? { annotations: input.annotations } : {}),
            createdAt: input.createdAt ?? new Date().toISOString(),
          };

    const event = await this.emitEvent(taskId, checkpoint.stageRevision, 'human.steering', normalized);
    await this.syncCheckpointSeq(taskId, event.seq);

    const active = this.activeTasks.get(taskId);
    let delivered = false;
    if (
      active?.activeStrategy &&
      active.activeStrategy.capabilities.supportsLiveSteering &&
      typeof active.activeStrategy.onHumanSteering === 'function'
    ) {
      await active.activeStrategy.onHumanSteering(normalized);
      delivered = true;
    }

    return {
      delivered,
      message: normalized,
      event,
    };
  }

  /**
   * Gracefully interrupt an executing or idle task, aborting in-flight controllers
   * and persisting `S4_INTERRUPTED` with `interruptedFromState`.
   */
  async interruptTask(taskId: string, reason = 'Interrupted by user'): Promise<TaskCheckpoint> {
    const active = this.activeTasks.get(taskId);
    if (active) {
      active.interruptReason = reason;
      if (active.activeStrategy?.onAbort) {
        await active.activeStrategy
          .onAbort({
            code: 'user_paused',
            message: reason,
            budgetSnapshot: active.budgetTracker?.getSnapshot(),
          })
          .catch(() => undefined);
      }
      if (!active.abortController.signal.aborted) {
        active.abortController.abort(new Error(reason));
      }
      await active.completionPromise.catch(() => undefined);
      return this.workspaceManager.loadCheckpoint(taskId);
    }

    const checkpoint = await this.workspaceManager.loadCheckpoint(taskId);
    if (checkpoint.state === 'S4_INTERRUPTED' || isTerminalState(checkpoint.state)) {
      return checkpoint;
    }
    return this.commitStateTransition(checkpoint, 'S4_INTERRUPTED', undefined, { reason });
  }

  /**
   * Recover an interrupted or crashed task from disk (`checkpoint.json` + `outbox.jsonl`),
   * settling any leftover `PROCESS_BOUND` outbox entries as `aborted_on_recovery` and
   * restoring the workflow state from `interruptedFromState` (`S1` / `S3` / `S6`).
   */
  async recoverInterruptedTask(taskId: string): Promise<RecoverTaskResult> {
    if (this.activeTasks.has(taskId)) {
      throw new Error(`Cannot recover task "${taskId}" while it is actively executing`);
    }

    const checkpoint = await this.workspaceManager.loadCheckpoint(taskId);
    if (isTerminalState(checkpoint.state)) {
      throw new InvalidStateTransitionError(checkpoint.state, checkpoint.state, taskId);
    }

    const outboxEntries = await this.workspaceManager.readOutbox(taskId);
    const startedEvalIds = startedEvalOperationIds(outboxEntries);
    const ledgerBase =
      checkpoint.evalLedgerBaseUsed ??
      Math.max(0, checkpoint.budgetUsage.evalsUsed - startedEvalIds.length);
    const reconciledBudget = {
      ...checkpoint.budgetUsage,
      evalsUsed: ledgerBase + startedEvalIds.length,
    };
    await reconcileEvalOutbox(this.workspaceManager, taskId);
    await this.replayRagWritebacks(taskId).catch(() => undefined);
    // Finish candidate commit intents before the generic PROCESS_BOUND settlement:
    // Git may have committed, created the hidden ref, or neither when the process died.
    const recoveryLayout = this.workspaceManager.getLayout(taskId);
    const candidateRecovery = new Stage2GitWorkspace(
      recoveryLayout.stage2RepoDir,
      recoveryLayout.stage2BranchesDir,
    );
    const afterEvalOutbox = await this.workspaceManager.readOutbox(taskId);
    for (const entry of projectLatestOutboxEntries(afterEvalOutbox)) {
      if (entry.actionType !== 'candidate.commit') {
        continue;
      }
      if (entry.status !== 'in_flight' && entry.status !== 'pending') {
        continue;
      }
      const payload = entry.payload as {
        candidateId?: string;
        branchId?: string;
        operationId?: string;
        candidateRef?: string;
        commitSha?: string;
      };
      const candidateId = payload.candidateId;
      const branchId = payload.branchId;
      if (candidateId === undefined || branchId === undefined) {
        await this.workspaceManager.appendOutbox(
          taskId,
          settleOutboxEntry(entry, 'failed', 'aborted_on_recovery: incomplete candidate intent'),
        );
        continue;
      }
      const candidateRef = payload.candidateRef ?? `refs/multiops/candidates/${candidateId}`;
      try {
        if (!(await candidateRecovery.hasCandidateRef(candidateRef))) {
          const commitSha =
            payload.commitSha ??
            (await candidateRecovery.findCandidateCommit(branchId, candidateId));
          if (commitSha === undefined) {
            await this.workspaceManager.appendOutbox(
              taskId,
              settleOutboxEntry(
                entry,
                'failed',
                'aborted_on_recovery: no matching Git commit for candidate intent',
              ),
            );
            continue;
          }
          await candidateRecovery.createCandidateRef(candidateRef, commitSha);
        }
        await this.workspaceManager.appendOutbox(
          taskId,
          settleOutboxEntry(
            { ...entry, payload: { ...payload, candidateRef, recovered: true } },
            'completed',
          ),
        );
      } catch (err) {
        await this.workspaceManager.appendOutbox(
          taskId,
          settleOutboxEntry(
            entry,
            'failed',
            `aborted_on_recovery: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    }
    const unsettled = findUnsettledProcessBoundEntries(
      await this.workspaceManager.readOutbox(taskId),
    );
    const abortedOutboxEntries: OutboxEntry[] = [];
    const nowIso = new Date().toISOString();

    for (const entry of unsettled) {
      const settled = settleOutboxEntry(
        entry,
        'failed',
        `aborted_on_recovery: ${entry.actionType} interrupted before settlement`,
        nowIso,
      );
      await this.workspaceManager.appendOutbox(taskId, settled);
      abortedOutboxEntries.push(settled);
    }

    if (checkpoint.state === 'S4_INTERRUPTED') {
      const targetState = checkpoint.interruptedFromState;
      if (!targetState) {
        throw new Error(
          `Task "${taskId}" is in S4_INTERRUPTED without interruptedFromState; cannot recover`,
        );
      }

      const recovered = await this.commitStateTransition(
        checkpoint,
        targetState,
        {
          clearInterruptedFromState: true,
          budgetUsage: reconciledBudget,
          evalLedgerBaseUsed: ledgerBase,
        },
        {
          recovered: true,
          abortedOutboxEntryIds: abortedOutboxEntries.map((e) => e.entryId),
          reason: `Recovered from S4_INTERRUPTED to ${targetState}`,
        },
      );

      return {
        checkpoint: recovered,
        recoveredToState: targetState,
        abortedOutboxEntries,
      };
    }

    // Handle unclean process termination where checkpoint remained in S1/S3/S6 with unsettled outbox.
    const recoveryEvent = await this.emitEvent(taskId, checkpoint.stageRevision, 'checkpoint.saved', {
      recovered: true,
      state: checkpoint.state,
      abortedOutboxEntryIds: abortedOutboxEntries.map((e) => e.entryId),
    });
    const updated = TaskCheckpointSchema.parse({
      ...checkpoint,
      budgetUsage: reconciledBudget,
      evalLedgerBaseUsed: ledgerBase,
      lastSeq: recoveryEvent.seq,
      updatedAt: recoveryEvent.timestamp,
    });
    await this.workspaceManager.saveCheckpoint(taskId, updated);

    return {
      checkpoint: updated,
      recoveredToState: updated.state,
      abortedOutboxEntries,
    };
  }

  /**
   * Reopen a non-terminal task from any frozen/iterating/verification/interrupted state
   * back to `S1_SPEC_DESIGNING` so the Stage 1 specification can be revised and re-frozen.
   * Active executions are interrupted first; old Stage 2/3 artifacts and worktrees are
   * archived under `<taskDir>/archive/` and the next Stage 2 run starts in a new revision
   * with isolated candidates. Cumulative budget counters remain monotonic.
   */
  async reopenStage1ForRevision(
    taskId: string,
    opts: { reason?: string } = {},
  ): Promise<ReopenStage1Result> {
    let checkpoint = await this.workspaceManager.loadCheckpoint(taskId);
    if (isTerminalState(checkpoint.state)) {
      throw new InvalidStateTransitionError(
        checkpoint.state,
        'S1_SPEC_DESIGNING',
        taskId,
      );
    }
    if (checkpoint.state === 'S1_SPEC_DESIGNING') {
      return {
        taskId,
        checkpoint,
        reopenedFromState: 'S1_SPEC_DESIGNING',
        archivedDirs: [],
        abortedOutboxEntryIds: [],
      };
    }

    const reopenedFromState = checkpoint.state;
    if (this.activeTasks.has(taskId)) {
      await this.interruptTask(
        taskId,
        opts.reason ?? 'Reopening Stage 1 specification for revision',
      );
      checkpoint = await this.workspaceManager.loadCheckpoint(taskId);
      if (isTerminalState(checkpoint.state)) {
        throw new InvalidStateTransitionError(
          checkpoint.state,
          'S1_SPEC_DESIGNING',
          taskId,
        );
      }
    }

    checkpoint = await this.reconcileEvalCheckpoint(taskId, checkpoint);
    const layout = this.workspaceManager.getLayout(taskId);

    const nowIso = new Date().toISOString();
    const abortedOutboxEntryIds: string[] = [];
    for (const entry of findUnsettledProcessBoundEntries(
      await this.workspaceManager.readOutbox(taskId),
    )) {
      const settled = settleOutboxEntry(
        entry,
        'failed',
        `aborted_on_reopen: ${entry.actionType} superseded by Stage 1 revision`,
        nowIso,
      );
      await this.workspaceManager.appendOutbox(taskId, settled);
      abortedOutboxEntryIds.push(settled.entryId);
    }

    const archivedDirs: string[] = [];
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const archiveRoot = path.join(
      layout.taskDir,
      'archive',
      `reopen-${stamp}-rev${checkpoint.stageRevision}-${reopenedFromState}`,
    );
    const movablePaths: Array<{ source: string; name: string }> = [
      { source: layout.stage2Dir, name: 'stage2' },
      { source: layout.stage3Dir, name: 'stage3' },
      { source: layout.deliveryDir, name: 'delivery' },
      { source: layout.agentMessagesFile, name: 'agent_messages.jsonl' },
    ];
    for (const item of movablePaths) {
      if (!(await pathExists(item.source))) {
        continue;
      }
      await fs.mkdir(archiveRoot, { recursive: true });
      const destination = path.join(archiveRoot, item.name);
      await movePathWithRetry(item.source, destination);
      archivedDirs.push(destination);
    }
    await Promise.all([
      fs.mkdir(layout.stage2Dir, { recursive: true }),
      fs.mkdir(layout.stage3Dir, { recursive: true }),
      fs.mkdir(layout.deliveryDir, { recursive: true }),
    ]);

    const previousFrozenManifestSha256 = checkpoint.frozenManifestSha256;
    const reason = opts.reason ?? 'Stage 1 reopened for specification revision';
    const updated = await this.commitStateTransition(
      checkpoint,
      'S1_SPEC_DESIGNING',
      {
        clearFrozenManifestSha256: true,
        clearBestCandidate: true,
        clearStage2OpaqueState: true,
        clearLatestRejection: true,
        clearInterruptedFromState: true,
        reworkAttempt: 0,
        incrementStageRevision: true,
      },
      {
        reason,
        reopenedFromState,
        revisionRequested: true,
        stage2Reset: true,
        archivedDirs,
        abortedOutboxEntryIds,
        ...(previousFrozenManifestSha256 !== undefined
          ? { previousFrozenManifestSha256 }
          : {}),
      },
    );

    return {
      taskId,
      checkpoint: updated,
      reopenedFromState,
      archivedDirs,
      abortedOutboxEntryIds,
    };
  }

  /**
   * Return the materialized task snapshot including metadata, checkpoint, projected outbox, and events.
   */
  async getTaskSnapshot(taskId: string): Promise<TaskSnapshot> {
    const [taskMeta, checkpoint, rawOutbox, events] = await Promise.all([
      this.workspaceManager.loadTaskMeta(taskId),
      this.workspaceManager.loadCheckpoint(taskId),
      this.workspaceManager.readOutbox(taskId),
      this.workspaceManager.readEvents(taskId),
    ]);

    return {
      taskId,
      state: checkpoint.state,
      stageRevision: checkpoint.stageRevision,
      taskMeta,
      checkpoint,
      outbox: projectLatestOutboxEntries(rawOutbox),
      events,
      isActive: this.activeTasks.has(taskId),
    };
  }

  /**
   * Subscribe to task workflow events starting strictly after `afterSeq`, replaying persisted
   * history from `events.jsonl` seamlessly into live push.
   */
  subscribe(
    taskId: string,
    afterSeq: number,
    listener: WorkflowEventListener,
  ): Promise<() => void> {
    return this.eventHub.subscribe(taskId, afterSeq, listener);
  }

  /**
   * Adapt the shared `LocalHybridRagEngine` into the duck-typed `Stage1RagPort` contract.
   * Task-level `enableRag` gating is applied by the task-scoped wrapper, while this base
   * port simply mirrors the global engine state.
   */
  private createGlobalStage1RagPort(): Stage1RagPort {
    const engine = this.ragEngine;
    return {
      get enabled(): boolean {
        return engine.enabled;
      },
      isEnabled: () => engine.enabled,
      async queryStaticSpecs(query) {
        return engine.queryStaticSpecs(query);
      },
      async queryAntiPatterns(query) {
        return engine.queryAntiPatterns(query);
      },
    };
  }

  /**
   * Build a task-scoped Stage 1 RAG port that strictly honors `taskMeta.config.enableRag`
   * and backfills `targetSoc` / `cannVersion` for anti-pattern recall.
   */
  private createStage1RagPort(taskMeta: TaskMeta): Stage1RagPort | undefined {
    const base = this.stage1RagBase;
    if (!base) {
      return undefined;
    }
    const targetSoc = taskMeta.environment.npuDeviceName;
    const cannVersion = taskMeta.environment.cannVersion;
    const isActive = (): boolean => {
      if (!taskMeta.config.enableRag) {
        return false;
      }
      if (typeof base.isEnabled === 'function') {
        return base.isEnabled();
      }
      return base.enabled !== false;
    };
    return {
      get enabled(): boolean {
        return isActive();
      },
      isEnabled: isActive,
      async queryStaticSpecs(query) {
        if (!isActive()) {
          return [];
        }
        return base.queryStaticSpecs(query);
      },
      async queryAntiPatterns(query) {
        if (!isActive()) {
          return [];
        }
        if (!base.queryAntiPatterns) {
          return [];
        }
        return base.queryAntiPatterns({
          ...query,
          targetSoc: query.targetSoc ?? targetSoc,
          cannVersion: query.cannVersion ?? cannVersion,
        });
      },
    };
  }

  /**
   * Build a task-scoped Stage 3 RAG port honoring task ablation and backfilling hardware
   * fingerprints on anti-pattern reads/writes.
   */
  private createStage3RagPort(
    taskMeta: TaskMeta,
    environment: EnvironmentFingerprint,
  ): Stage3RagPort {
    const engine = this.ragEngine;
    const targetSoc = environment.npuDeviceName;
    const cannVersion = environment.cannVersion;
    const isActive = (): boolean => taskMeta.config.enableRag && engine.enabled;
    return {
      get enabled(): boolean {
        return isActive();
      },
      isEnabled: isActive,
      async queryStaticSpecs(query) {
        if (!isActive()) {
          return [];
        }
        return engine.queryStaticSpecs({
          ...query,
          targetSoc: query.targetSoc ?? targetSoc,
          cannVersion: query.cannVersion ?? cannVersion,
        });
      },
      async queryAntiPatterns(query) {
        if (!isActive()) {
          return [];
        }
        // Candidate-stage exclusion avoids self-poisoning while leaving cross-task rejections
        // and the same task's Stage 2 records visible; no post-topK filtering.
        return engine.queryAntiPatterns({
          ...query,
          targetSoc: query.targetSoc ?? targetSoc,
          cannVersion: query.cannVersion ?? cannVersion,
          excludeStage3RejectionForTaskId:
            query.excludeStage3RejectionForTaskId ?? taskMeta.taskId,
        });
      },
      async recordAntiPattern(draft) {
        if (!isActive()) {
          return undefined;
        }
        return engine.recordAntiPattern({
          ...draft,
          targetSoc: draft.targetSoc ?? targetSoc,
          cannVersion: draft.cannVersion ?? cannVersion,
        });
      },
    };
  }

  private async executeStage2Iteration(
    taskMeta: TaskMeta,
    checkpoint: TaskCheckpoint,
    active: ActiveTaskExecution,
  ): Promise<TaskCheckpoint> {
    const taskId = taskMeta.taskId;
    const layout = this.workspaceManager.getLayout(taskId);
    const gitWorkspace = new Stage2GitWorkspace(layout.stage2RepoDir, layout.stage2BranchesDir);
    await gitWorkspace.initRepo();

    const existingBranches = await gitWorkspace.listBranches();
    const { tracker: budgetTracker, cleanupTimer } = this.createRestoredBudgetTracker(
      taskMeta.config.budgetLimit,
      checkpoint.budgetUsage,
      existingBranches.map((b) => b.branchId),
    );
    active.budgetTracker = budgetTracker;
    // Reserve one hard-ledger eval for the Stage 3 clean-build/verify/profile entry.
    budgetTracker.holdEval('stage3-clean-build', 1);

    const dispatchId = `s2-${taskId}-rev${checkpoint.stageRevision}-${crypto.randomUUID().slice(0, 8)}`;
    const outboxEntry = buildOutboxEntry({
      taskId,
      stageRevision: checkpoint.stageRevision,
      dispatchId,
      actionType: 'stage2.execute',
      replayClass: 'PROCESS_BOUND',
      status: 'in_flight',
      payload: {
        strategyId: taskMeta.config.stage2StrategyId,
        reworkAttempt: checkpoint.reworkAttempt,
      },
    });
    await this.workspaceManager.appendOutbox(taskId, outboxEntry);

    const strategy = this.strategyRegistry.createForExecution(taskMeta.config.stage2StrategyId);
    const config = taskMeta.config;
    const resolvedStage2 = resolveStage2Config(this.strategyRegistry, taskMeta.config.stage2StrategyId, {
      strategyOptions: {
        hardwarePeakOps: taskMeta.environment.pPeakOpsPerSec,
        hardwarePeakBytes: taskMeta.environment.bPeakBytesPerSec,
        ...(config.strategyOptions ?? {}),
      },
      enableRag: config.enableRag,
      enableOuterLoop: config.enableOuterLoop,
      stagnationWindowW: config.stagnationWindowW,
      parallelBranches: config.parallelBranches,
      enableMultiFidelity: config.enableMultiFidelity,
      enableFailureTriage: config.enableFailureTriage,
      enableCrossBranchCrossover: config.enableCrossBranchCrossover,
      maxDebugRetries: config.maxDebugRetries,
      enableM0AuditOnGreen: config.enableM0AuditOnGreen,
      enableCompanionPackageExemption: config.enableCompanionPackageExemption,
    }, 'compat');
    const validatedConfig = resolvedStage2.effective;
    const frozenContract = await loadFrozenSpec(
      layout.frozenDir,
      checkpoint.frozenManifestSha256 !== undefined
        ? { expectedManifestSha256: checkpoint.frozenManifestSha256 }
        : undefined,
    );

    const latencyState = await this.loadHostLatencyState(taskId);
    const compatibleLatency = compatibleLatencyBaseline(latencyState);
    const meteredToolchain = new MeteredToolchainService({
      port: this.toolchainPort,
      leaseManager: this.leaseManager,
      budget: budgetTracker,
      evalLedger: new EvalOutboxLedger(this.workspaceManager, taskId, checkpoint.stageRevision),
      defaultPPeakOpsPerSec: taskMeta.environment.pPeakOpsPerSec,
      defaultBPeakBytesPerSec: taskMeta.environment.bPeakBytesPerSec,
      ragQuery: async (args) => {
        if (!taskMeta.config.enableRag || !this.ragEngine.enabled) {
          return [];
        }
        const kind = args.kind ?? args.collection ?? 'static_specs';
        const targetSoc = args.targetSoc ?? taskMeta.environment.npuDeviceName;
        const cannVersion = args.cannVersion ?? taskMeta.environment.cannVersion;
        if (kind === 'refactor_cases') {
          return this.ragEngine.queryRefactorCases({
            queryText: args.queryText,
            operatorCategory: args.operatorCategory,
            topK: args.topK,
            includeAntiPatterns: args.includeAntiPatterns ?? true,
            targetSoc,
            cannVersion,
          });
        }
        if (kind === 'anti_patterns') {
          return this.ragEngine.queryAntiPatterns({
            queryText: args.queryText,
            operatorCategory: args.operatorCategory,
            includeAntiPatterns: args.includeAntiPatterns ?? true,
            targetSoc,
            cannVersion,
            topK: args.topK,
          });
        }
        return this.ragEngine.queryStaticSpecs({
          queryText: args.queryText,
          operatorCategory: args.operatorCategory,
          topK: args.topK,
        });
      },
    });

    const stageSkillsEnabled = taskMeta.config.enableStageSkills !== false;
    const stage2Skills = await this.stageSkillLoader.prepareStage2(
      taskMeta,
      taskMeta.environment,
      {
        taskDir: layout.taskDir,
        ...(stageSkillsEnabled
          ? {
              leaderHarness: tryResolveHarnessForRole(
                taskMeta,
                this.harnessRegistry,
                'stage2_leader',
              ),
              subagentHarness: tryResolveHarnessForRole(
                taskMeta,
                this.harnessRegistry,
                'stage2_subagent',
              ),
            }
          : {}),
        gitWorkspace,
      },
    );

    const feedbackState: { current?: Stage2CoordinatorFeedbackEvent } = {};
    const hostContext = createStage2HostContext({
      taskMeta,
      stageRevision: checkpoint.stageRevision,
      frozenContract,
      frozenDirPath: layout.frozenDir,
      workspaceManager: this.workspaceManager,
      gitWorkspace,
      meteredToolchain,
      ragEngine: this.ragEngine,
      harnessRegistry: this.harnessRegistry,
      stage2Skills,
      budgetTracker,
      mcpRelayServer: this.mcpRelayServer,
      reworkDiagnostic: checkpoint.latestRejection,
      abortSignal: active.abortController.signal,
      dispatchId,
      ...(this.collaborationStoreProvider !== undefined
        ? {
            collaborationStore: this.collaborationStoreProvider(taskId),
            ...(this.collaborationV2Enabled !== undefined
              ? { collaborationV2Enabled: this.collaborationV2Enabled }
              : {}),
            ...(this.onCollaborationActivity !== undefined
              ? {
                  onCollaborationActivity: (info: { runId: string; operation: string }) =>
                    this.onCollaborationActivity?.(taskId, info),
                }
              : {}),
          }
        : {}),
      baselineLatencyUs: compatibleLatency.baselineLatencyUs,
      firstCandidateLatencyUs: compatibleLatency.firstCandidateLatencyUs,
      onSnapshotSaved: async (info) => {
        const snapshotEvent = await this.emitEvent(
          taskId,
          checkpoint.stageRevision,
          'stage2.snapshot_saved',
          info,
        );
        await this.syncCheckpointSeq(taskId, snapshotEvent.seq).catch(() => undefined);
      },
      onLatencyUpdated: (baseUs, firstUs, timing) => {
        void this.saveHostLatencyState(taskId, {
          baselineLatencyUs: baseUs,
          firstCandidateLatencyUs: firstUs,
          ...(timing?.timingProtocolVersion !== undefined
            ? { timingProtocolVersion: timing.timingProtocolVersion }
            : {}),
          ...(timing?.primaryCaseId !== undefined
            ? { primaryCaseId: timing.primaryCaseId }
            : {}),
          ...(timing?.device !== undefined ? { device: timing.device } : {}),
        }).catch(() => undefined);
      },
      onHumanAssistanceRequest: this.onHumanAssistanceRequest,
      onAgentMessage: (message) => {
        this.onAgentMessage?.(taskId, message);
      },
      emitDomainEvent: async (domainEvent) => {
        if (domainEvent.kind === 'coordinator.feedback') {
          feedbackState.current = domainEvent;
        }
        const env = await this.emitEvent(
          taskId,
          checkpoint.stageRevision,
          'stage2.domain',
          domainEvent,
        );
        await this.syncCheckpointSeq(taskId, env.seq);
      },
    });

    active.activeStrategy = strategy as Stage2StrategyPlugin<unknown>;

    await this.emitAutoAgentComms(taskId, checkpoint.stageRevision, {
      fromRole: 'coordinator',
      toRole: 'stage2_leader',
      kind: 'brief',
      subject: `Stage 2 round ${checkpoint.stageRevision}`,
      body: `Execute strategy ${taskMeta.config.stage2StrategyId} for ${taskMeta.operatorName}.`,
      metadata: { strategyId: taskMeta.config.stage2StrategyId },
    });

    let outcome: Stage2Outcome;
    try {
      const configRecord = validatedConfig as unknown as Record<string, unknown>;
      const requestedGenerations = Number(configRecord['maxGenerations'] ?? 1);
      const useCampaign =
        taskMeta.config.stage2StrategyId === 'forge-ascend-loop' &&
        Number.isFinite(requestedGenerations) &&
        requestedGenerations > 1;
      if (useCampaign) {
        const campaign = await runForgeCampaign({
          taskId,
          taskDir: layout.taskDir,
          budgetLimit: taskMeta.config.budgetLimit,
          campaignBudget: {
            maxGenerations: requestedGenerations,
            ...(typeof configRecord['stepRatio'] === 'number'
              ? { stepRatio: configRecord['stepRatio'] }
              : {}),
            ...(typeof configRecord['noiseFloorPct'] === 'number'
              ? { noiseFloorPct: configRecord['noiseFloorPct'] }
              : {}),
          },
          referenceMode:
            configRecord['referenceMode'] === 'blackbox' ? 'blackbox' : 'source',
          generationStartMode:
            configRecord['generationStartMode'] === 'warm-start'
              ? 'warm-start'
              : 'clean-slate',
          emitEvent: (event) => hostContext.state.emitEvent(event),
          runGeneration: async (generation) => {
            const generationStrategy =
              generation.genIndex === 0
                ? strategy
                : this.strategyRegistry.createForExecution(
                    taskMeta.config.stage2StrategyId,
                  );
            active.activeStrategy = generationStrategy;
            const before = budgetTracker.getSnapshot();
            const startedAt = Date.now();
            const raw = await generationStrategy.execute(hostContext, {
              ...(validatedConfig as Record<string, unknown>),
              generationIndex: generation.genIndex,
              maxGenerations: 1,
              generationStartMode: generation.startMode,
              referenceMode: generation.referenceMode,
              ...(generation.sealedRef
                ? { initialSealedRef: generation.sealedRef }
                : {}),
              ...(generation.refInspection
                ? { initialRefInspection: generation.refInspection }
                : {}),
            });
            const generationOutcome = Stage2OutcomeSchema.parse(raw);
            const after = budgetTracker.getSnapshot();
            const bestMetrics =
              generationOutcome.kind === 'candidate_ready'
                ? generationOutcome.metricsSummary
                : generationOutcome.kind === 'budget_exhausted'
                  ? generationOutcome.metrics
                  : undefined;
            return {
              outcome: generationOutcome,
              ...(generationOutcome.kind === 'candidate_ready'
                ? {
                    bestCandidateRef: generationOutcome.candidateRef,
                    bestBranchId: generationOutcome.branchId,
                  }
                : generationOutcome.kind === 'budget_exhausted' &&
                    generationOutcome.bestCandidateRef
                  ? {
                      bestCandidateRef: generationOutcome.bestCandidateRef,
                      ...(generationOutcome.branchId
                        ? { bestBranchId: generationOutcome.branchId }
                        : {}),
                    }
                  : {}),
              ...(bestMetrics?.medianLatencyUs !== undefined
                ? { bestLatencyUs: bestMetrics.medianLatencyUs }
                : {}),
              evalsUsed: Math.max(0, after.usedEvals - before.usedEvals),
              wallClockMs: Math.max(1, Date.now() - startedAt),
            };
          },
          buildSealedRelease: async ({ branchId }) =>
            hostContext.toolchain.buildSealedRelease?.(branchId, {
              stripDebug: true,
            }),
          inspectArtifact: async (soPath) =>
            hostContext.toolchain.inspectArtifact?.(soPath),
          sealGeneration: async (input) => {
            if (!hostContext.workspace.sealGeneration) {
              throw new Error('Sealed workspace generation is unavailable');
            }
            return hostContext.workspace.sealGeneration({
              genId: input.genId,
              ...(input.soPath ? { soPath: input.soPath } : {}),
              ...(input.inspection ? { inspection: input.inspection } : {}),
              ...(input.abiVersion ? { abiVersion: input.abiVersion } : {}),
              ...(input.entryPoint ? { entryPoint: input.entryPoint } : {}),
              sourceCandidateRef: input.candidateRef,
              ...(input.soSha256 ? { provenance: { soSha256: input.soSha256 } } : {}),
            });
          },
          benchmarkAgainstSealed: async ({ branchId, sealed }) => {
            if (!hostContext.toolchain.benchmarkAgainstSealed) return undefined;
            const result = await hostContext.toolchain.benchmarkAgainstSealed(
              branchId,
              sealed,
              { refInJob: true },
            );
            return { paired: result.paired };
          },
        });
        const strategyState = await this.workspaceManager.loadStage2State<
          Record<string, unknown>
        >(taskId);
        if (
          strategyState &&
          strategyState['publicSnapshot'] &&
          typeof strategyState['publicSnapshot'] === 'object'
        ) {
          await this.workspaceManager.saveStage2State(taskId, {
            ...strategyState,
            publicSnapshot: {
              ...(strategyState['publicSnapshot'] as Record<string, unknown>),
              campaign: campaign.state,
              ...(campaign.monitorStatus
                ? { monitorStatus: campaign.monitorStatus }
                : {}),
            },
          });
        }
        if (!campaign.bestOutcome) {
          outcome = campaign.stopOutcome
            ? Stage2OutcomeSchema.parse(campaign.stopOutcome)
            : {
                kind: 'failed',
                errorCode: 'CAMPAIGN_NO_CANDIDATE',
                retryable: false,
                message:
                  campaign.state.stopReason ??
                  'Cross-generation campaign produced no deliverable candidate',
              };
        } else {
          outcome = Stage2OutcomeSchema.parse(campaign.bestOutcome);
        }
      } else {
        const rawOutcome = await strategy.execute(hostContext, validatedConfig);
        outcome = Stage2OutcomeSchema.parse(rawOutcome);
      }
    } catch (err) {
      const budgetSnapshot = budgetTracker.getSnapshot();
      const updatedBudget = toBudgetUsage(budgetSnapshot);

      if (active.interruptReason !== undefined || active.abortController.signal.aborted) {
        // Leave PROCESS_BOUND outbox entry in_flight so recoverInterruptedTask settles it as aborted_on_recovery.
        return this.commitStateTransition(
          checkpoint,
          'S4_INTERRUPTED',
          { budgetUsage: updatedBudget },
          { reason: active.interruptReason ?? 'Stage 2 interrupted' },
        );
      }

      const errorMessage = err instanceof Error ? err.message : String(err);
      await this.workspaceManager.appendOutbox(
        taskId,
        settleOutboxEntry(outboxEntry, 'failed', errorMessage),
      );
      await this.emitEvent(taskId, checkpoint.stageRevision, 'error.recorded', {
        stage: 'stage2',
        errorCode: 'STAGE2_EXCEPTION',
        message: errorMessage,
      });
      const runtimeFeedback = createRuntimeCoordinatorFeedback({
        taskId,
        stageRevision: checkpoint.stageRevision,
        summary: `Stage 2 runtime exception: ${errorMessage}`,
        details: errorMessage,
        fallbackCategory: 'strategy_blocked',
      });
      await hostContext.state.emitEvent(runtimeFeedback);
      return this.commitStateTransition(
        checkpoint,
        'S4_INTERRUPTED',
        { budgetUsage: updatedBudget },
        {
          reason: errorMessage,
          coordinatorFeedbackId: runtimeFeedback.feedbackId,
        },
      );
    } finally {
      active.activeStrategy = undefined;
      active.budgetTracker = undefined;
      meteredToolchain.revokeAllRelays('Stage 2 iteration ended');
      cleanupTimer();
      budgetTracker.dispose();
    }

    const finalBudget = budgetTracker.getSnapshot();
    const budgetUsage = toBudgetUsage(finalBudget);

    if (
      !feedbackState.current &&
      (outcome.kind === 'blocked_needs_human' ||
        outcome.kind === 'failed' ||
        outcome.kind === 'escalated_to_coordinator')
    ) {
      const autoFeedback =
        outcome.kind === 'escalated_to_coordinator'
          ? createRuntimeCoordinatorFeedback({
              taskId,
              stageRevision: checkpoint.stageRevision,
              summary: outcome.reason,
              category: outcome.category,
              ...(outcome.details !== undefined ? { details: outcome.details } : {}),
              ...(outcome.branchId !== undefined ? { branchId: outcome.branchId } : {}),
              suggestedActions: outcome.suggestedActions,
              fallbackCategory: 'strategy_blocked',
            })
          : outcome.kind === 'blocked_needs_human'
            ? createRuntimeCoordinatorFeedback({
                taskId,
                stageRevision: checkpoint.stageRevision,
                summary: outcome.reason,
                details: `Blocked Stage 2 strategy needs operator intervention. Suggested actions: ${outcome.suggestedActions.join('; ') || '(none)'}`,
                suggestedActions: outcome.suggestedActions,
                fallbackCategory: 'strategy_blocked',
              })
            : createRuntimeCoordinatorFeedback({
                taskId,
                stageRevision: checkpoint.stageRevision,
                summary: `${outcome.errorCode}: ${outcome.message}`,
                details: `Stage 2 failed (retryable=${String(outcome.retryable)}). ${outcome.message}`,
                fallbackCategory: 'strategy_blocked',
              });
      await hostContext.state.emitEvent(autoFeedback);
      feedbackState.current = autoFeedback;
    }

    const feedbackMeta = feedbackState.current
      ? { coordinatorFeedbackId: feedbackState.current.feedbackId }
      : {};

    const outcomeEvent = await this.emitEvent(
      taskId,
      checkpoint.stageRevision,
      'stage2.outcome',
      outcome,
    );
    const budgetEvent = await this.emitEvent(
      taskId,
      checkpoint.stageRevision,
      'budget.updated',
      finalBudget,
    );

    const checkpointWithBudget: TaskCheckpoint = {
      ...checkpoint,
      lastSeq: budgetEvent.seq ?? outcomeEvent.seq,
      budgetUsage,
    };

    switch (outcome.kind) {
      case 'candidate_ready': {
        await this.workspaceManager.appendOutbox(
          taskId,
          settleOutboxEntry(outboxEntry, 'completed'),
        );
        const latency = outcome.metricsSummary.medianLatencyUs;
        const validLatency =
          typeof latency === 'number' && Number.isFinite(latency) && latency > 0;
        let metrics = outcome.metricsSummary;
        if (validLatency) {
          const persistedLatency = await this.loadHostLatencyState(taskId);
          if (
            persistedLatency.timingProtocolVersion === '2' &&
            (persistedLatency.baselineLatencyUs !== undefined ||
              persistedLatency.firstCandidateLatencyUs !== undefined)
          ) {
            const baselineUs =
              persistedLatency.baselineLatencyUs ??
              persistedLatency.firstCandidateLatencyUs ??
              latency;
            const firstUs =
              persistedLatency.firstCandidateLatencyUs ?? baselineUs;
            if (
              persistedLatency.baselineLatencyUs === undefined ||
              persistedLatency.firstCandidateLatencyUs === undefined
            ) {
              await this.saveHostLatencyState(taskId, {
                baselineLatencyUs: baselineUs,
                firstCandidateLatencyUs: firstUs,
                ...(persistedLatency.timingProtocolVersion !== undefined
                  ? { timingProtocolVersion: persistedLatency.timingProtocolVersion }
                  : {}),
                ...(persistedLatency.primaryCaseId !== undefined
                  ? { primaryCaseId: persistedLatency.primaryCaseId }
                  : {}),
                ...(persistedLatency.device !== undefined
                  ? { device: persistedLatency.device }
                  : {}),
              });
            }
            metrics = {
              ...outcome.metricsSummary,
              speedupVsBase: baselineUs / latency,
              gainVsFirst: firstUs / latency,
            };
          }
          // Without an explicitly persisted denominator, keep the raw measurement and
          // never reverse-engineer a baseline from a runner fallback ratio (often 1x).
        }
        const pendingPayload: PendingStage2CheckpointPayload = {
          pendingCandidateId: outcome.candidateId,
          pendingBranchId: outcome.branchId,
          pendingCandidateRef: outcome.candidateRef,
          ...(outcome.experienceDraft !== undefined
            ? { pendingExperienceDraft: outcome.experienceDraft }
            : {}),
        };
        return this.commitStateTransition(
          checkpointWithBudget,
          'S6_VERIFYING',
          {
            bestCandidate: {
              candidateId: outcome.candidateId,
              branchId: outcome.branchId,
              candidateRef: outcome.candidateRef,
              metrics,
            },
            stage2OpaqueState: pendingPayload,
          },
          {
            candidateId: outcome.candidateId,
            branchId: outcome.branchId,
            candidateRef: outcome.candidateRef,
          },
        );
      }

      case 'budget_exhausted': {
        await this.workspaceManager.appendOutbox(
          taskId,
          settleOutboxEntry(outboxEntry, 'completed'),
        );
        const rejectedRefs = await this.rejectedCandidateRefs(taskId);
        const outcomeRef = outcome.bestCandidateRef;
        const checkpointMatch =
          checkpoint.bestCandidate !== undefined &&
          (outcomeRef === undefined || checkpoint.bestCandidate.candidateRef === outcomeRef);
        const handoff =
          outcomeRef !== undefined &&
          outcome.metrics !== undefined &&
          !rejectedRefs.has(outcomeRef)
            ? {
                candidateId:
                  outcome.candidateId ??
                  (checkpointMatch ? checkpoint.bestCandidate!.candidateId : `budget-${taskId}`),
                branchId:
                  outcome.branchId ??
                  (checkpointMatch ? checkpoint.bestCandidate!.branchId : 'arch-0'),
                candidateRef: outcomeRef,
                metrics: outcome.metrics,
              }
            : checkpointMatch &&
                checkpoint.bestCandidate !== undefined &&
                !rejectedRefs.has(checkpoint.bestCandidate.candidateRef)
              ? checkpoint.bestCandidate
              : undefined;
        if (handoff !== undefined) {
          const pendingPayload: PendingStage2CheckpointPayload = {
            pendingCandidateId: handoff.candidateId,
            pendingBranchId: handoff.branchId,
            pendingCandidateRef: handoff.candidateRef,
          };
          return this.commitStateTransition(
            checkpointWithBudget,
            'S6_VERIFYING',
            {
              bestCandidate: handoff,
              stage2OpaqueState: pendingPayload,
            },
            { reason: outcome.summary },
          );
        }
        if (!feedbackState.current) {
          const feedback = createRuntimeCoordinatorFeedback({
            taskId,
            stageRevision: checkpoint.stageRevision,
            summary: outcome.summary,
            details: `Stage 2 exhausted its budget without a deliverable candidate handoff. ${outcome.summary}`,
            suggestedActions: [
              '查看 Stage 2 详情并决定是否重新打开 Stage 1 调整规格/预算策略',
              '修复阻塞后执行 task.recover 或重新运行 Stage 2',
            ],
            fallbackCategory: 'strategy_blocked',
          });
          await hostContext.state.emitEvent(feedback);
          feedbackState.current = feedback;
        }
        return this.commitStateTransition(
          checkpointWithBudget,
          'S4_INTERRUPTED',
          undefined,
          {
            reason: outcome.summary,
            ...(outcome.bestCandidateRef !== undefined
              ? { bestCandidateRef: outcome.bestCandidateRef }
              : {}),
            ...(feedbackState.current
              ? { coordinatorFeedbackId: feedbackState.current.feedbackId }
              : {}),
          },
        );
      }

      case 'blocked_needs_human': {
        // Leave PROCESS_BOUND outbox entry unsettled until recoverInterruptedTask runs.
        return this.commitStateTransition(
          checkpointWithBudget,
          'S4_INTERRUPTED',
          undefined,
          {
            reason: outcome.reason,
            suggestedActions: outcome.suggestedActions,
            ...feedbackMeta,
          },
        );
      }

      case 'interrupted': {
        // Leave PROCESS_BOUND outbox entry unsettled until recoverInterruptedTask settles it.
        return this.commitStateTransition(
          checkpointWithBudget,
          'S4_INTERRUPTED',
          undefined,
          {
            reason: active.interruptReason ?? 'Stage 2 interrupted',
            checkpointSaved: outcome.checkpointSaved,
          },
        );
      }

      case 'escalated_to_coordinator': {
        await this.workspaceManager.appendOutbox(
          taskId,
          settleOutboxEntry(
            outboxEntry,
            'failed',
            `escalated_to_coordinator: ${outcome.category}: ${outcome.reason}`,
          ),
        );
        return this.commitStateTransition(
          checkpointWithBudget,
          'S4_INTERRUPTED',
          undefined,
          {
            reason: outcome.reason,
            category: outcome.category,
            fromRole: outcome.fromRole,
            feedbackId: outcome.feedbackId,
            coordinatorFeedbackId: feedbackState.current?.feedbackId ?? outcome.feedbackId,
            suggestedActions: outcome.suggestedActions,
            ...(outcome.details !== undefined ? { details: outcome.details } : {}),
            ...(outcome.branchId !== undefined ? { branchId: outcome.branchId } : {}),
          },
        );
      }

      case 'failed': {
        await this.workspaceManager.appendOutbox(
          taskId,
          settleOutboxEntry(outboxEntry, 'failed', `${outcome.errorCode}: ${outcome.message}`),
        );
        await this.emitEvent(taskId, checkpoint.stageRevision, 'error.recorded', {
          stage: 'stage2',
          errorCode: outcome.errorCode,
          retryable: outcome.retryable,
          message: outcome.message,
        });
        return this.commitStateTransition(
          checkpointWithBudget,
          'S4_INTERRUPTED',
          undefined,
          {
            errorCode: outcome.errorCode,
            message: outcome.message,
            ...feedbackMeta,
          },
        );
      }
    }
  }

  private async executeStage3Verification(
    taskMeta: TaskMeta,
    checkpoint: TaskCheckpoint,
    active: ActiveTaskExecution,
    opts: RunWorkflowOptions,
  ): Promise<TaskCheckpoint> {
    const taskId = taskMeta.taskId;
    const layout = this.workspaceManager.getLayout(taskId);
    const pending = parsePendingStage2Payload(checkpoint.stage2OpaqueState);
    const candidateRef = pending?.pendingCandidateRef ?? checkpoint.bestCandidate?.candidateRef;

    if (!candidateRef) {
      await this.emitEvent(taskId, checkpoint.stageRevision, 'error.recorded', {
        stage: 'stage3',
        message: 'No pendingCandidateRef or bestCandidate found for Stage 3 verification',
      });
      return this.commitStateTransition(checkpoint, 'S4_INTERRUPTED', undefined, {
        reason: 'Missing candidateRef in S6_VERIFYING checkpoint',
      });
    }

    await this.emitAutoAgentComms(taskId, checkpoint.stageRevision, {
      fromRole: 'stage2_leader',
      toRole: 'stage3_verify',
      kind: 'handoff',
      subject: 'Candidate ready for Stage 3',
      body: `Candidate ${candidateRef} is ready for final verification.`,
      metadata: { candidateRef },
    });

    const attempt = checkpoint.reworkAttempt + 1;
    // Clean up any leftover directories from an interrupted verification attempt before retrying.
    await fs.rm(path.join(layout.stage3Dir, `clean-source-${attempt}`), {
      recursive: true,
      force: true,
    });
    await fs.rm(path.join(layout.stage3Dir, `clean-build-${attempt}`), {
      recursive: true,
      force: true,
    });

    const gitWorkspace = new Stage2GitWorkspace(layout.stage2RepoDir, layout.stage2BranchesDir);
    const existingBranches = await gitWorkspace.listBranches();
    const { tracker: budgetTracker, cleanupTimer } = this.createRestoredBudgetTracker(
      taskMeta.config.budgetLimit,
      checkpoint.budgetUsage,
      existingBranches.map((b) => b.branchId),
    );
    active.budgetTracker = budgetTracker;

    const outboxEntry = buildOutboxEntry({
      taskId,
      stageRevision: checkpoint.stageRevision,
      actionType: 'stage3.verify_candidate',
      replayClass: 'PROCESS_BOUND',
      status: 'in_flight',
      payload: {
        attempt,
        candidateRef,
      },
    });
    await this.workspaceManager.appendOutbox(taskId, outboxEntry);

    const meteredToolchain = new MeteredToolchainService({
      port: this.toolchainPort,
      leaseManager: this.leaseManager,
      budget: budgetTracker,
      evalLedger: new EvalOutboxLedger(this.workspaceManager, taskId, checkpoint.stageRevision),
      defaultPPeakOpsPerSec: taskMeta.environment.pPeakOpsPerSec,
      defaultBPeakBytesPerSec: taskMeta.environment.bPeakBytesPerSec,
    });

    const latencyState = await this.loadHostLatencyState(taskId);
    const compatibleLatency = compatibleLatencyBaseline(latencyState);
    const environment: EnvironmentFingerprint = {
      ...taskMeta.environment,
      ...(this.environmentDefaults ?? {}),
    };
    const stage3RagPort = this.createStage3RagPort(taskMeta, environment);
    const stage3RagEnabled = taskMeta.config.enableRag && this.ragEngine.enabled;
    const stage3Skills = await this.stageSkillLoader.prepareStage3(
      taskMeta,
      environment,
      layout.getStage3AuditDir(attempt),
    );

    const stage3Runner = new Stage3VerificationRunner({
      gitWorkspace,
      meteredToolchain,
      harnesses: {
        resolveForRole: (role) => resolveHarnessForRole(taskMeta, this.harnessRegistry, role),
      },
      auditOnDeterministicFailure: this.auditOnDeterministicFailure,
      ragPort: stage3RagPort,
      enableRag: stage3RagEnabled,
    });

    let verifyResult: Stage3VerificationResult;
    try {
      verifyResult = await stage3Runner.verifyCandidate({
        candidateRef,
        attempt,
        frozenDir: layout.frozenDir,
        stage3Dir: layout.stage3Dir,
        deliveryDir: layout.deliveryDir,
        expectedManifestSha256: checkpoint.frozenManifestSha256,
        environment,
        baselineLatencyUs: compatibleLatency.baselineLatencyUs,
        firstCandidateLatencyUs: compatibleLatency.firstCandidateLatencyUs,
        pPeakOpsPerSec: environment.pPeakOpsPerSec,
        bPeakBytesPerSec: environment.bPeakBytesPerSec,
        warmupRuns: opts.warmupRuns,
        repeatRuns: opts.repeatRuns,
        buildTimeoutMs: opts.buildTimeoutMs,
        auditTimeoutMs: opts.auditTimeoutMs,
        auditModelOverride: opts.auditModelOverride,
        ragPort: stage3RagPort,
        enableRag: stage3RagEnabled,
        prepareAuditEnvelope: stage3Skills.prepareAuditEnvelope,
        signal: active.abortController.signal,
      });
    } catch (err) {
      const budgetSnapshot = budgetTracker.getSnapshot();
      const updatedBudget = toBudgetUsage(budgetSnapshot);

      if (active.interruptReason !== undefined || active.abortController.signal.aborted) {
        return this.commitStateTransition(
          checkpoint,
          'S4_INTERRUPTED',
          { budgetUsage: updatedBudget },
          { reason: active.interruptReason ?? 'Stage 3 verification interrupted' },
        );
      }

      const errorMessage = err instanceof Error ? err.message : String(err);
      await this.workspaceManager.appendOutbox(
        taskId,
        settleOutboxEntry(outboxEntry, 'failed', errorMessage),
      );
      await this.emitEvent(taskId, checkpoint.stageRevision, 'error.recorded', {
        stage: 'stage3',
        message: errorMessage,
      });
      return this.commitStateTransition(
        checkpoint,
        'S4_INTERRUPTED',
        { budgetUsage: updatedBudget },
        { reason: errorMessage },
      );
    } finally {
      active.budgetTracker = undefined;
      cleanupTimer();
      budgetTracker.dispose();
    }

    const finalBudget = budgetTracker.getSnapshot();
    const budgetUsage = toBudgetUsage(finalBudget);
    await this.workspaceManager.appendOutbox(
      taskId,
      settleOutboxEntry(outboxEntry, 'completed'),
    );

    const budgetEvent = await this.emitEvent(
      taskId,
      checkpoint.stageRevision,
      'budget.updated',
      finalBudget,
    );

    if (active.interruptReason !== undefined || active.abortController.signal.aborted) {
      return this.commitStateTransition(
        { ...checkpoint, budgetUsage },
        'S4_INTERRUPTED',
        undefined,
        { reason: active.interruptReason ?? 'Stage 3 interrupted after audit' },
      );
    }
    if (verifyResult.passed) {
      // Publish the staged bundle only after the final deadline/interrupt checks.
      await fs.rm(layout.deliveryDir, { recursive: true, force: true });
      await fs.rename(verifyResult.deliveryDir, layout.deliveryDir);
      const publishedReportPath = path.join(layout.deliveryDir, VERIFICATION_REPORT_FILENAME);
      const gateEvent = await this.emitEvent(
        taskId,
        checkpoint.stageRevision,
        'stage3.gate_result',
        {
          passed: true,
          attempt: verifyResult.attempt,
          candidateRef: verifyResult.candidateRef,
          reportPath: publishedReportPath,
          metrics: verifyResult.metrics,
        },
      );

      await this.emitAutoAgentComms(taskId, checkpoint.stageRevision, {
        fromRole: 'stage3_verify',
        toRole: 'coordinator',
        kind: 'verdict',
        subject: 'Stage 3 verification passed',
        body: `Candidate ${verifyResult.candidateRef} passed all delivery gates.`,
        metadata: { candidateRef: verifyResult.candidateRef, passed: true },
      });
      const experienceDraft =
        pending?.pendingExperienceDraft !== undefined && stage3RagEnabled
          ? {
              ...pending.pendingExperienceDraft,
              originStage: 'stage2' as const,
              attempt: verifyResult.attempt,
              candidateRef: verifyResult.candidateRef,
              lineageId: `${taskId}:${pending.pendingBranchId}`,
              targetSoc: pending.pendingExperienceDraft.targetSoc ?? environment.npuDeviceName,
              cannVersion:
                pending.pendingExperienceDraft.cannVersion ?? environment.cannVersion,
            }
          : undefined;
      const ragIntent =
        experienceDraft !== undefined
          ? await this.queueRagWriteback(taskId, checkpoint.stageRevision, 'refactor', {
              attempt: verifyResult.attempt,
              candidateRef: verifyResult.candidateRef,
              verdict: 'passed',
              draft: experienceDraft,
            })
          : undefined;

      const delivered = await this.commitStateTransition(
        {
          ...checkpoint,
          lastSeq: gateEvent.seq ?? budgetEvent.seq,
          budgetUsage,
        },
        'S7_DELIVERED',
        {
          bestCandidate: {
            candidateId: pending?.pendingCandidateId ?? checkpoint.bestCandidate?.candidateId ?? 'delivered',
            branchId: pending?.pendingBranchId ?? checkpoint.bestCandidate?.branchId ?? 'arch-0',
            candidateRef: verifyResult.candidateRef,
            metrics: verifyResult.metrics,
          },
          reworkAttempt: attempt,
          committedRagVerdicts: this.withCommittedRagVerdict(
            checkpoint,
            verifyResult.attempt,
            verifyResult.candidateRef,
            'passed',
          ),
          clearLatestRejection: true,
          clearStage2OpaqueState: true,
        },
        {
          attempt: verifyResult.attempt,
          candidateRef: verifyResult.candidateRef,
          reportPath: publishedReportPath,
        },
      );
      if (ragIntent !== undefined) {
        await this.consumeRagWriteback(ragIntent);
      }
      await this.writeTaskJournal(taskId);
      return delivered;
    }

    const gateEvent = await this.emitEvent(
      taskId,
      checkpoint.stageRevision,
      'stage3.gate_result',
      {
        passed: false,
        attempt: verifyResult.attempt,
        candidateRef: verifyResult.candidateRef,
        rejectionPath: verifyResult.rejectionPath,
        rejectionDiagnostic: verifyResult.rejectionDiagnostic,
      },
    );

    await this.emitAutoAgentComms(taskId, checkpoint.stageRevision, {
      fromRole: 'stage3_verify',
      toRole: 'stage2_leader',
      kind: 'verdict',
      subject: 'Stage 3 verification rejected',
      body: `Candidate ${verifyResult.candidateRef} was rejected; rework is required.`,
      metadata: {
        candidateRef: verifyResult.candidateRef,
        passed: false,
        rejectionDiagnostic: verifyResult.rejectionDiagnostic,
      },
    });
    const rejectedIntent =
      verifyResult.antiPatternDraft !== undefined
        ? await this.queueRagWriteback(taskId, checkpoint.stageRevision, 'anti_pattern', {
            attempt: verifyResult.attempt,
            candidateRef: verifyResult.candidateRef,
            verdict: 'rejected',
            draft: {
              ...verifyResult.antiPatternDraft,
              originStage: 'stage3' as const,
              attempt: verifyResult.attempt,
              candidateRef: verifyResult.candidateRef,
              lineageId: `${taskId}:${verifyResult.attempt}:${verifyResult.candidateRef}`,
            },
          })
        : undefined;
    const rejected = await this.commitStateTransition(
      {
        ...checkpoint,
        lastSeq: gateEvent.seq ?? budgetEvent.seq,
        budgetUsage,
      },
      'S5_REJECTED_REWORK',
      {
        reworkAttempt: attempt,
        committedRagVerdicts: this.withCommittedRagVerdict(
          checkpoint,
          verifyResult.attempt,
          verifyResult.candidateRef,
          'rejected',
        ),
        latestRejection: verifyResult.rejectionDiagnostic,
        clearStage2OpaqueState: true,
      },
      {
        attempt: verifyResult.attempt,
        failedGates: verifyResult.rejectionDiagnostic.failedGates,
      },
    );
    if (rejectedIntent !== undefined) {
      await this.consumeRagWriteback(rejectedIntent);
    }
    await this.writeTaskJournal(taskId);
    return rejected;
  }

  private async handleRejectedRework(
    _taskMeta: TaskMeta,
    checkpoint: TaskCheckpoint,
  ): Promise<TaskCheckpoint> {
    return this.commitStateTransition(checkpoint, 'S3_SELF_ITERATING', undefined, {
      reason: `Rework attempt ${checkpoint.reworkAttempt} scheduled`,
    });
  }

  private withCommittedRagVerdict(
    checkpoint: TaskCheckpoint,
    attempt: number,
    candidateRef: string,
    verdict: 'passed' | 'rejected',
  ): NonNullable<TaskCheckpoint['committedRagVerdicts']> {
    const existing = (checkpoint.committedRagVerdicts ?? []).filter(
      (entry) => !(entry.attempt === attempt && entry.candidateRef === candidateRef),
    );
    return [...existing, { attempt, candidateRef, verdict }];
  }

  private async queueRagWriteback(
    taskId: string,
    stageRevision: number,
    kind: 'refactor' | 'anti_pattern',
    payload: {
      attempt: number;
      candidateRef: string;
      verdict: 'passed' | 'rejected';
      draft: Record<string, unknown>;
    },
  ): Promise<OutboxEntry> {
    const operationId = `${taskId}:${payload.attempt}:${payload.candidateRef}:${kind}:stage3`;
    const entry = buildOutboxEntry({
      entryId: `rag-${operationId}`,
      taskId,
      stageRevision,
      actionType: 'rag.writeback',
      replayClass: 'REPLAY_SAFE',
      status: 'pending',
      payload: { operationId, kind, ...payload },
    });
    await this.workspaceManager.appendOutbox(taskId, entry);
    return entry;
  }

  private async consumeRagWriteback(entry: OutboxEntry): Promise<void> {
    const payload = entry.payload as {
      operationId: string;
      kind: 'refactor' | 'anti_pattern';
      attempt: number;
      candidateRef: string;
      draft: Record<string, unknown> & { operationId?: string };
    };
    try {
      if (payload.kind === 'refactor') {
        await this.ragEngine.recordRefactorExperience({
          ...(payload.draft as unknown as RefactorExperienceDraft),
          operationId: payload.operationId,
        });
      } else {
        await this.ragEngine.recordAntiPattern({
          ...(payload.draft as unknown as AntiPatternDraft),
          operationId: payload.operationId,
        });
      }
      await this.workspaceManager.appendOutbox(
        entry.taskId,
        settleOutboxEntry(entry, 'completed'),
      );
    } catch (err) {
      await this.workspaceManager.appendOutbox(
        entry.taskId,
        settleOutboxEntry(
          entry,
          'failed',
          `retryable: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    }
  }

  /** Replay pending RAG writebacks for one task after restart or recovery. */
  async replayRagWritebacks(taskId: string): Promise<number> {
    const taskMeta = await this.workspaceManager.loadTaskMeta(taskId);
    const allEntries = projectLatestOutboxEntries(
      await this.workspaceManager.readOutbox(taskId),
    );
    const candidates = allEntries.filter(
      (entry) =>
        entry.actionType === 'rag.writeback' &&
        (entry.status === 'pending' ||
          (entry.status === 'failed' &&
            (entry.errorMessage ?? '').startsWith('retryable:'))),
    );
    let consumed = 0;
    for (const entry of candidates) {
      if (taskMeta.config.enableRag !== true) {
        // Explicit ablation: never learn, and remove the intent permanently.
        await this.workspaceManager.appendOutbox(
          taskId,
          settleOutboxEntry(entry, 'failed', 'skipped: rag_disabled'),
        );
        continue;
      }
      const checkpoint = await this.workspaceManager.loadCheckpoint(taskId);
      const payload = entry.payload as {
        attempt?: number;
        candidateRef?: string;
        verdict?: 'passed' | 'rejected';
      };
      const attempted = payload.attempt ?? 0;
      const candidateRef = payload.candidateRef ?? '';
      const committedVerdict = [...(checkpoint.committedRagVerdicts ?? [])]
        .reverse()
        .find(
          (entry) => entry.attempt === attempted && entry.candidateRef === candidateRef,
        )?.verdict;
      if (committedVerdict === undefined) {
        // The main checkpoint for this attempt has not committed yet; keep pending.
        continue;
      }
      if (committedVerdict !== payload.verdict) {
        await this.workspaceManager.appendOutbox(
          taskId,
          settleOutboxEntry(
            entry,
            'failed',
            'skipped: committed verdict differs from pending writeback',
          ),
        );
        continue;
      }
      await this.consumeRagWriteback(entry);
      consumed += 1;
    }
    await this.writeTaskJournal(taskId);
    return consumed;
  }

  /** Best-effort deterministic human-readable journal; failures never change task state. */
  private async writeTaskJournal(taskId: string): Promise<void> {
    try {
      const layout = this.workspaceManager.getLayout(taskId);
      const meta = await this.workspaceManager.loadTaskMeta(taskId);
      const checkpoint = await this.workspaceManager.loadCheckpoint(taskId);
      const [events, outbox] = await Promise.all([
        this.workspaceManager.readEvents(taskId),
        this.workspaceManager.readOutbox(taskId),
      ]);
      await projectTaskJournal({
        taskDir: layout.taskDir,
        taskId,
        operatorName: meta.operatorName,
        events,
        outbox,
        checkpoint,
      });
    } catch {
      // Journal projection is display-only; main state remains authoritative.
    }
  }

  /** Rebuild the hard eval ledger from durable outbox rows before direct S3/S6 starts. */
  /** Candidate refs already rejected by a committed Stage 3 gate. */
  private async rejectedCandidateRefs(taskId: string): Promise<Set<string>> {
    const events = await this.workspaceManager.readEvents(taskId);
    const refs = new Set<string>();
    for (const event of events) {
      if (event.type !== 'stage3.gate_result') {
        continue;
      }
      const payload = event.payload as { passed?: boolean; candidateRef?: string };
      if (payload.passed === false && typeof payload.candidateRef === 'string') {
        refs.add(payload.candidateRef);
      }
    }
    return refs;
  }

  /** Recover a committed candidate pointer from completed candidate.commit outbox rows. */
  private async hydrateBestCandidateFromOutbox(
    taskId: string,
    checkpoint: TaskCheckpoint,
  ): Promise<TaskCheckpoint> {
    const rejectedRefs = await this.rejectedCandidateRefs(taskId);
    const entries = projectLatestOutboxEntries(
      await this.workspaceManager.readOutbox(taskId),
    ).filter(
      (entry) =>
        entry.actionType === 'candidate.commit' &&
        entry.status === 'completed' &&
        entry.stageRevision === checkpoint.stageRevision,
    );
    const byRef = new Map<string, NonNullable<TaskCheckpoint['bestCandidate']>>();
    const consider = (candidate: NonNullable<TaskCheckpoint['bestCandidate']>): void => {
      if (rejectedRefs.has(candidate.candidateRef)) {
        return;
      }
      const metrics = candidate.metrics;
      if (
        metrics.accuracyPassed !== true ||
        metrics.sanitizerZeroError !== true ||
        typeof metrics.medianLatencyUs !== 'number' ||
        !Number.isFinite(metrics.medianLatencyUs) ||
        metrics.medianLatencyUs <= 0
      ) {
        return;
      }
      const existing = byRef.get(candidate.candidateRef);
      if (
        existing === undefined ||
        (existing.metrics.medianLatencyUs ?? Number.POSITIVE_INFINITY) >
          metrics.medianLatencyUs
      ) {
        byRef.set(candidate.candidateRef, candidate);
      }
    };
    for (const entry of entries) {
      const payload = entry.payload as {
        candidateId?: string;
        branchId?: string;
        candidateRef?: string;
        metrics?: NonNullable<TaskCheckpoint['bestCandidate']>['metrics'];
      };
      if (
        payload.candidateId === undefined ||
        payload.branchId === undefined ||
        payload.candidateRef === undefined ||
        payload.metrics === undefined
      ) {
        continue;
      }
      consider({
        candidateId: payload.candidateId,
        branchId: payload.branchId,
        candidateRef: payload.candidateRef,
        metrics: payload.metrics,
      });
    }
    if (checkpoint.bestCandidate !== undefined) {
      consider(checkpoint.bestCandidate);
    }
    // An already-selected S6 submission pointer wins over re-ranking.
    const pending = parsePendingStage2Payload(checkpoint.stage2OpaqueState);
    const pendingCandidate = pending?.pendingCandidateRef
      ? byRef.get(pending.pendingCandidateRef)
      : undefined;
    const best = pendingCandidate ?? [...byRef.values()].sort((a, b) => {
      const aLatency = a.metrics.medianLatencyUs ?? Number.POSITIVE_INFINITY;
      const bLatency = b.metrics.medianLatencyUs ?? Number.POSITIVE_INFINITY;
      if (aLatency !== bLatency) {
        return aLatency - bLatency;
      }
      return a.candidateRef.localeCompare(b.candidateRef);
    })[0];
    if (best === undefined) {
      return checkpoint;
    }
    if (
      checkpoint.bestCandidate?.candidateRef === best.candidateRef &&
      checkpoint.bestCandidate.metrics !== undefined
    ) {
      return checkpoint;
    }
    const updated = TaskCheckpointSchema.parse({ ...checkpoint, bestCandidate: best });
    await this.workspaceManager.saveCheckpoint(taskId, updated);
    return updated;
  }

  private async reconcileEvalCheckpoint(
    taskId: string,
    checkpoint: TaskCheckpoint,
  ): Promise<TaskCheckpoint> {
    const outboxEntries = await this.workspaceManager.readOutbox(taskId);
    const startedIds = startedEvalOperationIds(outboxEntries);
    if (startedIds.length === 0 && checkpoint.evalLedgerBaseUsed !== undefined) {
      return checkpoint;
    }
    const baseUsed =
      checkpoint.evalLedgerBaseUsed ??
      Math.max(0, checkpoint.budgetUsage.evalsUsed - startedIds.length);
    const evalsUsed = baseUsed + startedIds.length;
    if (
      checkpoint.evalLedgerBaseUsed === baseUsed &&
      checkpoint.budgetUsage.evalsUsed === evalsUsed
    ) {
      return checkpoint;
    }
    const updated = TaskCheckpointSchema.parse({
      ...checkpoint,
      budgetUsage: { ...checkpoint.budgetUsage, evalsUsed },
      evalLedgerBaseUsed: baseUsed,
      updatedAt: new Date().toISOString(),
    });
    await this.workspaceManager.saveCheckpoint(taskId, updated);
    return updated;
  }

  private async commitStateTransition(
    checkpoint: TaskCheckpoint,
    nextState: TaskLifecycleState,
    patch: Parameters<typeof transitionState>[2] = {},
    eventMeta: Record<string, unknown> = {},
  ): Promise<TaskCheckpoint> {
    const prevState = checkpoint.state;
    const transitioned = transitionState(checkpoint, nextState, patch);
    const event = await this.emitEvent(
      transitioned.taskId,
      transitioned.stageRevision,
      'state.transitioned',
      {
        from: prevState,
        to: transitioned.state,
        stageRevision: transitioned.stageRevision,
        ...eventMeta,
      },
    );
    const persisted = TaskCheckpointSchema.parse({
      ...transitioned,
      lastSeq: event.seq,
      updatedAt: event.timestamp,
    });
    await this.workspaceManager.saveCheckpoint(persisted.taskId, persisted);
    return persisted;
  }

  private async persistInterruptedState(
    taskId: string,
    reason: string,
  ): Promise<TaskCheckpoint> {
    const checkpoint = await this.workspaceManager.loadCheckpoint(taskId);
    if (checkpoint.state === 'S4_INTERRUPTED' || isTerminalState(checkpoint.state)) {
      return checkpoint;
    }
    return this.commitStateTransition(checkpoint, 'S4_INTERRUPTED', undefined, { reason });
  }

  private async emitEvent(
    taskId: string,
    stageRevision: number,
    type: WorkflowEventType,
    payload: unknown,
  ): Promise<WorkflowEventEnvelope> {
    const envelope = await this.workspaceManager.appendEvent(taskId, {
      taskId,
      stageRevision,
      type,
      payload,
    });
    this.eventHub.publish(envelope);
    return envelope;
  }

  private async syncCheckpointSeq(taskId: string, explicitSeq?: number): Promise<void> {
    const checkpoint = await this.workspaceManager.loadCheckpoint(taskId);
    let latestSeq = explicitSeq;
    if (latestSeq === undefined) {
      const events = await this.workspaceManager.readEvents(taskId, checkpoint.lastSeq);
      latestSeq = events.reduce((max, item) => (item.seq > max ? item.seq : max), checkpoint.lastSeq);
    }
    if (latestSeq > checkpoint.lastSeq) {
      await this.workspaceManager.saveCheckpoint(
        taskId,
        TaskCheckpointSchema.parse({
          ...checkpoint,
          lastSeq: latestSeq,
          updatedAt: new Date().toISOString(),
        }),
      );
    }
  }

  private createSerialEventQueue(taskId: string, stageRevision: number) {
    let queue: Promise<void> = Promise.resolve();
    return {
      enqueue: (type: WorkflowEventType, payload: unknown): void => {
        queue = queue
          .then(async () => {
            await this.emitEvent(taskId, stageRevision, type, payload);
          })
          .catch(() => undefined);
      },
      flush: (): Promise<void> => queue,
    };
  }

  private createRestoredBudgetTracker(
    limit: BudgetLimit,
    usage: BudgetUsage,
    existingBranchIds: readonly string[],
  ): { tracker: BudgetTracker; cleanupTimer: () => void } {
    const baseNow = this.now;
    let firstNowCall = true;
    const trackerNow = (): number => {
      if (firstNowCall) {
        firstNowCall = false;
        return baseNow() - usage.wallClockElapsedMs;
      }
      return baseNow();
    };

    const tracker = new BudgetTracker(limit, {
      now: trackerNow,
      armWallClockTimer: false,
    });

    for (const branchId of existingBranchIds) {
      tracker.registerBranch(branchId);
    }
    for (let i = existingBranchIds.length; i < usage.branchesCreated; i += 1) {
      tracker.registerBranch(`__restored_branch_${i}`);
    }

    if (usage.evalsUsed > 0) {
      tracker.consumeEval(usage.evalsUsed, 'restore-from-checkpoint');
    }

    return {
      tracker,
      cleanupTimer: () => undefined,
    };
  }

  private async loadHostLatencyState(taskId: string): Promise<HostLatencyState> {
    const layout = this.workspaceManager.getLayout(taskId);
    const filePath = path.join(layout.stage2Dir, HOST_LATENCY_FILENAME);
    try {
      return await readJsonFile<HostLatencyState>(filePath);
    } catch (err) {
      if (isErrnoException(err) && err.code === 'ENOENT') {
        return {};
      }
      throw err;
    }
  }

  private async saveHostLatencyState(taskId: string, state: HostLatencyState): Promise<void> {
    const layout = this.workspaceManager.getLayout(taskId);
    const filePath = path.join(layout.stage2Dir, HOST_LATENCY_FILENAME);
    await writeJsonAtomic(filePath, state);
  }

  private async withActiveTask<T>(
    taskId: string,
    externalSignal: AbortSignal | undefined,
    fn: (active: ActiveTaskExecution) => Promise<T>,
  ): Promise<T> {
    if (this.activeTasks.has(taskId)) {
      throw new Error(`Task "${taskId}" already has an active execution in progress`);
    }

    const abortController = new AbortController();
    const onExternalAbort = () => {
      if (!abortController.signal.aborted) {
        abortController.abort(externalSignal?.reason);
      }
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        abortController.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    let resolveCompletion!: () => void;
    const completionPromise = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });

    const active: ActiveTaskExecution = {
      taskId,
      abortController,
      completionPromise,
    };
    this.activeTasks.set(taskId, active);

    try {
      return await fn(active);
    } finally {
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
      this.activeTasks.delete(taskId);
      resolveCompletion();
    }
  }
}
