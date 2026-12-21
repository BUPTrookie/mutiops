import {
  AgentCommsMessageSchema,
  StudentQuestionPayloadSchema,
  type AgentCommsKind,
  type AgentCommsMessage,
  type CollaborationArtifact,
  type CollaborationDelivery,
  type CollaborationDispatchAttempt,
  type CollaborationEvent,
  type CollaborationGate,
  type CollaborationLegacyImportResponse,
  type CollaborationMessage,
  type CollaborationMessageKind,
  type CollaborationRun,
  type CollaborationSenderInput,
  type CollaborationTarget,
} from '@multiops/contracts';
import {
  CollaborationAccessError,
  CollaborationConflictError,
  CollaborationNotFoundError,
  CollaborationStore,
  CollaborationStoreError,
  CollaborationUnavailableError,
  isCollaborationSqliteAvailable,
  type TaskWorkspaceManager,
} from '@multiops/workspace-manager';
import { CollaborationV2Adapter } from '@multiops/workflow-engine';
import type {
  CollaborationCapability,
  TaskCollaborationAnswerQuestionParams,
  TaskCollaborationAnswerQuestionResult,
  TaskCollaborationArtifactParams,
  TaskCollaborationArtifactResult,
  TaskCollaborationInteractionsParams,
  TaskCollaborationInteractionsResult,
  TaskCollaborationListParams,
  TaskCollaborationListResult,
  TaskCollaborationPostSteeringParams,
  TaskCollaborationPostSteeringResult,
  TaskCollaborationResolveGateParams,
  TaskCollaborationResolveGateResult,
  TaskCollaborationSendParams,
  TaskCollaborationSendResult,
  TaskCollaborationSnapshotParams,
  TaskCollaborationSnapshotResult,
} from './rpc-protocol.js';

/** Task-scoped incremental collaboration event payload pushed over WS. */
export interface CollaborationEventNotificationPayload {
  taskId: string;
  runId: string;
  stageRevision: number;
  event: CollaborationEvent;
  message?: CollaborationMessage;
  deliveries?: CollaborationDelivery[];
  delivery?: CollaborationDelivery;
  artifact?: CollaborationArtifact;
  gate?: CollaborationGate;
  dispatch?: CollaborationDispatchAttempt;
}

export interface CollaborationEventEmission {
  payload: CollaborationEventNotificationPayload;
  /** Legacy `event.agent_message` projection for committed v2 messages only. */
  legacyMessage?: AgentCommsMessage;
}

export interface DaemonCollaborationServiceOptions {
  workspaceManager: TaskWorkspaceManager;
  /** Injectable sqlite availability probe (tests simulate old runtimes without node:sqlite). */
  isSqliteAvailable?: () => boolean;
  onEvent?: (emission: CollaborationEventEmission) => void;
  /**
   * Stage 2 execution chain capability. `true` (default) means the Leader/Student
   * dispatch/report control flow runs on the durable v2 mailbox; when `false` the
   * stage-2 chain keeps the legacy v1 JSONL mailbox even if sqlite is available.
   */
  stage2V2Execution?: boolean;
}

const UNAVAILABLE_REASON =
  'node:sqlite is unavailable in this runtime; collaboration v2 falls back to the legacy v1 mailbox';

const SAFE_ARTIFACT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const LEGACY_KIND_BY_COLLAB_KIND: Record<CollaborationMessageKind, AgentCommsKind> = {
  brief: 'brief',
  dispatch: 'brief',
  report: 'report',
  worker_done: 'report',
  question: 'question',
  reply: 'reply',
  escalation: 'escalation',
  decision_gate: 'question',
  verdict: 'verdict',
  steering: 'steering',
  handoff: 'handoff',
  status: 'report',
};

const LEGACY_TO_ROLE_BY_TARGET_KIND: Record<CollaborationTarget['kind'], string> = {
  leader: 'stage2_leader',
  student: 'stage2_subagent',
  dispatch: 'dispatch',
  user: 'user',
  role: 'role',
};

function legacyToRoleForTarget(target: CollaborationTarget): string {
  if (target.kind === 'dispatch') return `dispatch:${target.dispatchId}`;
  if (target.kind === 'role') return target.role;
  return LEGACY_TO_ROLE_BY_TARGET_KIND[target.kind];
}

/**
 * Project a committed v2 collaboration message into the legacy `AgentCommsMessage`
 * shape used by `event.agent_message` consumers. Projection is read-only and never
 * writes `agent_messages.jsonl`.
 */
export function projectCollaborationMessageToLegacy(
  message: CollaborationMessage,
  deliveries: readonly CollaborationDelivery[],
): AgentCommsMessage {
  const branchId = message.branchId ?? message.from.branchId;
  const metadata: Record<string, unknown> = {
    ...(message.metadata ?? {}),
    collaborationRunId: message.runId,
    collaborationMessageId: message.messageId,
    collaborationOrigin: message.origin,
    collaborationKind: message.kind,
    collaborationDeliveryIds: deliveries.map((delivery) => delivery.deliveryId),
    collaborationDeliveryStatuses: deliveries.map((delivery) => ({
      deliveryId: delivery.deliveryId,
      status: delivery.status,
    })),
  };
  return AgentCommsMessageSchema.parse({
    messageId: message.messageId,
    seq: message.legacySeq ?? message.seq,
    taskId: message.taskId,
    stageRevision: message.stageRevision,
    fromRole: message.from.role,
    toRole: legacyToRoleForTarget(message.to),
    ...(branchId !== undefined ? { branchId } : {}),
    kind: LEGACY_KIND_BY_COLLAB_KIND[message.kind],
    subject: message.subject,
    body: message.body,
    ...(message.replyToId !== undefined ? { replyToId: message.replyToId } : {}),
    metadata,
    timestamp: message.createdAt,
  });
}

function isTextMime(mime: string): boolean {
  const lower = mime.toLowerCase();
  return (
    lower.startsWith('text/') ||
    lower === 'application/json' ||
    lower.endsWith('+json') ||
    lower === 'application/xml' ||
    lower.endsWith('+xml') ||
    lower === 'application/yaml' ||
    lower === 'application/x-yaml' ||
    lower === 'application/javascript'
  );
}

function resolveArtifactEncoding(
  requested: 'auto' | 'utf8' | 'base64' | undefined,
  mime: string,
): 'utf8' | 'base64' {
  if (requested === 'utf8' || requested === 'base64') return requested;
  return isTextMime(mime) ? 'utf8' : 'base64';
}

type RunSelector = {
  runId?: string;
  stageRevision?: number;
};

interface ResolvedRunForWrite {
  run: CollaborationRun;
  baselineEventSeq: number;
}

/**
 * Daemon-side collaboration v2 service. Owns per-task `CollaborationStore`
 * instances, lazy run initialization keyed by `(taskId, stageRevision)`,
 * idempotent legacy `agent_messages.jsonl` import, incremental event draining
 * and artifact authorization. All reads are side-effect free with respect to
 * deliveries (no implicit ack).
 */
export class DaemonCollaborationService {
  private readonly workspaceManager: TaskWorkspaceManager;
  private readonly sqliteAvailableOverride?: () => boolean;
  private readonly onEvent?: (emission: CollaborationEventEmission) => void;
  private readonly stage2V2Execution: boolean;
  private readonly stores = new Map<string, CollaborationStore>();
  private readonly eventCursors = new Map<string, number>();
  private readonly taskQueues = new Map<string, Promise<void>>();
  private closed = false;

  constructor(options: DaemonCollaborationServiceOptions) {
    this.workspaceManager = options.workspaceManager;
    this.sqliteAvailableOverride = options.isSqliteAvailable;
    this.onEvent = options.onEvent;
    this.stage2V2Execution = options.stage2V2Execution !== false;
  }

  /**
   * True when the Stage 2 execution chain may use the durable mailbox: the runtime has
   * `node:sqlite` and the operator did not opt out. The engine falls back to the v1
   * JSONL mailbox whenever this is false.
   */
  get stage2CollaborationV2Enabled(): boolean {
    return this.stage2V2Execution && !this.closed && this.isSqliteAvailable();
  }

  /** Global capability advertised via `system.info.collaboration`. */
  getCapability(): CollaborationCapability {
    const available = this.isSqliteAvailable();
    if (!available) {
      return {
        v2: false,
        mode: 'legacy',
        sqlite: false,
        legacyImport: false,
        artifacts: false,
        execution: 'v1',
        reason: UNAVAILABLE_REASON,
      };
    }
    return {
      v2: true,
      mode: 'v2',
      sqlite: true,
      legacyImport: true,
      artifacts: true,
      execution: this.stage2V2Execution ? 'v2' : 'v1',
    };
  }

  /** Close every opened per-task store. Safe to call multiple times. */
  close(): void {
    this.closed = true;
    for (const store of this.stores.values()) {
      try {
        store.close();
      } catch {
        // Best-effort teardown during daemon shutdown.
      }
    }
    this.stores.clear();
    this.eventCursors.clear();
  }

  /**
   * Close and evict the cached SQLite store for one task (e.g. before its Stage 2
   * workspace is archived on a Stage 1 reopen). The next access reopens a fresh store.
   */
  releaseTaskStore(taskId: string): void {
    const store = this.stores.get(taskId);
    if (store) {
      try {
        store.close();
      } catch {
        // Best-effort release; the directory move reports any remaining lock.
      }
      this.stores.delete(taskId);
    }
    const cursorPrefix = `${taskId}\u0000`;
    for (const key of [...this.eventCursors.keys()]) {
      if (key.startsWith(cursorPrefix)) {
        this.eventCursors.delete(key);
      }
    }
  }

  /**
   * Store handle used by the workflow engine's Stage 2 v2 adapter. Sharing the daemon
   * instance keeps one SQLite connection (and one event cursor) per task.
   */
  getCollaborationStore(taskId: string): CollaborationStore {
    return this.getStore(taskId);
  }

  /**
   * The engine writes dispatches/reports directly to the shared store, so it notifies
   * us after each commit. Only already-watched runs push; unwatched runs stay lazy and
   * are read in full by the next snapshot.
   */
  async notifyEngineWrites(taskId: string, runId: string): Promise<void> {
    if (this.closed) return;
    const store = this.stores.get(taskId);
    if (!store) return;
    const key = this.eventCursorKey(taskId, runId);
    const cursor = this.eventCursors.get(key);
    if (cursor === undefined) return;
    const run = await store.getRun(runId);
    if (!run) return;
    await this.runSerialized(taskId, async () => {
      await this.drainNewEvents(store, taskId, run, cursor);
    });
  }

  async snapshot(input: TaskCollaborationSnapshotParams): Promise<TaskCollaborationSnapshotResult> {
    await this.workspaceManager.loadTaskMeta(input.taskId);
    const capability = this.requireCapability();
    return this.runSerialized(input.taskId, async () => {
      const store = this.getStore(input.taskId);
      const resolved = await this.resolveOrCreateRun(store, input.taskId, runSelectorFrom(input));
      const { result: legacyImport, error: legacyImportError } = await this.autoImportLegacy(
        store,
        resolved.run.runId,
        input.autoImportLegacy,
      );
      const limit = input.limit ?? 200;
      const afterSeq = input.afterSeq ?? 0;

      let messages: CollaborationMessage[];
      let nextSeq: number;
      let hasMore: boolean;
      if (input.messageId !== undefined) {
        const message = await store.getMessage(resolved.run.runId, input.messageId);
        const matched = message !== undefined ? [message].filter((m) => m.seq > afterSeq) : [];
        messages = matched;
        nextSeq = matched.length > 0 ? matched[matched.length - 1]!.seq : afterSeq;
        hasMore = false;
      } else {
        const listed = await store.listMessages(resolved.run.runId, {
          ...(input.afterSeq !== undefined ? { afterSeq: input.afterSeq } : {}),
          limit,
          ...(input.kind !== undefined ? { kind: input.kind } : {}),
          ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
          ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
          ...(input.dispatchId !== undefined ? { dispatchId: input.dispatchId } : {}),
          ...(input.assignmentId !== undefined ? { assignmentId: input.assignmentId } : {}),
          ...(input.origin !== undefined ? { origin: input.origin } : {}),
          ...(input.includeLegacy !== undefined ? { includeLegacy: input.includeLegacy } : {}),
        });
        messages = listed.messages;
        nextSeq = listed.nextSeq;
        hasMore = listed.hasMore;
      }

      const deliveryResult = await store.listDeliveries(resolved.run.runId, {
        afterSeq: input.deliveriesAfterSeq ?? 0,
        limit,
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.recipientKey !== undefined ? { recipientKey: input.recipientKey } : {}),
      });
      const eventResult = await store.listEvents(resolved.run.runId, {
        afterSeq: input.eventsAfterSeq ?? 0,
        limit,
      });

      await this.drainNewEvents(store, input.taskId, resolved.run, resolved.baselineEventSeq);

      return {
        taskId: input.taskId,
        capability,
        run: resolved.run,
        messages,
        deliveries: deliveryResult.deliveries,
        events: eventResult.events,
        nextSeq,
        deliveryNextSeq: deliveryResult.nextSeq,
        eventNextSeq: eventResult.nextSeq,
        hasMore,
        deliveriesHasMore: deliveryResult.hasMore,
        eventsHasMore: eventResult.hasMore,
        ...(legacyImport !== undefined ? { legacyImport } : {}),
        ...(legacyImportError !== undefined ? { legacyImportError } : {}),
      };
    });
  }

  async list(input: TaskCollaborationListParams): Promise<TaskCollaborationListResult> {
    await this.workspaceManager.loadTaskMeta(input.taskId);
    const capability = this.requireCapability();
    return this.runSerialized(input.taskId, async () => {
      const store = this.getStore(input.taskId);
      const resolved = await this.resolveOrCreateRun(store, input.taskId, runSelectorFrom(input));
      const { result: legacyImport, error: legacyImportError } = await this.autoImportLegacy(
        store,
        resolved.run.runId,
        input.autoImportLegacy,
      );
      const limit = input.limit ?? 100;
      const view = input.view ?? 'messages';
      const afterSeq = input.afterSeq ?? 0;

      let messages: CollaborationMessage[] = [];
      let deliveries: CollaborationDelivery[] = [];
      let events: CollaborationEvent[] = [];
      let nextSeq = afterSeq;
      let hasMore = false;

      if (view === 'messages' && input.messageId !== undefined) {
        const message = await store.getMessage(resolved.run.runId, input.messageId);
        if (message && matchesMessageFilters(message, input, afterSeq)) {
          messages = [message];
          nextSeq = message.seq;
        }
      } else {
        const read = await store.read({
          runId: resolved.run.runId,
          view,
          ...(input.afterSeq !== undefined ? { afterSeq: input.afterSeq } : {}),
          limit,
          ...(input.kind !== undefined ? { kind: input.kind } : {}),
          ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
          ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
          ...(input.dispatchId !== undefined ? { dispatchId: input.dispatchId } : {}),
          ...(input.assignmentId !== undefined ? { assignmentId: input.assignmentId } : {}),
          ...(input.origin !== undefined ? { origin: input.origin } : {}),
          ...(input.includeLegacy !== undefined ? { includeLegacy: input.includeLegacy } : {}),
          ...(input.recipientKey !== undefined ? { recipientKey: input.recipientKey } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
        });
        messages = read.messages;
        deliveries = read.deliveries;
        events = read.events;
        nextSeq = read.nextSeq;
        hasMore = read.hasMore;
      }

      await this.drainNewEvents(store, input.taskId, resolved.run, resolved.baselineEventSeq);

      return {
        taskId: input.taskId,
        capability,
        run: resolved.run,
        runId: resolved.run.runId,
        view,
        messages,
        deliveries,
        events,
        nextSeq,
        hasMore,
        ...(legacyImport !== undefined ? { legacyImport } : {}),
        ...(legacyImportError !== undefined ? { legacyImportError } : {}),
      };
    });
  }

  async send(input: TaskCollaborationSendParams): Promise<TaskCollaborationSendResult> {
    await this.workspaceManager.loadTaskMeta(input.taskId);
    const capability = this.requireCapability();
    return this.runSerialized(input.taskId, async () => {
      const store = this.getStore(input.taskId);
      const resolved = await this.resolveOrCreateRun(store, input.taskId, runSelectorFrom(input));
      const { result: legacyImport, error: legacyImportError } = await this.autoImportLegacy(
        store,
        resolved.run.runId,
        input.autoImportLegacy,
      );
      const actor = input.actor ?? input.from?.userId ?? input.from?.role ?? 'user';
      const from: CollaborationSenderInput =
        input.from ?? { role: 'user', userId: actor, verifiedBy: 'host' };
      const result = await store.sendMessage({
        runId: resolved.run.runId,
        actor,
        requestId: input.requestId,
        ...(input.operation !== undefined ? { operation: input.operation } : {}),
        ...(input.expectedStageRevision !== undefined
          ? { expectedStageRevision: input.expectedStageRevision }
          : {}),
        message: {
          ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
          from,
          to: input.to,
          kind: input.kind,
          ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
          ...(input.replyToId !== undefined ? { replyToId: input.replyToId } : {}),
          ...(input.assignmentId !== undefined ? { assignmentId: input.assignmentId } : {}),
          ...(input.dispatchId !== undefined ? { dispatchId: input.dispatchId } : {}),
          ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
          subject: input.subject,
          body: input.body,
          ...(input.typedPayload !== undefined ? { typedPayload: input.typedPayload } : {}),
          ...(input.artifactRefs !== undefined ? { artifactRefs: input.artifactRefs } : {}),
          ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
          ...(input.createdAt !== undefined ? { createdAt: input.createdAt } : {}),
        },
      });

      await this.drainNewEvents(store, input.taskId, resolved.run, resolved.baselineEventSeq);
      const latestRun = (await store.getRun(resolved.run.runId)) ?? resolved.run;
      return {
        taskId: input.taskId,
        capability,
        run: latestRun,
        message: result.message,
        deliveries: result.deliveries,
        receipt: result.receipt,
        replayed: result.replayed,
        ...(legacyImport !== undefined ? { legacyImport } : {}),
        ...(legacyImportError !== undefined ? { legacyImportError } : {}),
      };
    });
  }

  async readArtifact(
    input: TaskCollaborationArtifactParams,
  ): Promise<TaskCollaborationArtifactResult> {
    await this.workspaceManager.loadTaskMeta(input.taskId);
    const capability = this.requireCapability();
    if (!SAFE_ARTIFACT_ID.test(input.artifactId)) {
      throw new CollaborationAccessError(
        `Unsafe collaboration artifact id (path traversal or unsupported characters rejected): "${input.artifactId}"`,
      );
    }
    return this.runSerialized(input.taskId, async () => {
      const store = this.getStore(input.taskId);
      const run = await this.resolveExistingRun(store, input.taskId, runSelectorFrom(input));
      if (!run) {
        throw new CollaborationNotFoundError(
          `No collaboration run exists for task "${input.taskId}"${
            input.stageRevision !== undefined
              ? ` at stageRevision ${input.stageRevision}`
              : ''
          }${input.runId !== undefined ? ` with runId "${input.runId}"` : ''}`,
        );
      }
      const { artifact, content } = await store.readArtifact(run.runId, input.artifactId, {
          ...(input.assignmentId !== undefined ? { assignmentId: input.assignmentId } : {}),
          ...(input.dispatchId !== undefined ? { dispatchId: input.dispatchId } : {}),
        },
      );
      const encoding = resolveArtifactEncoding(input.encoding, artifact.mime);
      const buffer = Buffer.from(content);
      return {
        taskId: input.taskId,
        runId: run.runId,
        artifact,
        encoding,
        content: encoding === 'utf8' ? buffer.toString('utf8') : buffer.toString('base64'),
        byteLength: content.byteLength,
      };
    });
  }

  /**
   * Pending (or closed, with `includeClosed`) durable interactions as the strategy sees
   * them: gate entries addressed to the human, student questions, steering notes. Reading
   * never mutates deliveries (no implicit ack).
   */
  async interactions(
    input: TaskCollaborationInteractionsParams,
  ): Promise<TaskCollaborationInteractionsResult> {
    await this.workspaceManager.loadTaskMeta(input.taskId);
    const capability = this.requireCapability();
    return this.runSerialized(input.taskId, async () => {
      const store = this.getStore(input.taskId);
      const resolved = await this.resolveOrCreateRun(store, input.taskId, runSelectorFrom(input));
      const { result: legacyImport, error: legacyImportError } = await this.autoImportLegacy(
        store,
        resolved.run.runId,
        input.autoImportLegacy,
      );
      const adapter = await this.controlPlaneAdapter(store, resolved.run);
      const interactions = await adapter.readPendingInteractions({
        ...(input.kinds !== undefined ? { kinds: input.kinds } : {}),
        ...(input.role !== undefined ? { role: input.role } : {}),
        ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
        ...(input.dispatchId !== undefined ? { dispatchId: input.dispatchId } : {}),
        ...(input.afterSeq !== undefined ? { afterSeq: input.afterSeq } : {}),
        ...(input.includeClosed !== undefined ? { includeClosed: input.includeClosed } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      });
      await this.drainNewEvents(store, input.taskId, resolved.run, resolved.baselineEventSeq);
      const latestRun = (await store.getRun(resolved.run.runId)) ?? resolved.run;
      return {
        taskId: input.taskId,
        capability,
        run: latestRun,
        interactions,
        ...(legacyImport !== undefined ? { legacyImport } : {}),
        ...(legacyImportError !== undefined ? { legacyImportError } : {}),
      };
    });
  }

  /**
   * Durable human answer to a Student question that waits on the Leader inbox. Questions
   * bound to a human gate must be resolved through `resolveGate` instead.
   */
  async answerQuestion(
    input: TaskCollaborationAnswerQuestionParams,
  ): Promise<TaskCollaborationAnswerQuestionResult> {
    await this.workspaceManager.loadTaskMeta(input.taskId);
    const capability = this.requireCapability();
    return this.runSerialized(input.taskId, async () => {
      const store = this.getStore(input.taskId);
      const resolved = await this.resolveOrCreateRun(store, input.taskId, runSelectorFrom(input));
      const question = await store.getMessage(resolved.run.runId, input.questionMessageId);
      if (question === undefined) {
        throw new CollaborationNotFoundError(
          `question message "${input.questionMessageId}" not found`,
        );
      }
      if (question.kind !== 'question' && question.kind !== 'escalation') {
        throw new CollaborationConflictError(
          `message "${input.questionMessageId}" is ${question.kind}, expected a question`,
        );
      }
      if (questionWaitsOnHumanGate(question)) {
        throw new CollaborationConflictError(
          `question "${input.questionMessageId}" waits on a human gate; resolve the gate instead`,
        );
      }
      const adapter = await this.controlPlaneAdapter(store, resolved.run);
      const receipt = await adapter.deliverAnswerToDispatch({
        questionMessageId: input.questionMessageId,
        ...(input.dispatchId !== undefined ? { dispatchId: input.dispatchId } : {}),
        answer: input.answer,
        answeredBy: 'human',
        ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
      });
      await this.drainNewEvents(store, input.taskId, resolved.run, resolved.baselineEventSeq);
      const latestRun = (await store.getRun(resolved.run.runId)) ?? resolved.run;
      return {
        taskId: input.taskId,
        capability,
        run: latestRun,
        receipt,
      };
    });
  }

  /**
   * Resolve a durable human gate (resume / abort / override_instruction) with the same
   * CAS, reply, abort-status and gate-steering semantics the strategy itself uses. The
   * live in-memory human wait is bridged separately by the server handler.
   */
  async resolveGate(
    input: TaskCollaborationResolveGateParams,
  ): Promise<TaskCollaborationResolveGateResult> {
    await this.workspaceManager.loadTaskMeta(input.taskId);
    const capability = this.requireCapability();
    return this.runSerialized(input.taskId, async () => {
      const store = this.getStore(input.taskId);
      const resolved = await this.resolveOrCreateRun(store, input.taskId, runSelectorFrom(input));
      const adapter = await this.controlPlaneAdapter(store, resolved.run);
      const receipt = await adapter.resolveHumanGate({
        gateId: input.gateId,
        decision: input.decision,
        responder: 'human',
        ...(input.instruction !== undefined ? { instruction: input.instruction } : {}),
        ...(input.selectedAction !== undefined ? { selectedAction: input.selectedAction } : {}),
        ...(input.message !== undefined ? { message: input.message } : {}),
        ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
        ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
      });
      await this.drainNewEvents(store, input.taskId, resolved.run, resolved.baselineEventSeq);
      const latestRun = (await store.getRun(resolved.run.runId)) ?? resolved.run;
      const gate = await store.getGate(input.gateId).catch(() => undefined);
      return {
        taskId: input.taskId,
        capability,
        run: latestRun,
        receipt,
        ...(gate !== undefined ? { gate } : {}),
        assistanceResolved: false,
      };
    });
  }

  /**
   * Post a persistent human steering note. Leader steering lands in the Leader logical
   * session; Student steering requires an explicit branchId (never broadcast).
   */
  async postSteering(
    input: TaskCollaborationPostSteeringParams,
  ): Promise<TaskCollaborationPostSteeringResult> {
    await this.workspaceManager.loadTaskMeta(input.taskId);
    const capability = this.requireCapability();
    return this.runSerialized(input.taskId, async () => {
      const store = this.getStore(input.taskId);
      const resolved = await this.resolveOrCreateRun(store, input.taskId, runSelectorFrom(input));
      const adapter = await this.controlPlaneAdapter(store, resolved.run);
      const receipt = await adapter.postSteering({
        instruction: input.instruction,
        targetRole: input.targetRole,
        ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
        ...(input.dispatchId !== undefined ? { dispatchId: input.dispatchId } : {}),
        ...(input.gateId !== undefined ? { gateId: input.gateId } : {}),
        ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
      });
      await this.drainNewEvents(store, input.taskId, resolved.run, resolved.baselineEventSeq);
      const latestRun = (await store.getRun(resolved.run.runId)) ?? resolved.run;
      return {
        taskId: input.taskId,
        capability,
        run: latestRun,
        receipt,
      };
    });
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private isSqliteAvailable(): boolean {
    try {
      return this.sqliteAvailableOverride
        ? this.sqliteAvailableOverride()
        : isCollaborationSqliteAvailable();
    } catch {
      return false;
    }
  }

  private requireCapability(): CollaborationCapability {
    if (this.closed) {
      throw new CollaborationUnavailableError('Collaboration service is closed');
    }
    const capability = this.getCapability();
    if (!capability.v2) {
      throw new CollaborationUnavailableError(UNAVAILABLE_REASON);
    }
    return capability;
  }

  private getStore(taskId: string): CollaborationStore {
    const existing = this.stores.get(taskId);
    if (existing) return existing;
    const layout = this.workspaceManager.getLayout(taskId);
    try {
      const store = new CollaborationStore(layout);
      this.stores.set(taskId, store);
      return store;
    } catch (err) {
      if (err instanceof CollaborationStoreError) throw err;
      throw new CollaborationUnavailableError(
        `Failed to open collaboration store for task "${taskId}": ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * Per-call control-plane adapter over the shared store. Reusing the workflow engine
   * adapter keeps the durable semantics (parking, CAS, gate reply/abort/steering)
   * identical to the strategy's own calls. Existing session providers are forwarded so a
   * fresh adapter never relabels sessions the engine created. Deliberately no
   * `onActivity`: the caller drains events inside the same serialized section.
   */
  private async controlPlaneAdapter(
    store: CollaborationStore,
    run: CollaborationRun,
  ): Promise<CollaborationV2Adapter> {
    const sessions = await store.listAgentSessions(run.runId).catch(() => []);
    const leader = sessions.find((session) => session.role === 'stage2_leader');
    const student = sessions.find((session) => session.role === 'stage2_subagent');
    return new CollaborationV2Adapter({
      store,
      stageRevision: run.stageRevision,
      actor: 'daemon-control',
      ...(leader !== undefined ? { leaderProvider: leader.provider } : {}),
      ...(student !== undefined ? { studentProvider: student.provider } : {}),
    });
  }

  private async loadCurrentStageRevision(taskId: string): Promise<number> {
    const checkpoint = await this.workspaceManager.loadCheckpoint(taskId);
    return checkpoint.stageRevision;
  }

  private async resolveExistingRun(
    store: CollaborationStore,
    taskId: string,
    selector: RunSelector,
  ): Promise<CollaborationRun | undefined> {
    if (selector.runId !== undefined) {
      const run = await store.getRun(selector.runId);
      if (!run) {
        throw new CollaborationNotFoundError(
          `Collaboration run "${selector.runId}" was not found`,
        );
      }
      if (selector.stageRevision !== undefined && run.stageRevision !== selector.stageRevision) {
        throw new CollaborationConflictError(
          `Collaboration run "${run.runId}" belongs to stageRevision ${run.stageRevision}, not ${selector.stageRevision}`,
        );
      }
      return run;
    }
    const stageRevision =
      selector.stageRevision ?? (await this.loadCurrentStageRevision(taskId));
    return store.getRunByStageRevision(stageRevision);
  }

  private async resolveOrCreateRun(
    store: CollaborationStore,
    taskId: string,
    selector: RunSelector,
  ): Promise<ResolvedRunForWrite> {
    if (selector.runId !== undefined) {
      const run = await this.resolveExistingRun(store, taskId, selector);
      if (!run) {
        throw new CollaborationNotFoundError(
          `Collaboration run "${selector.runId}" was not found`,
        );
      }
      const baselineEventSeq = await this.captureBaselineEventSeq(taskId, store, run.runId);
      return { run, baselineEventSeq };
    }
    const stageRevision =
      selector.stageRevision ?? (await this.loadCurrentStageRevision(taskId));
    const existing = await store.getRunByStageRevision(stageRevision);
    if (existing) {
      const baselineEventSeq = await this.captureBaselineEventSeq(taskId, store, existing.runId);
      return { run: existing, baselineEventSeq };
    }
    const ensured = await store.ensureRun({ taskId, stageRevision });
    return { run: ensured.run, baselineEventSeq: 0 };
  }

  private eventCursorKey(taskId: string, runId: string): string {
    return `${taskId}\u0000${runId}`;
  }

  private async captureBaselineEventSeq(
    taskId: string,
    store: CollaborationStore,
    runId: string,
  ): Promise<number> {
    const key = this.eventCursorKey(taskId, runId);
    const cursor = this.eventCursors.get(key);
    if (cursor !== undefined) return cursor;
    return this.latestEventSeq(store, runId);
  }

  private async latestEventSeq(store: CollaborationStore, runId: string): Promise<number> {
    let after = 0;
    for (let page = 0; page < 100; page += 1) {
      const result = await store.listEvents(runId, { afterSeq: after, limit: 500 });
      after = result.nextSeq;
      if (!result.hasMore) return after;
    }
    return after;
  }

  private async autoImportLegacy(
    store: CollaborationStore,
    runId: string,
    enabled: boolean | undefined,
  ): Promise<{ result?: CollaborationLegacyImportResponse; error?: string }> {
    if (enabled === false) return {};
    try {
      const result = await store.importLegacyMessages(runId);
      return { result };
    } catch (err) {
      if (err instanceof CollaborationConflictError) {
        return { error: err.message };
      }
      throw err;
    }
  }

  private async drainNewEvents(
    store: CollaborationStore,
    taskId: string,
    run: CollaborationRun,
    afterSeq: number,
  ): Promise<void> {
    let cursor = afterSeq;
    for (let page = 0; page < 100; page += 1) {
      const result = await store.listEvents(run.runId, { afterSeq: cursor, limit: 500 });
      for (const event of result.events) {
        cursor = Math.max(cursor, event.streamSeq);
        await this.emitEvent(store, taskId, run, event);
      }
      if (!result.hasMore) break;
    }
    this.eventCursors.set(this.eventCursorKey(taskId, run.runId), cursor);
  }

  private async emitEvent(
    store: CollaborationStore,
    taskId: string,
    run: CollaborationRun,
    event: CollaborationEvent,
  ): Promise<void> {
    const payload: CollaborationEventNotificationPayload = {
      taskId,
      runId: run.runId,
      stageRevision: run.stageRevision,
      event,
    };
    let legacyMessage: AgentCommsMessage | undefined;
    const rawPayload =
      typeof event.payload === 'object' && event.payload !== null
        ? (event.payload as Record<string, unknown>)
        : {};

    if (event.type === 'message.appended' || event.type === 'message.legacy_imported') {
      const messageId = typeof rawPayload.messageId === 'string' ? rawPayload.messageId : undefined;
      if (messageId) {
        const message = await store.getMessage(run.runId, messageId);
        if (message) {
          payload.message = message;
          if (event.type === 'message.appended') {
            const deliveries = (
              await store.listDeliveries(run.runId, { messageId, limit: 500 })
            ).deliveries;
            payload.deliveries = deliveries;
            if (message.origin === 'v2') {
              legacyMessage = projectCollaborationMessageToLegacy(message, deliveries);
            }
          }
        }
      }
    } else if (event.type === 'delivery.updated') {
      const deliveryId =
        typeof rawPayload.deliveryId === 'string' ? rawPayload.deliveryId : undefined;
      if (deliveryId) {
        const delivery = await store.getDelivery(deliveryId);
        if (delivery && delivery.runId === run.runId) {
          payload.delivery = delivery;
        }
      }
    } else if (event.type === 'artifact.saved') {
      const artifactId =
        typeof rawPayload.artifactId === 'string' ? rawPayload.artifactId : undefined;
      if (artifactId) {
        const artifact = await store.getArtifact(run.runId, artifactId).catch(() => undefined);
        if (artifact) payload.artifact = artifact;
      }
    } else if (
      event.type === 'gate.created' ||
      event.type === 'gate.resolved' ||
      event.type === 'gate.cancelled'
    ) {
      const gateId = typeof rawPayload.gateId === 'string' ? rawPayload.gateId : undefined;
      if (gateId) {
        const gate = await store.getGate(gateId).catch(() => undefined);
        if (gate && gate.runId === run.runId) payload.gate = gate;
      }
    } else if (event.type.startsWith('dispatch.')) {
      const dispatchId =
        typeof rawPayload.dispatchId === 'string' ? rawPayload.dispatchId : undefined;
      if (dispatchId) {
        const attempt = await store.getDispatchAttempt(dispatchId).catch(() => undefined);
        if (attempt && attempt.runId === run.runId) payload.dispatch = attempt;
      }
    }

    this.onEvent?.({
      payload,
      ...(legacyMessage !== undefined ? { legacyMessage } : {}),
    });
  }

  private runSerialized<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.taskQueues.get(taskId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => gate);
    this.taskQueues.set(taskId, chained);
    return previous.then(fn).finally(() => {
      release();
      if (this.taskQueues.get(taskId) === chained) {
        this.taskQueues.delete(taskId);
      }
    });
  }
}

function runSelectorFrom(input: {
  runId?: string;
  stageRevision?: number;
}): RunSelector {
  return {
    ...(input.runId !== undefined ? { runId: input.runId } : {}),
    ...(input.stageRevision !== undefined ? { stageRevision: input.stageRevision } : {}),
  };
}

function matchesMessageFilters(
  message: CollaborationMessage,
  filters: {
    kind?: TaskCollaborationSnapshotParams['kind'];
    threadId?: string;
    branchId?: string;
    dispatchId?: string;
    assignmentId?: string;
    origin?: TaskCollaborationSnapshotParams['origin'];
    includeLegacy?: boolean;
  },
  afterSeq: number,
): boolean {
  if (message.seq <= afterSeq) return false;
  if (filters.kind !== undefined && message.kind !== filters.kind) return false;
  if (filters.threadId !== undefined && message.threadId !== filters.threadId) return false;
  if (filters.branchId !== undefined && message.branchId !== filters.branchId) return false;
  if (filters.dispatchId !== undefined && message.dispatchId !== filters.dispatchId) return false;
  if (filters.assignmentId !== undefined && message.assignmentId !== filters.assignmentId) {
    return false;
  }
  if (filters.origin !== undefined && message.origin !== filters.origin) return false;
  if (filters.includeLegacy === false && message.historyOnly) return false;
  return true;
}

/** True when the question opened a human gate and must be answered via gate resolution. */
function questionWaitsOnHumanGate(message: CollaborationMessage): boolean {
  const metadata = message.metadata;
  if (metadata !== undefined && metadata !== null && typeof metadata === 'object') {
    const gateId = (metadata as Record<string, unknown>)['gateId'];
    if (typeof gateId === 'string' && gateId.length > 0) return true;
  }
  const payload = message.typedPayload;
  if (payload !== undefined && payload.schemaId === 'student_question') {
    const parsed = StudentQuestionPayloadSchema.safeParse(payload.payload);
    if (parsed.success && parsed.data.target === 'human') return true;
  }
  return false;
}
