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
import { mergeStageSkillRefresh } from './lib/task-form-defaults';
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
import { StageAgentChat, type AgentRoleKey } from './components/StageAgentChat';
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
  type ConnectionState,
  type CoordinatorBriefing,
  type DaemonNotification,
  type HumanRespondAssistanceParams,
  type ManagedSessionRecord,
  type PendingAssistanceRequest,
  type RagStatsResult,
  type SessionTranscriptEntry,
  type Stage1HumanFeedback,
  type Stage2BranchSummary,
  type SystemHealthResult,
  type SystemInfoResult,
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

export function App() {
  const [daemonUrl, setDaemonUrl] = useState<string>(() => getInitialDaemonUrl());
  const [connectionState, setConnectionState] = useState<ConnectionState>('disconnected');
  const [systemHealth, setSystemHealth] = useState<SystemHealthResult | undefined>();
  const [systemInfo, setSystemInfo] = useState<SystemInfoResult | undefined>();
  const [agentCommsRefresh, setAgentCommsRefresh] = useState(0);
  const [ragStats, setRagStats] = useState<RagStatsResult | undefined>();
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
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const clientRef = useRef<MultiOpsRpcClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = new MultiOpsRpcClient({ baseUrl: daemonUrl });
  }
  const selectedTaskIdRef = useRef<string | undefined>(selectedTaskId);
  selectedTaskIdRef.current = selectedTaskId;
  const loadedTranscriptsRef = useRef<Set<string>>(new Set());
  const stage2StateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stage2SnapshotSeqRef = useRef<number>(-1);
  const stage2RequestTokenRef = useRef<number>(0);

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

  const refreshGlobalState = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    const [health, info, list, rag] = await Promise.all([
      client.fetchHealth().catch(() => client.systemHealth()),
      client.systemInfo(),
      client.listTasks(),
      client.ragStats().catch(() => undefined),
    ]);
    setSystemHealth(health);
    setSystemInfo(info);
    setTasks(list.tasks);
    if (rag) setRagStats(rag);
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
      } else if (notif.method === NOTIFICATION_METHODS.EVENT_AGENT_MESSAGE) {
        const { taskId } = notif.params;
        if (!taskId || taskId === selectedTaskIdRef.current) {
          setAgentCommsRefresh((value) => value + 1);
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
        }
      } else if (notif.method === NOTIFICATION_METHODS.SESSION_STREAM) {
        const { taskId, dispatchId, entry } = notif.params;
        if (!taskId || taskId === selectedTaskIdRef.current) {
          setTranscriptsByDispatch((prev) => ({
            ...prev,
            [dispatchId]: mergeTranscriptEntries(prev[dispatchId] ?? [], [entry]),
          }));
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
      }
    });

    void connectAndBootstrap(daemonUrl);

    return () => {
      if (stage2StateTimerRef.current !== null) {
        clearTimeout(stage2StateTimerRef.current);
        stage2StateTimerRef.current = null;
      }
      unsubState();
      unsubNotif();
      client.disconnect();
    };
  }, [connectAndBootstrap, daemonUrl, refreshGlobalState, scheduleStage2StateRefresh]);

  // Load task details when selection changes
  useEffect(() => {
    const client = clientRef.current;
    if (stage2StateTimerRef.current !== null) {
      clearTimeout(stage2StateTimerRef.current);
      stage2StateTimerRef.current = null;
    }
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

  const handleRunStage1 = async (requirementPrompt?: string) => {
    if (!selectedTaskId) return;
    const client = clientRef.current!;
    setSelectedDispatchByRole((prev) => ({ ...prev, stage1_design: undefined }));
    await withBusy('stage1:run', () =>
      client.runStage1({
        taskId: selectedTaskId,
        ...(requirementPrompt?.trim()
          ? { requirementPrompt: requirementPrompt.trim() }
          : {}),
      }),
    );
    await loadTaskDetails(selectedTaskId, true);
    await refreshGlobalState();
  };

  const handleReviseStage1 = async (feedback: Stage1HumanFeedback) => {
    if (!selectedTaskId) return;
    const client = clientRef.current!;
    setSelectedDispatchByRole((prev) => ({ ...prev, stage1_design: undefined }));
    await withBusy('stage1:revise', () =>
      client.reviseStage1({ taskId: selectedTaskId, feedback }),
    );
    await loadTaskDetails(selectedTaskId, true);
  };

  const handleFreezeStage1 = async () => {
    if (!selectedTaskId) return;
    const client = clientRef.current!;
    await withBusy('stage1:freeze', () => client.freezeStage1({ taskId: selectedTaskId }));
    await loadTaskDetails(selectedTaskId, true);
    await refreshGlobalState();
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

  const handleInterruptTask = async () => {
    if (!selectedTaskId) return;
    const client = clientRef.current!;
    await withBusy('task:interrupt', () =>
      client.interruptTask(selectedTaskId, 'Interrupted by user from desktop workbench'),
    );
    await loadTaskDetails(selectedTaskId, true);
    await refreshGlobalState();
  };

  const handleRecoverTask = async (autoResume: boolean) => {
    if (!selectedTaskId) return;
    const client = clientRef.current!;
    await withBusy('task:recover', () => client.recoverTask(selectedTaskId, autoResume));
    await loadTaskDetails(selectedTaskId, true);
    await refreshGlobalState();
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

  const handleRequestCoordinatorBriefing = async (question?: string) => {
    if (!selectedTaskId) return;
    const client = clientRef.current!;
    const res = await withBusy('coordinator:brief', () =>
      client.requestCoordinatorBriefing(selectedTaskId, question),
    );
    setBriefings((prev) => mergeBriefings(prev, [res.briefing]));
  };

  const handleSendSessionMessage = async (dispatchId: string, message: string) => {
    const client = clientRef.current!;
    const res = await client.sendSessionMessage({
      ...(selectedTaskId ? { taskId: selectedTaskId } : {}),
      dispatchId,
      message,
    });
    setSessions((prev) => prev.map((s) => (s.dispatchId === dispatchId ? res.session : s)));
  };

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

  const handleOpenStage2SplitDiff = useCallback(
    async (opts: { baseRef: string; targetRef: string; filePath?: string }) => {
      if (!selectedTaskId || !clientRef.current) return;
      let targetFile = opts.filePath;
      if (!targetFile) {
        try {
          const res = await clientRef.current.getStage2FileDiff({
            taskId: selectedTaskId,
            baseRef: opts.baseRef,
            targetRef: opts.targetRef,
          });
          targetFile = res.files[0]?.path;
        } catch (err) {
          setErrorBanner(err instanceof Error ? err.message : String(err));
          return;
        }
      }
      if (!targetFile) {
        setErrorBanner('所选两个候选之间没有文件变更');
        return;
      }
      await handleOpenDiffFile({
        mode: 'refs',
        baseRef: opts.baseRef,
        targetRef: opts.targetRef,
        filePath: targetFile,
      });
    },
    [handleOpenDiffFile, selectedTaskId],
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
                      style={{ maxHeight: `${stageOverviewPct}%` }}
                    >
                      {activeTab === 'coordinator' && (
                        <CoordinatorPanel
                          task={selectedTask}
                          branches={branches}
                          briefings={briefings}
                          busyAction={busyAction}
                          onRequestBriefing={handleRequestCoordinatorBriefing}
                          onNavigateTab={setActiveTab}
                        />
                      )}

                      {activeTab === 'stage1' && (
                        <Stage1SpecPanel
                          task={selectedTask}
                          busyAction={busyAction}
                          onRunStage1={handleRunStage1}
                          onReviseStage1={handleReviseStage1}
                          onFreezeStage1={handleFreezeStage1}
                          onStartExecution={handleRunTask}
                        />
                      )}

                      {activeTab === 'stage2' && (
                        <>
                        <Stage2WorkbenchPanel
                          task={selectedTask}
                          branches={branches}
                          events={taskEvents}
                          stage2State={stage2State}
                          ragStats={ragStats}
                          busyAction={busyAction}
                          onRunTask={handleRunTask}
                          onInterruptTask={handleInterruptTask}
                          onRecoverTask={handleRecoverTask}
                          onSteerTask={handleSteerTask}
                          onDiffCandidates={(baseRef, targetRef) =>
                            withBusy('stage2:diff', () =>
                              clientRef.current!.diffCandidates(
                                selectedTask.taskId,
                                baseRef,
                                targetRef,
                              ),
                            )
                          }
                          onOpenSplitDiff={(opts) => void handleOpenStage2SplitDiff(opts)}
                          onQueryRag={(params) =>
                            withBusy('rag:query', () => clientRef.current!.queryRag(params))
                          }
                        />
                        <AgentCommsPanel
                          taskId={selectedTask.taskId}
                          refreshToken={agentCommsRefresh}
                          onList={(taskId, afterSeq) =>
                            clientRef.current!.listAgentComms(taskId, afterSeq)
                          }
                          onSend={(params) => clientRef.current!.sendAgentComms(params)}
                        />
                        </>
                      )}

                      {activeTab === 'stage3' && (
                        <Stage3DeliveryPanel
                          task={selectedTask}
                          delivery={delivery}
                          events={taskEvents}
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

                  {!stageOverviewCollapsed && (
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
                    fallbackSubmit={
                      activeTab === 'coordinator'
                        ? {
                            placeholder: '向总控提问或请求汇总当前算子状态...',
                            busy: busyAction !== null,
                            onSubmit: (q) => handleRequestCoordinatorBriefing(q),
                          }
                        : undefined
                    }
                    overviewCollapsed={stageOverviewCollapsed}
                    onToggleOverviewCollapsed={() => setStageOverviewCollapsed((v) => !v)}
                  />
                </div>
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

      <AssistanceModal
        request={assistanceQueue[0] ?? null}
        onRespond={handleRespondAssistance}
      />
    </div>
  );
}
