import { useEffect, useMemo, useState } from 'react';
import type { AgentCommsKind, AgentCommsMessage } from '../lib/rpc-client';

const KIND_LABELS: Record<AgentCommsKind, string> = {
  brief: '简报',
  report: '回报',
  question: '提问',
  escalation: '升级',
  verdict: '裁定',
  steering: '指导',
  reply: '回复',
  handoff: '交接',
};

const TARGET_ROLES = [
  'stage2_leader',
  'stage2_subagent',
  'stage1_design',
  'stage3_verify',
  'all',
] as const;

export interface AgentCommsPanelProps {
  taskId?: string;
  refreshToken: number;
  onList: (taskId: string, afterSeq?: number) => Promise<{ messages: AgentCommsMessage[] }>;
  onSend: (params: {
    taskId: string;
    toRole: string;
    kind?: AgentCommsKind;
    subject: string;
    body: string;
    branchId?: string;
    replyToId?: string;
  }) => Promise<{ message: AgentCommsMessage }>;
}

/** Minimal Orca-style role mailbox: structured messages, reply targeting and steering. */
export function AgentCommsPanel({
  taskId,
  refreshToken,
  onList,
  onSend,
}: AgentCommsPanelProps) {
  const [messages, setMessages] = useState<AgentCommsMessage[]>([]);
  const [expandedId, setExpandedId] = useState<string | undefined>();
  const [replyToId, setReplyToId] = useState<string | undefined>();
  const [toRole, setToRole] = useState<string>('stage2_leader');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | undefined>();

  useEffect(() => {
    if (!taskId) {
      setMessages([]);
      return;
    }
    let cancelled = false;
    void onList(taskId, 0)
      .then((result) => {
        if (!cancelled) setMessages(result.messages);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [taskId, refreshToken, onList]);

  const reversed = useMemo(() => [...messages].reverse(), [messages]);

  const send = async (): Promise<void> => {
    if (!taskId || !subject.trim() || !body.trim()) return;
    setSending(true);
    setError(undefined);
    try {
      const result = await onSend({
        taskId,
        toRole,
        kind: replyToId ? 'reply' : 'steering',
        subject: subject.trim(),
        body: body.trim(),
        ...(replyToId ? { replyToId } : {}),
      });
      setMessages((prev) => [...prev, result.message]);
      setSubject('');
      setBody('');
      setReplyToId(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  if (!taskId) return null;

  return (
    <div className="agent-comms-panel">
      <div className="modal-section-title">
        <span>角色通信 · {messages.length} 条</span>
      </div>
      <div className="agent-comms-list">
        {reversed.length === 0 ? (
          <div className="text-muted" style={{ fontSize: 11.5 }}>
            暂无内部消息。Stage 1 冻结、Stage 2 派发与 Stage 3 裁定会自动记录。
          </div>
        ) : (
          reversed.map((message) => (
            <div key={message.messageId} className="agent-comms-card">
              <div className="agent-comms-head">
                <span className="mono">
                  {message.fromRole} → {message.toRole}
                </span>
                <span className="agent-comms-kind">{KIND_LABELS[message.kind]}</span>
                {message.branchId && (
                  <span className="mono text-muted" style={{ fontSize: 10.5 }}>
                    {message.branchId}
                  </span>
                )}
                <span className="text-muted" style={{ fontSize: 10.5 }}>
                  #{message.seq}
                </span>
              </div>
              <div
                style={{ fontSize: 12, fontWeight: 500, cursor: 'pointer' }}
                onClick={() =>
                  setExpandedId((prev) =>
                    prev === message.messageId ? undefined : message.messageId,
                  )
                }
              >
                {message.subject}
              </div>
              {expandedId === message.messageId && (
                <div className="text-secondary" style={{ fontSize: 11.5, whiteSpace: 'pre-wrap' }}>
                  {message.body}
                </div>
              )}
              <button
                type="button"
                className="ghost-btn agent-comms-reply"
                onClick={() => {
                  setReplyToId(message.messageId);
                  setToRole(message.fromRole);
                  setSubject(`Re: ${message.subject}`);
                }}
              >
                回复
              </button>
            </div>
          ))
        )}
      </div>
      <div className="agent-comms-compose">
        {error && <div className="banner-error">{error}</div>}
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <select
            className="select mono"
            value={toRole}
            onChange={(e) => setToRole(e.target.value)}
          >
            {TARGET_ROLES.map((role) => (
              <option key={role} value={role}>
                {role}
              </option>
            ))}
          </select>
          <input
            className="input mono"
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            placeholder={replyToId ? '回复主题' : '消息主题'}
          />
          {replyToId && (
            <button type="button" className="ghost-btn" onClick={() => setReplyToId(undefined)}>
              取消回复
            </button>
          )}
        </div>
        <textarea
          className="textarea"
          rows={2}
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder="向指定角色发送内部消息（steering 会同步注入 Stage 2 下一轮上下文）"
        />
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={sending || !subject.trim() || !body.trim()}
          onClick={() => void send()}
        >
          {sending ? '发送中…' : replyToId ? '发送回复' : '发送消息'}
        </button>
      </div>
    </div>
  );
}
