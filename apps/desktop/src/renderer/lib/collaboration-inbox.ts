import type {
  AgentCommsMessage,
  CollaborationCapability,
  CollaborationDelivery,
  CollaborationDeliveryStatus,
  CollaborationEvent,
  CollaborationGate,
  CollaborationMessage,
  CollaborationMessageKind,
  CollaborationMessageOrigin,
  CollaborationRun,
  CollaborationSender,
  CollaborationTarget,
  EventCollaborationNotificationParams,
  HumanGateDecision,
  Stage2CollabHumanGateEntry,
  Stage2CollabInteractionEntry,
  Stage2CollabInteractionKind,
  Stage2CollabInteractionState,
  TaskCollaborationAnswerQuestionParams,
  TaskCollaborationArtifactResult,
  TaskCollaborationInteractionsResult,
  TaskCollaborationPostSteeringParams,
  TaskCollaborationResolveGateParams,
  TaskCollaborationSnapshotParams,
  TaskCollaborationSnapshotResult,
} from './rpc-client.js';

export type CollaborationLegacyImportSummary = NonNullable<
  TaskCollaborationSnapshotResult['legacyImport']
>;

const MAX_STORED_EVENTS = 500;
const MAX_SEEN_EVENT_SEQS = 1000;

/**
 * Incremental Desktop Inbox state. All cursors are independent:
 * - `afterSeq` tracks message seq (`task.collaboration.snapshot` `afterSeq`)
 * - `deliverySeq` tracks delivery seq (`deliveriesAfterSeq`)
 * - `eventSeq` tracks event streamSeq (`eventsAfterSeq`)
 */
export interface CollaborationInboxState {
  taskId?: string;
  runId?: string;
  stageRevision?: number;
  run?: CollaborationRun;
  capability?: CollaborationCapability;
  messages: CollaborationMessage[];
  deliveries: CollaborationDelivery[];
  events: CollaborationEvent[];
  /** Latest pending/claimed interactions from `task.collaboration.interactions` + live gate patches. */
  interactions: Stage2CollabInteractionEntry[];
  afterSeq: number;
  deliverySeq: number;
  eventSeq: number;
  seenEventSeqs: number[];
  legacyImport?: CollaborationLegacyImportSummary;
  legacyImportError?: string;
}

export function createCollaborationInboxState(
  taskId?: string,
  capability?: CollaborationCapability,
): CollaborationInboxState {
  return {
    ...(taskId !== undefined ? { taskId } : {}),
    ...(capability !== undefined ? { capability } : {}),
    messages: [],
    deliveries: [],
    events: [],
    interactions: [],
    afterSeq: 0,
    deliverySeq: 0,
    eventSeq: 0,
    seenEventSeqs: [],
  };
}

export function resetCollaborationInboxState(
  taskId?: string,
  capability?: CollaborationCapability,
): CollaborationInboxState {
  return createCollaborationInboxState(taskId, capability);
}

export interface CollaborationSnapshotTarget {
  taskId: string;
  stageRevision?: number;
  full?: boolean;
  limit?: number;
}

/**
 * Build the next snapshot request. Only resume from stored cursors when the
 * task, run and stageRevision still match; otherwise request a full snapshot.
 */
export function buildCollaborationSnapshotRequest(
  state: CollaborationInboxState,
  target: CollaborationSnapshotTarget,
): TaskCollaborationSnapshotParams {
  const limit = target.limit ?? 200;
  const sameTask = state.taskId === target.taskId;
  const revisionMismatch =
    target.stageRevision !== undefined &&
    state.stageRevision !== undefined &&
    target.stageRevision !== state.stageRevision;
  if (!target.full && sameTask && state.runId !== undefined && !revisionMismatch) {
    return {
      taskId: target.taskId,
      runId: state.runId,
      ...(target.stageRevision !== undefined ? { stageRevision: target.stageRevision } : {}),
      afterSeq: state.afterSeq,
      deliveriesAfterSeq: state.deliverySeq,
      eventsAfterSeq: state.eventSeq,
      limit,
    };
  }
  return {
    taskId: target.taskId,
    ...(target.stageRevision !== undefined ? { stageRevision: target.stageRevision } : {}),
    afterSeq: 0,
    deliveriesAfterSeq: 0,
    eventsAfterSeq: 0,
    limit,
  };
}

export function snapshotRunChanged(
  state: CollaborationInboxState,
  response: Pick<TaskCollaborationSnapshotResult, 'taskId' | 'run'>,
): boolean {
  if (state.taskId !== undefined && state.taskId !== response.taskId) return false;
  return state.runId !== undefined && state.runId !== response.run.runId;
}

function compareMessageOrder(a: CollaborationMessage, b: CollaborationMessage): number {
  return (
    a.seq - b.seq ||
    a.createdAt.localeCompare(b.createdAt) ||
    a.messageId.localeCompare(b.messageId)
  );
}

function compareDeliveryOrder(a: CollaborationDelivery, b: CollaborationDelivery): number {
  return (
    a.seq - b.seq ||
    a.createdAt.localeCompare(b.createdAt) ||
    a.deliveryId.localeCompare(b.deliveryId)
  );
}

function compareEventOrder(a: CollaborationEvent, b: CollaborationEvent): number {
  return a.streamSeq - b.streamSeq;
}

export function mergeCollaborationMessages(
  existing: readonly CollaborationMessage[],
  incoming: readonly CollaborationMessage[],
): CollaborationMessage[] {
  const byId = new Map<string, CollaborationMessage>();
  for (const message of existing) {
    byId.set(message.messageId, message);
  }
  for (const message of incoming) {
    const previous = byId.get(message.messageId);
    if (!previous || message.seq >= previous.seq) {
      byId.set(message.messageId, message);
    }
  }
  return Array.from(byId.values()).sort(compareMessageOrder);
}

function deliveryStatusWeight(status: CollaborationDeliveryStatus): number {
  switch (status) {
    case 'pending':
    case 'unknown':
      return 0;
    case 'claimed':
      return 1;
    case 'acked':
    case 'failed':
    case 'cancelled':
      return 2;
  }
}

function isDeliveryNewer(
  incoming: CollaborationDelivery,
  existing: CollaborationDelivery,
): boolean {
  if (incoming.updatedAt > existing.updatedAt) return true;
  if (incoming.updatedAt < existing.updatedAt) return false;
  return deliveryStatusWeight(incoming.status) >= deliveryStatusWeight(existing.status);
}

function deliveriesEqual(a: CollaborationDelivery, b: CollaborationDelivery): boolean {
  return (
    a.status === b.status &&
    a.updatedAt === b.updatedAt &&
    a.turnId === b.turnId &&
    a.reason === b.reason
  );
}

function upsertDeliveries(
  existing: readonly CollaborationDelivery[],
  incoming: readonly CollaborationDelivery[],
): { deliveries: CollaborationDelivery[]; changed: boolean } {
  if (incoming.length === 0) {
    return { deliveries: [...existing], changed: false };
  }
  const byId = new Map<string, CollaborationDelivery>();
  for (const delivery of existing) {
    byId.set(delivery.deliveryId, delivery);
  }
  let changed = false;
  for (const delivery of incoming) {
    const previous = byId.get(delivery.deliveryId);
    if (!previous) {
      byId.set(delivery.deliveryId, delivery);
      changed = true;
      continue;
    }
    if (isDeliveryNewer(delivery, previous) && !deliveriesEqual(previous, delivery)) {
      byId.set(delivery.deliveryId, delivery);
      changed = true;
    }
  }
  if (!changed) return { deliveries: [...existing], changed: false };
  return {
    deliveries: Array.from(byId.values()).sort(compareDeliveryOrder),
    changed: true,
  };
}

export function mergeCollaborationDeliveries(
  existing: readonly CollaborationDelivery[],
  incoming: readonly CollaborationDelivery[],
): CollaborationDelivery[] {
  return upsertDeliveries(existing, incoming).deliveries;
}

function mergeEvents(
  existing: readonly CollaborationEvent[],
  incoming: readonly CollaborationEvent[],
): CollaborationEvent[] {
  const bySeq = new Map<number, CollaborationEvent>();
  for (const event of existing) {
    bySeq.set(event.streamSeq, event);
  }
  for (const event of incoming) {
    if (!bySeq.has(event.streamSeq)) {
      bySeq.set(event.streamSeq, event);
    }
  }
  return Array.from(bySeq.values())
    .sort(compareEventOrder)
    .slice(-MAX_STORED_EVENTS);
}

function addSeenEventSeqs(existing: readonly number[], incoming: readonly number[]): number[] {
  if (incoming.length === 0) return [...existing];
  const set = new Set<number>(existing);
  for (const seq of incoming) {
    set.add(seq);
  }
  return Array.from(set)
    .sort((a, b) => a - b)
    .slice(-MAX_SEEN_EVENT_SEQS);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const DELIVERY_STATUSES: readonly CollaborationDeliveryStatus[] = [
  'pending',
  'claimed',
  'acked',
  'failed',
  'cancelled',
  'unknown',
];

function asDeliveryStatus(value: unknown): CollaborationDeliveryStatus | undefined {
  return typeof value === 'string' && (DELIVERY_STATUSES as readonly string[]).includes(value)
    ? (value as CollaborationDeliveryStatus)
    : undefined;
}

/**
 * Reconstruct a delivery status update from a raw `delivery.updated` event
 * payload during catch-up (snapshot events carry raw payload, live
 * notifications carry an enriched `delivery`).
 */
function applyRawEventToDeliveries(
  deliveries: readonly CollaborationDelivery[],
  event: CollaborationEvent,
): { deliveries: CollaborationDelivery[]; changed: boolean } {
  if (event.type !== 'delivery.updated') {
    return { deliveries: [...deliveries], changed: false };
  }
  const payload = asRecord(event.payload);
  const deliveryId = typeof payload?.deliveryId === 'string' ? payload.deliveryId : undefined;
  const status = asDeliveryStatus(payload?.status);
  if (!deliveryId || !status) {
    return { deliveries: [...deliveries], changed: false };
  }
  const index = deliveries.findIndex((delivery) => delivery.deliveryId === deliveryId);
  if (index < 0) {
    return { deliveries: [...deliveries], changed: false };
  }
  const existing = deliveries[index]!;
  if (event.createdAt < existing.updatedAt) {
    return { deliveries: [...deliveries], changed: false };
  }
  const turnId = typeof payload?.turnId === 'string' ? payload.turnId : existing.turnId;
  const reason = typeof payload?.reason === 'string' ? payload.reason : existing.reason;
  const nextUpdatedAt =
    event.createdAt > existing.updatedAt ? event.createdAt : existing.updatedAt;
  const nextStatusTimestamp = (current?: string): string | undefined => current ?? event.createdAt;
  const patched: CollaborationDelivery = {
    ...existing,
    status,
    updatedAt: nextUpdatedAt,
    ...(turnId !== undefined ? { turnId } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(status === 'claimed' ? { claimedAt: nextStatusTimestamp(existing.claimedAt) } : {}),
    ...(status === 'acked' ? { ackedAt: nextStatusTimestamp(existing.ackedAt) } : {}),
    ...(status === 'failed'
      ? { failedAt: nextStatusTimestamp(existing.failedAt), reason: reason ?? 'failed' }
      : {}),
    ...(status === 'cancelled'
      ? { cancelledAt: nextStatusTimestamp(existing.cancelledAt), reason: reason ?? 'cancelled' }
      : {}),
  };
  if (deliveriesEqual(existing, patched)) {
    return { deliveries: [...deliveries], changed: false };
  }
  const copy = [...deliveries];
  copy[index] = patched;
  return { deliveries: copy.sort(compareDeliveryOrder), changed: true };
}

function maxNumber(...values: Array<number | undefined>): number {
  let max = 0;
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value > max) {
      max = value;
    }
  }
  return max;
}

/**
 * Merge a snapshot response into Inbox state. Messages/deliveries/events are
 * deduped by stable IDs/seq; cross-run responses automatically reset the
 * accumulated projection so two runs never mix.
 */
export function mergeCollaborationSnapshot(
  state: CollaborationInboxState,
  response: TaskCollaborationSnapshotResult,
): CollaborationInboxState {
  const sameRun =
    state.taskId === response.taskId &&
    (state.runId === undefined || state.runId === response.run.runId);
  const base = sameRun
    ? state
    : createCollaborationInboxState(response.taskId, response.capability ?? state.capability);
  const capability = response.capability ?? base.capability;

  const previousSeen = new Set(base.seenEventSeqs);
  let deliveries = base.deliveries;
  let deliveriesChanged = false;
  for (const event of [...response.events].sort(compareEventOrder)) {
    if (previousSeen.has(event.streamSeq)) continue;
    const patched = applyRawEventToDeliveries(deliveries, event);
    if (patched.changed) {
      deliveries = patched.deliveries;
      deliveriesChanged = true;
    }
  }
  const mergedDeliveries = upsertDeliveries(deliveries, response.deliveries);
  if (mergedDeliveries.changed) {
    deliveries = mergedDeliveries.deliveries;
    deliveriesChanged = true;
  }
  if (!deliveriesChanged) {
    deliveries = base.deliveries;
  }

  const messages = mergeCollaborationMessages(base.messages, response.messages);
  const events = mergeEvents(base.events, response.events);
  const seenEventSeqs = addSeenEventSeqs(
    base.seenEventSeqs,
    response.events.map((event) => event.streamSeq),
  );

  const legacyImport = response.legacyImport ?? base.legacyImport;
  const legacyImportError =
    response.legacyImportError !== undefined
      ? response.legacyImportError
      : response.legacyImport !== undefined
        ? undefined
        : base.legacyImportError;

  return {
    taskId: response.taskId,
    runId: response.run.runId,
    stageRevision: response.run.stageRevision,
    run: response.run,
    ...(capability !== undefined ? { capability } : {}),
    messages,
    deliveries,
    events,
    interactions: base.interactions,
    afterSeq: maxNumber(base.afterSeq, response.nextSeq, ...messages.map((m) => m.seq)),
    deliverySeq: maxNumber(
      base.deliverySeq,
      response.deliveryNextSeq,
      ...deliveries.map((d) => d.seq),
    ),
    eventSeq: maxNumber(
      base.eventSeq,
      response.eventNextSeq,
      ...events.map((e) => e.streamSeq),
    ),
    seenEventSeqs,
    ...(legacyImport !== undefined ? { legacyImport } : {}),
    ...(legacyImportError !== undefined ? { legacyImportError } : {}),
  };
}

export interface CollaborationNotificationApplyResult {
  state: CollaborationInboxState;
  changed: boolean;
  /** A snapshot catch-up is needed (missing run state, run switch or event gap). */
  needsCatchUp: boolean;
  runChanged: boolean;
}

/**
 * Apply a live `event.collaboration` notification. Duplicate notifications are
 * ignored by event streamSeq and message/delivery ID; out-of-order events that
 * were never applied are still merged (never dropped just because a newer
 * streamSeq was already seen).
 */
export function applyCollaborationNotification(
  state: CollaborationInboxState,
  params: EventCollaborationNotificationParams,
): CollaborationNotificationApplyResult {
  const unchanged = (needsCatchUp = false, runChanged = false): CollaborationNotificationApplyResult => ({
    state,
    changed: false,
    needsCatchUp,
    runChanged,
  });

  if (state.taskId === undefined || state.taskId !== params.taskId) {
    return unchanged(false, false);
  }
  if (state.runId === undefined) {
    return unchanged(true, false);
  }
  if (params.runId !== state.runId) {
    return unchanged(true, true);
  }

  const event = params.event;
  if (
    state.seenEventSeqs.includes(event.streamSeq) ||
    state.events.some((candidate) => candidate.streamSeq === event.streamSeq)
  ) {
    return unchanged(false, false);
  }

  const gap = state.eventSeq > 0 && event.streamSeq > state.eventSeq + 1;

  let messages = state.messages;
  if (params.message !== undefined) {
    const incoming = params.message;
    if (!messages.some((message) => message.messageId === incoming.messageId)) {
      messages = mergeCollaborationMessages(messages, [incoming]);
    }
  }

  let deliveries = state.deliveries;
  const enrichedDeliveries: CollaborationDelivery[] = [
    ...(params.deliveries ?? []),
    ...(params.delivery !== undefined ? [params.delivery] : []),
  ];
  if (enrichedDeliveries.length > 0) {
    const merged = upsertDeliveries(deliveries, enrichedDeliveries);
    if (merged.changed) deliveries = merged.deliveries;
  }

  // Raw `delivery.updated` payloads cover notifications/catch-up events without
  // an enriched delivery object (and are a no-op when status already matches).
  const patched = applyRawEventToDeliveries(deliveries, event);
  if (patched.changed) deliveries = patched.deliveries;

  const events = mergeEvents(state.events, [event]);
  const seenEventSeqs = addSeenEventSeqs(state.seenEventSeqs, [event.streamSeq]);
  const interactions =
    params.gate !== undefined
      ? applyCollaborationGateSnapshot(state.interactions, params.gate)
      : state.interactions;
  const next: CollaborationInboxState = {
    ...state,
    messages,
    deliveries,
    events,
    interactions,
    eventSeq: Math.max(state.eventSeq, event.streamSeq),
    seenEventSeqs,
  };
  return {
    state: next,
    changed: true,
    needsCatchUp: gap,
    runChanged: false,
  };
}

export interface CollaborationThreadGroup {
  threadId: string;
  rootMessage: CollaborationMessage;
  messages: CollaborationMessage[];
  latestSeq: number;
  replyCount: number;
}

/** Group messages into threads ordered by latest activity (newest thread first). */
export function groupCollaborationThreads(
  messages: readonly CollaborationMessage[],
): CollaborationThreadGroup[] {
  const byThread = new Map<string, CollaborationMessage[]>();
  for (const message of messages) {
    const list = byThread.get(message.threadId) ?? [];
    list.push(message);
    byThread.set(message.threadId, list);
  }
  const groups: CollaborationThreadGroup[] = [];
  for (const [threadId, list] of byThread.entries()) {
    list.sort(compareMessageOrder);
    const rootMessage = list[0]!;
    const latest = list[list.length - 1]!;
    groups.push({
      threadId,
      rootMessage,
      messages: list,
      latestSeq: latest.seq,
      replyCount: Math.max(0, list.length - 1),
    });
  }
  groups.sort(
    (a, b) =>
      b.latestSeq - a.latestSeq ||
      b.rootMessage.createdAt.localeCompare(a.rootMessage.createdAt) ||
      a.threadId.localeCompare(b.threadId),
  );
  return groups;
}

export function indexCollaborationMessages(
  messages: readonly CollaborationMessage[],
): Map<string, CollaborationMessage> {
  const byId = new Map<string, CollaborationMessage>();
  for (const message of messages) {
    byId.set(message.messageId, message);
  }
  return byId;
}

/** Resolve the direct reply parent for a message, if present in the index. */
export function getCollaborationReplyParent(
  message: CollaborationMessage,
  byId: ReadonlyMap<string, CollaborationMessage>,
): CollaborationMessage | undefined {
  return message.replyToId !== undefined ? byId.get(message.replyToId) : undefined;
}

export interface CollaborationMessageFilter {
  origin?: CollaborationMessageOrigin | 'all';
  kind?: CollaborationMessageKind | 'all';
  branchId?: string;
  dispatchId?: string;
  threadId?: string;
}

export function filterCollaborationMessages(
  messages: readonly CollaborationMessage[],
  filter: CollaborationMessageFilter,
): CollaborationMessage[] {
  return messages.filter((message) => {
    if (filter.origin !== undefined && filter.origin !== 'all' && message.origin !== filter.origin) {
      return false;
    }
    if (filter.kind !== undefined && filter.kind !== 'all' && message.kind !== filter.kind) {
      return false;
    }
    if (filter.branchId !== undefined && message.branchId !== filter.branchId) return false;
    if (filter.dispatchId !== undefined && message.dispatchId !== filter.dispatchId) return false;
    if (filter.threadId !== undefined && message.threadId !== filter.threadId) return false;
    return true;
  });
}

export function deliveriesForMessage(
  deliveries: readonly CollaborationDelivery[],
  messageId: string,
): CollaborationDelivery[] {
  return deliveries
    .filter((delivery) => delivery.messageId === messageId)
    .sort(compareDeliveryOrder);
}

export const COLLABORATION_KIND_LABELS: Record<CollaborationMessageKind, string> = {
  brief: '简报',
  dispatch: '派发',
  report: '回报',
  worker_done: '完成',
  question: '提问',
  reply: '回复',
  escalation: '升级',
  decision_gate: '门禁',
  verdict: '裁定',
  steering: '指导',
  handoff: '交接',
  status: '状态',
};

export const COLLABORATION_DELIVERY_STATUS_LABELS: Record<CollaborationDeliveryStatus, string> = {
  pending: '待处理',
  claimed: '已领取',
  acked: '已确认',
  failed: '失败',
  cancelled: '已取消',
  unknown: '未知',
};

export const COLLABORATION_ORIGIN_LABELS: Record<CollaborationMessageOrigin, string> = {
  v2: 'v2',
  legacy_import: '旧版导入',
};

export function collaborationSenderLabel(sender: CollaborationSender): string {
  if (sender.role === 'user') {
    return sender.userId !== undefined ? `user:${sender.userId}` : 'user';
  }
  const detail = sender.dispatchId ?? sender.branchId ?? sender.sessionId;
  return detail !== undefined ? `${sender.role} · ${detail}` : sender.role;
}

export function collaborationTargetLabel(target: CollaborationTarget): string {
  switch (target.kind) {
    case 'leader':
      return target.sessionId !== undefined ? `leader:${target.sessionId}` : 'stage2_leader';
    case 'student':
      return target.sessionId !== undefined
        ? `student:${target.sessionId}`
        : `stage2_subagent:${target.branchId}`;
    case 'dispatch':
      return `dispatch:${target.dispatchId}`;
    case 'user':
      return `user:${target.userId}`;
    case 'role':
      return target.role;
  }
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export interface DecodedCollaborationArtifact {
  bytes: Uint8Array;
  text?: string;
}

export function decodeBase64ToBytes(base64: string): Uint8Array {
  const normalized = base64.replace(/\s+/g, '');
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function decodeCollaborationArtifact(
  result: TaskCollaborationArtifactResult,
): DecodedCollaborationArtifact {
  if (result.encoding === 'utf8') {
    return {
      bytes: new TextEncoder().encode(result.content),
      text: result.content,
    };
  }
  return { bytes: decodeBase64ToBytes(result.content) };
}

/** Fallback-friendly detection for v2 unavailable/old-daemon RPC failures. */
export function isCollaborationV2UnavailableError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as { code?: unknown; data?: unknown };
  const data = asRecord(record.data);
  if (data?.legacyFallback === true || data?.collaborationCode === 'UNAVAILABLE') {
    return true;
  }
  const code = typeof record.code === 'number' ? record.code : undefined;
  // -32003 = unavailable, -32601 = method not found (old daemon without v2 RPCs)
  return code === -32003 || code === -32601;
}

export function mergeLegacyAgentCommsMessages(
  existing: readonly AgentCommsMessage[],
  incoming: readonly AgentCommsMessage[],
): AgentCommsMessage[] {
  const byId = new Map<string, AgentCommsMessage>();
  for (const message of existing) {
    byId.set(message.messageId, message);
  }
  for (const message of incoming) {
    byId.set(message.messageId, message);
  }
  return Array.from(byId.values()).sort(
    (a, b) =>
      a.seq - b.seq ||
      a.timestamp.localeCompare(b.timestamp) ||
      a.messageId.localeCompare(b.messageId),
  );
}

export const COLLABORATION_INTERACTION_KIND_LABELS: Record<Stage2CollabInteractionKind, string> = {
  question: '学生提问',
  reply: '回复',
  steering: '人工指导',
  gate: '人工门禁',
};

export const COLLABORATION_INTERACTION_STATE_LABELS: Record<Stage2CollabInteractionState, string> = {
  pending: '待处理',
  claimed: '已领取',
  acked: '已确认',
  resolved: '已解决',
  cancelled: '已取消',
  expired: '已过期',
  failed: '失败',
  unknown: '未知',
};

export const HUMAN_GATE_DECISION_LABELS: Record<HumanGateDecision, string> = {
  resume: '恢复',
  abort: '中止',
  override_instruction: '覆盖指令',
};

const HUMAN_GATE_DECISIONS: readonly HumanGateDecision[] = ['resume', 'abort', 'override_instruction'];

export function isHumanGateDecision(value: unknown): value is HumanGateDecision {
  return typeof value === 'string' && (HUMAN_GATE_DECISIONS as readonly string[]).includes(value);
}

export function collaborationInteractionKey(
  entry: Pick<Stage2CollabInteractionEntry, 'kind' | 'messageId' | 'gateId' | 'seq'>,
): string {
  return `${entry.kind}:${entry.messageId ?? entry.gateId ?? entry.seq}`;
}

export function sortCollaborationInteractions(
  entries: readonly Stage2CollabInteractionEntry[],
): Stage2CollabInteractionEntry[] {
  return [...entries].sort(
    (a, b) =>
      a.seq - b.seq ||
      a.createdAt.localeCompare(b.createdAt) ||
      collaborationInteractionKey(a).localeCompare(collaborationInteractionKey(b)),
  );
}

/** Union interactions by stable key; incoming entries win over existing ones. */
export function mergeCollaborationInteractions(
  existing: readonly Stage2CollabInteractionEntry[],
  incoming: readonly Stage2CollabInteractionEntry[],
): Stage2CollabInteractionEntry[] {
  const byKey = new Map<string, Stage2CollabInteractionEntry>();
  for (const entry of existing) byKey.set(collaborationInteractionKey(entry), entry);
  for (const entry of incoming) byKey.set(collaborationInteractionKey(entry), entry);
  return sortCollaborationInteractions(Array.from(byKey.values()));
}

/** Apply the full pending-interaction view returned by the daemon RPC. */
export function applyCollaborationInteractionsResult(
  state: CollaborationInboxState,
  result: Pick<TaskCollaborationInteractionsResult, 'taskId' | 'interactions'>,
): CollaborationInboxState {
  if (state.taskId !== undefined && state.taskId !== result.taskId) return state;
  return {
    ...state,
    interactions: sortCollaborationInteractions(result.interactions),
  };
}

export function gateEntryFromSnapshot(gate: CollaborationGate): Stage2CollabHumanGateEntry {
  const resolution = gate.resolution;
  return {
    gateId: gate.gateId,
    kind: gate.kind,
    status: gate.status,
    version: gate.version,
    createdAt: gate.createdAt,
    ...(gate.resolvedAt !== undefined ? { resolvedAt: gate.resolvedAt } : {}),
    ...(resolution?.decision !== undefined ? { decision: resolution.decision } : {}),
    ...(resolution?.responder !== undefined ? { responder: resolution.responder } : {}),
    ...(resolution?.instruction !== undefined ? { instruction: resolution.instruction } : {}),
    ...(resolution?.message !== undefined ? { message: resolution.message } : {}),
    options: gate.options,
    ...(gate.scopeKind === 'dispatch' && gate.scopeId !== undefined
      ? { dispatchId: gate.scopeId }
      : {}),
    ...(gate.sourceMessageId !== undefined ? { sourceMessageId: gate.sourceMessageId } : {}),
    assistanceRequestId: gate.gateId,
  };
}

/**
 * Patch the pending interactions list from a live gate snapshot: a pending gate is
 * upserted, and a gate that left `pending` is dropped from the actionable list.
 */
export function applyCollaborationGateSnapshot(
  entries: readonly Stage2CollabInteractionEntry[],
  gate: CollaborationGate,
): Stage2CollabInteractionEntry[] {
  const snapshot = gateEntryFromSnapshot(gate);
  const index = entries.findIndex((entry) => entry.kind === 'gate' && entry.gateId === gate.gateId);
  if (gate.status !== 'pending') {
    return index < 0 ? [...entries] : entries.filter((_, i) => i !== index);
  }
  if (index >= 0) {
    const existing = entries[index]!;
    const copy = [...entries];
    copy[index] = {
      ...existing,
      state: 'pending',
      gate: {
        ...snapshot,
        ...(existing.gate?.branchId !== undefined ? { branchId: existing.gate.branchId } : {}),
        ...(existing.gate?.dispatchId !== undefined && snapshot.dispatchId === undefined
          ? { dispatchId: existing.gate.dispatchId }
          : {}),
        ...(existing.gate?.replyMessageId !== undefined
          ? { replyMessageId: existing.gate.replyMessageId }
          : {}),
      },
    };
    return copy;
  }
  const added: Stage2CollabInteractionEntry = {
    kind: 'gate',
    state: 'pending',
    seq: 0,
    createdAt: gate.createdAt,
    fromRole: 'stage2_subagent',
    gateId: gate.gateId,
    ...(gate.sourceMessageId !== undefined ? { messageId: gate.sourceMessageId } : {}),
    ...(snapshot.dispatchId !== undefined ? { dispatchId: snapshot.dispatchId } : {}),
    body: gate.options.join('\n'),
    gate: snapshot,
    artifacts: [],
    metadata: { assistanceRequestId: gate.gateId },
  };
  return sortCollaborationInteractions([...entries, added]);
}

/** True when a Student question is bound to a human assistance gate (answer via resolveGate). */
export function isHumanGateBoundQuestion(
  entry: Pick<Stage2CollabInteractionEntry, 'question' | 'gateId' | 'metadata'>,
): boolean {
  if (entry.gateId !== undefined && entry.gateId.length > 0) return true;
  if (entry.question?.target === 'human') return true;
  const gateId = asRecord(entry.metadata)?.['gateId'];
  return typeof gateId === 'string' && gateId.length > 0;
}

export function pendingHumanGateEntries(
  interactions: readonly Stage2CollabInteractionEntry[],
): Stage2CollabInteractionEntry[] {
  return interactions.filter(
    (entry) =>
      entry.kind === 'gate' &&
      entry.gate !== undefined &&
      entry.gate.status === 'pending' &&
      (entry.state === 'pending' || entry.state === 'claimed'),
  );
}

export function answerableQuestionEntries(
  interactions: readonly Stage2CollabInteractionEntry[],
): Stage2CollabInteractionEntry[] {
  return interactions.filter(
    (entry) =>
      entry.kind === 'question' &&
      entry.messageId !== undefined &&
      (entry.state === 'pending' || entry.state === 'claimed') &&
      !isHumanGateBoundQuestion(entry),
  );
}

/** True when a live notification could change the pending interaction list. */
export function eventAffectsCollaborationInteractions(
  params: EventCollaborationNotificationParams,
): boolean {
  if (params.gate !== undefined) return true;
  const type = params.event.type;
  if (type === 'gate.created' || type === 'gate.resolved' || type === 'gate.cancelled') {
    return true;
  }
  const message = params.message;
  if (message === undefined) return false;
  if (
    message.kind === 'question' ||
    message.kind === 'escalation' ||
    message.kind === 'reply' ||
    message.kind === 'steering'
  ) {
    return true;
  }
  const schemaId = message.typedPayload?.schemaId;
  return (
    schemaId === 'question_answer' ||
    schemaId === 'human_gate_resolution' ||
    schemaId === 'human_steering'
  );
}

export type CollaborationActionBuild<T> =
  | { ok: true; params: T }
  | { ok: false; error: string };

export interface CollaborationAnswerDraft {
  taskId: string;
  runId?: string;
  stageRevision?: number;
  questionMessageId?: string;
  dispatchId?: string;
  answer: string;
  requestId?: string;
}

export function buildCollaborationAnswerQuestionParams(
  draft: CollaborationAnswerDraft,
): CollaborationActionBuild<TaskCollaborationAnswerQuestionParams> {
  const questionMessageId = draft.questionMessageId?.trim() ?? '';
  if (!questionMessageId) return { ok: false, error: '缺少问题消息 ID' };
  const answer = draft.answer.trim();
  if (!answer) return { ok: false, error: '回答内容不能为空' };
  const dispatchId = draft.dispatchId?.trim() ?? '';
  const requestId = draft.requestId?.trim() ?? '';
  return {
    ok: true,
    params: {
      taskId: draft.taskId,
      ...(draft.runId !== undefined ? { runId: draft.runId } : {}),
      ...(draft.stageRevision !== undefined ? { stageRevision: draft.stageRevision } : {}),
      questionMessageId,
      ...(dispatchId.length > 0 ? { dispatchId } : {}),
      answer,
      ...(requestId.length > 0 ? { requestId } : {}),
    },
  };
}

export interface CollaborationGateDecisionDraft {
  taskId: string;
  runId?: string;
  stageRevision?: number;
  gateId?: string;
  decision: HumanGateDecision;
  instruction?: string;
  selectedAction?: string;
  message?: string;
  expectedVersion?: number;
  requestId?: string;
}

export function buildCollaborationResolveGateParams(
  draft: CollaborationGateDecisionDraft,
): CollaborationActionBuild<TaskCollaborationResolveGateParams> {
  const gateId = draft.gateId?.trim() ?? '';
  if (!gateId) return { ok: false, error: '缺少门禁 ID' };
  if (!isHumanGateDecision(draft.decision)) return { ok: false, error: '未知的门禁决策' };
  const instruction = draft.instruction?.trim() ?? '';
  if (draft.decision === 'override_instruction' && instruction.length === 0) {
    return { ok: false, error: 'override_instruction 必须填写覆盖指令' };
  }
  const selectedAction = draft.selectedAction?.trim() ?? '';
  const message = draft.message?.trim() ?? '';
  const requestId = draft.requestId?.trim() ?? '';
  return {
    ok: true,
    params: {
      taskId: draft.taskId,
      ...(draft.runId !== undefined ? { runId: draft.runId } : {}),
      ...(draft.stageRevision !== undefined ? { stageRevision: draft.stageRevision } : {}),
      gateId,
      decision: draft.decision,
      ...(instruction.length > 0 ? { instruction } : {}),
      ...(selectedAction.length > 0 ? { selectedAction } : {}),
      ...(message.length > 0 ? { message } : {}),
      ...(draft.expectedVersion !== undefined ? { expectedVersion: draft.expectedVersion } : {}),
      ...(requestId.length > 0 ? { requestId } : {}),
    },
  };
}

export interface CollaborationSteeringDraft {
  taskId: string;
  runId?: string;
  stageRevision?: number;
  targetRole: 'leader' | 'student';
  instruction: string;
  branchId?: string;
  dispatchId?: string;
  gateId?: string;
  requestId?: string;
}

export function buildCollaborationPostSteeringParams(
  draft: CollaborationSteeringDraft,
): CollaborationActionBuild<TaskCollaborationPostSteeringParams> {
  const instruction = draft.instruction.trim();
  if (!instruction) return { ok: false, error: '指导内容不能为空' };
  const branchId = draft.branchId?.trim() ?? '';
  if (draft.targetRole === 'student' && branchId.length === 0) {
    return { ok: false, error: '向 Student 发送指导必须指定 branchId（不会广播）' };
  }
  const dispatchId = draft.dispatchId?.trim() ?? '';
  const gateId = draft.gateId?.trim() ?? '';
  const requestId = draft.requestId?.trim() ?? '';
  return {
    ok: true,
    params: {
      taskId: draft.taskId,
      ...(draft.runId !== undefined ? { runId: draft.runId } : {}),
      ...(draft.stageRevision !== undefined ? { stageRevision: draft.stageRevision } : {}),
      instruction,
      targetRole: draft.targetRole,
      ...(branchId.length > 0 ? { branchId } : {}),
      ...(dispatchId.length > 0 ? { dispatchId } : {}),
      ...(gateId.length > 0 ? { gateId } : {}),
      ...(requestId.length > 0 ? { requestId } : {}),
    },
  };
}
