import { Code2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AgentCommsPanel } from './components/AgentCommsPanel';
import { AssistanceModal } from './components/AssistanceModal';
import type { OpenDiffFileRequest } from './components/ChangesPanel';
import {
  CodeWorkbenchOverlay,
  type CodeTabViewMode,
  type CodeWorkbenchTab,
  type InlineReviewComment,
} from './components/CodeWorkbenchOverlay';
import { CoordinatorPanel, type WorkbenchTab } from './components/CoordinatorPanel';
import { CreateTaskModal } from './components/CreateTaskModal';
import { MeshSpawnModal, type MeshSpawnInput } from './components/MeshSpawnModal';
import { MeshWorkbench } from './components/MeshWorkbench';
import type { MeshMemberConfigUpdate } from './components/MeshWorkbench';
import { mergeStageSkillRefresh } from './lib/task-form-defaults';
import {
  applyMeshEvent,
  isMeshSession,
  type MeshComposerPayload,
  type MeshWorkbenchView,
} from './lib/mesh-workbench';
import {
  DEFAULT_DRAWER_WIDTH,
  MAX_DRAWER_WIDTH,
  MIN_DRAWER_WIDTH,
  RightWorkbenchDrawer,
  type RightDrawerTab,
} from './components/RightWorkbenchDrawer';
import { Stage1SpecPanel } from './components/Stage1SpecPanel';
import { Stage2WorkbenchPanel } from './components/Stage2WorkbenchPanel';
import { Stage3DeliveryPanel } from './components/Stage3DeliveryPanel';
import {
  StageAgentChat,
  type AgentRoleKey,
  type StageAgentChatFallbackSubmit,
} from './components/StageAgentChat';
import { TaskSidebar } from './components/TaskSidebar';
import { TopBar } from './components/TopBar';
import { inferCodeLanguage } from './lib/code-engine';
import { getInitialDaemonUrl, selectDirectoryWithBridge } from './lib/desktop-bridge';
import {
  acceptStage2SnapshotResponse,
  advanceStage2SnapshotMinimum,
} from './lib/stage2-snapshot-gate';
import {
  MultiOpsRpcClient,
  NOTIFICATION_METHODS,
  type AgentCommsKind,
  type AgentCommsMessage,
  type ConnectionState,
  type CoordinatorBriefing,
  type DaemonNotification,
  type EventCollaborationNotificationParams,
  type HumanRespondAssistanceParams,
  type ManagedSessionRecord,
  type MeshPostParams,
  type MeshSnapshotResult,
  type PendingAssistanceRequest,
  type SessionTranscriptEntry,
  type Stage2BranchSummary,
  type SystemHealthResult,
  type SystemInfoResult,
  type TaskCollaborationAnswerQuestionParams,
  type TaskCollaborationAnswerQuestionResult,
  type TaskCollaborationArtifactParams,
  type TaskCollaborationArtifactResult,
  type TaskCollaborationInteractionsParams,
  type TaskCollaborationInteractionsResult,
  type TaskCollaborationPostSteeringParams,
  type TaskCollaborationPostSteeringResult,
  type TaskCollaborationResolveGateParams,
  type TaskCollaborationResolveGateResult,
  type TaskCollaborationSnapshotParams,
  type TaskCollaborationSnapshotResult,
  type TaskCreateParams,
  type TaskDeliveryInspectResult,
  type TaskGetResult,
  type TaskStage2StateResult,
  type TaskSummary,
  type WorkflowEventEnvelope,
} from './lib/rpc-client';

function mergeBriefings(
  prev: CoordinatorBriefing[],
  incoming: readonly CoordinatorBriefing[],
): CoordinatorBriefing[] {
  const byId = new Map<string, CoordinatorBriefing>();
  for (const b of prev) {
    byId.set(b.briefingId, b);
  }
  for (const b of incoming) {
    byId.set(b.briefingId, b);
  }
  return Array.from(byId.values()).sort(
    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
  );
}

function mergeTranscriptEntries(
  prev: SessionTranscriptEntry[],
  incoming: readonly SessionTranscriptEntry[],
): SessionTranscriptEntry[] {
  if (incoming.length === 0) return prev;
  const byIndex = new Map<number, SessionTranscriptEntry>();
  for (const e of prev) {
    byIndex.set(e.index, e);
  }
  for (const e of incoming) {
    byIndex.set(e.index, e);
  }
  return Array.from(byIndex.values()).sort((a, b) => a.index - b.index);
}

const FREEZE_CHAT_RE =
  /^(?:请|帮我)?\s*(?:确认[吧呀。!！\s]*$|冻结|确认冻结|确认规格|锁定规格|freeze|confirm)/i;
const REGENERATE_CHAT_RE = /重新生成|重新设计|重跑|重做|再生成|regenerate/i;
const START_CHAT_RE =
  /^(?:请|帮我)?\s*(?:继续|恢复|续跑|断点恢复|开始|启动|运行|进入|resume|continue|start|run|go)/i;
const PURE_START_CHAT_RE =
  /^(?:请|帮我)?\s*(?:继续|恢复|续跑|断点恢复|开始|启动|运行)(?:吧|啊|呀|一下)?(?:演进|迭代|阶段\s*2|stage\s*2|任务|流程|执行|工作)?[。.!！\s]*$/i;
const QUESTION_CHAT_RE =
  /[?？]$|^(?:请问|为什么|为何|怎么|如何|解释|说明|能不能|是否|what\b|why\b|how\b|explain\b)/i;
const STAGE1_EDIT_CHAT_RE =
  /(?:重新打开|重开|回退到|回到|修订|修改|编辑|调整|更新|reopen|revise|edit|modify|update)\s*(?:stage\s*1|s1|阶段\s*[一1]|规格契约|规格|契约|spec)/i;

function isFreezeChatMessage(text: string): boolean {
  const trimmed = text.trim();
  if (FREEZE_CHAT_RE.test(trimmed)) return true;
  return trimmed.length <= 30 && /冻结规格|确认冻结|锁定规格/.test(trimmed);
}

function stripStartPrefix(text: string): string {
  return text
    .trim()
    .replace(
      /^(?:请|帮我)?\s*(?:继续|恢复|续跑|断点恢复|开始|启动|运行|resume|continue|start|run|go)[:：,，。!！\s]*/i,
      '',
    )
    .trim();
}

function extractStage1RevisionFeedback(text: string): string {
  return text
    .trim()
    .replace(
      /^(?:请|帮我|麻烦)?\s*(?:先)?\s*(?:重新打开(?:一下)?|重开|回退到|回到|修订|修改|编辑|调整|更新|reopen|revise|edit|modify|update)\s*(?:stage\s*1|s1|阶段\s*[一1]|规格契约|规格|契约|spec)?(?:[:：,，。.!！\s]+|$)/i,
      '',
    )
    .trim();
}

export function App() {
  const [daemonUrl, setDaemonUrl] = useState<string>(() => getInitialDaemonUrl());
  const [connectionState, setConnectionState] = useState<ConnectionState>('disconnected');
  const [systemHealth, setSystemHealth] = useState<SystemHealthResult | undefined>();
  const [systemInfo, setSystemInfo] = useState<SystemInfoResult | undefined>();
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [selectedTaskId, setSelectedTaskId] = useState<string | undefined>();
  const [activeTab, setActiveTab] = useState<WorkbenchTab>('coordinator');

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState<boolean>(() =>
    typeof window === 'undefined' ? true : window.innerWidth >= 1100,
  );
  const [drawerTab, setDrawerTab] = useState<RightDrawerTab>('files');
  const [drawerWidth, setDrawerWidth] = useState<number>(() => {
    if (typeof window === 'undefined') return DEFAULT_DRAWER_WIDTH;
    const raw = Number(window.localStorage.getItem('multiops.drawerWidth'));
    return Number.isFinite(raw) && raw >= MIN_DRAWER_WIDTH && raw <= MAX_DRAWER_WIDTH
      ? raw
      : DEFAULT_DRAWER_WIDTH;
  });

  const [mainSplitPct, setMainSplitPct] = useState<number>(() => {
    if (typeof window === 'undefined') return 46;
    const raw = Number(window.localStorage.getItem('multiops.mainSplitPct'));
    return Number.isFinite(raw) && raw >= 28 && raw <= 72 ? raw : 46;
  });
  const [draggingMainSplit, setDraggingMainSplit] = useState(false);

  const [stageOverviewPct, setStageOverviewPct] = useState<number>(() => {
    if (typeof window === 'undefined') return 46;
    const raw = Number(window.localStorage.getItem('multiops.stageOverviewPct'));
    return Number.isFinite(raw) && raw >= 18 && raw <= 75 ? raw : 46;
  });
  const [stageOverviewCollapsed, setStageOverviewCollapsed] = useState(false);
  const [draggingStageSplit, setDraggingStageSplit] = useState(false);

  const [stage2Role, setStage2Role] = useState<'stage2_leader' | 'stage2_subagent'>('stage2_subagent');
  const [stage2RolePinned, setStage2RolePinned] = useState(false);
  const [selectedDispatchByRole, setSelectedDispatchByRole] = useState<
    Partial<Record<AgentRoleKey, string>>
  >({});
  const [transcriptsByDispatch, setTranscriptsByDispatch] = useState<
    Record<string, SessionTranscriptEntry[]>
  >({});
  const [loadingTranscriptId, setLoadingTranscriptId] = useState<string | null>(null);

  const [codeTabs, setCodeTabs] = useState<CodeWorkbenchTab[]>([]);
  const [activeCodeTabId, setActiveCodeTabId] = useState<string | undefined>();
  const [codeOverlayOpen, setCodeOverlayOpen] = useState(false);
  const [codeMaximized, setCodeMaximized] = useState(false);
  const [reviewComments, setReviewComments] = useState<InlineReviewComment[]>([]);
  const [sendingReviews, setSendingReviews] = useState(false);
  const [fsRefreshToken, setFsRefreshToken] = useState(0);

  const mainSplitRef = useRef<HTMLDivElement | null>(null);
  const stageBodyRef = useRef<HTMLDivElement | null>(null);

  const [selectedTask, setSelectedTask] = useState<TaskGetResult | null>(null);
  const [taskEvents, setTaskEvents] = useState<WorkflowEventEnvelope[]>([]);
  const [branches, setBranches] = useState<Stage2BranchSummary[]>([]);
  const [stage2State, setStage2State] = useState<TaskStage2StateResult | undefined>();
  const [delivery, setDelivery] = useState<TaskDeliveryInspectResult | undefined>();
  const [sessions, setSessions] = useState<ManagedSessionRecord[]>([]);
  const [briefings, setBriefings] = useState<CoordinatorBriefing[]>([]);
  const [assistanceQueue, setAssistanceQueue] = useState<PendingAssistanceRequest[]>([]);

  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [meshSnapshot, setMeshSnapshot] = useState<MeshSnapshotResult | undefined>();
  const [meshView, setMeshView] = useState<MeshWorkbenchView>({ kind: 'board' });
  const [meshSpawnModalOpen, setMeshSpawnModalOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [commsRefreshToken, setCommsRefreshToken] = useState(0);

  const clientRef = useRef<MultiOpsRpcClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = new MultiOpsRpcClient({ baseUrl: daemonUrl });
  }
  const selectedTaskIdRef = useRef<string | undefined>(selectedTaskId);
  selectedTaskIdRef.current = selectedTaskId;
  const collaborationV2Ref = useRef(false);
  collaborationV2Ref.current = systemInfo?.collaboration?.v2 === true;
  const loadedTranscriptsRef = useRef<Set<string>>(new Set());
  const stage2StateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stage2SnapshotSeqRef = useRef<number>(-1);
  const stage2RequestTokenRef = useRef<number>(0);
  const meshRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const scheduleStage2StateRefresh = useCallback((taskId: string) => {
    if (stage2StateTimerRef.current !== null) {
      clearTimeout(stage2StateTimerRef.current);
    }
    stage2StateTimerRef.current = setTimeout(() => {
      stage2StateTimerRef.current = null;
      const client = clientRef.current;
      if (!client || selectedTaskIdRef.current !== taskId) return;
      const requestToken = ++stage2RequestTokenRef.current;
      void client
        .getStage2State(taskId)
        .then((res) => {
          if (
            acceptStage2SnapshotResponse({
              responseTaskId: taskId,
              selectedTaskId: selectedTaskIdRef.current,
              responseSeq: res.snapshotSeq,
              minimumSeq: stage2SnapshotSeqRef.current,
              requestToken,
              currentToken: stage2RequestTokenRef.current,
            })
          ) {
            if (res.snapshotSeq !== undefined) {
              stage2SnapshotSeqRef.current = res.snapshotSeq;
            }
            setStage2State(res);
          }
        })
        .catch(() => undefined);
    }, 150);
  }, []);

  const refreshMeshSnapshot = useCallback(async (projectId: string) => {
    const client = clientRef.current;
    if (!client) return;
    const snapshot = await client.meshSnapshot(projectId, { limit: 500 });
    if (selectedTaskIdRef.current === projectId) {
      setMeshSnapshot(snapshot);
    }
  }, []);

  const scheduleMeshSnapshotRefresh = useCallback((projectId: string) => {
    if (meshRefreshTimerRef.current !== null) {
      clearTimeout(meshRefreshTimerRef.current);
    }
    meshRefreshTimerRef.current = setTimeout(() => {
      meshRefreshTimerRef.current = null;
      const client = clientRef.current;
      if (!client || selectedTaskIdRef.current !== projectId) return;
      void client
        .meshSnapshot(projectId, { limit: 500 })
        .then((snapshot) => {
          if (selectedTaskIdRef.current === projectId) {
            setMeshSnapshot(snapshot);
          }
        })
        .catch(() => undefined);
    }, 150);
  }, []);

  const refreshGlobalState = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    const [health, info, list] = await Promise.all([
      client.fetchHealth().catch(() => client.systemHealth()),
      client.systemInfo(),
      client.listTasks(),
    ]);
    setSystemHealth(health);
    setSystemInfo(info);
    setTasks(list.tasks);
    if (!selectedTaskIdRef.current && list.tasks.length > 0) {
      setSelectedTaskId(list.tasks[0]!.taskId);
    }
  }, []);

  const openCreateModal = useCallback(() => {
    setCreateModalOpen(true);
    // Refresh only the skill overview; never overwrite other state while the modal is edited.
    const client = clientRef.current;
    if (client) {
      void client
        .systemInfo()
        .then((info) =>
          setSystemInfo((prev) =>
            prev
              ? // Refresh only the stage-skill overview and preset list; the modal owns
                // all other edited state and must not be reset by this late response.
                mergeStageSkillRefresh(prev, info)
              : info,
          ),
        )
        .catch(() => undefined);
    }
  }, []);

  const loadTaskDetails = useCallback(async (taskId: string, subscribe = true) => {
    const client = clientRef.current;
    if (!client) return;
    // A selection load is itself a request generation. Any newer load/refresh (including
    // A → B → A) invalidates this response before it can write task or snapshot state.
    const loadToken = ++stage2RequestTokenRef.current;

    const [taskDetail, evRes, brRes, stage2Res, delivRes, sessRes, briefRes] = await Promise.all([
      client.getTask(taskId),
      client.getTaskEvents(taskId, 0),
      client.listBranches(taskId).catch(() => ({ taskId, branches: [] })),
      client.getStage2State(taskId).catch(() => undefined),
      client.inspectDelivery(taskId).catch(() => undefined),
      client.listSessions(taskId).catch(() => ({ sessions: [] })),
      client.listCoordinatorBriefings(taskId).catch(() => ({ briefings: [] })),
    ]);

    if (
      selectedTaskIdRef.current !== taskId ||
      loadToken !== stage2RequestTokenRef.current
    ) {
      return;
    }

    setSelectedTask(taskDetail);
    setTaskEvents(() => {
      const bySeq = new Map<number, WorkflowEventEnvelope>();
      for (const ev of evRes.events) {
        bySeq.set(ev.seq, ev);
      }
      return Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
    });
    setBranches(brRes.branches);
    if (
      stage2Res !== undefined &&
      acceptStage2SnapshotResponse({
        responseTaskId: taskId,
        selectedTaskId: selectedTaskIdRef.current,
        responseSeq: stage2Res.snapshotSeq,
        minimumSeq: stage2SnapshotSeqRef.current,
        requestToken: loadToken,
        currentToken: stage2RequestTokenRef.current,
      })
    ) {
      if (stage2Res.snapshotSeq !== undefined) {
        stage2SnapshotSeqRef.current = stage2Res.snapshotSeq;
      }
      setStage2State(stage2Res);
    }
    setDelivery(delivRes);
    setSessions(sessRes.sessions);
    setBriefings(mergeBriefings([], briefRes.briefings));

    if ((taskDetail.meta.config.executionMode ?? 'workflow') === 'mesh') {
      void client
        .meshSnapshot(taskId, { limit: 500 })
        .then((snapshot) => {
          if (
            selectedTaskIdRef.current === taskId &&
            loadToken === stage2RequestTokenRef.current
          ) {
            setMeshSnapshot(snapshot);
          }
        })
        .catch(() => undefined);
    } else {
      setMeshSnapshot(undefined);
    }

    if (taskDetail.pendingAssistance && taskDetail.pendingAssistance.length > 0) {
      setAssistanceQueue((prev) => {
        const existingIds = new Set(prev.map((p) => p.requestId));
        const additions = taskDetail.pendingAssistance!.filter((r) => !existingIds.has(r.requestId));
        return additions.length > 0 ? [...prev, ...additions] : prev;
      });
    }

    if (subscribe) {
      await client.subscribeTask(taskId, evRes.lastSeq).catch(() => undefined);
    }
  }, []);

  const connectAndBootstrap = useCallback(
    async (targetUrl: string) => {
      const client = clientRef.current;
      if (!client) return;
      setErrorBanner(null);
      try {
        await client.setBaseUrl(targetUrl);
        await client.connect();
        await refreshGlobalState();
        if (selectedTaskIdRef.current) {
          await loadTaskDetails(selectedTaskIdRef.current, true);
        }
      } catch (err) {
        setErrorBanner(
          `连接 Daemon (${targetUrl}) 失败: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
    [loadTaskDetails, refreshGlobalState],
  );

  // Initial connection & notification listeners
  useEffect(() => {
    const client = clientRef.current!;
    const unsubState = client.onConnectionStateChange((next) => {
      setConnectionState(next);
      if (next === 'connected') {
        setCommsRefreshToken((token) => token + 1);
      }
    });

    const unsubNotif = client.onNotification((notif: DaemonNotification) => {
      if (notif.method === NOTIFICATION_METHODS.EVENT_WORKFLOW) {
        const { taskId, envelope } = notif.params;
        if (taskId === selectedTaskIdRef.current) {
          setTaskEvents((prev) => {
            const bySeq = new Map<number, WorkflowEventEnvelope>();
            for (const ev of prev) {
              bySeq.set(ev.seq, ev);
            }
            if (bySeq.has(envelope.seq)) return prev;
            bySeq.set(envelope.seq, envelope);
            return Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
          });

          const evType = envelope.type as string;
          if (envelope.type === 'stage2.snapshot_saved') {
            const snapshotSeq = (envelope.payload as { snapshotSeq?: number }).snapshotSeq;
            stage2SnapshotSeqRef.current = advanceStage2SnapshotMinimum(
              stage2SnapshotSeqRef.current,
              snapshotSeq,
            );
            scheduleStage2StateRefresh(taskId);
          }
          if (
            envelope.type === 'state.transitioned' ||
            envelope.type === 'spec.frozen' ||
            envelope.type === 'stage3.gate_result' ||
            envelope.type === 'budget.updated' ||
            envelope.type === 'stage2.domain' ||
            envelope.type === 'stage2.outcome' ||
            evType === 'candidate.committed' ||
            evType === 'task.state_changed'
          ) {
            void client
              .getTask(taskId)
              .then((detail) => {
                if (selectedTaskIdRef.current === taskId) {
                  setSelectedTask(detail);
                }
              })
              .catch(() => undefined);

            if (
              envelope.type === 'stage2.domain' ||
              envelope.type === 'stage2.outcome' ||
              envelope.type === 'state.transitioned' ||
              evType === 'candidate.committed' ||
              evType === 'task.state_changed'
            ) {
              scheduleStage2StateRefresh(taskId);
            }

            if (envelope.type === 'stage2.domain' || evType === 'candidate.committed') {
              setFsRefreshToken((t) => t + 1);
              void client
                .listBranches(taskId)
                .then((b) => {
                  if (selectedTaskIdRef.current === taskId) setBranches(b.branches);
                })
                .catch(() => undefined);
            }

            if (envelope.type === 'state.transitioned' || envelope.type === 'stage3.gate_result') {
              setFsRefreshToken((t) => t + 1);
              void client
                .inspectDelivery(taskId)
                .then((d) => {
                  if (selectedTaskIdRef.current === taskId) setDelivery(d);
                })
                .catch(() => undefined);
            }
          }
        }

        if (envelope.type === 'state.transitioned' || envelope.type === 'budget.updated') {
          void refreshGlobalState().catch(() => undefined);
        }
      } else if (notif.method === NOTIFICATION_METHODS.EVENT_MESH) {
        const { projectId, event } = notif.params;
        if (projectId === selectedTaskIdRef.current) {
          setMeshSnapshot((prev) => applyMeshEvent(prev, event));
          if (event.kind.startsWith('gate.') || event.kind.startsWith('member.')) {
            scheduleMeshSnapshotRefresh(projectId);
          }
        }
      } else if (notif.method === NOTIFICATION_METHODS.EVENT_SESSION) {
        const { session } = notif.params;
        if (!session.taskId || session.taskId === selectedTaskIdRef.current) {
          setSessions((prev) => {
            const idx = prev.findIndex((s) => s.dispatchId === session.dispatchId);
            if (idx >= 0) {
              const copy = [...prev];
              copy[idx] = session;
              return copy;
            }
            return [session, ...prev];
          });
          if (session.taskId && session.ownershipState !== 'managed_running') {
            void client
              .getTask(session.taskId)
              .then((detail) => {
                if (selectedTaskIdRef.current === session.taskId) {
                  setSelectedTask(detail);
                }
              })
              .catch(() => undefined);
          }
        }
      } else if (notif.method === NOTIFICATION_METHODS.SESSION_STREAM) {
        const { taskId, dispatchId, entry } = notif.params;
        if (!taskId || taskId === selectedTaskIdRef.current) {
          setTranscriptsByDispatch((prev) => ({
            ...prev,
            [dispatchId]: mergeTranscriptEntries(prev[dispatchId] ?? [], [entry]),
          }));
        }
        if (taskId && taskId === selectedTaskIdRef.current && entry.kind === 'usage') {
          const meta = entry.meta;
          const inputDelta =
            typeof meta?.inputTokens === 'number' && meta.inputTokens > 0
              ? Math.floor(meta.inputTokens)
              : 0;
          const outputDelta =
            typeof meta?.outputTokens === 'number' && meta.outputTokens > 0
              ? Math.floor(meta.outputTokens)
              : 0;
          const cachedDelta =
            typeof meta?.cachedTokens === 'number' && meta.cachedTokens > 0
              ? Math.floor(meta.cachedTokens)
              : 0;
          if (inputDelta > 0 || outputDelta > 0 || cachedDelta > 0) {
            setSelectedTask((prev) => {
              if (!prev || prev.taskId !== taskId) return prev;
              const base = prev.tokenUsage ?? {
                inputTokens: 0,
                outputTokens: 0,
                cachedTokens: 0,
                totalTokens: 0,
              };
              const inputTokens = base.inputTokens + inputDelta;
              const outputTokens = base.outputTokens + outputDelta;
              return {
                ...prev,
                tokenUsage: {
                  inputTokens,
                  outputTokens,
                  cachedTokens: base.cachedTokens + cachedDelta,
                  totalTokens: inputTokens + outputTokens,
                },
              };
            });
          }
        }
      } else if (notif.method === NOTIFICATION_METHODS.EVENT_ASSISTANCE_REQUESTED) {
        const req = notif.params;
        setAssistanceQueue((prev) =>
          prev.some((r) => r.requestId === req.requestId) ? prev : [...prev, req],
        );
      } else if (notif.method === NOTIFICATION_METHODS.EVENT_ASSISTANCE_RESOLVED) {
        const { requestId } = notif.params;
        setAssistanceQueue((prev) => prev.filter((r) => r.requestId !== requestId));
      } else if (notif.method === NOTIFICATION_METHODS.COORDINATOR_BRIEFING) {
        const { taskId, briefing } = notif.params;
        if (taskId === selectedTaskIdRef.current) {
          setBriefings((prev) => mergeBriefings(prev, [briefing]));
        }
      } else if (notif.method === NOTIFICATION_METHODS.EVENT_AGENT_MESSAGE) {
        // Legacy mailbox (v1 / old daemon) refresh; v2 consumers use event.collaboration.
        if (
          !collaborationV2Ref.current &&
          notif.params.taskId === selectedTaskIdRef.current
        ) {
          setCommsRefreshToken((token) => token + 1);
        }
      }
    });

    void connectAndBootstrap(daemonUrl);

    return () => {
      if (stage2StateTimerRef.current !== null) {
        clearTimeout(stage2StateTimerRef.current);
        stage2StateTimerRef.current = null;
      }
      if (meshRefreshTimerRef.current !== null) {
        clearTimeout(meshRefreshTimerRef.current);
        meshRefreshTimerRef.current = null;
      }
      unsubState();
      unsubNotif();
      client.disconnect();
    };
  }, [connectAndBootstrap, daemonUrl, refreshGlobalState, scheduleMeshSnapshotRefresh, scheduleStage2StateRefresh]);

  // Load task details when selection changes
  useEffect(() => {
    const client = clientRef.current;
    if (stage2StateTimerRef.current !== null) {
      clearTimeout(stage2StateTimerRef.current);
      stage2StateTimerRef.current = null;
    }
    if (meshRefreshTimerRef.current !== null) {
      clearTimeout(meshRefreshTimerRef.current);
      meshRefreshTimerRef.current = null;
    }
    setMeshSnapshot(undefined);
    setMeshView({ kind: 'board' });
    setMeshSpawnModalOpen(false);
    loadedTranscriptsRef.current.clear();
    setSelectedDispatchByRole({});
    setStage2RolePinned(false);
    setStage2Role('stage2_subagent');
    setTranscriptsByDispatch({});
    setStage2State(undefined);
    stage2SnapshotSeqRef.current = -1;
    stage2RequestTokenRef.current += 1;
    setCodeTabs([]);
    setActiveCodeTabId(undefined);
    setCodeOverlayOpen(false);
    setCodeMaximized(false);
    setReviewComments([]);
    setFsRefreshToken((t) => t + 1);

    if (!client || !selectedTaskId) {
      setSelectedTask(null);
      setTaskEvents([]);
      setBranches([]);
      setStage2State(undefined);
      setDelivery(undefined);
      setSessions([]);
      setBriefings([]);
      return;
    }

    void loadTaskDetails(selectedTaskId, true).catch((err) => {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    });

    return () => {
      void client.unsubscribeTask(selectedTaskId).catch(() => undefined);
    };
  }, [selectedTaskId, loadTaskDetails]);

  const selectedTaskIsMesh =
    selectedTask !== null &&
    selectedTask.taskId === selectedTaskId &&
    (selectedTask.meta.config.executionMode ?? 'workflow') === 'mesh';

  const stageAllowedRoles = useMemo<AgentRoleKey[]>(() => {
    if (activeTab === 'coordinator') return ['coordinator'];
    if (activeTab === 'stage1') return ['stage1_design'];
    if (activeTab === 'stage2') return ['stage2_leader', 'stage2_subagent'];
    return ['stage3_verify'];
  }, [activeTab]);

  const resolvedStage2Role = useMemo<'stage2_leader' | 'stage2_subagent'>(() => {
    if (stage2RolePinned) return stage2Role;
    const subRunning = sessions.some(
      (s) => s.role === 'stage2_subagent' && s.ownershipState === 'managed_running',
    );
    if (subRunning) return 'stage2_subagent';
    const leaderRunning = sessions.some(
      (s) => s.role === 'stage2_leader' && s.ownershipState === 'managed_running',
    );
    if (leaderRunning) return 'stage2_leader';
    if (sessions.some((s) => s.role === 'stage2_subagent')) return 'stage2_subagent';
    if (sessions.some((s) => s.role === 'stage2_leader')) return 'stage2_leader';
    return 'stage2_subagent';
  }, [sessions, stage2Role, stage2RolePinned]);

  const activeStageRole: AgentRoleKey = useMemo(() => {
    if (activeTab === 'coordinator') return 'coordinator';
    if (activeTab === 'stage1') return 'stage1_design';
    if (activeTab === 'stage2') return resolvedStage2Role;
    return 'stage3_verify';
  }, [activeTab, resolvedStage2Role]);

  // Determine the active session displayed in embedded StageAgentChat
  const activeStageSession = useMemo(() => {
    const roleSessions = sessions
      .filter((s) => s.role === activeStageRole)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    if (roleSessions.length === 0) return undefined;
    const pinnedId = selectedDispatchByRole[activeStageRole];
    if (pinnedId) {
      const matched = roleSessions.find((s) => s.dispatchId === pinnedId);
      if (matched) return matched;
    }
    const running = [...roleSessions].reverse().find((s) => s.ownershipState === 'managed_running');
    return running ?? roleSessions[roleSessions.length - 1];
  }, [sessions, activeStageRole, selectedDispatchByRole]);

  // Fetch initial transcript for activeStageSession whenever stage tab/role/session is active
  useEffect(() => {
    if (!activeStageSession || !selectedTaskId) return;
    const dispatchId = activeStageSession.dispatchId;
    if (loadedTranscriptsRef.current.has(dispatchId)) return;

    const client = clientRef.current;
    if (!client) return;

    loadedTranscriptsRef.current.add(dispatchId);
    setLoadingTranscriptId(dispatchId);

    void client
      .getSessionTranscript({
        taskId: selectedTaskId,
        dispatchId,
        afterIndex: 0,
      })
      .then((res) => {
        if (selectedTaskIdRef.current !== selectedTaskId) return;
        setTranscriptsByDispatch((prev) => ({
          ...prev,
          [dispatchId]: mergeTranscriptEntries(prev[dispatchId] ?? [], res.entries),
        }));
      })
      .catch(() => {
        loadedTranscriptsRef.current.delete(dispatchId);
      })
      .finally(() => {
        setLoadingTranscriptId((curr) => (curr === dispatchId ? null : curr));
      });
  }, [activeStageSession, selectedTaskId]);

  // Fetch transcripts for live mesh member sessions when a mesh project is selected
  useEffect(() => {
    if (!selectedTaskIsMesh || !selectedTaskId) return;
    const client = clientRef.current;
    if (!client) return;
    const meshSessions = sessions.filter((session) => isMeshSession(session));
    for (const session of meshSessions) {
      const dispatchId = session.dispatchId;
      if (loadedTranscriptsRef.current.has(dispatchId)) continue;
      loadedTranscriptsRef.current.add(dispatchId);
      void client
        .getSessionTranscript({
          taskId: selectedTaskId,
          dispatchId,
          afterIndex: 0,
        })
        .then((res) => {
          if (selectedTaskIdRef.current !== selectedTaskId) return;
          setTranscriptsByDispatch((prev) => ({
            ...prev,
            [dispatchId]: mergeTranscriptEntries(prev[dispatchId] ?? [], res.entries),
          }));
        })
        .catch(() => {
          loadedTranscriptsRef.current.delete(dispatchId);
        });
    }
  }, [selectedTaskIsMesh, selectedTaskId, sessions]);

  const handleChangeDaemonUrl = (newUrl: string) => {
    const cleaned = newUrl.trim();
    if (!cleaned) return;
    window.localStorage.setItem('multiops.daemonUrl', cleaned);
    setDaemonUrl(cleaned);
  };

  const withBusy = async <T,>(actionName: string, fn: () => Promise<T>): Promise<T> => {
    setErrorBanner(null);
    setBusyAction(actionName);
    try {
      return await fn();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
      throw err;
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreateTask = async (params: TaskCreateParams) => {
    const client = clientRef.current!;
    const created = await withBusy('task:create', () => client.createTask(params));
    await refreshGlobalState();
    setSelectedTaskId(created.taskId);
    setActiveTab('stage1');
  };

  const handleMeshPost = async (payload: MeshComposerPayload): Promise<void> => {
    if (!selectedTaskId) return;
    const projectId = selectedTaskId;
    const client = clientRef.current!;
    const params: MeshPostParams = {
      projectId,
      channel: payload.channel,
      body: payload.body,
      ...(payload.subject ? { subject: payload.subject } : {}),
      ...(payload.replyToMessageId ? { replyToMessageId: payload.replyToMessageId } : {}),
      ...(payload.channel === 'direct' ? { to: payload.to } : {}),
    };
    await withBusy('mesh:post', () => client.meshPost(params));
    await refreshMeshSnapshot(projectId).catch(() => undefined);
  };

  const handleMeshSpawn = async (input: MeshSpawnInput): Promise<void> => {
    if (!selectedTaskId) return;
    const projectId = selectedTaskId;
    const client = clientRef.current!;
    await withBusy('mesh:spawn', () =>
      client.meshSpawnMember({
        projectId,
        agentId: input.agentId,
        roleSummary: input.roleSummary,
        brief: input.brief,
        ...(input.harnessPresetId ? { harnessPresetId: input.harnessPresetId } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
        ...(input.branchId ? { branchId: input.branchId } : {}),
        ...(input.roleProfile ? { roleProfile: input.roleProfile } : {}),
        ...(input.workspaceMode ? { workspaceMode: input.workspaceMode } : {}),
        ...(input.permissions ? { permissions: input.permissions } : {}),
      }),
    );
    await refreshMeshSnapshot(projectId).catch(() => undefined);
    if (selectedTaskIdRef.current === projectId) {
      setMeshView({ kind: 'member', agentId: input.agentId });
    }
  };

  const handleMeshStop = async (agentId: string): Promise<void> => {
    if (!selectedTaskId) return;
    const projectId = selectedTaskId;
    const client = clientRef.current!;
    await withBusy('mesh:stop', () =>
      client.meshStopMember({ projectId, agentId, reason: '由用户停止' }),
    );
    await refreshMeshSnapshot(projectId).catch(() => undefined);
  };

  const handleMeshUpdateMember = async (
    agentId: string,
    update: MeshMemberConfigUpdate,
  ): Promise<void> => {
    if (!selectedTaskId) return;
    const projectId = selectedTaskId;
    const client = clientRef.current!;
    await withBusy('mesh:updateMember', () =>
      client.meshUpdateMember({
        projectId,
        agentId,
        ...(update.harnessPresetId ? { harnessPresetId: update.harnessPresetId } : {}),
        ...(update.model !== undefined ? { model: update.model } : {}),
        ...(update.reasoningEffort !== undefined
          ? { reasoningEffort: update.reasoningEffort }
          : {}),
      }),
    );
    await refreshMeshSnapshot(projectId).catch(() => undefined);
  };

  const handleMeshExtendRouter = async (additionalHops = 8): Promise<void> => {
    if (!selectedTaskId) return;
    const projectId = selectedTaskId;
    const client = clientRef.current!;
    await withBusy('mesh:extendRouter', () =>
      client.meshExtendRouter({
        projectId,
        additionalHops,
        reason: '用户点击继续 +8 跳',
      }),
    );
    await refreshMeshSnapshot(projectId).catch(() => undefined);
  };

  const handleMeshPause = async (): Promise<void> => {
    if (!selectedTaskId) return;
    const projectId = selectedTaskId;
    const client = clientRef.current!;
    await withBusy('mesh:pause', () => client.meshPause(projectId, '用户手动暂停'));
    await refreshMeshSnapshot(projectId).catch(() => undefined);
  };

  const handleMeshResume = async (): Promise<void> => {
    if (!selectedTaskId) return;
    const projectId = selectedTaskId;
    const client = clientRef.current!;
    await withBusy('mesh:resume', () => client.meshResume(projectId));
    await refreshMeshSnapshot(projectId).catch(() => undefined);
  };

  const handleMeshRefresh = () => {
    if (!selectedTaskId) return;
    void refreshMeshSnapshot(selectedTaskId).catch((err) => {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    });
  };

  const startStage1RunInBackground = (requirementPrompt?: string) => {
    if (!selectedTaskId) return;
    const taskId = selectedTaskId;
    const client = clientRef.current!;
    setSelectedDispatchByRole((prev) => ({ ...prev, stage1_design: undefined }));
    void client
      .runStage1({
        taskId,
        ...(requirementPrompt?.trim()
          ? { requirementPrompt: requirementPrompt.trim() }
          : {}),
      })
      .then(async () => {
        if (selectedTaskIdRef.current === taskId) {
          await loadTaskDetails(taskId, true);
        }
        await refreshGlobalState();
      })
      .catch((err) => {
        if (selectedTaskIdRef.current === taskId) {
          setErrorBanner(err instanceof Error ? err.message : String(err));
        }
      });
  };

  const startStage1ReviseInBackground = (feedback: string) => {
    if (!selectedTaskId) return;
    const taskId = selectedTaskId;
    const client = clientRef.current!;
    setSelectedDispatchByRole((prev) => ({ ...prev, stage1_design: undefined }));
    void client
      .reviseStage1({ taskId, feedback })
      .then(async () => {
        if (selectedTaskIdRef.current === taskId) {
          await loadTaskDetails(taskId, true);
        }
      })
      .catch((err) => {
        if (selectedTaskIdRef.current === taskId) {
          setErrorBanner(err instanceof Error ? err.message : String(err));
        }
      });
  };

  const handleFreezeStage1 = async () => {
    if (!selectedTaskId) return;
    const client = clientRef.current!;
    await withBusy('stage1:freeze', () => client.freezeStage1({ taskId: selectedTaskId }));
    await loadTaskDetails(selectedTaskId, true);
    await refreshGlobalState();
  };

  const handleReopenStage1 = async (feedback?: string) => {
    if (!selectedTaskId) return;
    const taskId = selectedTaskId;
    const client = clientRef.current!;
    await withBusy('stage1:reopen', () => client.reopenStage1({ taskId }));
    setActiveTab('stage1');
    setSelectedDispatchByRole((prev) => ({ ...prev, stage1_design: undefined }));
    await loadTaskDetails(taskId, true);
    await refreshGlobalState();
    if (feedback?.trim()) {
      startStage1ReviseInBackground(feedback.trim());
    }
  };

  const handleRunTask = async () => {
    if (!selectedTaskId) return;
    const client = clientRef.current!;
    await withBusy('task:run', () => client.runTask({ taskId: selectedTaskId }));
    setActiveTab('stage2');
    setStage2Role('stage2_subagent');
    setStage2RolePinned(true);
    setSelectedDispatchByRole((prev) => ({ ...prev, stage2_subagent: undefined }));
    await loadTaskDetails(selectedTaskId, true);
    await refreshGlobalState();
  };

  const handleRecoverTask = async (autoResume: boolean) => {
    if (!selectedTaskId) return undefined;
    const client = clientRef.current!;
    const res = await withBusy('task:recover', () =>
      client.recoverTask(selectedTaskId, autoResume),
    );
    await loadTaskDetails(selectedTaskId, true);
    await refreshGlobalState();
    return res;
  };

  const handleSteerTask = async (instruction: string, branchId?: string) => {
    if (!selectedTaskId) return;
    const client = clientRef.current!;
    await withBusy('task:steer', () =>
      client.steerTask({
        taskId: selectedTaskId,
        instruction,
        ...(branchId ? { branchId } : {}),
      }),
    );
  };

  const handleRespondAssistance = async (params: HumanRespondAssistanceParams) => {
    const client = clientRef.current!;
    await withBusy('human:respond', () => client.respondAssistance(params));
    setAssistanceQueue((prev) => prev.filter((r) => r.requestId !== params.requestId));
  };

  const handleRequestCoordinatorBriefing = async (question?: string): Promise<string> => {
    if (!selectedTaskId) return '请先选择任务。';
    const client = clientRef.current!;
    const res = await withBusy('coordinator:brief', () =>
      client.requestCoordinatorBriefing(selectedTaskId, question),
    );
    setBriefings((prev) => mergeBriefings(prev, [res.briefing]));
    const reply = [res.briefing.headline, res.briefing.summaryMarkdown]
      .map((part) => part?.trim())
      .filter((part): part is string => Boolean(part))
      .join('\n\n');
    return reply || '已生成总控汇总简报。';
  };

  const reopenStage1FromStage1Chat = async (text: string): Promise<string> => {
    const feedback = extractStage1RevisionFeedback(text);
    const shouldRevise = !STAGE1_EDIT_CHAT_RE.test(text) || feedback.length > 0;
    const reviseFeedback = shouldRevise ? feedback : '';
    await handleReopenStage1(reviseFeedback || undefined);
    return reviseFeedback
      ? '已重新打开 Stage 1（旧 Stage 2/3 产物已归档），正在按你的意见修订规格草案。完成后请核对并重新冻结。'
      : '已重新打开 Stage 1（旧 Stage 2/3 产物已归档）。请在下方输入具体修订意见，完成后重新冻结规格。';
  };

  const handleStage1ChatSubmit = async (message: string): Promise<string> => {
    if (!selectedTask) return '请先选择任务。';
    const state = selectedTask.checkpoint.state;
    const text = message.trim();
    const requirement = selectedTask.meta.requirementPrompt.trim();

    if (state !== 'S1_SPEC_DESIGNING') {
      if (state === 'S2_SPEC_FROZEN' && START_CHAT_RE.test(text)) {
        await handleRunTask();
        return '已启动演进流程，正在进入阶段 2。可在「演进对比」中继续与 Agent 对话。';
      }
      if (state === 'S4_INTERRUPTED') {
        if (!QUESTION_CHAT_RE.test(text) && !START_CHAT_RE.test(text)) {
          return reopenStage1FromStage1Chat(text);
        }
        if (QUESTION_CHAT_RE.test(text) && !START_CHAT_RE.test(text)) {
          return '任务处于中断状态（S4_INTERRUPTED）。发送「继续」恢复演进；或说明规格修改点，我会重新打开 Stage 1 修订。';
        }
        const res = await handleRecoverTask(true);
        if (!res) return '恢复失败：未选择任务。';
        if (res.resumed) {
          return `已从断点恢复到 ${res.recoveredToState} 并继续演进流程。`;
        }
        return res.recoveredToState === 'S1_SPEC_DESIGNING'
          ? '已恢复到 S1_SPEC_DESIGNING，请到「规格契约」继续对话。'
          : `已恢复到 ${res.recoveredToState}。`;
      }
      if (
        state === 'S2_SPEC_FROZEN' ||
        state === 'S3_SELF_ITERATING' ||
        state === 'S5_REJECTED_REWORK' ||
        state === 'S6_VERIFYING'
      ) {
        if (START_CHAT_RE.test(text)) {
          if (state === 'S2_SPEC_FROZEN' || !selectedTask.isActive) {
            await handleRunTask();
            if (!PURE_START_CHAT_RE.test(text)) {
              await handleSteerTask(text).catch(() => undefined);
            }
            return '已启动演进流程，可在下方对话中继续下发调整指令。';
          }
          return '演进流程正在运行中；如需修改规格，请直接说明规格修改点，我会重新打开 Stage 1。';
        }
        if (!QUESTION_CHAT_RE.test(text)) {
          return reopenStage1FromStage1Chat(text);
        }
        return `当前任务处于 ${state}。发送「开始/继续」恢复演进；或说明规格修改点，我会重新打开 Stage 1 修订。`;
      }
      if (
        state !== 'S7_DELIVERED' &&
        state !== 'S8_BUDGET_STOP' &&
        state !== 'S9_FAILED' &&
        !QUESTION_CHAT_RE.test(text)
      ) {
        return reopenStage1FromStage1Chat(text);
      }
      return `当前任务处于 ${state}，Stage 1 规格设计阶段已结束。`;
    }

    if (isFreezeChatMessage(text)) {
      if (!selectedTask.stage1Draft) {
        return '当前尚未生成规格草案，无法冻结。请直接发送算子需求与数学规格描述，我会开始 Stage 1 设计。';
      }
      await handleFreezeStage1();
      return '规格契约已冻结，任务进入 S2_SPEC_FROZEN。可在「演进对比」中继续对话启动演进。';
    }

    if (REGENERATE_CHAT_RE.test(text)) {
      if (!requirement) {
        return '还没有可用的算子需求描述，请直接发送需求，我会开始 Stage 1 设计。';
      }
      startStage1RunInBackground(requirement);
      return '已开始重新生成规格草案。完成后可继续对话修订，或发送「冻结规格」。';
    }

    if (!selectedTask.stage1Draft) {
      const prompt = PURE_START_CHAT_RE.test(text)
        ? requirement
        : stripStartPrefix(text) || requirement;
      if (!prompt) {
        return '请描述算子需求与数学规格（数学公式、精度、形状与边界约束），我会据此开始 Stage 1 设计。';
      }
      startStage1RunInBackground(prompt);
      return '已收到需求，正在启动 Stage 1 设计并生成规格草案。生成后可继续对话修订，或发送「冻结规格」冻结契约。';
    }

    if (QUESTION_CHAT_RE.test(text)) {
      return '可直接发送修改意见来修订规格草案；发送「冻结规格」即可冻结契约。';
    }
    startStage1ReviseInBackground(text);
    return '已收到修订意见，正在更新规格草案。完成后可继续对话修订，或发送「冻结规格」。';
  };

  const handleStage2ChatSubmit = async (message: string): Promise<string> => {
    if (!selectedTask) return '请先选择任务。';
    const state = selectedTask.checkpoint.state;
    const text = message.trim();

    if (state === 'S4_INTERRUPTED') {
      if (QUESTION_CHAT_RE.test(text) && !START_CHAT_RE.test(text)) {
        return '任务处于中断状态（S4_INTERRUPTED），发送「继续」即可从断点恢复并继续演进。';
      }
      const res = await handleRecoverTask(true);
      if (!res) return '恢复失败：未选择任务。';
      if (res.resumed) {
        return `已从断点恢复到 ${res.recoveredToState} 并继续演进流程。按 Esc 可停止当前 Agent。`;
      }
      return res.recoveredToState === 'S1_SPEC_DESIGNING'
        ? '已恢复到 S1_SPEC_DESIGNING，请到「规格契约」继续对话。'
        : `已恢复到 ${res.recoveredToState}。`;
    }

    if (
      state === 'S2_SPEC_FROZEN' ||
      state === 'S3_SELF_ITERATING' ||
      state === 'S5_REJECTED_REWORK' ||
      state === 'S6_VERIFYING'
    ) {
      if (!selectedTask.isActive) {
        if (QUESTION_CHAT_RE.test(text) && !START_CHAT_RE.test(text)) {
          return `任务当前处于 ${state}，发送「开始」或「继续」即可启动演进流程。`;
        }
        await handleRunTask();
        if (!PURE_START_CHAT_RE.test(text)) {
          await handleSteerTask(text).catch(() => undefined);
        }
        return '已启动演进流程。可在下方对话中继续下发调整指令，按 Esc 停止当前 Agent。';
      }
      await handleSteerTask(text);
      return '已将调整指令下发给当前演进流程。';
    }

    if (selectedTask.isActive) {
      await handleSteerTask(text);
      return '已将调整指令下发给当前演进流程。';
    }

    return `任务已处于 ${state}，无法继续启动演进；可在「总控」中提问或查看交付结果。`;
  };

  const handleSendSessionMessage = async (dispatchId: string, message: string) => {
    const client = clientRef.current!;
    const res = await client.sendSessionMessage({
      ...(selectedTaskId ? { taskId: selectedTaskId } : {}),
      dispatchId,
      message,
    });
    setSessions((prev) => prev.map((s) => (s.dispatchId === dispatchId ? res.session : s)));
    if (res.mode === 'control_command' && selectedTaskId) {
      void loadTaskDetails(selectedTaskId, true).catch(() => undefined);
      void refreshGlobalState().catch(() => undefined);
    }
  };

  const handleCommsList = useCallback(
    (taskId: string, afterSeq = 0): Promise<{ messages: AgentCommsMessage[] }> =>
      clientRef.current!.listAgentComms(taskId, afterSeq),
    [],
  );

  const handleCommsSend = useCallback(
    (params: {
      taskId: string;
      toRole: string;
      kind?: AgentCommsKind;
      subject: string;
      body: string;
      branchId?: string;
      replyToId?: string;
    }): Promise<{ message: AgentCommsMessage }> => clientRef.current!.sendAgentComms(params),
    [],
  );

  const handleCollaborationSnapshot = useCallback(
    (params: TaskCollaborationSnapshotParams): Promise<TaskCollaborationSnapshotResult> =>
      clientRef.current!.collaborationSnapshot(params),
    [],
  );

  const handleCollaborationArtifact = useCallback(
    (params: TaskCollaborationArtifactParams): Promise<TaskCollaborationArtifactResult> =>
      clientRef.current!.collaborationArtifact(params),
    [],
  );

  const handleCollaborationInteractions = useCallback(
    (params: TaskCollaborationInteractionsParams): Promise<TaskCollaborationInteractionsResult> =>
      clientRef.current!.collaborationInteractions(params),
    [],
  );

  const handleCollaborationAnswerQuestion = useCallback(
    (
      params: TaskCollaborationAnswerQuestionParams,
    ): Promise<TaskCollaborationAnswerQuestionResult> =>
      clientRef.current!.collaborationAnswerQuestion(params),
    [],
  );

  const handleCollaborationResolveGate = useCallback(
    (params: TaskCollaborationResolveGateParams): Promise<TaskCollaborationResolveGateResult> =>
      clientRef.current!.collaborationResolveGate(params),
    [],
  );

  const handleCollaborationPostSteering = useCallback(
    (params: TaskCollaborationPostSteeringParams): Promise<TaskCollaborationPostSteeringResult> =>
      clientRef.current!.collaborationPostSteering(params),
    [],
  );

  const subscribeCollaborationEvents = useCallback(
    (listener: (params: EventCollaborationNotificationParams) => void): (() => void) => {
      const client = clientRef.current;
      if (!client) return () => undefined;
      return client.onNotification((notif) => {
        if (notif.method === NOTIFICATION_METHODS.EVENT_COLLABORATION) {
          listener(notif.params);
        }
      });
    },
    [],
  );

  const handleUpdateRoleBinding = async (params: {
    role: AgentRoleKey;
    model?: string;
    reasoningEffort?: string;
  }) => {
    if (!selectedTaskId) return;
    const client = clientRef.current;
    if (!client) return;
    const res = await client.updateRoleBinding({
      taskId: selectedTaskId,
      role: params.role,
      ...(params.model !== undefined ? { model: params.model } : {}),
      ...(params.reasoningEffort !== undefined
        ? { reasoningEffort: params.reasoningEffort }
        : {}),
    });
    setSelectedTask((prev) =>
      prev && prev.taskId === selectedTaskId ? { ...prev, meta: res.meta } : prev,
    );
  };

  const handleAbortSession = async (dispatchId: string) => {
    const client = clientRef.current!;
    const res = await client.abortSession({ dispatchId });
    setSessions((prev) => prev.map((s) => (s.dispatchId === dispatchId ? res.session : s)));
  };

  const handleRespondSessionRequest = async (
    dispatchId: string,
    requestId: string,
    answer: unknown,
  ) => {
    const client = clientRef.current!;
    await client.respondSessionRequest({ dispatchId, requestId, answer });
  };

  const handleHandoffToUser = async (dispatchId: string) => {
    const client = clientRef.current!;
    const res = await client.handoffSessionToUser(dispatchId);
    setSessions((prev) => prev.map((s) => (s.dispatchId === dispatchId ? res.session : s)));
    return res;
  };

  const handleReclaimFromUser = async (dispatchId: string) => {
    const client = clientRef.current!;
    const res = await client.reclaimSessionFromUser(dispatchId);
    setSessions((prev) => prev.map((s) => (s.dispatchId === dispatchId ? res.session : s)));
  };

  const handleChangeDrawerWidth = useCallback((nextWidth: number) => {
    const clamped = Math.min(MAX_DRAWER_WIDTH, Math.max(MIN_DRAWER_WIDTH, Math.round(nextWidth)));
    setDrawerWidth(clamped);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('multiops.drawerWidth', String(clamped));
    }
  }, []);

  const handleMainSplitMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const container = mainSplitRef.current;
    if (!container) return;
    setDraggingMainSplit(true);

    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMouseMove = (moveEvent: MouseEvent) => {
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct = ((moveEvent.clientX - rect.left) / rect.width) * 100;
      const clamped = Math.min(72, Math.max(28, Math.round(pct * 10) / 10));
      setMainSplitPct(clamped);
      if (typeof window !== 'undefined') {
        window.localStorage.setItem('multiops.mainSplitPct', String(clamped));
      }
    };

    const onMouseUp = () => {
      setDraggingMainSplit(false);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  }, []);

  const handleStageVSplitMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const container = stageBodyRef.current;
    if (!container) return;
    setDraggingStageSplit(true);

    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';

    const onMouseMove = (moveEvent: MouseEvent) => {
      const rect = container.getBoundingClientRect();
      if (rect.height <= 0) return;
      const pct = ((moveEvent.clientY - rect.top) / rect.height) * 100;
      const clamped = Math.min(75, Math.max(18, Math.round(pct * 10) / 10));
      setStageOverviewCollapsed(false);
      setStageOverviewPct(clamped);
      if (typeof window !== 'undefined') {
        window.localStorage.setItem('multiops.stageOverviewPct', String(clamped));
      }
    };

    const onMouseUp = () => {
      setDraggingStageSplit(false);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  }, []);

  const handleOpenFile = useCallback(
    async (relPath: string) => {
      if (!selectedTaskId || !clientRef.current) return;
      const tabId = `file:${relPath}`;
      const baseName = relPath.split('/').pop() ?? relPath;
      const readOnlyLabel = relPath.startsWith('frozen/')
        ? '只读 (frozen)'
        : relPath.startsWith('delivery/')
          ? '只读 (delivery)'
          : relPath.startsWith('stage2/branches/')
            ? undefined
            : '只读';

      setActiveCodeTabId(tabId);
      setCodeOverlayOpen(true);

      const existing = codeTabs.find((t) => t.id === tabId);
      if (
        existing &&
        !existing.loading &&
        !existing.error &&
        (existing.isEditing || existing.draftContent !== existing.content)
      ) {
        return;
      }

      setCodeTabs((prev) => {
        const current = prev.find((t) => t.id === tabId);
        const placeholder: CodeWorkbenchTab = current
          ? { ...current, loading: !current.content, error: undefined }
          : {
              id: tabId,
              title: baseName,
              relPath,
              language: inferCodeLanguage(relPath),
              viewMode: 'source',
              loading: true,
              readOnly: !relPath.startsWith('stage2/branches/'),
              ...(readOnlyLabel ? { readOnlyLabel } : {}),
            };
        if (current) {
          return prev.map((t) => (t.id === tabId ? placeholder : t));
        }
        return [...prev, placeholder];
      });

      const taskIdAtCall = selectedTaskId;
      try {
        const res = await clientRef.current.readTaskFile({ taskId: taskIdAtCall, relPath });
        if (selectedTaskIdRef.current !== taskIdAtCall) return;
        setCodeTabs((prev) =>
          prev.map((t) =>
            t.id === tabId
              ? {
                  ...t,
                  loading: false,
                  error: undefined,
                  content: res.content,
                  draftContent: res.content,
                  language: res.language,
                  readOnly: res.readOnly,
                  readOnlyLabel: res.readOnly ? readOnlyLabel ?? '只读' : undefined,
                  totalBytes: res.totalBytes,
                  lineCount: res.lineCount,
                  truncated: res.truncated,
                  isBinary: res.isBinary,
                }
              : t,
          ),
        );
      } catch (err) {
        if (selectedTaskIdRef.current !== taskIdAtCall) return;
        setCodeTabs((prev) =>
          prev.map((t) =>
            t.id === tabId
              ? {
                  ...t,
                  loading: false,
                  error: err instanceof Error ? err.message : String(err),
                }
              : t,
          ),
        );
      }
    },
    [codeTabs, selectedTaskId],
  );

  const handleOpenDiffFile = useCallback(
    async (req: OpenDiffFileRequest) => {
      if (!selectedTaskId || !clientRef.current) return;
      const tabId = `diff:${req.mode}:${req.baseRef}:${req.targetRef ?? req.branchId ?? ''}:${req.filePath}`;
      const baseName = req.filePath.split('/').pop() ?? req.filePath;
      const worktreeRelPath =
        req.mode === 'worktree' && req.branchId
          ? `stage2/branches/${req.branchId}/${req.filePath}`
          : undefined;

      setActiveCodeTabId(tabId);
      setCodeOverlayOpen(true);

      setCodeTabs((prev) => {
        const existing = prev.find((t) => t.id === tabId);
        const defaultDiffMode: CodeTabViewMode = codeMaximized ? 'split' : 'unified';
        const resolvedViewMode: CodeTabViewMode =
          existing?.userOverrodeViewMode
            ? existing.viewMode
            : defaultDiffMode;
        const placeholder: CodeWorkbenchTab = {
          id: tabId,
          title: baseName,
          ...(worktreeRelPath ? { relPath: worktreeRelPath } : {}),
          language: inferCodeLanguage(req.filePath),
          viewMode: resolvedViewMode,
          ...(existing?.userOverrodeViewMode ? { userOverrodeViewMode: true } : {}),
          loading: true,
          readOnly: req.mode !== 'worktree',
          readOnlyLabel: req.mode === 'refs' ? '只读 (候选对比)' : undefined,
          diffContext: {
            mode: req.mode,
            ...(req.branchId ? { branchId: req.branchId } : {}),
            baseRef: req.baseRef,
            ...(req.targetRef ? { targetRef: req.targetRef } : {}),
            filePath: req.filePath,
          },
        };
        if (existing) {
          return prev.map((t) => (t.id === tabId ? { ...t, ...placeholder } : t));
        }
        return [...prev, placeholder];
      });

      const taskIdAtCall = selectedTaskId;
      try {
        const res = await clientRef.current.getStage2FileDiff({
          taskId: taskIdAtCall,
          ...(req.mode === 'worktree' && req.branchId ? { branchId: req.branchId } : {}),
          baseRef: req.baseRef,
          ...(req.targetRef ? { targetRef: req.targetRef } : {}),
          filePath: req.filePath,
        });
        if (selectedTaskIdRef.current !== taskIdAtCall) return;
        const fd = res.fileDiff;
        const text = fd ? fd.modifiedContent || fd.originalContent : '';
        setCodeTabs((prev) =>
          prev.map((t) =>
            t.id === tabId
              ? {
                  ...t,
                  loading: false,
                  error: fd ? undefined : '未找到该文件的 Diff 内容',
                  diffData: fd,
                  content: text,
                  draftContent: text,
                  isBinary: fd?.isBinary ?? false,
                  truncated: fd?.truncated ?? false,
                  lineCount: text ? text.split(/\r?\n/).length : 0,
                }
              : t,
          ),
        );
      } catch (err) {
        if (selectedTaskIdRef.current !== taskIdAtCall) return;
        setCodeTabs((prev) =>
          prev.map((t) =>
            t.id === tabId
              ? {
                  ...t,
                  loading: false,
                  error: err instanceof Error ? err.message : String(err),
                }
              : t,
          ),
        );
      }
    },
    [codeMaximized, selectedTaskId],
  );

  const handleCloseCodeTab = useCallback(
    (tabId: string) => {
      setCodeTabs((prev) => {
        const idx = prev.findIndex((t) => t.id === tabId);
        if (idx === -1) return prev;
        const next = prev.filter((t) => t.id !== tabId);
        if (activeCodeTabId === tabId) {
          const fallback = next[Math.min(idx, next.length - 1)];
          setActiveCodeTabId(fallback?.id);
          if (next.length === 0) {
            setCodeOverlayOpen(false);
            setCodeMaximized(false);
          }
        }
        return next;
      });
    },
    [activeCodeTabId],
  );

  const handleSaveCodeTab = useCallback(
    async (tabId: string) => {
      if (!selectedTaskId || !clientRef.current) return;
      const target = codeTabs.find((t) => t.id === tabId);
      if (!target || !target.relPath || target.readOnly) return;
      const nextContent = target.draftContent ?? target.content ?? '';

      setCodeTabs((prev) => prev.map((t) => (t.id === tabId ? { ...t, saving: true } : t)));
      try {
        const res = await clientRef.current.writeTaskFile({
          taskId: selectedTaskId,
          relPath: target.relPath,
          content: nextContent,
        });
        setCodeTabs((prev) =>
          prev.map((t) =>
            t.id === tabId
              ? {
                  ...t,
                  saving: false,
                  content: nextContent,
                  draftContent: nextContent,
                  totalBytes: res.sizeBytes,
                  lineCount: res.lineCount,
                }
              : t,
          ),
        );
        setFsRefreshToken((t) => t + 1);
      } catch (err) {
        setCodeTabs((prev) => prev.map((t) => (t.id === tabId ? { ...t, saving: false } : t)));
        setErrorBanner(err instanceof Error ? err.message : String(err));
      }
    },
    [codeTabs, selectedTaskId],
  );

  const handleToggleMaximizeCode = useCallback(() => {
    setCodeMaximized((prev) => {
      const next = !prev;
      setCodeTabs((tabs) =>
        tabs.map((t) => {
          if (!t.diffData || t.userOverrodeViewMode) return t;
          return { ...t, viewMode: next ? 'split' : 'unified' };
        }),
      );
      return next;
    });
  }, []);

  const handleSendBatchComments = useCallback(async () => {
    if (!selectedTaskId || !clientRef.current || reviewComments.length === 0) return;

    const lines: string[] = [
      '请处理以下行级代码审查批注，逐项完成修改并复测验证：',
      '',
    ];
    reviewComments.forEach((c, idx) => {
      const sideLabel = c.side === 'old' ? ' (原文件)' : c.side === 'new' ? ' (新文件)' : '';
      lines.push(`${idx + 1}. **${c.filePath}:${c.line}**${sideLabel}`);
      if (c.codeLine.trim()) {
        lines.push(`   代码上下文：\`${c.codeLine.trim()}\``);
      }
      lines.push(`   批注意见：${c.comment}`);
      lines.push('');
    });
    const prompt = lines.join('\n').trim();

    // Choose best available session (prefer stage2_subagent -> stage2_leader -> stage1_design -> coordinator -> stage3_verify)
    const rolePriority: AgentRoleKey[] = [
      'stage2_subagent',
      'stage2_leader',
      'stage1_design',
      'coordinator',
      'stage3_verify',
    ];
    let targetSession: ManagedSessionRecord | undefined;
    for (const role of rolePriority) {
      const candidates = sessions
        .filter((s) => s.role === role && s.ownershipState !== 'closed')
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      const running = [...candidates].reverse().find((s) => s.ownershipState === 'managed_running');
      if (running ?? candidates[candidates.length - 1]) {
        targetSession = running ?? candidates[candidates.length - 1];
        break;
      }
    }

    const roleToTab: Record<AgentRoleKey, WorkbenchTab> = {
      coordinator: 'coordinator',
      stage1_design: 'stage1',
      stage2_leader: 'stage2',
      stage2_subagent: 'stage2',
      stage3_verify: 'stage3',
    };

    setSendingReviews(true);
    setErrorBanner(null);
    try {
      if (targetSession) {
        const res = await clientRef.current.sendSessionMessage({
          taskId: selectedTaskId,
          dispatchId: targetSession.dispatchId,
          message: prompt,
        });
        setSessions((prev) =>
          prev.map((s) => (s.dispatchId === targetSession!.dispatchId ? res.session : s)),
        );
        const targetRole = targetSession.role as AgentRoleKey;
        setActiveTab(roleToTab[targetRole]);
        if (targetRole === 'stage2_leader' || targetRole === 'stage2_subagent') {
          setStage2Role(targetRole);
          setStage2RolePinned(true);
        }
        setSelectedDispatchByRole((prev) => ({
          ...prev,
          [targetRole]: targetSession!.dispatchId,
        }));
      } else if (selectedTask?.isActive) {
        await clientRef.current.steerTask({
          taskId: selectedTaskId,
          instruction: prompt,
        });
        setActiveTab('stage2');
        setStage2Role('stage2_subagent');
        setStage2RolePinned(true);
      } else {
        throw new Error('当前任务暂无活跃或可恢复的 Agent 会话，请先启动对应阶段。');
      }

      setReviewComments([]);
      // Ensure split view is visible so user sees the target Agent receive & respond immediately
      setCodeMaximized(false);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setSendingReviews(false);
    }
  }, [reviewComments, selectedTask?.isActive, selectedTaskId, sessions]);

  const activeCodeTab = useMemo(
    () => codeTabs.find((t) => t.id === activeCodeTabId) ?? codeTabs[0],
    [activeCodeTabId, codeTabs],
  );

  const isCodePaneVisible = codeOverlayOpen && codeTabs.length > 0;

  const stage1FallbackPlaceholder = !selectedTask
    ? '选择任务后即可开始对话'
    : selectedTask.checkpoint.state === 'S1_SPEC_DESIGNING'
      ? selectedTask.stage1Draft
        ? '输入修订意见，或发送「冻结规格」确认冻结...'
        : '粘贴算子需求与数学规格，直接开始 Stage 1 设计...'
      : selectedTask.checkpoint.state === 'S2_SPEC_FROZEN'
        ? '发送「开始」启动演进；或说明规格修改点（自动回到 Stage 1 修订）...'
        : selectedTask.checkpoint.state === 'S4_INTERRUPTED'
          ? '发送「继续」恢复演进；或说明规格修改点重新打开 Stage 1...'
          : '发送「开始/继续」恢复演进；或说明规格修改点重新打开 Stage 1...';

  const stage2FallbackPlaceholder = !selectedTask
    ? '选择任务后即可开始对话'
    : selectedTask.checkpoint.state === 'S4_INTERRUPTED'
      ? '发送「继续」从断点恢复并继续演进...'
      : selectedTask.isActive
        ? '向 Agent 发送实时调整指令...'
        : selectedTask.checkpoint.state === 'S2_SPEC_FROZEN'
          ? '发送「开始」或调整指令启动演进...'
          : '发送「继续」或调整指令恢复演进...';

  const chatFallbackSubmit: StageAgentChatFallbackSubmit | undefined =
    activeTab === 'coordinator'
      ? {
          placeholder: '向总控提问或请求汇总当前算子状态...',
          busy: busyAction === 'coordinator:brief',
          onSubmit: (q) => handleRequestCoordinatorBriefing(q),
        }
      : activeTab === 'stage1'
        ? {
            placeholder: stage1FallbackPlaceholder,
            onSubmit: (q) => handleStage1ChatSubmit(q),
          }
        : activeTab === 'stage2'
          ? {
              placeholder: stage2FallbackPlaceholder,
              onSubmit: (q) => handleStage2ChatSubmit(q),
            }
          : activeTab === 'stage3'
            ? {
                placeholder: '向总控询问复验与交付状态...',
                busy: busyAction === 'coordinator:brief',
                onSubmit: (q) => handleRequestCoordinatorBriefing(q),
              }
            : undefined;

  return (
    <div className="app-shell">
      <TopBar
        daemonUrl={daemonUrl}
        connectionState={connectionState}
        systemHealth={systemHealth}
        systemInfo={systemInfo}
        selectedTask={selectedTask}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={() => setSidebarOpen((v) => !v)}
        drawerOpen={drawerOpen}
        drawerTab={drawerTab}
        onToggleDrawer={() => setDrawerOpen((v) => !v)}
        onSelectDrawerTab={(tab) => {
          setDrawerTab(tab);
          setDrawerOpen(true);
        }}
        onChangeDaemonUrl={handleChangeDaemonUrl}
        onRefresh={() => {
          void refreshGlobalState();
          if (selectedTaskId) void loadTaskDetails(selectedTaskId, true);
          setFsRefreshToken((t) => t + 1);
          setCommsRefreshToken((t) => t + 1);
        }}
      />

      <div
        className={`workspace-body ${drawerOpen ? 'with-drawer' : ''}`}
        style={{
          gridTemplateColumns: `${sidebarOpen ? '184px ' : ''}minmax(0, 1fr)${drawerOpen ? ` ${drawerWidth}px` : ''}`,
        }}
      >
        {sidebarOpen && (
          <TaskSidebar
            tasks={tasks}
            selectedTaskId={selectedTaskId}
            onSelectTask={setSelectedTaskId}
            onOpenCreateModal={openCreateModal}
            meshSelected={selectedTaskIsMesh}
            meshSnapshot={selectedTaskIsMesh ? meshSnapshot : undefined}
            meshView={meshView}
            onSelectMeshView={setMeshView}
            onOpenSpawnModal={() => setMeshSpawnModalOpen(true)}
            onPauseMesh={handleMeshPause}
            onResumeMesh={handleMeshResume}
            meshBusy={busyAction?.startsWith('mesh:') ?? false}
          />
        )}

        <main className="main-pane">
          {errorBanner && (
            <div className="error-strip">
              <span>{errorBanner}</span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setErrorBanner(null)}
              >
                忽略
              </button>
            </div>
          )}

          {!selectedTask ? (
            <div className="empty-workbench">
              <div className="empty-workbench-inner">
                <h2>MultiOps 算子工作台</h2>
                <p>选择左侧已有任务，或新建任务开始规格设计、双循环演进与门禁交付。</p>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={openCreateModal}
                >
                  + 新建任务
                </button>
              </div>
            </div>
          ) : (
            <div
              ref={mainSplitRef}
              className={`main-split-container ${isCodePaneVisible ? (codeMaximized ? 'code-maximized' : 'split-active') : ''}`}
            >
              {/* Middle-Left: Stage Tabs + Stage Overview + Embedded Live Agent Chat */}
              <div
                className="main-split-left"
                style={
                  isCodePaneVisible && !codeMaximized
                    ? { width: `${mainSplitPct}%` }
                    : isCodePaneVisible && codeMaximized
                      ? { display: 'none' }
                      : undefined
                }
              >
                {selectedTaskIsMesh ? (
                  <MeshWorkbench
                    task={selectedTask}
                    snapshot={meshSnapshot}
                    view={meshView}
                    onSelectView={setMeshView}
                    transcriptsByDispatch={transcriptsByDispatch}
                    onPostMessage={handleMeshPost}
                    onStopMember={handleMeshStop}
                    onPause={handleMeshPause}
                    onResume={handleMeshResume}
                    onRefresh={handleMeshRefresh}
                    systemInfo={systemInfo}
                    onUpdateMember={handleMeshUpdateMember}
                    onExtendRouter={handleMeshExtendRouter}
                    busy={busyAction?.startsWith('mesh:') ?? false}
                  />
                ) : (
                  <>
                <nav className="tabs-bar" aria-label="工作阶段切换">
                  <button
                    type="button"
                    className={`tab-btn ${activeTab === 'coordinator' ? 'active' : ''}`}
                    onClick={() => setActiveTab('coordinator')}
                  >
                    总控汇报
                  </button>
                  <button
                    type="button"
                    className={`tab-btn ${activeTab === 'stage1' ? 'active' : ''}`}
                    onClick={() => setActiveTab('stage1')}
                  >
                    规格契约
                  </button>
                  <button
                    type="button"
                    className={`tab-btn ${activeTab === 'stage2' ? 'active' : ''}`}
                    onClick={() => setActiveTab('stage2')}
                  >
                    演进对比
                  </button>
                  <button
                    type="button"
                    className={`tab-btn ${activeTab === 'stage3' ? 'active' : ''}`}
                    onClick={() => setActiveTab('stage3')}
                  >
                    复验交付
                  </button>

                  {!codeOverlayOpen && codeTabs.length > 0 && (
                    <button
                      type="button"
                      className="tab-code-resume-btn"
                      onClick={() => setCodeOverlayOpen(true)}
                      title="重新打开代码与 Diff 分栏区"
                    >
                      <Code2 size={12} />
                      <span>代码区 ({codeTabs.length})</span>
                    </button>
                  )}
                </nav>

                <div className="stage-split-body" ref={stageBodyRef}>
                  {!stageOverviewCollapsed && (
                    <div
                      className="stage-overview-scroll"
                      style={
                        activeTab === 'stage2' || activeTab === 'stage3'
                          ? { maxHeight: '55%' }
                          : { height: `${stageOverviewPct}%` }
                      }
                    >
                      {activeTab === 'coordinator' && (
                        <CoordinatorPanel
                          task={selectedTask}
                          briefings={briefings}
                          onNavigateTab={setActiveTab}
                        />
                      )}

                      {activeTab === 'stage1' && (
                        <Stage1SpecPanel
                          task={selectedTask}
                          onReopenStage1={() => {
                            void handleReopenStage1();
                          }}
                          reopening={busyAction === 'stage1:reopen'}
                        />
                      )}

                      {activeTab === 'stage2' && (
                        <>
                          <Stage2WorkbenchPanel
                            task={selectedTask}
                            branches={branches}
                            events={taskEvents}
                            stage2State={stage2State}
                          />
                          <AgentCommsPanel
                            taskId={selectedTask.taskId}
                            stageRevision={selectedTask.checkpoint.stageRevision}
                            refreshToken={commsRefreshToken}
                            onList={handleCommsList}
                            onSend={handleCommsSend}
                            collaboration={{
                              capability: systemInfo?.collaboration,
                              loadSnapshot: handleCollaborationSnapshot,
                              readArtifact: handleCollaborationArtifact,
                              loadInteractions: handleCollaborationInteractions,
                              answerQuestion: handleCollaborationAnswerQuestion,
                              resolveGate: handleCollaborationResolveGate,
                              postSteering: handleCollaborationPostSteering,
                              subscribeNotifications: subscribeCollaborationEvents,
                            }}
                          />
                        </>
                      )}

                      {activeTab === 'stage3' && (
                        <Stage3DeliveryPanel
                          task={selectedTask}
                          delivery={delivery}
                          busyAction={busyAction}
                          onExportDelivery={(targetDir, overwrite) =>
                            withBusy('delivery:export', () =>
                              clientRef.current!.exportDelivery({
                                taskId: selectedTask.taskId,
                                targetDir,
                                overwrite,
                              }),
                            )
                          }
                        />
                      )}
                    </div>
                  )}

                  {!stageOverviewCollapsed &&
                    activeTab !== 'stage2' &&
                    activeTab !== 'stage3' && (
                    <div
                      className={`stage-vsplit-handle ${draggingStageSplit ? 'dragging' : ''}`}
                      role="separator"
                      aria-orientation="horizontal"
                      aria-label="拖拽调整阶段内容与实时对话高度比例"
                      onMouseDown={handleStageVSplitMouseDown}
                    />
                  )}

                  <StageAgentChat
                    taskId={selectedTaskId}
                    allowedRoles={stageAllowedRoles}
                    roleBindings={selectedTask.meta.config.roleBindings}
                    detectedHarnesses={systemInfo?.detectedHarnesses ?? []}
                    sessions={sessions}
                    transcriptsByDispatch={transcriptsByDispatch}
                    loadingDispatchId={loadingTranscriptId}
                    selectedRole={activeStageRole}
                    selectedDispatchId={selectedDispatchByRole[activeStageRole]}
                    onSelectRole={(role) => {
                      if (role === 'stage2_leader' || role === 'stage2_subagent') {
                        setStage2Role(role);
                        setStage2RolePinned(true);
                      }
                    }}
                    onSelectDispatchId={(dispatchId) =>
                      setSelectedDispatchByRole((prev) => ({
                        ...prev,
                        [activeStageRole]: dispatchId,
                      }))
                    }
                    onSendMessage={handleSendSessionMessage}
                    onUpdateRoleBinding={handleUpdateRoleBinding}
                    onAbortSession={handleAbortSession}
                    onRespondRequest={handleRespondSessionRequest}
                    onHandoffToUser={handleHandoffToUser}
                    onReclaimFromUser={handleReclaimFromUser}
                    fallbackSubmit={chatFallbackSubmit}
                    overviewCollapsed={stageOverviewCollapsed}
                    onToggleOverviewCollapsed={() => setStageOverviewCollapsed((v) => !v)}
                  />
                </div>
                  </>
                )}
              </div>

              {/* 4px Vertical Splitter between Stage/Chat and Code/Diff */}
              {isCodePaneVisible && !codeMaximized && (
                <div
                  className={`main-split-handle ${draggingMainSplit ? 'dragging' : ''}`}
                  role="separator"
                  aria-orientation="vertical"
                  aria-label="拖拽调整阶段对话与代码分栏比例"
                  onMouseDown={handleMainSplitMouseDown}
                />
              )}

              {/* Middle-Right: Multi-tab Code & Diff Workbench */}
              {isCodePaneVisible && (
                <div className="main-split-right">
                  <CodeWorkbenchOverlay
                    tabs={codeTabs}
                    activeTabId={activeCodeTabId}
                    comments={reviewComments}
                    sendingReviews={sendingReviews}
                    isMaximized={codeMaximized}
                    onToggleMaximize={handleToggleMaximizeCode}
                    onCloseOverlay={() => {
                      setCodeOverlayOpen(false);
                      setCodeMaximized(false);
                    }}
                    onSelectTab={(id) => setActiveCodeTabId(id)}
                    onCloseTab={handleCloseCodeTab}
                    onChangeViewMode={(tabId, mode: CodeTabViewMode) =>
                      setCodeTabs((prev) =>
                        prev.map((t) =>
                          t.id === tabId
                            ? { ...t, viewMode: mode, userOverrodeViewMode: true }
                            : t,
                        ),
                      )
                    }
                    onToggleEdit={(tabId, editing) =>
                      setCodeTabs((prev) =>
                        prev.map((t) => (t.id === tabId ? { ...t, isEditing: editing } : t)),
                      )
                    }
                    onChangeDraft={(tabId, content) =>
                      setCodeTabs((prev) =>
                        prev.map((t) => (t.id === tabId ? { ...t, draftContent: content } : t)),
                      )
                    }
                    onSaveFile={handleSaveCodeTab}
                    onAddComment={(c) =>
                      setReviewComments((prev) => [
                        ...prev,
                        {
                          ...c,
                          id: `rev-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                          createdAt: new Date().toISOString(),
                        },
                      ])
                    }
                    onDeleteComment={(id) =>
                      setReviewComments((prev) => prev.filter((c) => c.id !== id))
                    }
                    onClearComments={() => setReviewComments([])}
                    onSendBatchComments={handleSendBatchComments}
                  />
                </div>
              )}
            </div>
          )}
        </main>

        {drawerOpen && (
          <RightWorkbenchDrawer
            activeTab={drawerTab}
            onSelectTab={setDrawerTab}
            width={drawerWidth}
            onChangeWidth={handleChangeDrawerWidth}
            onCloseDrawer={() => setDrawerOpen(false)}
            fileExplorerProps={{
              taskId: selectedTaskId,
              activeFilePath: isCodePaneVisible ? activeCodeTab?.relPath : undefined,
              refreshToken: fsRefreshToken,
              onListDir: (taskId, relPath) => clientRef.current!.listTaskDir(taskId, relPath),
              onSearchFiles: (params) => clientRef.current!.searchTaskFiles(params),
              onOpenFile: (relPath) => void handleOpenFile(relPath),
            }}
            changesProps={{
              taskId: selectedTaskId,
              branches,
              activeDiffFilePath: isCodePaneVisible ? activeCodeTab?.diffContext?.filePath : undefined,
              refreshToken: fsRefreshToken,
              onGetFileDiff: (params) => clientRef.current!.getStage2FileDiff(params),
              onOpenDiffFile: (req) => void handleOpenDiffFile(req),
            }}
          />
        )}
      </div>

      <CreateTaskModal
        open={createModalOpen}
        systemInfo={systemInfo}
        connectionState={connectionState}
        daemonUrl={daemonUrl}
        onClose={() => setCreateModalOpen(false)}
        onCreate={handleCreateTask}
        onPickDirectory={async (initialPath) => {
          const bridged = await selectDirectoryWithBridge(initialPath);
          if (bridged !== undefined) {
            return { path: bridged, cancelled: bridged === null };
          }
          const client = clientRef.current;
          if (!client) {
            throw new Error('Daemon 未连接，无法打开系统文件夹选择框。');
          }
          return client.pickDirectory({
            ...(initialPath ? { initialPath } : {}),
            title: '选择工作目录',
          });
        }}
        onRefreshHarnesses={async () => {
          const client = clientRef.current;
          if (!client) return;
          const result = await client.refreshHarnesses();
          setSystemInfo((prev) =>
            prev ? { ...prev, detectedHarnesses: result.detectedHarnesses } : prev,
          );
        }}
      />

      <MeshSpawnModal
        open={meshSpawnModalOpen && selectedTaskIsMesh}
        systemInfo={systemInfo}
        existingAgentIds={meshSnapshot?.members.map((member) => member.agentId) ?? []}
        onClose={() => setMeshSpawnModalOpen(false)}
        onSubmit={handleMeshSpawn}
      />

      <AssistanceModal
        request={assistanceQueue[0] ?? null}
        onRespond={handleRespondAssistance}
      />
    </div>
  );
}
