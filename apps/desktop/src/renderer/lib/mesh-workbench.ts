import type {
  MeshCandidateRecord,
  MeshEvent,
  MeshMessage,
  ProjectMember,
  ProjectMemberState,
} from '@multiops/contracts';
import type { MeshSnapshotResult, SessionTranscriptEntry, TaskSummary } from './rpc-client';

export interface MeshBoardView {
  kind: 'board';
}

export interface MeshMemberView {
  kind: 'member';
  agentId: string;
}

export type MeshWorkbenchView = MeshBoardView | MeshMemberView;

export interface MeshMemberStateMeta {
  label: string;
  tone: 'emerald' | 'slate' | 'amber' | 'rose';
  live: boolean;
}

const MEMBER_STATE_META: Record<ProjectMemberState, MeshMemberStateMeta> = {
  working: { label: '工作中', tone: 'emerald', live: true },
  waiting: { label: '待命', tone: 'slate', live: false },
  paused: { label: '已暂停', tone: 'amber', live: false },
  stopped: { label: '已停止', tone: 'slate', live: false },
  error: { label: '异常', tone: 'rose', live: false },
};

export function formatMemberState(state: ProjectMemberState): MeshMemberStateMeta {
  return MEMBER_STATE_META[state] ?? MEMBER_STATE_META.waiting;
}

function pickBestCandidate(
  candidates: readonly MeshCandidateRecord[],
  specVersion?: number,
): MeshCandidateRecord | undefined {
  const eligible = candidates.filter(
    (candidate) =>
      candidate.verifyOk &&
      candidate.antiCheatClean &&
      (specVersion === undefined || candidate.specVersion === specVersion),
  );
  if (eligible.length === 0) return undefined;
  return [...eligible].sort((a, b) => {
    if (a.medianLatencyUs !== undefined && b.medianLatencyUs !== undefined) {
      if (a.medianLatencyUs !== b.medianLatencyUs) return a.medianLatencyUs - b.medianLatencyUs;
    } else if (a.medianLatencyUs !== undefined) {
      return -1;
    } else if (b.medianLatencyUs !== undefined) {
      return 1;
    }
    return a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0;
  })[0];
}

function upsertMember(members: readonly ProjectMember[], member: ProjectMember): ProjectMember[] {
  let found = false;
  const next = members.map((existing) => {
    if (existing.agentId !== member.agentId) return existing;
    found = true;
    return member;
  });
  if (!found) next.push(member);
  return next;
}

function appendMessage(messages: readonly MeshMessage[], message: MeshMessage): MeshMessage[] {
  const duplicate = messages.some(
    (existing) => existing.messageId === message.messageId || existing.seq === message.seq,
  );
  if (duplicate) return [...messages];
  return [...messages, message].sort((a, b) => a.seq - b.seq);
}

/**
 * Incrementally fold one `event.mesh` notification into the cached mesh snapshot.
 * Returns the same reference when the event carries no snapshot-visible change
 * (e.g. router wakeups or gate delivery notices — callers refresh the snapshot separately).
 */
export function applyMeshEvent(
  snapshot: MeshSnapshotResult | undefined,
  event: MeshEvent,
): MeshSnapshotResult | undefined {
  if (!snapshot || snapshot.projectId !== event.projectId) return snapshot;

  switch (event.kind) {
    case 'member.added':
    case 'member.updated':
      return {
        ...snapshot,
        members: upsertMember(snapshot.members, event.member),
      };
    case 'member.removed':
      return {
        ...snapshot,
        members: snapshot.members.filter((member) => member.agentId !== event.agentId),
      };
    case 'message.posted': {
      const messages = appendMessage(snapshot.messages, event.message);
      const nextSeq = Math.max(snapshot.nextSeq, event.message.seq + 1);
      if (messages.length === snapshot.messages.length && nextSeq === snapshot.nextSeq) {
        return snapshot;
      }
      return { ...snapshot, messages, nextSeq };
    }
    case 'router.paused':
      if (snapshot.routerState.paused) return snapshot;
      return { ...snapshot, routerState: { ...snapshot.routerState, paused: true } };
    case 'router.resumed':
      if (!snapshot.routerState.paused) return snapshot;
      return { ...snapshot, routerState: { ...snapshot.routerState, paused: false } };
    case 'gate.spec_frozen': {
      const latestSpecVersion = event.specVersion;
      return {
        ...snapshot,
        latestSpecVersion,
        bestCandidate: pickBestCandidate(snapshot.candidates, latestSpecVersion.version),
      };
    }
    case 'gate.verified': {
      const candidate = event.candidate;
      let found = false;
      const nextCandidates = snapshot.candidates.map((existing) => {
        if (existing.candidateId !== candidate.candidateId) return existing;
        found = true;
        return candidate;
      });
      if (!found) nextCandidates.push(candidate);
      return {
        ...snapshot,
        candidates: nextCandidates,
        bestCandidate: pickBestCandidate(nextCandidates, snapshot.latestSpecVersion?.version),
      };
    }
    case 'gate.sealed': {
      let changed = false;
      const nextCandidates = snapshot.candidates.map((existing) => {
        if (existing.candidateId !== event.candidateId) return existing;
        changed = true;
        return {
          ...existing,
          sealedGenId: event.genId,
          ...(event.disasmVerdict ? { disasmVerdict: event.disasmVerdict } : {}),
        };
      });
      if (!changed) return snapshot;
      return {
        ...snapshot,
        candidates: nextCandidates,
        bestCandidate: pickBestCandidate(nextCandidates, snapshot.latestSpecVersion?.version),
      };
    }
    case 'gate.rag_recorded': {
      const existing = snapshot.recentRagEvents ?? [];
      if (existing.some((entry) => entry.eventSeq === event.eventSeq)) return snapshot;
      const nextEntry = {
        eventSeq: event.eventSeq,
        collection: event.collection,
        docId: event.docId,
        title: event.title,
        reason: event.reason,
        agentId: event.agentId,
        ...(event.candidateId ? { candidateId: event.candidateId } : {}),
        createdAt: event.createdAt,
      };
      return {
        ...snapshot,
        recentRagEvents: [...existing, nextEntry].sort((a, b) => a.eventSeq - b.eventSeq),
      };
    }
    default:
      return snapshot;
  }
}

function isBoardVisible(message: MeshMessage): boolean {
  return message.channel === 'board' || message.toAgentIds.includes('user');
}

function isMemberRelated(message: MeshMessage, agentId: string): boolean {
  if (message.fromAgentId === agentId) return true;
  if (message.channel === 'direct') {
    if (message.toAgentIds.includes(agentId)) return true;
  }
  return message.mentions.includes(agentId);
}

/** Select the messages visible in the board timeline or one agent's detail view. */
export function filterMeshMessages(
  messages: readonly MeshMessage[],
  view: MeshWorkbenchView,
): MeshMessage[] {
  if (view.kind === 'member') {
    return messages
      .filter((message) => isMemberRelated(message, view.agentId))
      .slice()
      .sort((a, b) => a.seq - b.seq);
  }
  return messages
    .filter(isBoardVisible)
    .slice()
    .sort((a, b) => a.seq - b.seq);
}

export interface MeshComposerOptions {
  subject?: string;
  replyToMessageId?: string;
}

export type MeshComposerPayload =
  | { channel: 'board'; body: string; subject?: string; replyToMessageId?: string }
  | { channel: 'direct'; to: string[]; body: string; subject?: string; replyToMessageId?: string };

/**
 * Build the `mesh.post` payload for the composer text in the current view.
 * Board posts keep `@agentId`/`@all` in the body (the daemon extracts mentions);
 * member views send a direct message to that agent. Blank input yields `undefined`.
 */
export function buildMeshComposerPayload(
  text: string,
  view: MeshWorkbenchView,
  options: MeshComposerOptions = {},
): MeshComposerPayload | undefined {
  const body = text.trim();
  if (body.length === 0) return undefined;
  const extra = {
    ...(options.subject && options.subject.trim().length > 0
      ? { subject: options.subject.trim() }
      : {}),
    ...(options.replyToMessageId ? { replyToMessageId: options.replyToMessageId } : {}),
  };
  if (view.kind === 'member' && view.agentId.trim().length > 0) {
    return { channel: 'direct', to: [view.agentId.trim()], body, ...extra };
  }
  return { channel: 'board', body, ...extra };
}

/**
 * Build a board reply to a pending human question. The asker is @mentioned so the reply
 * wakes it, and `replyToMessageId` resolves the pending question banner.
 */
export function buildHumanQuestionReplyPayload(
  question: Pick<MeshMessage, 'messageId' | 'fromAgentId'>,
  answer: string,
): MeshComposerPayload | undefined {
  const body = answer.trim();
  if (body.length === 0) return undefined;
  const mention =
    question.fromAgentId !== 'system' && question.fromAgentId !== 'user'
      ? `@${question.fromAgentId} `
      : '';
  return {
    channel: 'board',
    body: `${mention}${body}`,
    replyToMessageId: question.messageId,
  };
}

/**
 * Human questions still awaiting a reply: `requiresHumanReply` messages with no
 * message replying to them (`replyToMessageId`), ordered by `seq` ascending.
 */
export function getPendingHumanQuestions(messages: readonly MeshMessage[]): MeshMessage[] {
  const repliedIds = new Set<string>();
  for (const message of messages) {
    if (message.replyToMessageId) repliedIds.add(message.replyToMessageId);
  }
  return messages
    .filter(
      (message) => message.requiresHumanReply === true && !repliedIds.has(message.messageId),
    )
    .slice()
    .sort((a, b) => a.seq - b.seq);
}

/**
 * Whether the latest board alert is an unresolved auto-wakeup hop-fuse notice.
 * A later recovery system notice (`自动唤醒已恢复` / `已恢复`) or any user message clears it.
 */
export function hasActiveHopFuseAlert(messages: readonly MeshMessage[]): boolean {
  let latestAlertSeq = -1;
  for (const message of messages) {
    if (message.fromAgentId !== 'system') continue;
    const text = `${message.subject ?? ''}\n${message.body}`;
    if (text.includes('自动唤醒跳数熔断')) {
      if (message.seq > latestAlertSeq) latestAlertSeq = message.seq;
    }
  }
  if (latestAlertSeq < 0) return false;
  return !messages.some((message) => {
    if (message.seq <= latestAlertSeq) return false;
    if (message.fromAgentId === 'user') return true;
    if (message.fromAgentId !== 'system') return false;
    const text = `${message.subject ?? ''}\n${message.body}`;
    return /自动唤醒已恢复|已恢复自动唤醒|已恢复运行/.test(text);
  });
}

export interface AgentTranscriptChunk {
  dispatchId: string;
  entry: SessionTranscriptEntry;
}

/** Router wakeup dispatch prefix; wrapper-generated session records keep role `stage2_subagent`. */
export const MESH_TURN_DISPATCH_PREFIX = 'mesh-turn-';

export function isMeshSession(session: { dispatchId: string; role: string }): boolean {
  return (
    session.role.startsWith('mesh:') || session.dispatchId.startsWith(MESH_TURN_DISPATCH_PREFIX)
  );
}

export function transcriptAgentId(entry: SessionTranscriptEntry): string | undefined {
  const metaAgent =
    entry.meta && typeof entry.meta.meshAgentId === 'string' ? entry.meta.meshAgentId : undefined;
  if (metaAgent && metaAgent.length > 0) return metaAgent;
  const role = entry.role ?? '';
  if (role.startsWith('mesh:')) {
    const parsed = role.slice('mesh:'.length).trim();
    return parsed.length > 0 ? parsed : undefined;
  }
  return undefined;
}

/** Group streamed session transcript entries by mesh agent id for the live execution stream. */
export function groupMeshTranscriptsByAgent(
  transcriptsByDispatch: Record<string, SessionTranscriptEntry[]>,
): Record<string, AgentTranscriptChunk[]> {
  const grouped: Record<string, AgentTranscriptChunk[]> = {};
  for (const [dispatchId, entries] of Object.entries(transcriptsByDispatch)) {
    for (const entry of entries) {
      const agentId = transcriptAgentId(entry);
      if (!agentId) continue;
      const bucket = grouped[agentId] ?? (grouped[agentId] = []);
      bucket.push({ dispatchId, entry });
    }
  }
  for (const bucket of Object.values(grouped)) {
    bucket.sort((a, b) => {
      const timeCmp = a.entry.timestamp.localeCompare(b.entry.timestamp);
      if (timeCmp !== 0) return timeCmp;
      if (a.dispatchId !== b.dispatchId) return a.dispatchId.localeCompare(b.dispatchId);
      return a.entry.index - b.entry.index;
    });
  }
  return grouped;
}


const DEFAULT_PROJECT_KEY = '__default__';
const DEFAULT_PROJECT_NAME = '默认项目';

function normalizeWorkspaceDir(raw: string): string {
  let normalized = raw.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (/^[A-Za-z]:/.test(normalized)) {
    normalized = normalized[0]!.toLowerCase() + normalized.slice(1);
  }
  normalized = normalized.replace(/\/+$/, '');
  return normalized;
}

function projectNameFromDir(normalizedDir: string): string {
  const parts = normalizedDir.split('/').filter((part) => part.length > 0);
  return parts[parts.length - 1] ?? normalizedDir;
}

export interface ProjectTaskGroup {
  projectKey: string;
  projectName: string;
  workspaceDir?: string;
  tasks: TaskSummary[];
}

/** Group tasks into collapsible project folders by normalized `workspaceDir`. */
export function groupTasksByProject(tasks: readonly TaskSummary[]): ProjectTaskGroup[] {
  const groups = new Map<string, ProjectTaskGroup>();
  for (const task of tasks) {
    const rawDir = task.workspaceDir?.trim();
    const key = rawDir ? normalizeWorkspaceDir(rawDir) : DEFAULT_PROJECT_KEY;
    let group = groups.get(key);
    if (!group) {
      group = rawDir
        ? {
            projectKey: key,
            projectName: projectNameFromDir(key),
            workspaceDir: rawDir,
            tasks: [],
          }
        : { projectKey: DEFAULT_PROJECT_KEY, projectName: DEFAULT_PROJECT_NAME, tasks: [] };
      groups.set(key, group);
    }
    group.tasks.push(task);
  }
  return [...groups.values()];
}

export interface OrcaTimelineMessageItem {
  kind: 'message';
  key: string;
  fromAgentId: string;
  isUser: boolean;
  channel: MeshMessage['channel'];
  toAgentIds: string[];
  body: string;
  subject?: string;
  createdAt: string;
  refs: MeshMessage['refs'];
}

export interface OrcaTimelineToolStep {
  kind: SessionTranscriptEntry['kind'];
  label: string;
  content?: string;
  ok?: boolean;
  timestamp: string;
}

export interface OrcaTimelineToolGroupItem {
  kind: 'tool_group';
  key: string;
  dispatchId: string;
  status: 'running' | 'done' | 'error';
  toolCount: number;
  toolNames: string[];
  durationMs?: number;
  startedAt: string;
  endedAt?: string;
  steps: OrcaTimelineToolStep[];
}

export interface OrcaTimelineAssistantReplyItem {
  kind: 'assistant_reply';
  key: string;
  dispatchId: string;
  content: string;
  timestamp: string;
}

export type OrcaTimelineItem =
  | OrcaTimelineMessageItem
  | OrcaTimelineToolGroupItem
  | OrcaTimelineAssistantReplyItem;

function parseTimelineTime(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeReplyText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function messageVisibleInAgentTimeline(message: MeshMessage, agentId: string): boolean {
  if (message.fromAgentId === agentId) return true;
  if (message.toAgentIds.includes(agentId)) return true;
  if (message.mentions.includes(agentId)) return true;
  if (agentId === 'coordinator' && message.channel === 'board' && message.fromAgentId === 'user') {
    return true;
  }
  return false;
}

function isAgentTranscriptEntry(entry: SessionTranscriptEntry, agentId: string): boolean {
  const entryAgentId = transcriptAgentId(entry);
  return entryAgentId === undefined || entryAgentId === agentId;
}

function buildToolGroup(
  dispatchId: string,
  entries: SessionTranscriptEntry[],
  allEntries: SessionTranscriptEntry[],
): OrcaTimelineToolGroupItem {
  const steps: OrcaTimelineToolStep[] = [];
  const toolNames: string[] = [];
  let startedCount = 0;
  let finishedCount = 0;
  let durationMs: number | undefined;
  for (const entry of entries) {
    if (entry.kind === 'thinking') {
      const last = steps[steps.length - 1];
      if (last && last.kind === 'thinking') {
        last.content = `${last.content ?? ''}${entry.content ?? ''}`;
        last.timestamp = entry.timestamp;
      } else {
        steps.push({
          kind: 'thinking',
          label: '思考',
          ...(entry.content !== undefined ? { content: entry.content } : {}),
          timestamp: entry.timestamp,
        });
      }
      continue;
    }
    if (entry.kind === 'tool_started') {
      const toolName =
        typeof entry.meta?.toolName === 'string' && entry.meta.toolName.length > 0
          ? entry.meta.toolName
          : undefined;
      startedCount += 1;
      if (toolName && !toolNames.includes(toolName)) toolNames.push(toolName);
      steps.push({
        kind: 'tool_started',
        label: toolName ? `调用 ${toolName}` : '调用工具',
        ...(entry.content !== undefined ? { content: entry.content } : {}),
        timestamp: entry.timestamp,
      });
      continue;
    }
    if (entry.kind === 'tool_finished') {
      const ok = entry.meta?.ok !== false;
      finishedCount += 1;
      if (typeof entry.meta?.durationMs === 'number' && Number.isFinite(entry.meta.durationMs)) {
        durationMs = (durationMs ?? 0) + (entry.meta.durationMs as number);
      }
      steps.push({
        kind: 'tool_finished',
        label: ok ? '工具完成' : '工具失败',
        ...(entry.content !== undefined ? { content: entry.content } : {}),
        ok,
        timestamp: entry.timestamp,
      });
      continue;
    }
    if (entry.kind === 'status') {
      const label = entry.content?.trim() ? entry.content.trim() : '状态';
      steps.push({
        kind: 'status',
        label,
        ...(entry.content !== undefined ? { content: entry.content } : {}),
        timestamp: entry.timestamp,
      });
      continue;
    }
    if (entry.kind === 'runtime_request') {
      const requestKind =
        typeof entry.meta?.requestKind === 'string' && entry.meta.requestKind.length > 0
          ? entry.meta.requestKind
          : undefined;
      steps.push({
        kind: 'runtime_request',
        label: requestKind ? `运行时请求 · ${requestKind}` : '运行时请求',
        ...(entry.content !== undefined ? { content: entry.content } : {}),
        timestamp: entry.timestamp,
      });
    }
  }

  const terminal = [...allEntries]
    .reverse()
    .find(
      (entry) =>
        entry.kind === 'status' &&
        (entry.meta?.eventType === 'turn.terminal' || typeof entry.meta?.status === 'string'),
    );
  const terminalStatus = typeof terminal?.meta?.status === 'string' ? terminal.meta.status : '';
  const terminalFailed = terminalStatus.length > 0 && /fail|error|abort|cancel/i.test(terminalStatus);
  const toolFailed = steps.some((step) => step.kind === 'tool_finished' && step.ok === false);
  const hasAssistantText = allEntries.some(
    (entry) => entry.kind === 'assistant_text' && (entry.content ?? '').trim().length > 0,
  );

  let status: OrcaTimelineToolGroupItem['status'];
  if (terminalFailed || toolFailed) status = 'error';
  else if (terminalStatus.length > 0) status = 'done';
  else if (startedCount > finishedCount) status = 'running';
  else if (hasAssistantText) status = 'done';
  else status = 'running';

  const startedAt = entries[0]?.timestamp ?? allEntries[0]?.timestamp ?? '';
  const endedAt = allEntries[allEntries.length - 1]?.timestamp ?? entries[entries.length - 1]?.timestamp;
  if (durationMs === undefined && status !== 'running' && startedAt && endedAt) {
    const diff = parseTimelineTime(endedAt) - parseTimelineTime(startedAt);
    if (diff > 0) durationMs = diff;
  }

  const toolCount = startedCount > 0 ? startedCount : finishedCount;
  return {
    kind: 'tool_group',
    key: `tools:${dispatchId}`,
    dispatchId,
    status,
    toolCount,
    toolNames,
    ...(durationMs !== undefined ? { durationMs } : {}),
    startedAt,
    ...(endedAt ? { endedAt } : {}),
    steps,
  };
}

function buildAssistantReply(
  dispatchId: string,
  entries: SessionTranscriptEntry[],
  sentBodies: ReadonlySet<string>,
): OrcaTimelineAssistantReplyItem | undefined {
  const blocks: string[] = [];
  let lastWasAssistant = false;
  let timestamp = '';
  for (const entry of entries) {
    if (entry.kind !== 'assistant_text') {
      lastWasAssistant = false;
      continue;
    }
    const chunk = entry.content ?? '';
    if (chunk.length === 0) continue;
    if (lastWasAssistant && blocks.length > 0) {
      blocks[blocks.length - 1] += chunk;
    } else {
      blocks.push(chunk);
      lastWasAssistant = true;
    }
    timestamp = entry.timestamp;
  }
  const content = blocks.join('\n\n').trim();
  if (content.length === 0) return undefined;
  if (sentBodies.has(normalizeReplyText(content))) return undefined;
  return {
    kind: 'assistant_reply',
    key: `reply:${dispatchId}`,
    dispatchId,
    content,
    timestamp: timestamp || entries[entries.length - 1]?.timestamp || '',
  };
}

/**
 * Fold one agent's mesh messages (sent, addressed, mentioned; plus user board posts for
 * `coordinator`) and its live transcript stream into a clean Orca-style chat timeline.
 * All thinking/tool/status/runtime entries of one dispatch collapse into a single tool group.
 */
export function buildOrcaAgentTimeline(
  agentId: string,
  messages: readonly MeshMessage[],
  transcriptEntries: readonly SessionTranscriptEntry[],
): OrcaTimelineItem[] {
  type SortableItem = { ts: number; kindOrder: number; seq: number; key: string; item: OrcaTimelineItem };
  const sortable: SortableItem[] = [];

  for (const message of messages) {
    if (!messageVisibleInAgentTimeline(message, agentId)) continue;
    const item: OrcaTimelineMessageItem = {
      kind: 'message',
      key: `msg:${message.messageId}`,
      fromAgentId: message.fromAgentId,
      isUser: message.fromAgentId === 'user',
      channel: message.channel,
      toAgentIds: [...message.toAgentIds],
      body: message.body,
      ...(message.subject ? { subject: message.subject } : {}),
      createdAt: message.createdAt,
      refs: message.refs,
    };
    sortable.push({ ts: parseTimelineTime(message.createdAt), kindOrder: 0, seq: message.seq, key: item.key, item });
  }

  const sentBodies = new Set(
    messages
      .filter((message) => message.fromAgentId === agentId)
      .map((message) => normalizeReplyText(message.body)),
  );

  const byDispatch = new Map<string, SessionTranscriptEntry[]>();
  for (const entry of transcriptEntries) {
    if (!isAgentTranscriptEntry(entry, agentId)) continue;
    if (!['thinking', 'tool_started', 'tool_finished', 'status', 'runtime_request', 'assistant_text'].includes(entry.kind)) {
      continue;
    }
    const bucket = byDispatch.get(entry.dispatchId) ?? [];
    bucket.push(entry);
    byDispatch.set(entry.dispatchId, bucket);
  }

  for (const [dispatchId, rawEntries] of byDispatch) {
    const entries = rawEntries.slice().sort((a, b) => {
      if (a.index !== b.index) return a.index - b.index;
      return a.timestamp.localeCompare(b.timestamp);
    });
    const folded = entries.filter((entry) =>
      ['thinking', 'tool_started', 'tool_finished', 'status', 'runtime_request'].includes(entry.kind),
    );
    if (folded.length > 0) {
      const group = buildToolGroup(dispatchId, folded, entries);
      sortable.push({
        ts: parseTimelineTime(group.startedAt),
        kindOrder: 1,
        seq: entries[0]?.index ?? 0,
        key: group.key,
        item: group,
      });
    }
    const reply = buildAssistantReply(dispatchId, entries, sentBodies);
    if (reply) {
      sortable.push({
        ts: parseTimelineTime(reply.timestamp),
        kindOrder: 2,
        seq: entries[entries.length - 1]?.index ?? 0,
        key: reply.key,
        item: reply,
      });
    }
  }

  sortable.sort(
    (a, b) =>
      a.ts - b.ts ||
      a.kindOrder - b.kindOrder ||
      a.seq - b.seq ||
      a.key.localeCompare(b.key),
  );
  return sortable.map((entry) => entry.item);
}

export type OperatorProgressStatus = 'done' | 'active' | 'pending';

export interface OperatorProgressStep {
  key: 'spec_frozen' | 'roofline' | 'build' | 'verify' | 'delivery';
  label: string;
  status: OperatorProgressStatus;
}

/** Compute the 5-stage operator progress checklist from the mesh snapshot projection. */
export function computeOperatorProgress(snapshot?: MeshSnapshotResult): OperatorProgressStep[] {
  const messages = snapshot?.messages ?? [];
  const candidates = snapshot?.candidates ?? [];
  const messageText = (message: MeshMessage): string => `${message.subject ?? ''}\n${message.body}`;
  const doneFlags = [
    snapshot?.latestSpecVersion !== undefined,
    candidates.length > 0 || messages.some((message) => /roofline|mbu|mfu/i.test(messageText(message))),
    candidates.some((candidate) => candidate.buildOk),
    candidates.some((candidate) => candidate.verifyOk && candidate.medianLatencyUs !== undefined),
    candidates.some((candidate) => candidate.statusTag === 'delivered') ||
      messages.some((message) => messageText(message).includes('权威交付完成')),
  ];
  const stages: Array<{ key: OperatorProgressStep['key']; label: string }> = [
    { key: 'spec_frozen', label: '规格冻结' },
    { key: 'roofline', label: 'Roofline' },
    { key: 'build', label: '实现编译' },
    { key: 'verify', label: '验证剖析' },
    { key: 'delivery', label: '最终交付' },
  ];
  let activeAssigned = false;
  return stages.map((stage, index) => {
    if (doneFlags[index]) return { ...stage, status: 'done' as const };
    if (!activeAssigned) {
      activeAssigned = true;
      return { ...stage, status: 'active' as const };
    }
    return { ...stage, status: 'pending' as const };
  });
}
