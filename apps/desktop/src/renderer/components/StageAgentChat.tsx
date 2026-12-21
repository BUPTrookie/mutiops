import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDown,
  ChevronsUp,
  Copy,
  FolderOpen,
  Terminal,
  Undo2,
  UserCheck,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { copyToClipboard, isElectronEnv, openLocalPath } from '../lib/desktop-bridge';
import { formatDurationMs } from '../lib/formatters';
import type {
  DetectedHarnessInfo,
  ManagedSessionRecord,
  RoleHarnessBinding,
  SessionHandoffToUserResult,
  SessionTranscriptEntry,
} from '../lib/rpc-client';

export type AgentRoleKey =
  | 'coordinator'
  | 'stage1_design'
  | 'stage2_leader'
  | 'stage2_subagent'
  | 'stage3_verify';

export const STAGE_AGENT_ROLES: Array<{ role: AgentRoleKey; label: string }> = [
  { role: 'coordinator', label: '总控' },
  { role: 'stage1_design', label: '设计 S1' },
  { role: 'stage2_leader', label: '主控 S2' },
  { role: 'stage2_subagent', label: '执行 S2' },
  { role: 'stage3_verify', label: '验收 S3' },
];

export interface StageAgentChatFallbackSubmit {
  placeholder: string;
  busy?: boolean;
  onSubmit: (message: string) => Promise<string | void>;
}

export interface StageAgentChatProps {
  taskId?: string;
  allowedRoles: AgentRoleKey[];
  roleBindings: RoleHarnessBinding[];
  detectedHarnesses?: DetectedHarnessInfo[];
  sessions: ManagedSessionRecord[];
  transcriptsByDispatch: Record<string, SessionTranscriptEntry[]>;
  loadingDispatchId?: string | null;
  selectedRole: AgentRoleKey;
  selectedDispatchId?: string;
  onSelectRole: (role: AgentRoleKey) => void;
  onSelectDispatchId: (dispatchId: string) => void;
  onSendMessage: (dispatchId: string, message: string) => Promise<void>;
  onUpdateRoleBinding?: (params: {
    role: AgentRoleKey;
    model?: string;
    reasoningEffort?: string;
  }) => Promise<void>;
  onAbortSession: (dispatchId: string) => Promise<void>;
  onRespondRequest: (dispatchId: string, requestId: string, answer: unknown) => Promise<void>;
  onHandoffToUser: (dispatchId: string) => Promise<SessionHandoffToUserResult>;
  onReclaimFromUser: (dispatchId: string) => Promise<void>;
  fallbackSubmit?: StageAgentChatFallbackSubmit;
  overviewCollapsed?: boolean;
  onToggleOverviewCollapsed?: () => void;
}

type GroupedItem =
  | {
      kind: 'user_message';
      key: string;
      text: string;
      steered: boolean;
    }
  | {
      kind: 'thinking';
      key: string;
      text: string;
    }
  | {
      kind: 'assistant_text';
      key: string;
      text: string;
    }
  | {
      kind: 'tool';
      key: string;
      callId: string;
      toolName: string;
      argsSummary?: string;
      resultSummary?: string;
      durationMs?: number;
      status: 'running' | 'ok' | 'err';
    }
  | {
      kind: 'runtime_request';
      key: string;
      requestId: string;
      requestKind: string;
      content: string;
      resolved: boolean;
    }
  | {
      kind: 'divider';
      key: string;
      text: string;
    };

function formatStatusDivider(entry: SessionTranscriptEntry): string {
  const eventType = typeof entry.meta?.eventType === 'string' ? entry.meta.eventType : '';
  if (eventType === 'session.started') {
    const sid =
      typeof entry.meta?.providerSessionId === 'string' ? entry.meta.providerSessionId : '';
    return sid ? `会话已启动 · ${sid}` : '会话已启动';
  }
  if (eventType === 'turn.terminal') {
    const st = typeof entry.meta?.status === 'string' ? entry.meta.status : 'completed';
    if (st === 'completed') return '';
    if (st === 'failed') return '本轮失败';
    return `本轮结束 · ${st}`;
  }
  if (entry.kind === 'usage') {
    return '';
  }
  return entry.content ?? '状态更新';
}

function groupTranscriptEntries(entries: readonly SessionTranscriptEntry[]): GroupedItem[] {
  const sorted = [...entries].sort((a, b) => a.index - b.index);
  const resolvedRequests = new Set<string>();
  for (const e of sorted) {
    if (
      e.kind === 'status' &&
      e.meta?.eventType === 'runtime.request_responded' &&
      typeof e.meta?.requestId === 'string'
    ) {
      resolvedRequests.add(e.meta.requestId);
    }
  }

  const items: GroupedItem[] = [];
  const toolIndexByCallId = new Map<string, number>();

  for (const entry of sorted) {
    if (entry.kind === 'assistant_text') {
      const prev = items[items.length - 1];
      if (prev && prev.kind === 'assistant_text') {
        prev.text += entry.content ?? '';
      } else {
        items.push({
          kind: 'assistant_text',
          key: `asst-${entry.index}`,
          text: entry.content ?? '',
        });
      }
      continue;
    }

    if (entry.kind === 'thinking') {
      const prev = items[items.length - 1];
      if (prev && prev.kind === 'thinking') {
        prev.text += entry.content ?? '';
      } else {
        items.push({
          kind: 'thinking',
          key: `think-${entry.index}`,
          text: entry.content ?? '',
        });
      }
      continue;
    }

    if (entry.kind === 'user_message') {
      items.push({
        kind: 'user_message',
        key: `usr-${entry.index}`,
        text: entry.content ?? '',
        steered: Boolean(entry.meta?.steered),
      });
      continue;
    }

    if (entry.kind === 'tool_started') {
      const callId = typeof entry.meta?.callId === 'string' ? entry.meta.callId : '';
      const toolName =
        typeof entry.meta?.toolName === 'string'
          ? entry.meta.toolName
          : entry.content || 'tool';
      const argsSummary =
        typeof entry.meta?.argsSummary === 'string' ? entry.meta.argsSummary : undefined;

      const idx = items.length;
      items.push({
        kind: 'tool',
        key: `tool-${entry.index}`,
        callId,
        toolName,
        ...(argsSummary ? { argsSummary } : {}),
        status: 'running',
      });
      if (callId) {
        toolIndexByCallId.set(callId, idx);
      }
      continue;
    }

    if (entry.kind === 'tool_finished') {
      const callId = typeof entry.meta?.callId === 'string' ? entry.meta.callId : '';
      const ok = entry.meta?.ok !== false;
      const durationMs =
        typeof entry.meta?.durationMs === 'number' ? entry.meta.durationMs : undefined;
      const resultSummary =
        typeof entry.meta?.resultSummary === 'string'
          ? entry.meta.resultSummary
          : entry.content;

      const existingIdx = callId ? toolIndexByCallId.get(callId) : undefined;
      if (existingIdx !== undefined) {
        const existing = items[existingIdx];
        if (existing && existing.kind === 'tool') {
          existing.status = ok ? 'ok' : 'err';
          if (durationMs !== undefined) existing.durationMs = durationMs;
          if (resultSummary !== undefined) existing.resultSummary = resultSummary;
          continue;
        }
      }

      items.push({
        kind: 'tool',
        key: `tool-fin-${entry.index}`,
        callId,
        toolName: callId || 'tool',
        ...(resultSummary ? { resultSummary } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        status: ok ? 'ok' : 'err',
      });
      continue;
    }

    if (entry.kind === 'runtime_request') {
      const requestId =
        typeof entry.meta?.requestId === 'string' ? entry.meta.requestId : String(entry.index);
      const requestKind =
        typeof entry.meta?.requestKind === 'string' ? entry.meta.requestKind : 'approval';
      items.push({
        kind: 'runtime_request',
        key: `req-${entry.index}`,
        requestId,
        requestKind,
        content: entry.content ?? '',
        resolved: resolvedRequests.has(requestId),
      });
      continue;
    }

    const dividerText = formatStatusDivider(entry);
    if (!dividerText) {
      continue;
    }
    items.push({
      kind: 'divider',
      key: `div-${entry.index}`,
      text: dividerText,
    });
  }

  return items;
}

export function StageAgentChat({
  taskId,
  allowedRoles,
  roleBindings,
  detectedHarnesses = [],
  sessions,
  transcriptsByDispatch,
  loadingDispatchId,
  selectedRole,
  selectedDispatchId,
  onSelectRole,
  onSelectDispatchId,
  onSendMessage,
  onUpdateRoleBinding,
  onAbortSession,
  onRespondRequest,
  onHandoffToUser,
  onReclaimFromUser,
  fallbackSubmit,
  overviewCollapsed = false,
  onToggleOverviewCollapsed,
}: StageAgentChatProps) {
  const [composerText, setComposerText] = useState('');
  const [sending, setSending] = useState(false);
  const [aborting, setAborting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [cliOpen, setCliOpen] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [expandedThinking, setExpandedThinking] = useState<Record<string, boolean>>({});
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});
  const [expandedUserMsg, setExpandedUserMsg] = useState<Record<string, boolean>>({});
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [locallyResolvedReqIds, setLocallyResolvedReqIds] = useState<Record<string, boolean>>({});
  const [respondingReqId, setRespondingReqId] = useState<string | null>(null);
  const [cliWorking, setCliWorking] = useState(false);
  const [selectedModel, setSelectedModel] = useState('');
  const [selectedEffort, setSelectedEffort] = useState('');
  const [savingBinding, setSavingBinding] = useState(false);
  const [fallbackLog, setFallbackLog] = useState<
    Array<{ id: string; role: 'user' | 'assistant'; text: string }>
  >([]);

  const feedRef = useRef<HTMLDivElement | null>(null);

  const visibleRoleItems = useMemo(
    () => STAGE_AGENT_ROLES.filter((item) => allowedRoles.includes(item.role)),
    [allowedRoles],
  );

  const effectiveRole: AgentRoleKey = allowedRoles.includes(selectedRole)
    ? selectedRole
    : allowedRoles[0] ?? selectedRole;

  // Auto-lock selectedRole to allowedRoles when stage tab changes
  useEffect(() => {
    if (!allowedRoles.includes(selectedRole) && allowedRoles[0]) {
      onSelectRole(allowedRoles[0]);
    }
  }, [allowedRoles, onSelectRole, selectedRole]);

  const roleSessions = useMemo(() => {
    return sessions
      .filter((s) => s.role === effectiveRole)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }, [sessions, effectiveRole]);

  const activeSession = useMemo(() => {
    if (roleSessions.length === 0) return undefined;
    if (selectedDispatchId) {
      const matched = roleSessions.find((s) => s.dispatchId === selectedDispatchId);
      if (matched) return matched;
    }
    const running = [...roleSessions].reverse().find((s) => s.ownershipState === 'managed_running');
    return running ?? roleSessions[roleSessions.length - 1];
  }, [roleSessions, selectedDispatchId]);

  const activeBinding = useMemo(
    () => roleBindings.find((b) => b.role === effectiveRole),
    [roleBindings, effectiveRole],
  );

  const harnessPresetId = activeSession?.presetId ?? activeBinding?.presetId ?? '';
  const detectedHarness = useMemo(
    () => detectedHarnesses.find((h) => h.profileId === harnessPresetId),
    [detectedHarnesses, harnessPresetId],
  );
  const modelOptions = detectedHarness?.models ?? [];
  const effectiveModelId = selectedModel || detectedHarness?.defaultModel || '';
  const selectedModelInfo = modelOptions.find((model) => model.id === effectiveModelId);
  const effortOptions =
    selectedModelInfo?.supportedReasoningEfforts ??
    detectedHarness?.supportedReasoningEfforts ??
    [];

  useEffect(() => {
    setSelectedModel(activeBinding?.model ?? '');
    setSelectedEffort(activeBinding?.reasoningEffort ?? '');
  }, [taskId, effectiveRole, activeBinding?.model, activeBinding?.reasoningEffort]);

  const handleModelChange = (value: string) => {
    setSelectedModel(value);
    const modelInfo = modelOptions.find((model) => model.id === value);
    const nextEfforts =
      modelInfo?.supportedReasoningEfforts ??
      detectedHarness?.supportedReasoningEfforts ??
      [];
    if (selectedEffort && !nextEfforts.includes(selectedEffort)) {
      setSelectedEffort('');
    }
  };

  const rawEntries = activeSession ? transcriptsByDispatch[activeSession.dispatchId] ?? [] : [];
  const groupedItems = useMemo(() => groupTranscriptEntries(rawEntries), [rawEntries]);

  const lastContentTail =
    rawEntries.length > 0
      ? `${rawEntries[rawEntries.length - 1]!.index}:${rawEntries[rawEntries.length - 1]!.content?.length ?? 0}`
      : '0';

  useEffect(() => {
    const el = feedRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [activeSession?.dispatchId, rawEntries.length, lastContentTail, fallbackLog.length]);

  useEffect(() => {
    setCliOpen(false);
    setActionError(null);
  }, [activeSession?.dispatchId, taskId]);

  useEffect(() => {
    setFallbackLog([]);
  }, [taskId, effectiveRole]);

  const isRunning = activeSession?.ownershipState === 'managed_running';
  const isClosed = activeSession?.ownershipState === 'closed';
  const isHandedOff = activeSession?.ownershipState === 'handed_off_to_user';

  const canUseLiveSession = Boolean(activeSession && !isClosed);
  const canUseFallback = !canUseLiveSession && Boolean(fallbackSubmit);
  const composerDisabled =
    sending ||
    Boolean(fallbackSubmit?.busy) ||
    (!canUseLiveSession && !canUseFallback);

  const handleSend = async () => {
    const msg = composerText.trim();
    if (!msg || composerDisabled) return;
    setActionError(null);
    setSending(true);
    try {
      if (onUpdateRoleBinding) {
        setSavingBinding(true);
        await onUpdateRoleBinding({
          role: effectiveRole,
          model: selectedModel,
          reasoningEffort: selectedEffort,
        });
      }
      if (canUseLiveSession && activeSession) {
        await onSendMessage(activeSession.dispatchId, msg);
      } else if (fallbackSubmit) {
        const stamp = Date.now();
        setFallbackLog((prev) => [
          ...prev,
          { id: `local-u-${stamp}`, role: 'user', text: msg },
        ]);
        const reply = await fallbackSubmit.onSubmit(msg);
        if (typeof reply === 'string' && reply.trim()) {
          setFallbackLog((prev) => [
            ...prev,
            { id: `local-a-${stamp}`, role: 'assistant', text: reply.trim() },
          ]);
        }
      }
      setComposerText('');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingBinding(false);
      setSending(false);
    }
  };

  // Esc stops the running agent session (pause); handled by UI layers that consume Esc first.
  useEffect(() => {
    if (!isRunning || !activeSession) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      if (aborting) return;
      setActionError(null);
      setAborting(true);
      void onAbortSession(activeSession.dispatchId)
        .catch((err) => {
          setActionError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          setAborting(false);
        });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isRunning, activeSession, aborting, onAbortSession]);

  const handleRespondReq = async (requestId: string, answer: unknown) => {
    if (!activeSession || respondingReqId) return;
    setActionError(null);
    setRespondingReqId(requestId);
    try {
      await onRespondRequest(activeSession.dispatchId, requestId, answer);
      setLocallyResolvedReqIds((prev) => ({ ...prev, [requestId]: true }));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setRespondingReqId(null);
    }
  };

  const handleCopyCli = async (cmd: string) => {
    await copyToClipboard(cmd);
    setCopiedCmd(true);
    setTimeout(() => setCopiedCmd(false), 1600);
  };

  const handleToggleHandoff = async () => {
    if (!activeSession || cliWorking) return;
    setActionError(null);
    setCliWorking(true);
    try {
      if (isHandedOff) {
        await onReclaimFromUser(activeSession.dispatchId);
      } else {
        await onHandoffToUser(activeSession.dispatchId);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setCliWorking(false);
    }
  };

  return (
    <section className="stage-agent-chat" aria-label="实时 Agent 对话流">
      {/* Compact Header: Locked Stage Role(s) + Harness Identity + Round Dropdown + CLI + Overview Toggle */}
      <div className="stage-chat-header">
        <div className="stage-chat-top">
          <div className="stage-chat-roles" role="tablist" aria-label="当前阶段 Agent 角色">
            {visibleRoleItems.map((item) => {
              const hasRunning = sessions.some(
                (s) => s.role === item.role && s.ownershipState === 'managed_running',
              );
              const hasAny = sessions.some((s) => s.role === item.role);
              const active = effectiveRole === item.role;
              return (
                <button
                  key={item.role}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`role-pill ${active ? 'active' : ''} ${!hasAny ? 'empty' : ''}`}
                  onClick={() => onSelectRole(item.role)}
                >
                  {hasRunning && <span className="pulse-dot" title="运行中" />}
                  <span>{item.label}</span>
                </button>
              );
            })}

            {roleSessions.length > 1 && activeSession && (
              <select
                className="session-round-select mono"
                aria-label="选择会话轮次"
                value={activeSession.dispatchId}
                onChange={(e) => onSelectDispatchId(e.target.value)}
              >
                {roleSessions.map((s, idx) => (
                  <option key={s.dispatchId} value={s.dispatchId}>
                    第 {idx + 1} 次会话 · {s.presetId}
                    {s.ownershipState === 'managed_running' ? ' ●' : ''}
                  </option>
                ))}
              </select>
            )}

            {isHandedOff && <span className="drawer-state-tag">CLI 接管中</span>}
          </div>

          <div className="stage-chat-tools">
            {activeSession && (
              <>
                {activeSession.nativeResumeCommand && (
                  <button
                    type="button"
                    className="ghost-btn"
                    onClick={() => void handleCopyCli(activeSession.nativeResumeCommand!)}
                    title={`复制原厂 CLI 命令: ${activeSession.nativeResumeCommand}`}
                  >
                    {copiedCmd ? <Check size={12} /> : <Copy size={12} />}
                    <span>{copiedCmd ? '已复制' : '原厂 CLI'}</span>
                  </button>
                )}
                <button
                  type="button"
                  className={`ghost-btn ${cliOpen ? 'active' : ''}`}
                  onClick={() => setCliOpen((v) => !v)}
                  title="查看原厂 CLI 接管命令与工作目录"
                >
                  <Terminal size={12} />
                  {!activeSession.nativeResumeCommand && <span>原厂 CLI</span>}
                  <ChevronDown size={11} />
                </button>
              </>
            )}

            {onToggleOverviewCollapsed && (
              <button
                type="button"
                className="ghost-btn"
                onClick={onToggleOverviewCollapsed}
                title={overviewCollapsed ? '展开上方阶段详情' : '收起上方阶段详情以专注对话'}
                aria-label={overviewCollapsed ? '展开上方阶段详情' : '收起上方阶段详情'}
              >
                {overviewCollapsed ? <ChevronsDown size={13} /> : <ChevronsUp size={13} />}
              </button>
            )}
          </div>
        </div>

        {cliOpen && activeSession && (
          <div className="cli-popover">
            <div className="cli-popover-row">
              <span className="text-muted">工作目录</span>
              <span
                className="mono"
                style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
              >
                {activeSession.workingDirectory}
              </span>
              {isElectronEnv() && (
                <button
                  type="button"
                  className="ghost-btn"
                  onClick={() => void openLocalPath(activeSession.workingDirectory)}
                >
                  <FolderOpen size={11} />
                  打开
                </button>
              )}
            </div>

            {activeSession.nativeResumeCommand ? (
              <div className="cli-cmd-box">
                <code className="mono">{activeSession.nativeResumeCommand}</code>
                <button
                  type="button"
                  className="ghost-btn"
                  onClick={() => void handleCopyCli(activeSession.nativeResumeCommand!)}
                >
                  {copiedCmd ? <Check size={11} /> : <Copy size={11} />}
                </button>
              </div>
            ) : (
              <div className="text-muted" style={{ fontSize: 11 }}>
                当前驱动 ({activeSession.protocolDriver}) 未提供原厂 CLI resume 命令。
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 4 }}>
              <span className="mono text-muted" style={{ fontSize: 10.5 }}>
                {activeSession.providerSessionId ?? activeSession.dispatchId}
              </span>
              {!isClosed && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={cliWorking}
                  onClick={() => void handleToggleHandoff()}
                >
                  {isHandedOff ? (
                    <>
                      <Undo2 size={11} />
                      交回系统托管
                    </>
                  ) : (
                    <>
                      <UserCheck size={11} />
                      暂停并转交 CLI
                    </>
                  )}
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Live Stream Feed */}
      <div className="drawer-feed" ref={feedRef}>
        {!taskId ? (
          <div className="drawer-empty">选择左侧任务后，可实时查看当前阶段 Agent 活动并直接对话。</div>
        ) : !activeSession ? (
          fallbackLog.length > 0 ? (
            fallbackLog.map((item) =>
              item.role === 'user' ? (
                <div key={item.id} className="stream-user-row">
                  <div className="stream-user-bubble">
                    <span>{item.text}</span>
                  </div>
                </div>
              ) : (
                <div key={item.id} className="stream-assistant">
                  {item.text}
                </div>
              ),
            )
          ) : (
            <div className="drawer-empty">
              <div>当前角色尚未产生会话</div>
              <div style={{ fontSize: 11.5, color: '#8e8ea0', marginTop: 4 }}>
                {fallbackSubmit
                  ? '直接在下方输入消息即可开始对话，Agent 会在需要时启动对应阶段流程。'
                  : '运行当前阶段后，思考、工具调用与输出将在此实时流动。'}
              </div>
            </div>
          )
        ) : loadingDispatchId === activeSession.dispatchId && groupedItems.length === 0 ? (
          <div className="drawer-empty">正在加载会话记录...</div>
        ) : groupedItems.length === 0 ? (
          <div className="drawer-empty">会话已创建，等待首条输出...</div>
        ) : (
          groupedItems.map((item) => {
            if (item.kind === 'user_message') {
              const isLong = item.text.length > 200;
              const open = Boolean(expandedUserMsg[item.key]);
              return (
                <div key={item.key} className="stream-user-row">
                  <div className="stream-user-bubble">
                    {item.steered && <span className="stream-steer-tag">Steer</span>}
                    {isLong ? (
                      <>
                        <button
                          type="button"
                          className="stream-user-toggle"
                          onClick={() =>
                            setExpandedUserMsg((prev) => ({ ...prev, [item.key]: !open }))
                          }
                        >
                          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                          <span>
                            用户输入（{item.text.length} 字，{open ? '收起' : '展开查看'}）
                          </span>
                        </button>
                        {open && <div className="stream-user-body">{item.text}</div>}
                      </>
                    ) : (
                      <span>{item.text}</span>
                    )}
                  </div>
                </div>
              );
            }

            if (item.kind === 'thinking') {
              const open = Boolean(expandedThinking[item.key]);
              return (
                <div key={item.key} className="stream-thinking">
                  <button
                    type="button"
                    className="stream-thinking-toggle"
                    onClick={() =>
                      setExpandedThinking((prev) => ({ ...prev, [item.key]: !open }))
                    }
                  >
                    {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    <span>思考过程 ({open ? '收起' : '展开查看'})</span>
                  </button>
                  {open && <div className="stream-thinking-body">{item.text}</div>}
                </div>
              );
            }

            if (item.kind === 'tool') {
              const open = Boolean(expandedTools[item.key]);
              const icon = item.status === 'running' ? '⏳' : item.status === 'ok' ? '✓' : '✗';
              const dur =
                item.durationMs !== undefined ? ` · ${formatDurationMs(item.durationMs)}` : '';
              return (
                <div key={item.key} className={`stream-tool ${item.status}`}>
                  <button
                    type="button"
                    className="stream-tool-pill"
                    onClick={() =>
                      setExpandedTools((prev) => ({ ...prev, [item.key]: !open }))
                    }
                  >
                    <span className="stream-tool-icon">{icon}</span>
                    <span className="mono">{item.toolName}</span>
                    {dur && <span className="stream-tool-dur mono">{dur}</span>}
                    {(item.argsSummary || item.resultSummary) && (
                      <span className="stream-tool-chev">
                        {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                      </span>
                    )}
                  </button>
                  {open && (item.argsSummary || item.resultSummary) && (
                    <div className="stream-tool-detail mono">
                      {item.argsSummary && (
                        <div>
                          <span className="text-muted">args: </span>
                          {item.argsSummary}
                        </div>
                      )}
                      {item.resultSummary && (
                        <div style={{ marginTop: item.argsSummary ? 4 : 0 }}>
                          <span className="text-muted">out: </span>
                          {item.resultSummary}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            }

            if (item.kind === 'assistant_text') {
              return (
                <div key={item.key} className="stream-assistant">
                  {item.text}
                </div>
              );
            }

            if (item.kind === 'runtime_request') {
              const isResolved = item.resolved || Boolean(locallyResolvedReqIds[item.requestId]);
              const draft = replyDrafts[item.requestId] ?? '';
              return (
                <div key={item.key} className="stream-request-card">
                  <div className="stream-request-head">
                    <span>待确认请求 · {item.requestKind}</span>
                    {isResolved && <span className="text-muted">已处理</span>}
                  </div>
                  {item.content && <div className="stream-request-body">{item.content}</div>}
                  {!isResolved && (
                    <div className="stream-request-actions">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={respondingReqId === item.requestId}
                        onClick={() => void handleRespondReq(item.requestId, true)}
                      >
                        允许
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={respondingReqId === item.requestId}
                        onClick={() => void handleRespondReq(item.requestId, false)}
                      >
                        拒绝
                      </button>
                      <input
                        className="input"
                        style={{ flex: 1, padding: '4px 8px', fontSize: 11.5 }}
                        value={draft}
                        onChange={(e) =>
                          setReplyDrafts((prev) => ({
                            ...prev,
                            [item.requestId]: e.target.value,
                          }))
                        }
                        placeholder="或输入回复..."
                      />
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={!draft.trim() || respondingReqId === item.requestId}
                        onClick={() => void handleRespondReq(item.requestId, draft.trim())}
                      >
                        回复
                      </button>
                    </div>
                  )}
                </div>
              );
            }

            return (
              <div key={item.key} className="stream-divider">
                <span>{item.text}</span>
              </div>
            );
          })
        )}
      </div>

      {/* Bottom Codex-style Composer */}
      <div className="drawer-composer-wrap">
        {actionError && (
          <div className="drawer-error" role="alert">
            <span>{actionError}</span>
            <button type="button" onClick={() => setActionError(null)}>
              ×
            </button>
          </div>
        )}

        <div className={`drawer-composer ${!canUseLiveSession && !canUseFallback ? 'disabled' : ''}`}>
          <textarea
            rows={1}
            value={composerText}
            disabled={composerDisabled}
            onChange={(e) => setComposerText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleSend();
              }
            }}
            placeholder={
              canUseLiveSession && activeSession
                ? isRunning
                  ? '输入指令即时纠偏 (Steer)...（Esc 停止）'
                  : `向 ${activeSession.presetId} 发送消息继续对话...`
                : fallbackSubmit
                  ? fallbackSubmit.placeholder
                  : !activeSession
                    ? '等待该角色会话启动...'
                    : '该会话已关闭'
            }
          />

          <div className="drawer-composer-actions">
            <div className="composer-harness-controls">
              <span
                className="composer-harness-name mono"
                title="当前 Harness；模型与思考强度在下一条消息生效"
              >
                {harnessPresetId || '—'}
              </span>
              <select
                className="composer-config-select mono"
                aria-label="模型"
                title="模型（下一条消息生效）"
                value={selectedModel}
                disabled={composerDisabled || savingBinding || modelOptions.length === 0}
                onChange={(e) => handleModelChange(e.target.value)}
              >
                <option value="">默认模型</option>
                {modelOptions.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.label && model.label !== model.id ? `${model.id} · ${model.label}` : model.id}
                  </option>
                ))}
                {selectedModel && !modelOptions.some((model) => model.id === selectedModel) && (
                  <option value={selectedModel}>{selectedModel}</option>
                )}
              </select>
              {effortOptions.length > 0 && (
                <select
                  className="composer-config-select mono"
                  aria-label="思考强度"
                  title="思考强度（下一条消息生效）"
                  value={selectedEffort}
                  disabled={composerDisabled || savingBinding}
                  onChange={(e) => setSelectedEffort(e.target.value)}
                >
                  <option value="">默认思考强度</option>
                  {effortOptions.map((effort) => (
                    <option key={effort} value={effort}>
                      {effort}
                    </option>
                  ))}
                  {selectedEffort && !effortOptions.includes(selectedEffort) && (
                    <option value={selectedEffort}>{selectedEffort}</option>
                  )}
                </select>
              )}
            </div>

            {isRunning && activeSession && (
              <span
                className="text-muted mono"
                style={{ fontSize: 10.5 }}
                title="按 Esc 停止当前 Agent 运行"
              >
                {aborting ? '停止中…' : 'Esc 停止'}
              </span>
            )}

            <button
              type="button"
              className="send-circle-btn"
              disabled={composerDisabled || !composerText.trim()}
              onClick={() => void handleSend()}
              title="发送消息 (Enter)"
              aria-label="发送消息"
            >
              <ArrowUp size={14} />
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
