import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  answerableQuestionEntries,
  applyCollaborationInteractionsResult,
  applyCollaborationNotification,
  buildCollaborationAnswerQuestionParams,
  buildCollaborationPostSteeringParams,
  buildCollaborationResolveGateParams,
  buildCollaborationSnapshotRequest,
  COLLABORATION_DELIVERY_STATUS_LABELS,
  COLLABORATION_INTERACTION_KIND_LABELS,
  COLLABORATION_KIND_LABELS,
  COLLABORATION_ORIGIN_LABELS,
  collaborationInteractionKey,
  collaborationSenderLabel,
  collaborationTargetLabel,
  createCollaborationInboxState,
  decodeCollaborationArtifact,
  deliveriesForMessage,
  eventAffectsCollaborationInteractions,
  filterCollaborationMessages,
  formatByteSize,
  getCollaborationReplyParent,
  groupCollaborationThreads,
  HUMAN_GATE_DECISION_LABELS,
  indexCollaborationMessages,
  isCollaborationV2UnavailableError,
  isHumanGateDecision,
  mergeCollaborationSnapshot,
  mergeLegacyAgentCommsMessages,
  pendingHumanGateEntries,
  type CollaborationInboxState,
} from '../lib/collaboration-inbox.js';
import type {
  AgentCommsKind,
  AgentCommsMessage,
  CollaborationCapability,
  CollaborationMessage,
  CollaborationMessageOrigin,
  EventCollaborationNotificationParams,
  HumanGateDecision,
  Stage2CollabInteractionEntry,
  TaskCollaborationAnswerQuestionParams,
  TaskCollaborationAnswerQuestionResult,
  TaskCollaborationArtifactParams,
  TaskCollaborationArtifactResult,
  TaskCollaborationInteractionsParams,
  TaskCollaborationInteractionsResult,
  TaskCollaborationPostSteeringParams,
  TaskCollaborationPostSteeringResult,
  TaskCollaborationResolveGateParams,
  TaskCollaborationResolveGateResult,
  TaskCollaborationSnapshotParams,
  TaskCollaborationSnapshotResult,
} from '../lib/rpc-client.js';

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

export interface AgentCommsCollaborationBridge {
  capability?: CollaborationCapability;
  loadSnapshot: (params: TaskCollaborationSnapshotParams) => Promise<TaskCollaborationSnapshotResult>;
  readArtifact?: (
    params: TaskCollaborationArtifactParams,
  ) => Promise<TaskCollaborationArtifactResult>;
  loadInteractions?: (
    params: TaskCollaborationInteractionsParams,
  ) => Promise<TaskCollaborationInteractionsResult>;
  answerQuestion?: (
    params: TaskCollaborationAnswerQuestionParams,
  ) => Promise<TaskCollaborationAnswerQuestionResult>;
  resolveGate?: (
    params: TaskCollaborationResolveGateParams,
  ) => Promise<TaskCollaborationResolveGateResult>;
  postSteering?: (
    params: TaskCollaborationPostSteeringParams,
  ) => Promise<TaskCollaborationPostSteeringResult>;
  subscribeNotifications?: (
    listener: (params: EventCollaborationNotificationParams) => void,
  ) => () => void;
  onFallbackToLegacy?: (reason: string) => void;
}

export interface AgentCommsPanelProps {
  taskId?: string;
  stageRevision?: number;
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
  collaboration?: AgentCommsCollaborationBridge;
}

interface ArtifactPreviewState {
  loading?: boolean;
  result?: TaskCollaborationArtifactResult;
  error?: string;
}

function maxRevision(...values: Array<number | undefined>): number | undefined {
  let max: number | undefined;
  for (const value of values) {
    if (value !== undefined && Number.isFinite(value) && (max === undefined || value > max)) {
      max = value;
    }
  }
  return max;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Stage 2 Inbox. Prefers the collaboration v2 incremental read model
 * (`task.collaboration.snapshot` + `event.collaboration`) when `system.info`
 * advertises `collaboration.v2`, and falls back to the legacy role mailbox
 * (`task.comms.list/send`) for old daemons or unavailable sqlite runtimes.
 */
export function AgentCommsPanel({
  taskId,
  stageRevision,
  refreshToken,
  onList,
  onSend,
  collaboration,
}: AgentCommsPanelProps) {
  const [messages, setMessages] = useState<AgentCommsMessage[]>([]);
  const [expandedId, setExpandedId] = useState<string | undefined>();
  const [replyToId, setReplyToId] = useState<string | undefined>();
  const [toRole, setToRole] = useState<string>('stage2_leader');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [sending, setSending] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const [inbox, setInbox] = useState<CollaborationInboxState>(() =>
    createCollaborationInboxState(taskId, collaboration?.capability),
  );
  const inboxRef = useRef<CollaborationInboxState>(inbox);
  const [v2Blocked, setV2Blocked] = useState(false);
  const [v2Loading, setV2Loading] = useState(false);
  const [catchUpTick, setCatchUpTick] = useState(0);
  const [originFilter, setOriginFilter] = useState<CollaborationMessageOrigin | 'all'>('all');
  const [artifactPreviews, setArtifactPreviews] = useState<Record<string, ArtifactPreviewState>>(
    {},
  );
  const [interactionsLoading, setInteractionsLoading] = useState(false);
  const [interactionBusy, setInteractionBusy] = useState<string | undefined>();
  const [interactionNotice, setInteractionNotice] = useState<string | undefined>();
  const [interactionsTick, setInteractionsTick] = useState(0);
  const [gateInstructions, setGateInstructions] = useState<Record<string, string>>({});
  const [gateSelectedActions, setGateSelectedActions] = useState<Record<string, string>>({});
  const [questionAnswers, setQuestionAnswers] = useState<Record<string, string>>({});
  const [steeringRole, setSteeringRole] = useState<'leader' | 'student'>('leader');
  const [steeringBranchId, setSteeringBranchId] = useState('');
  const [steeringDispatchId, setSteeringDispatchId] = useState('');
  const [steeringInstruction, setSteeringInstruction] = useState('');
  const [steeringSending, setSteeringSending] = useState(false);

  const v2GenerationRef = useRef(0);
  const catchUpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const catchUpStageRevisionRef = useRef<number | undefined>(undefined);
  const interactionsRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const capabilityRef = useRef(collaboration?.capability);
  capabilityRef.current = collaboration?.capability;
  const onFallbackRef = useRef(collaboration?.onFallbackToLegacy);
  onFallbackRef.current = collaboration?.onFallbackToLegacy;

  const capabilityV2 = collaboration?.capability?.v2 === true;
  const loadSnapshot = collaboration?.loadSnapshot;
  const readArtifact = collaboration?.readArtifact;
  const loadInteractions = collaboration?.loadInteractions;
  const answerQuestion = collaboration?.answerQuestion;
  const resolveGate = collaboration?.resolveGate;
  const postSteering = collaboration?.postSteering;
  const subscribeNotifications = collaboration?.subscribeNotifications;
  const v2Active = Boolean(taskId && capabilityV2 && !v2Blocked && loadSnapshot);

  const scheduleCatchUp = useCallback(() => {
    if (catchUpTimerRef.current !== null) return;
    catchUpTimerRef.current = setTimeout(() => {
      catchUpTimerRef.current = null;
      setCatchUpTick((tick) => tick + 1);
    }, 120);
  }, []);

  const scheduleInteractionsRefresh = useCallback(() => {
    if (interactionsRefreshTimerRef.current !== null) return;
    interactionsRefreshTimerRef.current = setTimeout(() => {
      interactionsRefreshTimerRef.current = null;
      setInteractionsTick((tick) => tick + 1);
    }, 120);
  }, []);

  // Reset accumulated projection whenever the selected task changes.
  useEffect(() => {
    if (catchUpTimerRef.current !== null) {
      clearTimeout(catchUpTimerRef.current);
      catchUpTimerRef.current = null;
    }
    if (interactionsRefreshTimerRef.current !== null) {
      clearTimeout(interactionsRefreshTimerRef.current);
      interactionsRefreshTimerRef.current = null;
    }
    catchUpStageRevisionRef.current = undefined;
    v2GenerationRef.current += 1;
    const fresh = createCollaborationInboxState(taskId, capabilityRef.current);
    inboxRef.current = fresh;
    setInbox(fresh);
    setMessages([]);
    setExpandedId(undefined);
    setReplyToId(undefined);
    setSubject('');
    setBody('');
    setArtifactPreviews({});
    setError(undefined);
    setV2Blocked(false);
    setV2Loading(false);
    setLoading(false);
    setInteractionsLoading(false);
    setInteractionBusy(undefined);
    setInteractionNotice(undefined);
    setGateInstructions({});
    setGateSelectedActions({});
    setQuestionAnswers({});
    setSteeringRole('leader');
    setSteeringBranchId('');
    setSteeringDispatchId('');
    setSteeringInstruction('');
    setSteeringSending(false);
  }, [taskId]);

  // Retry v2 when capability becomes available/changes for the same task.
  useEffect(() => {
    setV2Blocked(false);
  }, [taskId, capabilityV2]);

  useEffect(
    () => () => {
      if (catchUpTimerRef.current !== null) {
        clearTimeout(catchUpTimerRef.current);
        catchUpTimerRef.current = null;
      }
      if (interactionsRefreshTimerRef.current !== null) {
        clearTimeout(interactionsRefreshTimerRef.current);
        interactionsRefreshTimerRef.current = null;
      }
    },
    [],
  );

  // Collaboration v2 incremental snapshot (initial load, task switch, reconnect and catch-up).
  useEffect(() => {
    if (!v2Active || !taskId || !loadSnapshot) return;
    let cancelled = false;
    const generation = ++v2GenerationRef.current;
    const effectiveStageRevision = maxRevision(stageRevision, catchUpStageRevisionRef.current);
    setV2Loading(true);
    setError(undefined);

    const run = async () => {
      let request = buildCollaborationSnapshotRequest(inboxRef.current, {
        taskId,
        ...(effectiveStageRevision !== undefined ? { stageRevision: effectiveStageRevision } : {}),
      });
      for (let page = 0; page < 25; page += 1) {
        const response = await loadSnapshot(request);
        if (cancelled || generation !== v2GenerationRef.current) return;
        const merged = mergeCollaborationSnapshot(inboxRef.current, response);
        inboxRef.current = merged;
        setInbox(merged);
        const hasMore =
          response.hasMore || response.deliveriesHasMore || response.eventsHasMore;
        if (!hasMore) break;
        const noProgress =
          (request.afterSeq ?? 0) === merged.afterSeq &&
          (request.deliveriesAfterSeq ?? 0) === merged.deliverySeq &&
          (request.eventsAfterSeq ?? 0) === merged.eventSeq;
        if (noProgress) break;
        request = {
          taskId: response.taskId,
          ...(merged.runId !== undefined ? { runId: merged.runId } : {}),
          afterSeq: merged.afterSeq,
          deliveriesAfterSeq: merged.deliverySeq,
          eventsAfterSeq: merged.eventSeq,
          ...(request.limit !== undefined ? { limit: request.limit } : {}),
        };
      }
    };

    void run()
      .catch((err: unknown) => {
        if (cancelled || generation !== v2GenerationRef.current) return;
        if (isCollaborationV2UnavailableError(err)) {
          setV2Blocked(true);
          onFallbackRef.current?.(errorMessage(err));
          return;
        }
        setError(errorMessage(err));
      })
      .finally(() => {
        if (!cancelled && generation === v2GenerationRef.current) {
          setV2Loading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [v2Active, taskId, stageRevision, refreshToken, catchUpTick, loadSnapshot]);

  // Pending interactions (human gates, Leader-targeted questions) from the durable control plane.
  useEffect(() => {
    if (!v2Active || !taskId || !loadInteractions) return;
    let cancelled = false;
    const generation = v2GenerationRef.current;
    const runId = inboxRef.current.runId;
    const effectiveStageRevision = maxRevision(
      stageRevision,
      catchUpStageRevisionRef.current,
    );
    setInteractionsLoading(true);
    void loadInteractions({
      taskId,
      ...(runId !== undefined ? { runId } : {}),
      ...(effectiveStageRevision !== undefined ? { stageRevision: effectiveStageRevision } : {}),
    })
      .then((result) => {
        if (cancelled || generation !== v2GenerationRef.current) return;
        const current = inboxRef.current;
        if (current.taskId !== result.taskId) return;
        if (current.runId !== undefined && current.runId !== result.run.runId) return;
        const next = applyCollaborationInteractionsResult(current, result);
        inboxRef.current = next;
        setInbox(next);
      })
      .catch((err: unknown) => {
        if (cancelled || generation !== v2GenerationRef.current) return;
        if (isCollaborationV2UnavailableError(err)) {
          setV2Blocked(true);
          onFallbackRef.current?.(errorMessage(err));
          return;
        }
        setError(errorMessage(err));
      })
      .finally(() => {
        if (!cancelled && generation === v2GenerationRef.current) {
          setInteractionsLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    v2Active,
    taskId,
    stageRevision,
    refreshToken,
    catchUpTick,
    interactionsTick,
    inbox.runId,
    loadInteractions,
  ]);

  // Live `event.collaboration` subscription with dedup/out-of-order merge + catch-up.
  useEffect(() => {
    if (!v2Active || !taskId || !subscribeNotifications) return;
    return subscribeNotifications((params) => {
      if (params.taskId !== taskId) return;
      const current = inboxRef.current;
      const result = applyCollaborationNotification(current, params);
      if (result.changed) {
        inboxRef.current = result.state;
        setInbox(result.state);
      }
      if (eventAffectsCollaborationInteractions(params)) {
        scheduleInteractionsRefresh();
      }
      if (result.runChanged) {
        const fresh = createCollaborationInboxState(taskId, capabilityRef.current);
        inboxRef.current = fresh;
        setInbox(fresh);
        catchUpStageRevisionRef.current = maxRevision(
          catchUpStageRevisionRef.current,
          params.stageRevision,
        );
        scheduleCatchUp();
        scheduleInteractionsRefresh();
      } else if (result.needsCatchUp) {
        scheduleCatchUp();
      }
    });
  }, [
    v2Active,
    taskId,
    subscribeNotifications,
    scheduleCatchUp,
    scheduleInteractionsRefresh,
  ]);

  // Legacy mailbox fallback (old daemon or sqlite unavailable).
  useEffect(() => {
    if (v2Active || !taskId) return;
    let cancelled = false;
    setLoading(true);
    setError(undefined);
    void onList(taskId, 0)
      .then((result) => {
        if (cancelled) return;
        setMessages((prev) => mergeLegacyAgentCommsMessages(prev, result.messages));
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [taskId, refreshToken, onList, v2Active]);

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
      setMessages((prev) => mergeLegacyAgentCommsMessages(prev, [result.message]));
      setSubject('');
      setBody('');
      setReplyToId(undefined);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSending(false);
    }
  };

  const fetchArtifact = useCallback(
    async (artifactId: string, message: CollaborationMessage): Promise<TaskCollaborationArtifactResult> => {
      if (!taskId || !readArtifact) {
        throw new Error('协作 v2 artifact 读取未启用');
      }
      const params: TaskCollaborationArtifactParams = {
        taskId,
        ...(inboxRef.current.runId !== undefined ? { runId: inboxRef.current.runId } : {}),
        artifactId,
        ...(message.assignmentId !== undefined ? { assignmentId: message.assignmentId } : {}),
        ...(message.dispatchId !== undefined ? { dispatchId: message.dispatchId } : {}),
      };
      return readArtifact(params);
    },
    [taskId, readArtifact],
  );

  const previewArtifact = useCallback(
    async (artifactId: string, message: CollaborationMessage) => {
      setArtifactPreviews((prev) => ({
        ...prev,
        [artifactId]: { ...prev[artifactId], loading: true, error: undefined },
      }));
      try {
        const result = await fetchArtifact(artifactId, message);
        setArtifactPreviews((prev) => ({
          ...prev,
          [artifactId]: { loading: false, result, error: undefined },
        }));
      } catch (err) {
        setArtifactPreviews((prev) => ({
          ...prev,
          [artifactId]: { loading: false, error: errorMessage(err) },
        }));
      }
    },
    [fetchArtifact],
  );

  const downloadArtifact = useCallback(
    async (artifactId: string, message: CollaborationMessage) => {
      try {
        const result = await fetchArtifact(artifactId, message);
        setArtifactPreviews((prev) => ({
          ...prev,
          [artifactId]: { ...prev[artifactId], loading: false, result, error: undefined },
        }));
        const decoded = decodeCollaborationArtifact(result);
        const buffer = new ArrayBuffer(decoded.bytes.byteLength);
        new Uint8Array(buffer).set(decoded.bytes);
        const blob = new Blob([buffer], { type: result.artifact.mime });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = result.artifact.name;
        anchor.rel = 'noopener';
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } catch (err) {
        setArtifactPreviews((prev) => ({
          ...prev,
          [artifactId]: { ...prev[artifactId], loading: false, error: errorMessage(err) },
        }));
      }
    },
    [fetchArtifact],
  );

  const refreshInteractions = useCallback(async (): Promise<void> => {
    if (!taskId || !loadInteractions) return;
    const scope = inboxRef.current;
    const result = await loadInteractions({
      taskId,
      ...(scope.runId !== undefined ? { runId: scope.runId } : {}),
      ...(scope.stageRevision !== undefined ? { stageRevision: scope.stageRevision } : {}),
    });
    const current = inboxRef.current;
    if (current.taskId !== taskId) return;
    if (current.runId !== undefined && current.runId !== result.run.runId) return;
    const next = applyCollaborationInteractionsResult(current, result);
    inboxRef.current = next;
    setInbox(next);
  }, [taskId, loadInteractions]);

  const submitQuestionAnswer = useCallback(
    async (entry: Stage2CollabInteractionEntry): Promise<void> => {
      const messageId = entry.messageId;
      if (!taskId || !answerQuestion || messageId === undefined) return;
      const scope = inboxRef.current;
      const build = buildCollaborationAnswerQuestionParams({
        taskId,
        ...(scope.runId !== undefined ? { runId: scope.runId } : {}),
        ...(scope.stageRevision !== undefined ? { stageRevision: scope.stageRevision } : {}),
        questionMessageId: messageId,
        ...(entry.dispatchId !== undefined ? { dispatchId: entry.dispatchId } : {}),
        answer: questionAnswers[messageId] ?? '',
      });
      if (!build.ok) {
        setError(build.error);
        return;
      }
      const busyKey = `question:${messageId}`;
      setInteractionBusy(busyKey);
      setError(undefined);
      setInteractionNotice(undefined);
      try {
        const res = await answerQuestion(build.params);
        const { receipt } = res;
        setQuestionAnswers((prev) => {
          const next = { ...prev };
          delete next[messageId];
          return next;
        });
        setInteractionNotice(
          `已回答 ${messageId} → ${receipt.replyMessageId}（分支 ${receipt.branchId} · 状态 ${receipt.state}${
            receipt.resumed ? ' · 已恢复' : ''
          }${receipt.replayed ? ' · 重放' : ''}）`,
        );
        await refreshInteractions().catch((err: unknown) => setError(errorMessage(err)));
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setInteractionBusy((prev) => (prev === busyKey ? undefined : prev));
      }
    },
    [taskId, answerQuestion, questionAnswers, refreshInteractions],
  );

  const submitGateDecision = useCallback(
    async (
      entry: Stage2CollabInteractionEntry,
      decision: HumanGateDecision,
    ): Promise<void> => {
      const gate = entry.gate;
      if (!taskId || !resolveGate || gate === undefined) return;
      const gateId = gate.gateId;
      const scope = inboxRef.current;
      const build = buildCollaborationResolveGateParams({
        taskId,
        ...(scope.runId !== undefined ? { runId: scope.runId } : {}),
        ...(scope.stageRevision !== undefined ? { stageRevision: scope.stageRevision } : {}),
        gateId,
        decision,
        instruction: gateInstructions[gateId] ?? '',
        selectedAction: gateSelectedActions[gateId] ?? '',
        expectedVersion: gate.version,
      });
      if (!build.ok) {
        setError(build.error);
        return;
      }
      const busyKey = `gate:${gateId}:${decision}`;
      setInteractionBusy(busyKey);
      setError(undefined);
      setInteractionNotice(undefined);
      try {
        const res = await resolveGate(build.params);
        const { receipt } = res;
        const decisionLabel = isHumanGateDecision(receipt.decision)
          ? HUMAN_GATE_DECISION_LABELS[receipt.decision]
          : receipt.decision;
        setInteractionNotice(
          `门禁 ${receipt.gateId}：${decisionLabel} · ${
            receipt.status === 'already_resolved' ? '已被其他响应者处理' : '已解决'
          }${receipt.replayed ? ' · 重放' : ''}${res.assistanceResolved ? ' · 已唤醒运行中策略' : ''}`,
        );
        const current = inboxRef.current;
        if (current.taskId === taskId) {
          const next = {
            ...current,
            interactions: current.interactions.filter(
              (item) => !(item.kind === 'gate' && item.gateId === gateId),
            ),
          };
          inboxRef.current = next;
          setInbox(next);
        }
        await refreshInteractions().catch((err: unknown) => setError(errorMessage(err)));
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setInteractionBusy((prev) => (prev === busyKey ? undefined : prev));
      }
    },
    [taskId, resolveGate, gateInstructions, gateSelectedActions, refreshInteractions],
  );

  const sendV2Steering = useCallback(async (): Promise<void> => {
    if (!taskId || !postSteering) return;
    const scope = inboxRef.current;
    const build = buildCollaborationPostSteeringParams({
      taskId,
      ...(scope.runId !== undefined ? { runId: scope.runId } : {}),
      ...(scope.stageRevision !== undefined ? { stageRevision: scope.stageRevision } : {}),
      targetRole: steeringRole,
      instruction: steeringInstruction,
      branchId: steeringBranchId,
      dispatchId: steeringDispatchId,
    });
    if (!build.ok) {
      setError(build.error);
      return;
    }
    setSteeringSending(true);
    setError(undefined);
    setInteractionNotice(undefined);
    try {
      const res = await postSteering(build.params);
      const { receipt } = res;
      setInteractionNotice(
        `已发送 v2 指导 → ${receipt.recipientKey}（${receipt.targetRole}${
          receipt.replayed ? ' · 重放' : ''
        }）`,
      );
      setSteeringInstruction('');
      await refreshInteractions().catch((err: unknown) => setError(errorMessage(err)));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSteeringSending(false);
    }
  }, [
    taskId,
    postSteering,
    steeringRole,
    steeringInstruction,
    steeringBranchId,
    steeringDispatchId,
    refreshInteractions,
  ]);

  const filteredMessages = useMemo(
    () => filterCollaborationMessages(inbox.messages, { origin: originFilter }),
    [inbox.messages, originFilter],
  );
  const threads = useMemo(() => groupCollaborationThreads(filteredMessages), [filteredMessages]);
  const messageIndex = useMemo(() => indexCollaborationMessages(inbox.messages), [inbox.messages]);
  const pendingGates = useMemo(
    () => pendingHumanGateEntries(inbox.interactions),
    [inbox.interactions],
  );
  const answerableQuestions = useMemo(
    () => answerableQuestionEntries(inbox.interactions),
    [inbox.interactions],
  );
  const pendingInteractionCount = pendingGates.length + answerableQuestions.length;

  if (!taskId) return null;

  if (v2Active) {
    return (
      <div className="agent-comms-panel">
        <div className="modal-section-title">
          <span>
            角色通信 Inbox · {inbox.messages.length} 条
            {inbox.stageRevision !== undefined ? ` · 修订 #${inbox.stageRevision}` : ''}
            {pendingInteractionCount > 0 ? ` · 待处理交互 ${pendingInteractionCount}` : ''}
          </span>
        </div>
        <div className="agent-comms-toolbar">
          <span className="agent-comms-chip">协作 v2 · 可交互</span>
          {pendingInteractionCount > 0 && (
            <span className="agent-comms-chip">待处理交互 {pendingInteractionCount}</span>
          )}
          {inbox.runId && (
            <span className="mono text-muted" style={{ fontSize: 10.5 }}>
              run {inbox.runId}
            </span>
          )}
          {(v2Loading || interactionsLoading) && (
            <span className="text-muted" style={{ fontSize: 10.5 }}>
              {v2Loading ? '同步中…' : '同步交互中…'}
            </span>
          )}
          <div className="agent-comms-filter">
            <button
              type="button"
              className={`ghost-btn ${originFilter === 'all' ? 'active' : ''}`}
              onClick={() => setOriginFilter('all')}
            >
              全部
            </button>
            <button
              type="button"
              className={`ghost-btn ${originFilter === 'v2' ? 'active' : ''}`}
              onClick={() => setOriginFilter('v2')}
            >
              v2
            </button>
            <button
              type="button"
              className={`ghost-btn ${originFilter === 'legacy_import' ? 'active' : ''}`}
              onClick={() => setOriginFilter('legacy_import')}
            >
              {COLLABORATION_ORIGIN_LABELS.legacy_import}
            </button>
          </div>
        </div>
        {inbox.legacyImport && inbox.legacyImport.imported > 0 && (
          <div className="text-muted" style={{ fontSize: 10.5 }}>
            已从旧版 agent_messages.jsonl 只读导入 {inbox.legacyImport.imported} 条当前修订历史记录。
          </div>
        )}
        {inbox.legacyImportError && (
          <div className="banner-error">旧版历史导入冲突：{inbox.legacyImportError}</div>
        )}
        {error && <div className="banner-error">{error}</div>}
        {interactionNotice && (
          <div className="agent-comms-note text-muted">{interactionNotice}</div>
        )}
        {(pendingGates.length > 0 || answerableQuestions.length > 0) && (
          <div className="agent-comms-interactions">
            {pendingGates.map((entry) => {
              const gate = entry.gate!;
              const gateId = gate.gateId;
              const instruction = gateInstructions[gateId] ?? '';
              const selectedAction = gateSelectedActions[gateId] ?? '';
              const resumeKey = `gate:${gateId}:resume`;
              const overrideKey = `gate:${gateId}:override_instruction`;
              const abortKey = `gate:${gateId}:abort`;
              return (
                <div
                  key={collaborationInteractionKey(entry)}
                  className="agent-comms-card agent-comms-interaction"
                >
                  <div className="agent-comms-head">
                    <span className="agent-comms-kind">
                      {COLLABORATION_INTERACTION_KIND_LABELS.gate}
                    </span>
                    <span className="mono">{gate.kind}</span>
                    <span className="mono text-muted" style={{ fontSize: 10.5 }}>
                      {gateId}
                    </span>
                    {gate.branchId && (
                      <span className="mono text-muted" style={{ fontSize: 10.5 }}>
                        {gate.branchId}
                      </span>
                    )}
                    {gate.dispatchId && (
                      <span className="mono text-muted" style={{ fontSize: 10.5 }}>
                        {gate.dispatchId}
                      </span>
                    )}
                    <span className="text-muted" style={{ fontSize: 10.5 }}>
                      v{gate.version}
                    </span>
                  </div>
                  <div
                    className="text-secondary"
                    style={{ fontSize: 11.5, whiteSpace: 'pre-wrap' }}
                  >
                    {entry.body}
                  </div>
                  {gate.options.length > 0 && (
                    <div className="agent-comms-badges">
                      {gate.options.map((option) => (
                        <button
                          key={option}
                          type="button"
                          className="ghost-btn agent-comms-reply"
                          onClick={() =>
                            setGateSelectedActions((prev) => ({ ...prev, [gateId]: option }))
                          }
                        >
                          {option}
                        </button>
                      ))}
                    </div>
                  )}
                  <input
                    className="input mono"
                    value={selectedAction}
                    onChange={(e) =>
                      setGateSelectedActions((prev) => ({ ...prev, [gateId]: e.target.value }))
                    }
                    placeholder="选定动作（可选，随 resume 提交）"
                  />
                  <textarea
                    className="textarea"
                    rows={2}
                    value={instruction}
                    onChange={(e) =>
                      setGateInstructions((prev) => ({ ...prev, [gateId]: e.target.value }))
                    }
                    placeholder="覆盖指令（override_instruction 时必填）"
                  />
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={interactionBusy !== undefined}
                      onClick={() => void submitGateDecision(entry, 'resume')}
                    >
                      {interactionBusy === resumeKey ? '处理中…' : '恢复 (resume)'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={
                        interactionBusy !== undefined || instruction.trim().length === 0
                      }
                      onClick={() => void submitGateDecision(entry, 'override_instruction')}
                    >
                      {interactionBusy === overrideKey ? '处理中…' : '覆盖指令 (override)'}
                    </button>
                    <button
                      type="button"
                      className="ghost-btn"
                      disabled={interactionBusy !== undefined}
                      onClick={() => void submitGateDecision(entry, 'abort')}
                    >
                      {interactionBusy === abortKey ? '处理中…' : '中止 (abort)'}
                    </button>
                  </div>
                </div>
              );
            })}
            {answerableQuestions.map((entry) => {
              const messageId = entry.messageId!;
              const answer = questionAnswers[messageId] ?? '';
              const question = entry.question;
              const askKey = `question:${messageId}`;
              return (
                <div
                  key={collaborationInteractionKey(entry)}
                  className="agent-comms-card agent-comms-interaction"
                >
                  <div className="agent-comms-head">
                    <span className="agent-comms-kind">
                      {COLLABORATION_INTERACTION_KIND_LABELS.question}
                    </span>
                    <span className="mono">{entry.fromRole} → leader</span>
                    {entry.branchId && (
                      <span className="mono text-muted" style={{ fontSize: 10.5 }}>
                        {entry.branchId}
                      </span>
                    )}
                    {entry.dispatchId && (
                      <span className="mono text-muted" style={{ fontSize: 10.5 }}>
                        {entry.dispatchId}
                      </span>
                    )}
                    <span className="text-muted" style={{ fontSize: 10.5 }}>
                      #{entry.seq}
                    </span>
                  </div>
                  <div
                    className="text-secondary"
                    style={{ fontSize: 11.5, whiteSpace: 'pre-wrap' }}
                  >
                    {question?.question ?? entry.body}
                  </div>
                  {question?.context && (
                    <div className="text-muted" style={{ fontSize: 10.5 }}>
                      {question.context}
                    </div>
                  )}
                  {question?.options && question.options.length > 0 && (
                    <div className="agent-comms-badges">
                      {question.options.map((option) => (
                        <button
                          key={option}
                          type="button"
                          className="ghost-btn agent-comms-reply"
                          onClick={() =>
                            setQuestionAnswers((prev) => ({ ...prev, [messageId]: option }))
                          }
                        >
                          {option}
                        </button>
                      ))}
                    </div>
                  )}
                  <textarea
                    className="textarea"
                    rows={2}
                    value={answer}
                    onChange={(e) =>
                      setQuestionAnswers((prev) => ({ ...prev, [messageId]: e.target.value }))
                    }
                    placeholder="回答学生提问（Leader 询问类；human 门禁请用上方门禁确认）"
                  />
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={interactionBusy !== undefined || answer.trim().length === 0}
                    onClick={() => void submitQuestionAnswer(entry)}
                  >
                    {interactionBusy === askKey ? '发送中…' : '回答'}
                  </button>
                </div>
              );
            })}
          </div>
        )}
        <div className="agent-comms-list">
          {threads.length === 0 ? (
            <div className="text-muted" style={{ fontSize: 11.5 }}>
              {inbox.messages.length === 0
                ? '暂无内部消息。Stage 1 冻结、Stage 2 派发与 Stage 3 裁定会自动记录。'
                : '当前筛选下暂无消息。'}
            </div>
          ) : (
            threads.map((thread) => (
              <div key={thread.threadId} className="agent-comms-thread">
                {thread.messages.length > 1 && (
                  <div className="agent-comms-thread-head">
                    <span className="mono">线程 {thread.threadId}</span>
                    <span className="text-muted">{thread.messages.length} 条</span>
                  </div>
                )}
                {thread.messages.map((message) => {
                  const messageDeliveries = deliveriesForMessage(
                    inbox.deliveries,
                    message.messageId,
                  );
                  const replyParent = getCollaborationReplyParent(message, messageIndex);
                  return (
                    <div key={message.messageId} className="agent-comms-card">
                      <div className="agent-comms-head">
                        <span className="mono">
                          {collaborationSenderLabel(message.from)} →{' '}
                          {collaborationTargetLabel(message.to)}
                        </span>
                        <span className="agent-comms-kind">
                          {COLLABORATION_KIND_LABELS[message.kind]}
                        </span>
                        {message.origin === 'legacy_import' && (
                          <span className="agent-comms-chip agent-comms-chip-legacy">
                            {COLLABORATION_ORIGIN_LABELS.legacy_import}
                          </span>
                        )}
                        {message.branchId && (
                          <span className="mono text-muted" style={{ fontSize: 10.5 }}>
                            {message.branchId}
                          </span>
                        )}
                        {message.dispatchId && (
                          <span className="mono text-muted" style={{ fontSize: 10.5 }}>
                            {message.dispatchId}
                          </span>
                        )}
                        <span className="text-muted" style={{ fontSize: 10.5 }}>
                          #{message.legacySeq !== undefined ? message.legacySeq : message.seq}
                        </span>
                      </div>
                      <div className="agent-comms-badges">
                        {messageDeliveries.map((delivery) => (
                          <span
                            key={delivery.deliveryId}
                            className={`agent-comms-delivery agent-comms-delivery-${delivery.status}`}
                            title={delivery.deliveryId}
                          >
                            {delivery.recipientKey} ·{' '}
                            {COLLABORATION_DELIVERY_STATUS_LABELS[delivery.status]}
                          </span>
                        ))}
                        {message.origin === 'legacy_import' && messageDeliveries.length === 0 && (
                          <span className="agent-comms-chip">历史记录 · 无投递</span>
                        )}
                      </div>
                      {message.replyToId && (
                        <div className="text-muted agent-comms-reply-ref">
                          ↳ 回复 #{replyParent?.seq ?? message.replyToId}
                          {replyParent ? ` · ${replyParent.subject}` : ''}
                        </div>
                      )}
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
                        <div
                          className="text-secondary"
                          style={{ fontSize: 11.5, whiteSpace: 'pre-wrap' }}
                        >
                          {message.body}
                        </div>
                      )}
                      {message.artifactRefs.length > 0 && (
                        <div className="agent-comms-artifacts">
                          {message.artifactRefs.map((ref) => {
                            const preview = artifactPreviews[ref.artifactId];
                            return (
                              <div key={ref.artifactId} className="agent-comms-artifact">
                                <div className="agent-comms-head">
                                  <span className="mono">{ref.name}</span>
                                  <span className="agent-comms-chip">{ref.kind}</span>
                                  <span className="text-muted">
                                    {formatByteSize(ref.bytes)} · {ref.mime}
                                  </span>
                                  {readArtifact && (
                                    <>
                                      <button
                                        type="button"
                                        className="ghost-btn agent-comms-reply"
                                        disabled={preview?.loading}
                                        onClick={() => void previewArtifact(ref.artifactId, message)}
                                      >
                                        {preview?.loading ? '读取中…' : '预览'}
                                      </button>
                                      <button
                                        type="button"
                                        className="ghost-btn agent-comms-reply"
                                        disabled={preview?.loading}
                                        onClick={() =>
                                          void downloadArtifact(ref.artifactId, message)
                                        }
                                      >
                                        下载
                                      </button>
                                    </>
                                  )}
                                </div>
                                {preview?.error && (
                                  <div className="banner-error">{preview.error}</div>
                                )}
                                {preview?.result && (
                                  <pre className="agent-comms-artifact-preview">
                                    {preview.result.encoding === 'utf8'
                                      ? preview.result.content.length > 4000
                                        ? `${preview.result.content.slice(0, 4000)}\n…`
                                        : preview.result.content
                                      : `二进制内容 (${preview.result.artifact.mime}, ${formatByteSize(preview.result.byteLength)}) — 点击下载保存`}
                                  </pre>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ))
          )}
        </div>
        {postSteering && (
          <div className="agent-comms-compose">
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <select
                className="select mono"
                value={steeringRole}
                onChange={(e) =>
                  setSteeringRole(e.target.value === 'student' ? 'student' : 'leader')
                }
              >
                <option value="leader">leader</option>
                <option value="student">student（指定分支）</option>
              </select>
              <input
                className="input mono"
                value={steeringBranchId}
                onChange={(e) => setSteeringBranchId(e.target.value)}
                placeholder={steeringRole === 'student' ? 'branchId（必填，不广播）' : 'branchId（可选）'}
              />
              <input
                className="input mono"
                value={steeringDispatchId}
                onChange={(e) => setSteeringDispatchId(e.target.value)}
                placeholder="dispatchId（可选）"
              />
            </div>
            <textarea
              className="textarea"
              rows={2}
              value={steeringInstruction}
              onChange={(e) => setSteeringInstruction(e.target.value)}
              placeholder="v2 人工指导：写入持久消息，在下一轮注入 Leader/Student 上下文"
            />
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={steeringSending || steeringInstruction.trim().length === 0}
              onClick={() => void sendV2Steering()}
            >
              {steeringSending ? '发送中…' : '发送 v2 指导'}
            </button>
          </div>
        )}
        <div className="agent-comms-note text-muted">
          交互 Inbox：门禁支持 resume / override_instruction / abort；Leader 提问可直接回答；v2 指导按角色精确投递（Student 必须指定 branchId，不会广播）。
        </div>
      </div>
    );
  }

  return (
    <div className="agent-comms-panel">
      <div className="modal-section-title">
        <span>角色通信 · {messages.length} 条</span>
      </div>
      {collaboration?.capability?.reason && (
        <div className="text-muted" style={{ fontSize: 10.5 }}>
          协作 v2 不可用，已回退旧版列表：{collaboration.capability.reason}
        </div>
      )}
      {loading && (
        <div className="text-muted" style={{ fontSize: 10.5 }}>
          加载中…
        </div>
      )}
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
                <div
                  className="text-secondary"
                  style={{ fontSize: 11.5, whiteSpace: 'pre-wrap' }}
                >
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
