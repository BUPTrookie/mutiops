import type {
  MeshCandidateRecord,
  MeshEvent,
  MeshMessage,
  ProjectMember,
  ProjectMemberState,
} from '@multiops/contracts';
import type { MeshSnapshotResult, SessionTranscriptEntry } from './rpc-client';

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
