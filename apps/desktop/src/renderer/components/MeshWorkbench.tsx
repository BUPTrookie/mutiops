import { ArrowLeft, Pause, Play, RefreshCw, Send, Square } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  formatLatencyUs,
  formatPct,
  formatSpeedup,
  formatTimeShort,
} from '../lib/formatters';
import {
  buildHumanQuestionReplyPayload,
  buildMeshComposerPayload,
  filterMeshMessages,
  formatMemberState,
  getPendingHumanQuestions,
  groupMeshTranscriptsByAgent,
  hasActiveHopFuseAlert,
  type MeshComposerPayload,
  type MeshWorkbenchView,
} from '../lib/mesh-workbench';
import type {
  MeshCandidateRecord,
  MeshMessage,
  MeshMessageRefKind,
  MeshSpecVersionSummary,
  MeshTemplateId,
  RuntimeProfile,
  SessionTranscriptEntry,
  SystemInfoResult,
  TaskGetResult,
} from '../lib/rpc-client';
import type { MeshSnapshotResult } from '../lib/rpc-client';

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
  onRefresh: () => void;
  systemInfo?: SystemInfoResult;
  onUpdateMember?: (agentId: string, update: MeshMemberConfigUpdate) => Promise<void>;
  onExtendRouter?: (additionalHops?: number) => Promise<void>;
  busy?: boolean;
}

const QUICK_MENTIONS = ['coordinator', 'spec', 'leader', 'executor', 'verifier', 'all'] as const;

const ROLE_PROFILE_LABELS: Record<string, string> = {
  coordinator: '总控',
  spec: '规格设计',
  leader: '优化主控',
  coder: '算子执行',
  verifier: '验收审计',
  profiler: '性能剖析',
  custom: '自定义',
};

const REF_KIND_LABELS: Record<MeshMessageRefKind, string> = {
  file: '文件',
  commit: '提交',
  branch: '分支',
  artifact: '产物',
  verify_result: '验证',
  spec: '规格',
};

function templateShortLabel(templateId: MeshTemplateId): string {
  if (templateId === 'forgekernel-whitebox') return 'ForgeKernel 明盒';
  if (templateId === 'forgekernel-blackbox') return 'ForgeKernel 黑盒';
  return '标准团队';
}

function kernelLanguageLabel(kernelLanguage: string): string {
  if (kernelLanguage === 'ascendc') return 'Ascend C';
  if (kernelLanguage === 'tilelang') return 'TileLang';
  return kernelLanguage;
}

function iterationLayerLabel(layer: string): string {
  switch (layer) {
    case 'm0_arch':
      return 'M0 架构';
    case 'm1_tune':
      return 'M1 调优';
    case 'debug_fix':
      return '修错';
    default:
      return layer;
  }
}

function fidelityTierLabel(tier: string): string {
  switch (tier) {
    case 'r0_smoke':
      return 'R0 Smoke';
    case 'r1_fast':
      return 'R1 Fast';
    case 'r2_full':
      return 'R2 Full';
    default:
      return tier;
  }
}

function recommendedActionLabel(action: string): string {
  switch (action) {
    case 'explore_initial':
      return '探索初始候选';
    case 'continue_tune':
      return '继续调优';
    case 'outer_loop_refactor':
      return '外层循环重构';
    case 'seal_and_promote':
      return '封存并推进交付';
    default:
      return action;
  }
}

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

function messageGateTone(message: MeshMessage): string | undefined {
  const subject = message.subject ?? '';
  const text = `${subject}\n${message.body}`;
  const isAuthorityMessage =
    message.fromAgentId === 'system' || /权威交付完成/.test(subject);
  if (!isAuthorityMessage) return undefined;
  if (/未通过|拦截|熔断|拒绝/.test(text)) return 'gate-fail';
  if (/冻结|封存/.test(text)) return 'gate-spec';
  if (/权威|绿灯|交付|通过/.test(text)) return 'gate-ok';
  return 'gate-system';
}

function senderLabel(agentId: string): string {
  if (agentId === 'user') return '用户';
  if (agentId === 'system') return '系统门禁';
  return agentId;
}

function transcriptKindLabel(entry: {
  kind: SessionTranscriptEntry['kind'];
  meta?: Record<string, unknown>;
}): string {
  switch (entry.kind) {
    case 'user_message':
      return '用户消息';
    case 'thinking':
      return '思考';
    case 'assistant_text':
      return '回复';
    case 'tool_started': {
      const toolName = typeof entry.meta?.toolName === 'string' ? entry.meta.toolName : '';
      return toolName ? `调用工具 · ${toolName}` : '调用工具';
    }
    case 'tool_finished':
      return entry.meta?.ok === false ? '工具失败' : '工具完成';
    case 'runtime_request':
      return '运行时请求';
    case 'status':
      return '状态';
    case 'usage':
      return 'Token 消耗';
    default:
      return '事件';
  }
}

function specSummaryText(spec?: MeshSpecVersionSummary): string {
  if (!spec) return '尚未冻结';
  return `v${spec.version} 已冻结 · ${spec.caseCount} 用例 · ${spec.frozenByAgentId}`;
}

function candidateSpeedupText(candidate?: MeshCandidateRecord): string {
  if (!candidate) return '';
  const latency = formatLatencyUs(candidate.medianLatencyUs);
  const speedup =
    candidate.speedupVsBase !== undefined ? ` · ${formatSpeedup(candidate.speedupVsBase)}` : '';
  return `${latency}${speedup}`;
}

export function MeshWorkbench({
  task,
  snapshot,
  view,
  onSelectView,
  transcriptsByDispatch,
  onPostMessage,
  onStopMember,
  onPause,
  onResume,
  onRefresh,
  systemInfo,
  onUpdateMember,
  onExtendRouter,
  busy = false,
}: MeshWorkbenchProps) {
  const [composerText, setComposerText] = useState('');
  const [posting, setPosting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [answeringQuestion, setAnsweringQuestion] = useState(false);
  const [memberTab, setMemberTab] = useState<'messages' | 'stream'>('messages');
  const [replyToQuestionId, setReplyToQuestionId] = useState<string | undefined>();
  const [configHarnessPresetId, setConfigHarnessPresetId] = useState('');
  const [configModel, setConfigModel] = useState('');
  const [configEffort, setConfigEffort] = useState('');
  const [savingConfig, setSavingConfig] = useState(false);
  const [extendingRouter, setExtendingRouter] = useState(false);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const streamEndRef = useRef<HTMLDivElement | null>(null);

  const viewKind = view.kind;
  const viewAgentId = view.kind === 'member' ? view.agentId : '';

  useEffect(() => {
    setMemberTab('messages');
  }, [viewKind, viewAgentId]);

  useEffect(() => {
    if (viewKind !== 'board') setReplyToQuestionId(undefined);
  }, [viewKind, viewAgentId]);

  const messages = snapshot?.messages ?? [];
  const members = snapshot?.members ?? [];
  const candidates = useMemo(
    () => [...(snapshot?.candidates ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [snapshot?.candidates],
  );
  const visibleMessages = useMemo(
    () => filterMeshMessages(messages, view),
    [messages, view],
  );
  const boardMessages = useMemo(
    () => filterMeshMessages(messages, { kind: 'board' }),
    [messages],
  );
  const pendingQuestions = useMemo(() => getPendingHumanQuestions(messages), [messages]);
  const pendingQuestion = pendingQuestions[pendingQuestions.length - 1];
  const pendingParsed = pendingQuestion ? parseQuestionBody(pendingQuestion.body) : undefined;
  const replyTarget = replyToQuestionId
    ? pendingQuestions.find((question) => question.messageId === replyToQuestionId)
    : undefined;

  const templateId: MeshTemplateId =
    snapshot?.templateId ?? task.meta.config.meshTemplate ?? 'standard-operator';
  const latestSpec = snapshot?.latestSpecVersion;
  const kernelLanguage =
    latestSpec?.kernelLanguage ?? task.meta.config.kernelLanguage ?? 'ascendc';
  const bestCandidate = snapshot?.bestCandidate;
  const stagnation = snapshot?.stagnation;
  const recentRagEvents = useMemo(
    () => snapshot?.recentRagEvents ?? [],
    [snapshot?.recentRagEvents],
  );
  const greenCandidateCount = candidates.filter(
    (candidate) => candidate.verifyOk && candidate.antiCheatClean,
  ).length;
  const sealedCandidate = candidates.find((candidate) => candidate.sealedGenId !== undefined);
  const paused = snapshot?.routerState.paused ?? false;
  const workingCount = members.filter((member) => member.state === 'working').length;
  const meshIsRunning = paused === false && workingCount > 0;
  const member = viewKind === 'member'
    ? members.find((item) => item.agentId === viewAgentId)
    : undefined;
  const memberStateMeta = member ? formatMemberState(member.state) : undefined;
  const hopFuseAlert = useMemo(() => hasActiveHopFuseAlert(messages), [messages]);
  const detectedHarnesses = systemInfo?.detectedHarnesses ?? [];
  const harnessPresets = systemInfo?.harnessPresets ?? [];
  const detectedByProfile = new Map(
    detectedHarnesses.map((detected) => [detected.profileId, detected]),
  );

  useEffect(() => {
    setConfigHarnessPresetId(member?.harnessPresetId ?? '');
    setConfigModel(member?.model ?? '');
    setConfigEffort(member?.reasoningEffort ?? '');
  }, [viewAgentId, member?.harnessPresetId, member?.model, member?.reasoningEffort]);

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
  const memberConfigLocked = member?.state === 'working';

  const groupedTranscripts = useMemo(
    () => groupMeshTranscriptsByAgent(transcriptsByDispatch),
    [transcriptsByDispatch],
  );
  const memberChunks = viewAgentId ? groupedTranscripts[viewAgentId] ?? [] : [];
  const memberTranscriptBlocks = useMemo(() => {
    const blocks: Array<{
      key: string;
      kind: SessionTranscriptEntry['kind'];
      content: string;
      timestamp: string;
      dispatchId: string;
      meta?: Record<string, unknown>;
    }> = [];
    for (const chunk of memberChunks) {
      const entry = chunk.entry;
      const content = entry.content ?? '';
      const last = blocks[blocks.length - 1];
      if (
        last &&
        last.kind === entry.kind &&
        last.dispatchId === chunk.dispatchId &&
        (entry.kind === 'thinking' || entry.kind === 'assistant_text')
      ) {
        last.content += content;
      } else {
        blocks.push({
          key: `${chunk.dispatchId}-${entry.index}`,
          kind: entry.kind,
          content,
          timestamp: entry.timestamp,
          dispatchId: chunk.dispatchId,
          meta: entry.meta,
        });
      }
    }
    return blocks;
  }, [memberChunks]);

  useEffect(() => {
    streamEndRef.current?.scrollIntoView?.({ block: 'end' });
  }, [visibleMessages.length, memberChunks.length, viewKind, viewAgentId, memberTab]);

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

  const handleSend = async () => {
    if (posting) return;
    const payload = buildMeshComposerPayload(
      composerText,
      view,
      replyTarget ? { replyToMessageId: replyTarget.messageId } : {},
    );
    if (!payload) return;
    setPosting(true);
    try {
      await onPostMessage(payload);
      setComposerText('');
      setReplyToQuestionId(undefined);
    } catch {
      // The parent surfaces the error banner; keep the draft so it can be retried.
    } finally {
      setPosting(false);
    }
  };

  const insertMention = (mention: string) => {
    setComposerText((prev) => {
      const prefix = prev.length === 0 || /\s$/.test(prev) ? prev : `${prev} `;
      return `${prefix}@${mention} `;
    });
    composerRef.current?.focus();
  };

  const handleComposerKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void handleSend();
    }
  };

  const handleStopMember = async () => {
    if (!viewAgentId || stopping) return;
    setStopping(true);
    try {
      await onStopMember(viewAgentId);
    } catch {
      // Error surfaced by the parent banner.
    } finally {
      setStopping(false);
    }
  };

  const handleSaveMemberConfig = async () => {
    if (!member || !onUpdateMember || memberConfigLocked) return;
    setSavingConfig(true);
    try {
      await onUpdateMember(member.agentId, {
        ...(configHarnessPresetId ? { harnessPresetId: configHarnessPresetId } : {}),
        model: configModel.trim() ? configModel.trim() : null,
        reasoningEffort: configEffort.trim() ? configEffort.trim() : null,
      });
    } catch {
      // Error surfaced by the parent banner.
    } finally {
      setSavingConfig(false);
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

  const renderMessage = (message: MeshMessage) => {
    const tone = messageGateTone(message);
    const isGate = tone !== undefined && tone.startsWith('gate-');
    const fromClass =
      message.fromAgentId === 'user'
        ? 'from-user'
        : message.fromAgentId === 'system'
          ? 'from-system'
          : 'from-agent';
    return (
      <div
        key={message.messageId}
        className={`mesh-msg ${fromClass}${tone ? ` is-${tone}` : ''}${isGate ? ' is-gate-card' : ''}`}
      >
        <div className="mesh-msg-head">
          <span className="mesh-msg-sender">{senderLabel(message.fromAgentId)}</span>
          {isGate && <span className="mesh-gate-badge">权威门禁</span>}
          {message.channel === 'direct' && (
            <span className="mesh-msg-channel">
              私信 →{' '}
              {message.toAgentIds
                .map((id) => (id === 'user' ? '用户' : id))
                .join('、')}
            </span>
          )}
          {message.subject && <span className="mesh-msg-subject">{message.subject}</span>}
          {message.requiresHumanReply && <span className="mesh-msg-pending">待人工回复</span>}
          <span className="mesh-msg-seq mono">#{message.seq}</span>
          <span className="mesh-msg-time mono">{formatTimeShort(message.createdAt)}</span>
        </div>
        <div className="mesh-msg-body">{renderBodyWithMentions(message.body)}</div>
        {message.refs.length > 0 && (
          <div className="mesh-msg-refs">
            {message.refs.map((ref, index) => (
              <span
                key={`${ref.kind}-${ref.id}-${index}`}
                className={`mesh-ref-badge ref-${ref.kind}`}
                title={`${REF_KIND_LABELS[ref.kind]}: ${ref.id}`}
              >
                {REF_KIND_LABELS[ref.kind]}: {ref.label ?? ref.id}
              </span>
            ))}
          </div>
        )}
      </div>
    );
  };

  const renderMessageList = (list: MeshMessage[]) => (
    <div className="mesh-messages">
      {list.length === 0 ? (
        <div className="mesh-empty">
          {viewKind === 'board'
            ? '暂无留言。在下方输入 @coordinator 或 @all 发起协作。'
            : '暂无与 TA 相关的私信或提及。在下方发送私信即可唤醒该成员。'}
        </div>
      ) : (
        list.map(renderMessage)
      )}
    </div>
  );

  const renderMemberTranscript = () => (
    <div className="mesh-transcript">
      {memberTranscriptBlocks.length === 0 ? (
        <div className="mesh-empty">
          暂无实时执行流。发送私信或 @ 该成员即可唤醒，并在这里查看思考、工具调用与输出。
        </div>
      ) : (
        memberTranscriptBlocks.map((block) => (
          <div key={block.key} className={`mesh-transcript-entry kind-${block.kind}`}>
            <div className="mesh-transcript-head">
              <span className="mesh-transcript-kind">{transcriptKindLabel(block)}</span>
              <span className="mono text-muted">{formatTimeShort(block.timestamp)}</span>
            </div>
            {block.content && <pre className="mesh-transcript-content">{block.content}</pre>}
          </div>
        ))
      )}
    </div>
  );

  const composerVisible =
    viewKind === 'board' || (viewKind === 'member' && memberTab === 'messages');

  return (
    <div className="mesh-workbench">
      <div className="mesh-gate-bar">
        <div className="mesh-gate-bar-left">
          <span
            className={`mesh-template-badge ${
              templateId === 'forgekernel-whitebox'
                ? 'whitebox'
                : templateId === 'forgekernel-blackbox'
                  ? 'blackbox'
                  : 'standard'
            }`}
          >
            {templateShortLabel(templateId)}
          </span>
          <span className="mesh-top-badge mono">{kernelLanguageLabel(kernelLanguage)}</span>
          <span className={`mesh-top-badge ${latestSpec ? 'spec-frozen' : ''}`}>
            Spec: {latestSpec ? `v${latestSpec.version} · ${latestSpec.caseCount} 用例` : '未冻结'}
          </span>
          <span className={`mesh-top-badge ${greenCandidateCount > 0 ? 'ok' : ''}`}>
            绿灯候选: {greenCandidateCount}
            {bestCandidate ? ` · 最佳 ${candidateSpeedupText(bestCandidate)}` : ''}
          </span>
        </div>
        <div className="mesh-gate-bar-right">
          <span className={`mesh-router-status ${paused ? 'paused' : 'running'}`}>
            <span className={`mesh-router-dot ${paused ? 'paused' : 'live'}`} />
            {paused ? '已暂停' : '运行中'}
            {!paused && workingCount > 0 ? ` · ${workingCount} 工作中` : ''}
          </span>
          {meshIsRunning && <span className="mesh-esc-hint mono">Esc 暂停</span>}
          <button
            type="button"
            className="btn btn-sm mesh-router-btn"
            onClick={() => {
              void Promise.resolve(paused ? onResume() : onPause()).catch(() => undefined);
            }}
            disabled={busy}
          >
            {paused ? <Play size={12} /> : <Pause size={12} />}
            <span>{paused ? '恢复全部' : '暂停全部'}</span>
          </button>
          <button
            type="button"
            className="ghost-btn mesh-refresh-btn"
            onClick={onRefresh}
            disabled={busy}
            title="刷新 Mesh 快照"
            aria-label="刷新 Mesh 快照"
          >
            <RefreshCw size={13} />
          </button>
        </div>
      </div>

      {hopFuseAlert && (
        <div className="mesh-fuse-banner" role="alert">
          <div className="mesh-fuse-banner-main">
            <span className="mesh-fuse-tag">自动唤醒熔断</span>
            <span className="mesh-fuse-text">
              自动唤醒跳数已达上限，协作已暂停；点击右侧按钮可追加预算并立即唤醒未读成员。
            </span>
          </div>
          {onExtendRouter && (
            <button
              type="button"
              className="btn btn-sm mesh-fuse-btn"
              onClick={() => void handleExtendRouter()}
              disabled={extendingRouter || busy}
            >
              {extendingRouter ? '恢复中…' : '继续 +8 跳'}
            </button>
          )}
        </div>
      )}

      {stagnation && (
        <div
          className={`mesh-iteration-bar${stagnation.stagnated ? ' stagnated' : ''}`}
          title={`recommendedAction: ${stagnation.recommendedAction}`}
        >
          <span className="mesh-iteration-title">自迭代状态</span>
          <span className="mesh-iteration-item">
            连续无进展 {stagnation.roundsWithoutGain}/{stagnation.stagnationWindowW} 轮
          </span>
          <span className={`mesh-iteration-item state ${stagnation.stagnated ? 'stagnated' : 'healthy'}`}>
            {stagnation.stagnated ? '已停滞' : '推进中'}
          </span>
          <span className="mesh-iteration-item action">
            建议：{recommendedActionLabel(stagnation.recommendedAction)}
          </span>
          {stagnation.bestLatencyUs !== undefined && (
            <span className="mono text-muted">最佳 {formatLatencyUs(stagnation.bestLatencyUs)}</span>
          )}
          {stagnation.totalVerified > 0 && (
            <span className="text-muted">已验证 {stagnation.totalVerified}</span>
          )}
        </div>
      )}

      {candidates.length > 0 && (
        <details className="mesh-candidates" open>
          <summary>
            <span>验证候选与门禁证据（{candidates.length}）</span>
            <span className="mono text-muted">
              {bestCandidate
                ? `最佳 ${bestCandidate.candidateId} · ${candidateSpeedupText(bestCandidate)}`
                : `暂无绿灯候选（${greenCandidateCount} 通过反作弊）`}
            </span>
          </summary>
          <div className="mesh-candidates-list">
            {candidates.map((candidate) => (
              <div
                key={candidate.candidateId}
                className={`mesh-candidate-row${candidate.candidateId === bestCandidate?.candidateId ? ' best' : ''}${candidate.statusTag === 'dead_end' ? ' dead-end' : ''}`}
              >
                <span className="mono mesh-candidate-id" title={candidate.candidateId}>
                  {candidate.candidateId}
                </span>
                <span className="mono mesh-candidate-branch" title={candidate.branchId}>
                  {candidate.branchId}
                </span>
                <span className="mesh-candidate-tag">v{candidate.specVersion}</span>
                <span className={`mesh-candidate-status ${candidate.buildOk ? 'ok' : 'fail'}`}>
                  构建 {candidate.buildOk ? '通过' : '失败'}
                </span>
                <span className={`mesh-candidate-status ${candidate.verifyOk ? 'ok' : 'fail'}`}>
                  验收 {candidate.verifyOk ? '通过' : '失败'}
                </span>
                <span className="mono">{formatLatencyUs(candidate.medianLatencyUs)}</span>
                <span className="mono">
                  封存比{' '}
                  {candidate.ratioVsSealedRef !== undefined
                    ? formatPct(candidate.ratioVsSealedRef)
                    : '—'}
                </span>
                <span className={`mesh-candidate-status ${candidate.antiCheatClean ? 'ok' : 'fail'}`}>
                  {candidate.antiCheatClean ? '反作弊干净' : '反作弊异常'}
                </span>
                {candidate.sealedGenId && (
                  <span className="mesh-candidate-tag seal">已封存 {candidate.sealedGenId}</span>
                )}
                {candidate.disasmVerdict && (
                  <span className="mesh-candidate-tag">反汇编 {candidate.disasmVerdict}</span>
                )}
                {candidate.iterationLayer && (
                  <span
                    className="mesh-candidate-tag layer"
                    title={`iterationLayer: ${candidate.iterationLayer}`}
                  >
                    {iterationLayerLabel(candidate.iterationLayer)}
                  </span>
                )}
                {candidate.fidelityTier && (
                  <span
                    className="mesh-candidate-tag fidelity"
                    title={`fidelityTier: ${candidate.fidelityTier}`}
                  >
                    {fidelityTierLabel(candidate.fidelityTier)}
                  </span>
                )}
                {candidate.parentCandidateId && (
                  <span
                    className="mesh-candidate-tag lineage"
                    title={`派生自 ${candidate.parentCandidateId}`}
                  >
                    父候选 {candidate.parentCandidateId}
                  </span>
                )}
                {candidate.statusTag === 'dead_end' && (
                  <span className="mesh-candidate-tag dead-end">死路 dead_end</span>
                )}
                {candidate.statusTag === 'promising' && (
                  <span className="mesh-candidate-tag promising">有潜力</span>
                )}
                {candidate.statusTag === 'delivered' && (
                  <span className="mesh-candidate-tag delivered">已交付</span>
                )}
                {candidate.bottleneckType && (
                  <span
                    className="mesh-candidate-tag bottleneck"
                    title={`bottleneckType: ${candidate.bottleneckType}`}
                  >
                    瓶颈 {candidate.bottleneckType}
                  </span>
                )}
                {candidate.hypothesis && (
                  <span className="mesh-candidate-hypothesis" title={candidate.hypothesis}>
                    假设：{candidate.hypothesis}
                  </span>
                )}
              </div>
            ))}
          </div>
        </details>
      )}

      <div className="mesh-rag-events">
        <div className="mesh-rag-events-head">
          <span className="mesh-rag-events-title">RAG 经验沉淀</span>
          <span className="mono text-muted">{recentRagEvents.length}</span>
        </div>
        {recentRagEvents.length === 0 ? (
          <div className="mesh-rag-events-empty text-muted">暂无 RAG 沉淀</div>
        ) : (
          <div className="mesh-rag-events-list">
            {recentRagEvents
              .slice(-6)
              .reverse()
              .map((entry) => (
                <div
                  key={`${entry.eventSeq}-${entry.docId}`}
                  className={`mesh-rag-event ${entry.collection === 'anti_patterns' ? 'anti' : 'refactor'}`}
                  title={entry.title}
                >
                  <span className="mesh-rag-event-kind">
                    {entry.collection === 'anti_patterns' ? '反模式' : '重构经验'}
                  </span>
                  <span className="mesh-rag-event-title">{entry.title}</span>
                  <span className="mesh-rag-event-source mono">
                    {entry.agentId}
                    {entry.candidateId ? ` · ${entry.candidateId}` : ''}
                  </span>
                  <span className="mesh-rag-event-reason text-muted">{entry.reason}</span>
                </div>
              ))}
          </div>
        )}
      </div>

      {pendingQuestion && pendingParsed && (
        <div className="mesh-question-banner" role="alert">
          <div className="mesh-question-head">
            <span className="mesh-question-tag">待人工确认</span>
            <span className="mesh-question-from mono">{senderLabel(pendingQuestion.fromAgentId)}</span>
            {pendingQuestions.length > 1 && (
              <span className="text-muted">共 {pendingQuestions.length} 条待回复</span>
            )}
            <span className="mono text-muted">#{pendingQuestion.seq}</span>
          </div>
          <div className="mesh-question-text">{pendingParsed.question}</div>
          <div className="mesh-question-actions">
            {pendingParsed.options.map((option) => (
              <button
                key={option}
                type="button"
                className="btn btn-sm mesh-question-option"
                disabled={answeringQuestion}
                onClick={() => void answerPendingQuestion(option)}
              >
                {option}
              </button>
            ))}
            {pendingParsed.options.length === 0 && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setReplyToQuestionId(pendingQuestion.messageId);
                  onSelectView({ kind: 'board' });
                }}
              >
                在公共留言板回复
              </button>
            )}
          </div>
        </div>
      )}

      {viewKind === 'board' ? (
        <div className="mesh-board-view">
          <div className="mesh-board-head">
            <span className="mesh-board-title">
              <span className="mesh-board-hash">#</span> 公共留言板
            </span>
            <span className="mesh-board-count mono text-muted">{boardMessages.length} 条</span>
          </div>
          <div className="mesh-gate-summary-row">
            <div className={`mesh-gate-summary ${latestSpec ? 'gate-spec active' : 'pending'}`}>
              <span className="mesh-gate-summary-title">Spec 冻结</span>
              <span className="mesh-gate-summary-body">{specSummaryText(latestSpec)}</span>
            </div>
            <div className={`mesh-gate-summary ${bestCandidate ? 'gate-ok active' : 'pending'}`}>
              <span className="mesh-gate-summary-title">验证绿灯</span>
              <span className="mesh-gate-summary-body">
                {bestCandidate
                  ? `最佳 ${bestCandidate.candidateId} · ${candidateSpeedupText(bestCandidate)}`
                  : `暂无绿灯候选（${greenCandidateCount} 个通过反作弊）`}
              </span>
            </div>
            {(templateId === 'forgekernel-blackbox' || templateId === 'forgekernel-whitebox') && (
              <div className={`mesh-gate-summary ${sealedCandidate ? 'gate-spec active' : 'pending'}`}>
                <span className="mesh-gate-summary-title">
                  {templateId === 'forgekernel-whitebox' ? '明盒基线（源码可读）' : '黑盒基线'}
                </span>
                <span className="mesh-gate-summary-body">
                  {sealedCandidate?.sealedGenId
                    ? `已封存 ${sealedCandidate.sealedGenId}`
                    : '尚未封存'}
                </span>
              </div>
            )}
          </div>
          <div className="mesh-stream-scroll">
            {renderMessageList(boardMessages)}
            <div ref={streamEndRef} />
          </div>
        </div>
      ) : (
        <div className="mesh-member-view">
          <div className="mesh-member-header">
            <div className="mesh-member-header-top">
              <div className="mesh-member-header-main">
                <button
                  type="button"
                  className="ghost-btn mesh-back-btn"
                  onClick={() => onSelectView({ kind: 'board' })}
                  title="返回公共留言板"
                >
                  <ArrowLeft size={13} />
                  <span>留言板</span>
                </button>
                <span className="mesh-member-id-big">{viewAgentId}</span>
                {member?.roleProfile && (
                  <span className="mesh-badge mesh-member-role-label">
                    {ROLE_PROFILE_LABELS[member.roleProfile] ?? member.roleProfile}
                  </span>
                )}
                {memberStateMeta && (
                  <span className={`mesh-member-state-pill tone-${memberStateMeta.tone}`}>
                    {memberStateMeta.label}
                  </span>
                )}
              </div>
              {member && (
                <button
                  type="button"
                  className="btn btn-sm mesh-stop-btn"
                  onClick={() => void handleStopMember()}
                  disabled={stopping || member.state === 'stopped'}
                  title="停止该成员并注销其令牌与 MCP 端点"
                >
                  <Square size={12} />
                  <span>{stopping ? '停止中…' : '停止成员'}</span>
                </button>
              )}
            </div>
            {member ? (
              <div className="mesh-member-info">
                <div className="mesh-member-role">{member.roleSummary || member.displayName}</div>
                <div className="mesh-member-badges">
                  <span className="mesh-badge mono" title="角色档案 roleProfile">
                    roleProfile: {member.roleProfile ?? '未声明'}
                  </span>
                  <span className="mesh-badge mono" title="工作区模式 workspaceMode">
                    workspaceMode: {member.workspaceMode ?? 'inherit'}
                  </span>
                  <span className="mesh-badge mono">Harness: {member.harnessPresetId}</span>
                  <span className="mesh-badge mono">Model: {member.model || 'CLI 默认'}</span>
                  <span className="mesh-badge mono">
                    Effort: {member.reasoningEffort || '默认'}
                  </span>
                  {member.branchId && (
                    <span className="mesh-badge mono">branchId: {member.branchId}</span>
                  )}
                </div>
                {onUpdateMember && (
                  <div className="mesh-member-config-strip">
                    <span className="mesh-member-config-label">切换配置</span>
                    <select
                      className="select mono mesh-member-config-select"
                      aria-label="切换 Harness"
                      value={configHarnessPresetId}
                      disabled={memberConfigLocked || savingConfig || busy}
                      onChange={(e) => {
                        setConfigHarnessPresetId(e.target.value);
                        setConfigModel('');
                        setConfigEffort('');
                      }}
                    >
                      {configHarnessOptions.map((preset) => (
                        <option key={preset.profileId} value={preset.profileId}>
                          {preset.profileId} · {preset.displayName ?? preset.profileId}
                        </option>
                      ))}
                    </select>
                    <select
                      className="select mono mesh-member-config-select"
                      aria-label="切换模型"
                      value={configModel}
                      disabled={memberConfigLocked || savingConfig || busy}
                      onChange={(e) => {
                        const value = e.target.value;
                        setConfigModel(value);
                        const nextModelId = value || activeDetected?.defaultModel || '';
                        const nextModel = configModelOptions.find((m) => m.id === nextModelId);
                        const allowed =
                          nextModel?.supportedReasoningEfforts ??
                          activeDetected?.supportedReasoningEfforts ??
                          [];
                        setConfigEffort((prev) =>
                          prev && allowed.includes(prev) ? prev : '',
                        );
                      }}
                    >
                      <option value="">
                        跟随 CLI 默认（{activeDetected?.defaultModel ?? '不覆盖'}）
                      </option>
                      {configModelOptions.map((model) => (
                        <option key={model.id} value={model.id}>
                          {model.id}
                          {model.isDefault ? ' (默认)' : ''}
                        </option>
                      ))}
                      {configModel && !configModelOptions.some((model) => model.id === configModel) && (
                        <option value={configModel}>{configModel}</option>
                      )}
                    </select>
                    <select
                      className="select mono mesh-member-config-select"
                      aria-label="切换思考强度"
                      value={configEffort}
                      disabled={memberConfigLocked || savingConfig || busy}
                      onChange={(e) => setConfigEffort(e.target.value)}
                    >
                      <option value="">
                        默认（
                        {configSelectedModel?.reasoningEffort ??
                          activeDetected?.defaultReasoningEffort ??
                          '不覆盖'}
                        ）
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
                    <button
                      type="button"
                      className="btn btn-sm mesh-member-config-save"
                      onClick={() => void handleSaveMemberConfig()}
                      disabled={memberConfigLocked || savingConfig || busy}
                      title={
                        memberConfigLocked
                          ? '成员工作中，请等待当前轮次结束或先停止成员'
                          : '保存 Harness / 模型 / 思考强度切换'
                      }
                    >
                      {savingConfig ? '保存中…' : '保存切换'}
                    </button>
                    {memberConfigLocked && (
                      <span className="mesh-member-config-hint">
                        成员工作中，请等待当前轮次结束后再切换配置
                      </span>
                    )}
                  </div>
                )}
                <div className="mesh-member-statusline">
                  {member.statusLine || '暂无状态行'}
                </div>
              </div>
            ) : (
              <div className="mesh-member-missing">成员不存在或已移除。</div>
            )}
            <div className="mesh-member-tabs" role="tablist" aria-label="成员视图切换">
              <button
                type="button"
                role="tab"
                aria-selected={memberTab === 'messages'}
                className={`tab-btn ${memberTab === 'messages' ? 'active' : ''}`}
                onClick={() => setMemberTab('messages')}
              >
                消息流
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={memberTab === 'stream'}
                className={`tab-btn ${memberTab === 'stream' ? 'active' : ''}`}
                onClick={() => setMemberTab('stream')}
              >
                实时执行流
              </button>
            </div>
          </div>
          <div className="mesh-stream-scroll">
            {memberTab === 'messages' ? renderMessageList(visibleMessages) : renderMemberTranscript()}
            <div ref={streamEndRef} />
          </div>
        </div>
      )}

      {composerVisible && (
        <div className="mesh-composer">
          <div className="mesh-composer-target">
            <div className="mesh-composer-target-head">
              <span className="mesh-composer-target-label">
                {viewKind === 'board' ? '发送到 # 公共留言板' : `私信 ${viewAgentId}`}
              </span>
              {replyTarget && (
                <span className="mesh-composer-reply">
                  <span className="mesh-question-tag">回复 #{replyTarget.seq}</span>
                  <button
                    type="button"
                    className="ghost-btn mesh-composer-reply-cancel"
                    onClick={() => setReplyToQuestionId(undefined)}
                    title="取消回复该待人工确认问题"
                  >
                    取消
                  </button>
                </span>
              )}
            </div>
            {viewKind === 'board' && (
              <div className="mesh-quick-mentions">
                {QUICK_MENTIONS.map((mention) => (
                  <button
                    key={mention}
                    type="button"
                    className="mesh-mention-chip"
                    title={`提及 @${mention}`}
                    onClick={() => insertMention(mention)}
                  >
                    {mention}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="mesh-composer-row">
            <textarea
              ref={composerRef}
              className="mesh-composer-input"
              rows={2}
              value={composerText}
              onChange={(e) => setComposerText(e.target.value)}
              onKeyDown={handleComposerKeyDown}
              placeholder={
                viewKind === 'board'
                  ? '在公共留言板发言，支持 @coordinator / @all ...（Enter 发送，Shift+Enter 换行）'
                  : `发送私信给 ${viewAgentId}，立即唤醒该成员...（Enter 发送，Shift+Enter 换行）`
              }
            />
            <button
              type="button"
              className="btn btn-primary mesh-send-btn"
              disabled={posting || composerText.trim().length === 0}
              onClick={() => void handleSend()}
              title="发送 (Enter)"
            >
              <Send size={13} />
              <span>{posting ? '发送中…' : '发送'}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
