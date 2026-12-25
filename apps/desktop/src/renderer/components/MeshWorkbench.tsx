import { ChevronDown, Pause, Play, Plus, Send, Square } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { formatTimeShort } from '../lib/formatters';
import {
  buildHumanQuestionReplyPayload,
  buildMeshComposerPayload,
  buildOrcaAgentTimeline,
  formatMemberState,
  getPendingHumanQuestions,
  groupMeshTranscriptsByAgent,
  hasActiveHopFuseAlert,
  type MeshComposerPayload,
  type MeshWorkbenchView,
  type OrcaTimelineAssistantReplyItem,
  type OrcaTimelineItem,
  type OrcaTimelineMessageItem,
  type OrcaTimelineToolGroupItem,
} from '../lib/mesh-workbench';
import type {
  MeshMessageRefKind,
  MeshSnapshotResult,
  RuntimeProfile,
  SessionTranscriptEntry,
  SystemInfoResult,
  TaskGetResult,
} from '../lib/rpc-client';

export interface MeshMemberConfigUpdate {
  harnessPresetId?: string;
  model?: string | null;
  reasoningEffort?: string | null;
}

export interface MeshWorkbenchProps {
  task: TaskGetResult;
  snapshot?: MeshSnapshotResult;
  view: MeshWorkbenchView;
  onSelectView: (view: MeshWorkbenchView) => void;
  transcriptsByDispatch: Record<string, SessionTranscriptEntry[]>;
  onPostMessage: (payload: MeshComposerPayload) => Promise<void>;
  onStopMember: (agentId: string) => Promise<void>;
  onPause: () => Promise<void>;
  onResume: () => Promise<void>;
  systemInfo?: SystemInfoResult;
  onUpdateMember?: (agentId: string, update: MeshMemberConfigUpdate) => Promise<void>;
  onExtendRouter?: (additionalHops?: number) => Promise<void>;
  onOpenSpawnModal?: () => void;
  busy?: boolean;
}

const DEFAULT_AGENT_IDS = ['coordinator', 'spec', 'leader', 'executor', 'verifier'] as const;

const REF_KIND_LABELS: Record<MeshMessageRefKind, string> = {
  file: '文件',
  commit: '提交',
  branch: '分支',
  artifact: '产物',
  verify_result: '验证',
  spec: '规格',
};

function parseQuestionBody(body: string): { question: string; options: string[] } {
  const marker = '请选择：';
  const markerIdx = body.indexOf(marker);
  if (markerIdx < 0) return { question: body.trim(), options: [] };
  const question = body.slice(0, markerIdx).trim();
  const options: string[] = [];
  for (const line of body.slice(markerIdx + marker.length).split(/\r?\n/)) {
    const matched = /^\s*\d+[.、)]\s*(.+?)\s*$/.exec(line);
    if (matched?.[1]) options.push(matched[1]);
  }
  return { question, options };
}

function renderBodyWithMentions(body: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const mentionRe = /@([A-Za-z0-9_-]+)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;
  while ((match = mentionRe.exec(body)) !== null) {
    if (match.index > lastIndex) nodes.push(body.slice(lastIndex, match.index));
    const name = match[1] ?? '';
    nodes.push(
      <span
        key={`mention-${key++}`}
        className={`mesh-mention${name === 'user' || name === 'all' ? ' special' : ''}`}
      >
        @{name}
      </span>,
    );
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < body.length) nodes.push(body.slice(lastIndex));
  return nodes;
}

function senderLabel(agentId: string): string {
  if (agentId === 'user') return '用户';
  if (agentId === 'system') return '系统';
  return agentId;
}

function foldSenderLabel(item: OrcaTimelineMessageItem): string {
  if (item.foldKind === 'user_input') return '用户';
  if (item.foldKind === 'system_notice') return '系统';
  const sender = senderLabel(item.fromAgentId);
  if (item.foldKind === 'agent_comm') {
    const recipients = item.toAgentIds
      .filter((id) => id !== item.fromAgentId)
      .slice(0, 3);
    if (recipients.length > 0) return `${sender} → ${recipients.join(', ')}`;
  }
  return sender;
}

function formatDurationMs(durationMs: number): string {
  if (durationMs >= 60_000) return `${(durationMs / 60_000).toFixed(1)}m`;
  if (durationMs >= 1000) return `${(durationMs / 1000).toFixed(1)}s`;
  return `${Math.round(durationMs)}ms`;
}

function toolGroupSummary(item: OrcaTimelineToolGroupItem): string {
  const names = item.toolNames.length > 0 ? `（${item.toolNames.join(', ')}）` : '';
  if (item.status === 'running') {
    const lastToolStep = [...item.steps].reverse().find((step) => step.kind === 'tool_started');
    const runningTool = lastToolStep
      ? lastToolStep.label.replace(/^调用\s*/, '')
      : item.toolNames[item.toolNames.length - 1] ?? '工具';
    return `执行中 · ${runningTool}…`;
  }
  if (item.status === 'error') {
    return `执行失败 · ${item.toolCount} 个工具${names}`;
  }
  return `已执行 ${item.toolCount} 个工具${names}`;
}

export function MeshWorkbench({
  snapshot,
  view,
  onSelectView,
  transcriptsByDispatch,
  onPostMessage,
  onStopMember,
  onPause,
  onResume,
  systemInfo,
  onUpdateMember,
  onExtendRouter,
  onOpenSpawnModal,
  busy = false,
}: MeshWorkbenchProps) {
  const [composerText, setComposerText] = useState('');
  const [composerExpanded, setComposerExpanded] = useState(false);
  const [posting, setPosting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [answeringQuestion, setAnsweringQuestion] = useState(false);
  const [replyToQuestionId, setReplyToQuestionId] = useState<string | undefined>();
  const [configHarnessPresetId, setConfigHarnessPresetId] = useState('');
  const [configModel, setConfigModel] = useState('');
  const [configEffort, setConfigEffort] = useState('');
  const [savingConfig, setSavingConfig] = useState(false);
  const [extendingRouter, setExtendingRouter] = useState(false);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const streamEndRef = useRef<HTMLDivElement | null>(null);

  const activeAgentId = view.kind === 'member' && view.agentId ? view.agentId : 'coordinator';

  const messages = snapshot?.messages ?? [];
  const members = snapshot?.members ?? [];
  const tabMembers: Array<{
    agentId: string;
    state: (typeof members)[number]['state'];
    unreadCount: number;
    statusLine?: string;
  }> =
    members.length > 0
      ? members
      : DEFAULT_AGENT_IDS.map((agentId) => ({ agentId, state: 'waiting' as const, unreadCount: 0 }));
  const pendingQuestions = useMemo(() => getPendingHumanQuestions(messages), [messages]);
  const pendingQuestion = pendingQuestions[pendingQuestions.length - 1];
  const pendingParsed = pendingQuestion ? parseQuestionBody(pendingQuestion.body) : undefined;
  const replyTarget = replyToQuestionId
    ? pendingQuestions.find((question) => question.messageId === replyToQuestionId)
    : undefined;
  const composerCollapsed =
    !composerExpanded && composerText.trim().length === 0 && !replyTarget;

  const activeMember = members.find((member) => member.agentId === activeAgentId);
  const paused = snapshot?.routerState.paused ?? false;
  const workingCount = members.filter((member) => member.state === 'working').length;
  const meshIsRunning = paused === false && workingCount > 0;
  const hopFuseAlert = useMemo(() => hasActiveHopFuseAlert(messages), [messages]);

  const groupedTranscripts = useMemo(
    () => groupMeshTranscriptsByAgent(transcriptsByDispatch),
    [transcriptsByDispatch],
  );
  const agentTranscriptEntries = useMemo(
    () => (groupedTranscripts[activeAgentId] ?? []).map((chunk) => chunk.entry),
    [groupedTranscripts, activeAgentId],
  );
  const timeline = useMemo(
    () => buildOrcaAgentTimeline(activeAgentId, messages, agentTranscriptEntries),
    [activeAgentId, messages, agentTranscriptEntries],
  );

  const detectedHarnesses = systemInfo?.detectedHarnesses ?? [];
  const harnessPresets = systemInfo?.harnessPresets ?? [];
  const detectedByProfile = new Map(
    detectedHarnesses.map((detected) => [detected.profileId, detected]),
  );

  useEffect(() => {
    setConfigHarnessPresetId(activeMember?.harnessPresetId ?? '');
    setConfigModel(activeMember?.model ?? '');
    setConfigEffort(activeMember?.reasoningEffort ?? '');
  }, [activeAgentId, activeMember?.harnessPresetId, activeMember?.model, activeMember?.reasoningEffort]);

  useEffect(() => {
    streamEndRef.current?.scrollIntoView?.({ block: 'end' });
  }, [timeline.length, activeAgentId]);

  // Esc pauses the mesh router while members are running (only when no UI layer consumed it).
  useEffect(() => {
    if (!meshIsRunning) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.repeat) return;
      if (typeof document !== 'undefined' && document.querySelector('.modal-backdrop')) return;
      event.preventDefault();
      void Promise.resolve(onPause()).catch(() => undefined);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [meshIsRunning, onPause]);

  const activeDetected = detectedByProfile.get(configHarnessPresetId);
  const configModelOptions = activeDetected?.models ?? [];
  const configEffectiveModel = configModel || activeDetected?.defaultModel || '';
  const configSelectedModel = configModelOptions.find(
    (model) => model.id === configEffectiveModel,
  );
  const configEffortOptions =
    configSelectedModel?.supportedReasoningEfforts ??
    activeDetected?.supportedReasoningEfforts ??
    [];
  const configHarnessOptions: RuntimeProfile[] = [...harnessPresets];
  if (
    configHarnessPresetId &&
    !configHarnessOptions.some((preset) => preset.profileId === configHarnessPresetId)
  ) {
    const detectedExtra = detectedByProfile.get(configHarnessPresetId);
    configHarnessOptions.push({
      profileId: configHarnessPresetId,
      displayName: detectedExtra?.displayName ?? configHarnessPresetId,
      protocolDriver: detectedExtra?.protocolDriver ?? 'acp',
      fixedArgs: [],
      blockedArgs: [],
    });
  }
  const memberConfigLocked = activeMember?.state === 'working';

  const saveMemberConfig = async (next: {
    harnessPresetId: string;
    model: string;
    effort: string;
  }) => {
    if (!activeMember || !onUpdateMember || memberConfigLocked) return;
    setSavingConfig(true);
    try {
      await onUpdateMember(activeMember.agentId, {
        ...(next.harnessPresetId ? { harnessPresetId: next.harnessPresetId } : {}),
        model: next.model.trim() ? next.model.trim() : null,
        reasoningEffort: next.effort.trim() ? next.effort.trim() : null,
      });
    } catch {
      // Error surfaced by the parent banner.
    } finally {
      setSavingConfig(false);
    }
  };

  const handleSend = async () => {
    if (posting) return;
    const composeView: MeshWorkbenchView =
      activeAgentId === 'coordinator'
        ? { kind: 'board' }
        : { kind: 'member', agentId: activeAgentId };
    const payload = buildMeshComposerPayload(
      composerText,
      composeView,
      replyTarget ? { replyToMessageId: replyTarget.messageId } : {},
    );
    if (!payload) return;
    setPosting(true);
    try {
      await onPostMessage(payload);
      setComposerText('');
      setReplyToQuestionId(undefined);
      setComposerExpanded(false);
    } catch {
      // The parent surfaces the error banner; keep the draft so it can be retried.
    } finally {
      setPosting(false);
    }
  };

  const handleComposerBlur = (event: React.FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null;
    if (next && event.currentTarget.contains(next)) return;
    if (composerText.trim().length === 0 && !replyTarget) {
      setComposerExpanded(false);
    }
  };

  const collapseComposer = () => {
    if (composerText.trim().length > 0 || replyTarget) return;
    setComposerExpanded(false);
    composerRef.current?.blur();
  };

  const handleComposerKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void handleSend();
    }
  };

  const handleStopMember = async () => {
    if (stopping || !activeAgentId) return;
    setStopping(true);
    try {
      await onStopMember(activeAgentId);
    } catch {
      // Error surfaced by the parent banner.
    } finally {
      setStopping(false);
    }
  };

  const handleExtendRouter = async () => {
    if (!onExtendRouter || extendingRouter) return;
    setExtendingRouter(true);
    try {
      await onExtendRouter(8);
    } catch {
      // Error surfaced by the parent banner.
    } finally {
      setExtendingRouter(false);
    }
  };

  const answerPendingQuestion = async (text: string) => {
    if (!pendingQuestion) return;
    const payload = buildHumanQuestionReplyPayload(pendingQuestion, text);
    if (!payload) return;
    setAnsweringQuestion(true);
    try {
      await onPostMessage(payload);
    } catch {
      // Error surfaced by the parent banner.
    } finally {
      setAnsweringQuestion(false);
    }
  };

  const renderMessageRefs = (refs: OrcaTimelineMessageItem['refs']) => {
    if (refs.length === 0) return null;
    return (
      <div className="orca-msg-refs">
        {refs.map((ref, index) => (
          <span
            key={`${ref.kind}-${ref.id}-${index}`}
            className={`mesh-ref-badge ref-${ref.kind}`}
            title={`${REF_KIND_LABELS[ref.kind]}: ${ref.id}`}
          >
            {REF_KIND_LABELS[ref.kind]}: {ref.label ?? ref.id}
          </span>
        ))}
      </div>
    );
  };

  const renderMessageItem = (item: OrcaTimelineMessageItem) => {
    if (item.collapsedByDefault) {
      return (
        <details key={item.key} className={`orca-fold-item fold-${item.foldKind}`}>
          <summary className="orca-fold-summary">
            <span className="orca-fold-sender">{foldSenderLabel(item)}</span>
            <span className="orca-fold-preview">
              {item.subject ? `${item.subject} · ${item.summaryPreview}` : item.summaryPreview}
            </span>
            {item.foldKind === 'user_input' && (
              <span className="orca-fold-meta mono">{item.body.length} 字</span>
            )}
            <span className="orca-msg-time mono">{formatTimeShort(item.createdAt)}</span>
          </summary>
          <div className="orca-fold-body">
            {renderBodyWithMentions(item.body)}
            {renderMessageRefs(item.refs)}
          </div>
        </details>
      );
    }
    const finalClass = item.foldKind === 'final_report' ? ' orca-final-report' : '';
    return (
      <div
        key={item.key}
        className={`orca-msg ${item.isUser ? 'orca-msg-user' : 'orca-msg-agent'}${finalClass}`}
      >
        <div className="orca-msg-head">
          <span className="orca-msg-sender">{senderLabel(item.fromAgentId)}</span>
          {item.subject && <span className="orca-msg-subject">{item.subject}</span>}
          <span className="orca-msg-time mono">{formatTimeShort(item.createdAt)}</span>
        </div>
        <div className="orca-msg-body">{renderBodyWithMentions(item.body)}</div>
        {renderMessageRefs(item.refs)}
      </div>
    );
  };

  const renderToolGroupItem = (item: OrcaTimelineToolGroupItem) => (
    <details key={item.key} className={`orca-tool-group status-${item.status}`}>
      <summary className="orca-tool-summary-row">
        <span className="orca-tool-summary-text">{toolGroupSummary(item)}</span>
        {item.durationMs !== undefined && (
          <span className="orca-tool-duration mono">{formatDurationMs(item.durationMs)}</span>
        )}
      </summary>
      <div className="orca-tool-steps">
        {item.steps.map((step, index) => (
          <div
            key={`${item.key}-${index}`}
            className={`orca-tool-step kind-${step.kind}${step.ok === false ? ' fail' : ''}`}
          >
            <div className="orca-tool-step-head">
              <span className="orca-tool-step-label">{step.label}</span>
              <span className="mono text-muted">{formatTimeShort(step.timestamp)}</span>
            </div>
            {step.content && <pre className="orca-tool-step-content">{step.content}</pre>}
          </div>
        ))}
      </div>
    </details>
  );

  const renderAssistantReplyItem = (item: OrcaTimelineAssistantReplyItem) => {
    if (item.collapsedByDefault) {
      return (
        <details key={item.key} className="orca-fold-item fold-intermediate_reply">
          <summary className="orca-fold-summary">
            <span className="orca-fold-sender">{activeAgentId}</span>
            <span className="orca-fold-preview">{item.summaryPreview}</span>
            <span className="orca-msg-time mono">{formatTimeShort(item.timestamp)}</span>
          </summary>
          <div className="orca-fold-body">{renderBodyWithMentions(item.content)}</div>
        </details>
      );
    }
    return (
      <div
        key={item.key}
        className={`orca-msg orca-msg-agent orca-reply${
          item.foldKind === 'final_report' ? ' orca-final-report' : ''
        }`}
      >
        <div className="orca-msg-head">
          <span className="orca-msg-sender">{activeAgentId}</span>
          <span className="orca-msg-time mono">{formatTimeShort(item.timestamp)}</span>
        </div>
        <div className="orca-msg-body">{renderBodyWithMentions(item.content)}</div>
      </div>
    );
  };

  const renderTimelineItem = (item: OrcaTimelineItem) => {
    if (item.kind === 'message') return renderMessageItem(item);
    if (item.kind === 'tool_group') return renderToolGroupItem(item);
    return renderAssistantReplyItem(item);
  };

  const showPendingQuestion =
    pendingQuestion !== undefined &&
    pendingParsed !== undefined &&
    (activeAgentId === 'coordinator' ||
      pendingQuestion.fromAgentId === activeAgentId ||
      pendingQuestion.toAgentIds.includes(activeAgentId));

  return (
    <div className="mesh-workbench orca-workbench">
      <div className="orca-tabs-bar" role="tablist" aria-label="Agent 标签页">
        <div className="orca-tabs">
          {tabMembers.map((member) => {
            const meta = formatMemberState(member.state);
            const selected = member.agentId === activeAgentId;
            return (
              <button
                key={member.agentId}
                type="button"
                role="tab"
                aria-selected={selected}
                className={`orca-tab ${selected ? 'active' : ''}`}
                onClick={() => onSelectView({ kind: 'member', agentId: member.agentId })}
                title={member.statusLine || meta.label}
              >
                <span
                  className={`orca-tab-dot tone-${meta.tone} ${meta.live ? 'live' : ''}`}
                  aria-label={meta.label}
                />
                <span className="orca-tab-name">{member.agentId}</span>
                {member.unreadCount > 0 && (
                  <span className="orca-tab-unread">{member.unreadCount}</span>
                )}
              </button>
            );
          })}
        </div>
        <div className="orca-tab-actions">
          {hopFuseAlert && onExtendRouter && (
            <button
              type="button"
              className="orca-fuse-pill"
              onClick={() => void handleExtendRouter()}
              disabled={extendingRouter || busy}
            >
              {extendingRouter ? '恢复中…' : '继续 +8 跳'}
            </button>
          )}
          {onOpenSpawnModal && (
            <button
              type="button"
              className="orca-icon-btn"
              onClick={onOpenSpawnModal}
              disabled={busy}
              title="添加成员"
              aria-label="添加成员"
            >
              <Plus size={14} />
            </button>
          )}
          <button
            type="button"
            className="orca-icon-btn"
            onClick={() => {
              void Promise.resolve(paused ? onResume() : onPause()).catch(() => undefined);
            }}
            disabled={busy}
            title={paused ? '恢复' : '暂停'}
            aria-label={paused ? '恢复' : '暂停'}
          >
            {paused ? <Play size={13} /> : <Pause size={13} />}
          </button>
        </div>
      </div>

      <div className="orca-chat-scroll">
        <div className="orca-timeline">
          {timeline.length === 0 ? (
            <div className="orca-empty">暂无对话</div>
          ) : (
            timeline.map(renderTimelineItem)
          )}
          <div ref={streamEndRef} />
        </div>
      </div>

      {showPendingQuestion && pendingQuestion && pendingParsed && (
        <div className="orca-question-bar" role="alert">
          <div className="orca-question-text">
            <span className="orca-question-from">{senderLabel(pendingQuestion.fromAgentId)}</span>
            <span>{pendingParsed.question}</span>
          </div>
          <div className="orca-question-actions">
            {pendingParsed.options.map((option) => (
              <button
                key={option}
                type="button"
                className="orca-question-option"
                disabled={answeringQuestion}
                onClick={() => void answerPendingQuestion(option)}
              >
                {option}
              </button>
            ))}
            {pendingParsed.options.length === 0 && (
              <button
                type="button"
                className="orca-question-option"
                onClick={() => {
                  setReplyToQuestionId(pendingQuestion.messageId);
                  setComposerExpanded(true);
                  composerRef.current?.focus();
                }}
              >
                回复
              </button>
            )}
          </div>
        </div>
      )}

      <div
        className={`orca-composer${composerCollapsed ? ' is-collapsed' : ''}`}
        onBlur={handleComposerBlur}
      >
        {replyTarget && (
          <div className="orca-composer-reply">
            <span className="orca-reply-chip">回复 #{replyTarget.seq}</span>
            <button
              type="button"
              className="orca-reply-cancel"
              onClick={() => setReplyToQuestionId(undefined)}
              aria-label="取消回复"
            >
              ×
            </button>
          </div>
        )}
        <div className="orca-composer-box">
          <div className="orca-composer-input-row">
            <textarea
              ref={composerRef}
              className="orca-composer-input"
              rows={composerCollapsed ? 1 : 2}
              value={composerText}
              onChange={(e) => {
                setComposerExpanded(true);
                setComposerText(e.target.value);
              }}
              onFocus={() => setComposerExpanded(true)}
              onKeyDown={handleComposerKeyDown}
              placeholder={
                activeAgentId === 'coordinator'
                  ? '发消息给 coordinator…'
                  : `发消息给 ${activeAgentId}…`
              }
            />
            {composerCollapsed && activeMember?.state === 'working' && (
              <button
                type="button"
                className="orca-composer-compact-stop"
                onClick={() => void handleStopMember()}
                disabled={stopping}
                title="停止当前 Agent"
                aria-label="停止当前 Agent"
              >
                <Square size={11} />
                <span>停止</span>
              </button>
            )}
          </div>
          <div className="orca-composer-bar">
            <div className="orca-config-strip">
              <select
                className="orca-config-select mono"
                aria-label="切换 Harness"
                value={configHarnessPresetId}
                disabled={!activeMember || !onUpdateMember || memberConfigLocked || savingConfig || busy}
                title="Harness"
                onChange={(e) => {
                  const value = e.target.value;
                  setConfigHarnessPresetId(value);
                  setConfigModel('');
                  setConfigEffort('');
                  void saveMemberConfig({ harnessPresetId: value, model: '', effort: '' });
                }}
              >
                {configHarnessOptions.map((preset) => (
                  <option key={preset.profileId} value={preset.profileId}>
                    {preset.profileId}
                  </option>
                ))}
              </select>
              <select
                className="orca-config-select mono"
                aria-label="切换模型"
                value={configModel}
                disabled={!activeMember || !onUpdateMember || memberConfigLocked || savingConfig || busy}
                title="模型"
                onChange={(e) => {
                  const value = e.target.value;
                  const nextModelId = value || activeDetected?.defaultModel || '';
                  const nextModel = configModelOptions.find((m) => m.id === nextModelId);
                  const allowed =
                    nextModel?.supportedReasoningEfforts ??
                    activeDetected?.supportedReasoningEfforts ??
                    [];
                  const nextEffort = configEffort && allowed.includes(configEffort) ? configEffort : '';
                  setConfigModel(value);
                  setConfigEffort(nextEffort);
                  void saveMemberConfig({
                    harnessPresetId: configHarnessPresetId,
                    model: value,
                    effort: nextEffort,
                  });
                }}
              >
                <option value="">{activeDetected?.defaultModel ?? '默认模型'}</option>
                {configModelOptions.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.id}
                  </option>
                ))}
                {configModel && !configModelOptions.some((model) => model.id === configModel) && (
                  <option value={configModel}>{configModel}</option>
                )}
              </select>
              <select
                className="orca-config-select mono"
                aria-label="切换思考强度"
                value={configEffort}
                disabled={!activeMember || !onUpdateMember || memberConfigLocked || savingConfig || busy}
                title="思考强度"
                onChange={(e) => {
                  const value = e.target.value;
                  setConfigEffort(value);
                  void saveMemberConfig({
                    harnessPresetId: configHarnessPresetId,
                    model: configModel,
                    effort: value,
                  });
                }}
              >
                <option value="">
                  {configSelectedModel?.reasoningEffort ??
                    activeDetected?.defaultReasoningEffort ??
                    '默认强度'}
                </option>
                {configEffortOptions.map((effort) => (
                  <option key={effort} value={effort}>
                    {effort}
                  </option>
                ))}
                {configEffort && !configEffortOptions.includes(configEffort) && (
                  <option value={configEffort}>{configEffort}</option>
                )}
              </select>
            </div>
            <div className="orca-composer-actions">
              <button
                type="button"
                className="orca-icon-btn orca-composer-collapse-btn"
                onClick={collapseComposer}
                disabled={composerText.trim().length > 0 || Boolean(replyTarget)}
                title="收起输入框"
                aria-label="收起输入框"
              >
                <ChevronDown size={13} />
              </button>
              {activeMember?.state === 'working' && (
                <button
                  type="button"
                  className="orca-stop-btn"
                  onClick={() => void handleStopMember()}
                  disabled={stopping}
                  title="停止当前 Agent"
                >
                  <Square size={11} />
                  <span>停止</span>
                </button>
              )}
              <button
                type="button"
                className="btn btn-primary orca-send-btn"
                disabled={posting || composerText.trim().length === 0}
                onClick={() => void handleSend()}
                title="发送 (Enter)"
                aria-label="发送"
              >
                <Send size={13} />
                <span>发送</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
