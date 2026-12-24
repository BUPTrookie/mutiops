import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CodeWorkbenchOverlay,
  type CodeTabViewMode,
  type CodeWorkbenchTab,
  type InlineReviewComment,
} from './components/CodeWorkbenchOverlay';
import { CreateTaskModal } from './components/CreateTaskModal';
import { MeshSpawnModal, type MeshSpawnInput } from './components/MeshSpawnModal';
import { MeshWorkbench, type MeshMemberConfigUpdate } from './components/MeshWorkbench';
import {
  DEFAULT_DRAWER_WIDTH,
  MAX_DRAWER_WIDTH,
  MIN_DRAWER_WIDTH,
  RightWorkbenchDrawer,
  type RightDrawerTab,
} from './components/RightWorkbenchDrawer';
import { TaskSidebar } from './components/TaskSidebar';
import { TopBar } from './components/TopBar';
import { inferCodeLanguage } from './lib/code-engine';
import { getInitialDaemonUrl, selectDirectoryWithBridge } from './lib/desktop-bridge';
import {
  applyMeshEvent,
  isMeshSession,
  type MeshComposerPayload,
  type MeshWorkbenchView,
} from './lib/mesh-workbench';
import {
  MultiOpsRpcClient,
  NOTIFICATION_METHODS,
  type ConnectionState,
  type DaemonNotification,
  type MeshPostParams,
  type MeshSnapshotResult,
  type SessionTranscriptEntry,
  type SystemHealthResult,
  type SystemInfoResult,
  type TaskCreateParams,
  type TaskGetResult,
  type TaskSummary,
} from './lib/rpc-client';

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
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [selectedTaskId, setSelectedTaskId] = useState<string | undefined>();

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

  const [sessions, setSessions] = useState<import('./lib/rpc-client').ManagedSessionRecord[]>([]);
  const [transcriptsByDispatch, setTranscriptsByDispatch] = useState<
    Record<string, SessionTranscriptEntry[]>
  >({});

  const [codeTabs, setCodeTabs] = useState<CodeWorkbenchTab[]>([]);
  const [activeCodeTabId, setActiveCodeTabId] = useState<string | undefined>();
  const [codeOverlayOpen, setCodeOverlayOpen] = useState(false);
  const [codeMaximized, setCodeMaximized] = useState(false);
  const [reviewComments, setReviewComments] = useState<InlineReviewComment[]>([]);
  const [sendingReviews, setSendingReviews] = useState(false);
  const [fsRefreshToken, setFsRefreshToken] = useState(0);

  const mainSplitRef = useRef<HTMLDivElement | null>(null);
  const [selectedTask, setSelectedTask] = useState<TaskGetResult | null>(null);

  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [meshSnapshot, setMeshSnapshot] = useState<MeshSnapshotResult | undefined>();
  const [meshView, setMeshView] = useState<MeshWorkbenchView>({ kind: 'board' });
  const [meshSpawnModalOpen, setMeshSpawnModalOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const clientRef = useRef<MultiOpsRpcClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = new MultiOpsRpcClient({ baseUrl: daemonUrl });
  }
  const selectedTaskIdRef = useRef<string | undefined>(selectedTaskId);
  selectedTaskIdRef.current = selectedTaskId;
  const loadedTranscriptsRef = useRef<Set<string>>(new Set());
  const meshRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const taskLoadTokenRef = useRef(0);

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
    const client = clientRef.current;
    if (client) {
      void client
        .systemInfo()
        .then((info) =>
          setSystemInfo((prev) =>
            prev
              ? {
                  ...prev,
                  harnessPresets: info.harnessPresets,
                  defaultRoleBindings: info.defaultRoleBindings,
                  kernelLanguages: info.kernelLanguages,
                  ...(info.detectedHarnesses !== undefined
                    ? { detectedHarnesses: info.detectedHarnesses }
                    : {}),
                }
              : info,
          ),
        )
        .catch(() => undefined);
    }
  }, []);

  const loadTaskDetails = useCallback(async (taskId: string, subscribe = true) => {
    const client = clientRef.current;
    if (!client) return;
    const loadToken = ++taskLoadTokenRef.current;

    const [taskDetail, sessRes] = await Promise.all([
      client.getTask(taskId),
      client.listSessions(taskId).catch(() => ({ sessions: [] })),
    ]);

    if (selectedTaskIdRef.current !== taskId || loadToken !== taskLoadTokenRef.current) {
      return;
    }

    setSelectedTask(taskDetail);
    setSessions(sessRes.sessions);

    void client
      .meshSnapshot(taskId, { limit: 500 })
      .then((snapshot) => {
        if (selectedTaskIdRef.current === taskId && loadToken === taskLoadTokenRef.current) {
          setMeshSnapshot(snapshot);
        }
      })
      .catch(() => undefined);

    if (subscribe) {
      await client.subscribeTask(taskId, 0).catch(() => undefined);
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

  useEffect(() => {
    const client = clientRef.current!;
    const unsubState = client.onConnectionStateChange((next) => {
      setConnectionState(next);
    });

    const unsubNotif = client.onNotification((notif: DaemonNotification) => {
      if (notif.method === NOTIFICATION_METHODS.EVENT_MESH) {
        const { projectId, event } = notif.params;
        if (projectId === selectedTaskIdRef.current) {
          setMeshSnapshot((prev) => applyMeshEvent(prev, event));
          if (event.kind.startsWith('gate.') || event.kind.startsWith('member.')) {
            scheduleMeshSnapshotRefresh(projectId);
          }
          if (event.kind.startsWith('candidate.') || event.kind.startsWith('gate.')) {
            setFsRefreshToken((t) => t + 1);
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
      }
    });

    void connectAndBootstrap(daemonUrl);

    return () => {
      if (meshRefreshTimerRef.current !== null) {
        clearTimeout(meshRefreshTimerRef.current);
        meshRefreshTimerRef.current = null;
      }
      unsubState();
      unsubNotif();
      client.disconnect();
    };
  }, [connectAndBootstrap, daemonUrl, scheduleMeshSnapshotRefresh]);

  useEffect(() => {
    if (meshRefreshTimerRef.current !== null) {
      clearTimeout(meshRefreshTimerRef.current);
      meshRefreshTimerRef.current = null;
    }
    taskLoadTokenRef.current += 1;
    setMeshSnapshot(undefined);
    setMeshView({ kind: 'board' });
    setMeshSpawnModalOpen(false);
    loadedTranscriptsRef.current.clear();
    setTranscriptsByDispatch({});
    setCodeTabs([]);
    setActiveCodeTabId(undefined);
    setCodeOverlayOpen(false);
    setCodeMaximized(false);
    setReviewComments([]);
    setFsRefreshToken((t) => t + 1);

    const client = clientRef.current;
    if (!client || !selectedTaskId) {
      setSelectedTask(null);
      setSessions([]);
      return;
    }

    void loadTaskDetails(selectedTaskId, true).catch((err) => {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    });

    return () => {
      void client.unsubscribeTask(selectedTaskId).catch(() => undefined);
    };
  }, [selectedTaskId, loadTaskDetails]);

  // Fetch transcripts for live mesh member sessions when a mesh project is selected
  useEffect(() => {
    if (!selectedTaskId) return;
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
  }, [selectedTaskId, sessions]);

  const selectedTaskIsMesh =
    selectedTask !== null &&
    selectedTask.taskId === selectedTaskId &&
    selectedTask.meta.config.executionMode === 'mesh';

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

  const handleDeleteTask = async (taskId: string) => {
    const client = clientRef.current!;
    const remaining = tasks.filter((task) => task.taskId !== taskId);
    const deletedSelected = selectedTaskIdRef.current === taskId;
    await withBusy('task:delete', () => client.deleteTask(taskId));
    await refreshGlobalState();
    if (deletedSelected) {
      setSelectedTask(null);
      setSelectedTaskId(remaining[0]?.taskId);
    }
  };

  const handleCreateTask = async (params: TaskCreateParams) => {
    const client = clientRef.current!;
    const created = await withBusy('task:create', () => client.createTask(params));
    await refreshGlobalState();
    setSelectedTaskId(created.taskId);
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

  const handleOpenFile = useCallback(
    async (relPath: string) => {
      if (!selectedTaskId || !clientRef.current) return;
      const tabId = `file:${relPath}`;
      const baseName = relPath.split('/').pop() ?? relPath;
      const readOnlyLabel = relPath.startsWith('frozen/')
        ? '只读 (frozen)'
        : relPath.startsWith('delivery/')
          ? '只读 (delivery)'
          : undefined;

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
              readOnly: relPath.startsWith('frozen/') || relPath.startsWith('delivery/'),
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
    setCodeMaximized((prev) => !prev);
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

    setSendingReviews(true);
    setErrorBanner(null);
    try {
      await clientRef.current.meshPost({
        projectId: selectedTaskId,
        channel: 'board',
        subject: '代码审查批注',
        body: prompt,
      });
      await refreshMeshSnapshot(selectedTaskId).catch(() => undefined);
      setReviewComments([]);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    } finally {
      setSendingReviews(false);
    }
  }, [refreshMeshSnapshot, reviewComments, selectedTaskId]);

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
            onDeleteTask={handleDeleteTask}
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
                <h2>MultiOps Agent Mesh 工作台</h2>
                <p>选择左侧已有任务，或新建任务启动多 Agent 自由协作与权威门禁。</p>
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
              </div>

              {isCodePaneVisible && !codeMaximized && (
                <div
                  className={`main-split-handle ${draggingMainSplit ? 'dragging' : ''}`}
                  role="separator"
                  aria-orientation="vertical"
                  aria-label="拖拽调整协作区与代码分栏比例"
                  onMouseDown={handleMainSplitMouseDown}
                />
              )}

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
              activeFilePath: isCodePaneVisible ? activeCodeTab?.relPath : undefined,
              refreshToken: fsRefreshToken,
              onSearchFiles: (params) => clientRef.current!.searchTaskFiles(params),
              onOpenFile: (relPath) => void handleOpenFile(relPath),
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
    </div>
  );
}
