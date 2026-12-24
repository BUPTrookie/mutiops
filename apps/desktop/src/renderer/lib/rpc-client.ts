import type {
  BudgetLimit,
  DetectedHarnessInfo,
  DetectedModelInfo,
  Dtype,
  FrozenSpecContract,
  HardwareMechanismEntry,
  HardwareMechanismDraft,
  MeshCandidateRecord,
  MeshChannel,
  MeshDelivery,
  MeshEvent,
  MeshMessage,
  MeshMessageRef,
  MeshMessageRefKind,
  MeshRecentRagEvent,
  MeshRoleProfile,
  MeshRouterConfig,
  MeshSpecVersionSummary,
  MeshStagnationSummary,
  MeshTemplateId,
  MeshWorkspaceMode,
  PrimaryBottleneck,
  ProjectExecutionMode,
  ProjectMember,
  ProjectMemberInput,
  ProjectMemberPermissions,
  ProjectMemberState,
  RagKnowledgeSnippet,
  RagRefactorCase,
  RoleHarnessBinding,
  RuntimeProfile,
  TaskCheckpoint,
  TaskLifecycleState,
  TaskMeta,
  TensorSpec,
} from '@multiops/contracts';
import type { VerificationReport } from '@multiops/ascend-toolchain';
import type {
  DaemonNotification,
  RpcMethod,
  RpcMethodParams,
  RpcMethodResult,
  SessionTranscriptEntry,
  SessionTranscriptKind,
  TaskSummary,
  TokenUsage,
} from '@multiops/daemon';

export type {
  BudgetLimit,
  DaemonNotification,
  DetectedHarnessInfo,
  DetectedModelInfo,
  Dtype,
  FrozenSpecContract,
  HardwareMechanismDraft,
  HardwareMechanismEntry,
  MeshCandidateRecord,
  MeshChannel,
  MeshDelivery,
  MeshEvent,
  MeshMessage,
  MeshMessageRef,
  MeshMessageRefKind,
  MeshRecentRagEvent,
  MeshRoleProfile,
  MeshRouterConfig,
  MeshSpecVersionSummary,
  MeshStagnationSummary,
  MeshTemplateId,
  MeshWorkspaceMode,
  PrimaryBottleneck,
  ProjectExecutionMode,
  ProjectMember,
  ProjectMemberInput,
  ProjectMemberPermissions,
  ProjectMemberState,
  RagKnowledgeSnippet,
  RagRefactorCase,
  RoleHarnessBinding,
  RuntimeProfile,
  SessionTranscriptEntry,
  SessionTranscriptKind,
  TaskCheckpoint,
  TaskLifecycleState,
  TaskMeta,
  TaskSummary,
  TensorSpec,
  TokenUsage,
  VerificationReport,
};

export const RPC_METHODS = {
  SYSTEM_HEALTH: 'system.health',
  SYSTEM_INFO: 'system.info',
  SYSTEM_REFRESH_HARNESSES: 'system.refreshHarnesses',
  SYSTEM_LIST_DIRECTORIES: 'system.listDirectories',
  SYSTEM_PICK_DIRECTORY: 'system.pickDirectory',
  RAG_MECHANISMS_LIST: 'rag.mechanisms.list',
  RAG_MECHANISMS_OVERRIDE: 'rag.mechanisms.override',
  TASK_LIST: 'task.list',
  TASK_GET: 'task.get',
  TASK_CREATE: 'task.create',
  TASK_DELETE: 'task.delete',
  TASK_UPDATE_ROLE_BINDING: 'task.updateRoleBinding',
  TASK_FS_LIST_DIR: 'task.fs.listDir',
  TASK_FS_SEARCH_FILES: 'task.fs.searchFiles',
  TASK_FS_READ_FILE: 'task.fs.readFile',
  TASK_FS_WRITE_FILE: 'task.fs.writeFile',
  SESSION_LIST: 'session.list',
  SESSION_GET_TRANSCRIPT: 'session.getTranscript',
  SESSION_ABORT: 'session.abort',
  RAG_QUERY: 'rag.query',
  RAG_STATS: 'rag.stats',
  MESH_SNAPSHOT: 'mesh.snapshot',
  MESH_ROSTER: 'mesh.roster',
  MESH_POST: 'mesh.post',
  MESH_MEMBER_SPAWN: 'mesh.member.spawn',
  MESH_MEMBER_STOP: 'mesh.member.stop',
  MESH_MEMBER_UPDATE: 'mesh.member.update',
  MESH_ROUTER_EXTEND: 'mesh.router.extend',
  MESH_PAUSE: 'mesh.pause',
  MESH_RESUME: 'mesh.resume',
  SUBSCRIBE_TASK: 'subscribe.task',
  UNSUBSCRIBE_TASK: 'unsubscribe.task',
} as const satisfies Record<string, RpcMethod>;

export const NOTIFICATION_METHODS = {
  EVENT_SESSION: 'event.session',
  SESSION_STREAM: 'event.session_stream',
  EVENT_MESH: 'event.mesh',
} as const;


export type SystemHealthResult = RpcMethodResult<'system.health'>;
export type SystemInfoResult = RpcMethodResult<'system.info'>;
export type SystemListDirectoriesResult = RpcMethodResult<'system.listDirectories'>;
export type SystemListDirectoriesParams = RpcMethodParams<'system.listDirectories'>;
export type SystemPickDirectoryParams = RpcMethodParams<'system.pickDirectory'>;
export type SystemPickDirectoryResult = RpcMethodResult<'system.pickDirectory'>;
export type SystemRefreshHarnessesResult = RpcMethodResult<'system.refreshHarnesses'>;
export type EventSessionNotification = Extract<
  DaemonNotification,
  { method: 'event.session' }
>;
export type EventSessionNotificationParams = EventSessionNotification['params'];
export type EventMeshNotification = Extract<DaemonNotification, { method: 'event.mesh' }>;
export type EventMeshNotificationParams = EventMeshNotification['params'];
export type SessionStreamNotification = Extract<
  DaemonNotification,
  { method: 'event.session_stream' }
>;
export type MeshSnapshotParams = RpcMethodParams<'mesh.snapshot'>;
export type MeshSnapshotResult = RpcMethodResult<'mesh.snapshot'>;
export type MeshRosterResult = RpcMethodResult<'mesh.roster'>;
export type MeshPostParams = RpcMethodParams<'mesh.post'>;
export type MeshPostResult = RpcMethodResult<'mesh.post'>;
export type MeshMemberSpawnParams = RpcMethodParams<'mesh.member.spawn'>;
export type MeshMemberSpawnResult = RpcMethodResult<'mesh.member.spawn'>;
export type MeshMemberStopParams = RpcMethodParams<'mesh.member.stop'>;
export type MeshMemberStopResult = RpcMethodResult<'mesh.member.stop'>;
export type MeshMemberUpdateParams = RpcMethodParams<'mesh.member.update'>;
export type MeshMemberUpdateResult = RpcMethodResult<'mesh.member.update'>;
export type MeshRouterExtendParams = RpcMethodParams<'mesh.router.extend'>;
export type MeshRouterExtendResult = RpcMethodResult<'mesh.router.extend'>;
export type MeshPauseParams = RpcMethodParams<'mesh.pause'>;
export type MeshPauseResult = RpcMethodResult<'mesh.pause'>;
export type MeshResumeParams = RpcMethodParams<'mesh.resume'>;
export type MeshResumeResult = RpcMethodResult<'mesh.resume'>;
export type TaskListResult = RpcMethodResult<'task.list'>;
export type TaskGetResult = RpcMethodResult<'task.get'>;
export type TaskCreateParams = RpcMethodParams<'task.create'>;
export type TaskCreateResult = RpcMethodResult<'task.create'>;
export type TaskDeleteParams = RpcMethodParams<'task.delete'>;
export type TaskDeleteResult = RpcMethodResult<'task.delete'>;
export type TaskUpdateRoleBindingParams = RpcMethodParams<'task.updateRoleBinding'>;
export type TaskUpdateRoleBindingResult = RpcMethodResult<'task.updateRoleBinding'>;
export type TaskFsListDirParams = RpcMethodParams<'task.fs.listDir'>;
export type TaskFsListDirResult = RpcMethodResult<'task.fs.listDir'>;
export type TaskFsDirEntry = TaskFsListDirResult['entries'][number];
export type TaskFileCategory = TaskFsDirEntry['category'];
export type TaskFsSearchFilesParams = RpcMethodParams<'task.fs.searchFiles'>;
export type TaskFsSearchFilesResult = RpcMethodResult<'task.fs.searchFiles'>;
export type TaskFsSearchFileEntry = TaskFsSearchFilesResult['files'][number];
export type TaskFsSearchScope = TaskFsSearchFilesResult['scope'];
export type TaskFsReadFileParams = RpcMethodParams<'task.fs.readFile'>;
export type TaskFsReadFileResult = RpcMethodResult<'task.fs.readFile'>;
export type TaskFileLanguage = TaskFsReadFileResult['language'];
export type TaskFsWriteFileParams = RpcMethodParams<'task.fs.writeFile'>;
export type TaskFsWriteFileResult = RpcMethodResult<'task.fs.writeFile'>;
export type SessionListResult = RpcMethodResult<'session.list'>;
export type ManagedSessionRecord = SessionListResult['sessions'][number];
export type SessionGetTranscriptParams = RpcMethodParams<'session.getTranscript'>;
export type SessionGetTranscriptResult = RpcMethodResult<'session.getTranscript'>;
export type SessionAbortParams = RpcMethodParams<'session.abort'>;
export type SessionAbortResult = RpcMethodResult<'session.abort'>;
export type RagQueryParams = RpcMethodParams<'rag.query'>;
export type RagQueryResult = RpcMethodResult<'rag.query'>;
export type RagStatsResult = RpcMethodResult<'rag.stats'>;
export type RagMechanismsListParams = RpcMethodParams<'rag.mechanisms.list'>;
export type RagMechanismsListResult = RpcMethodResult<'rag.mechanisms.list'>;
export type RagMechanismsOverrideParams = RpcMethodParams<'rag.mechanisms.override'>;
export type RagMechanismsOverrideResult = RpcMethodResult<'rag.mechanisms.override'>;
export type SubscribeTaskResult = RpcMethodResult<'subscribe.task'>;
export type UnsubscribeTaskResult = RpcMethodResult<'unsubscribe.task'>;

interface PendingRpcCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

const WS_OPEN = 1;

export function normalizeDaemonUrls(rawUrl: string): { httpUrl: string; wsUrl: string } {
  const trimmed = (rawUrl || 'http://127.0.0.1:4210').trim().replace(/\/+$/, '');
  const withScheme = /^[a-z]+:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  const parsed = new URL(withScheme);

  if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
    const httpProto = parsed.protocol === 'wss:' ? 'https:' : 'http:';
    const baseOrigin = `${httpProto}//${parsed.host}`;
    const wsPath = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '/ws';
    return {
      httpUrl: baseOrigin,
      wsUrl: `${parsed.protocol}//${parsed.host}${wsPath}`,
    };
  }

  const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  const basePath = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
  return {
    httpUrl: `${parsed.protocol}//${parsed.host}${basePath}`,
    wsUrl: `${wsProto}//${parsed.host}${basePath}/ws`,
  };
}

function decodeWsMessageData(data: unknown): string {
  if (typeof data === 'string') {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(data);
  }
  if (Array.isArray(data)) {
    return data.map((part) => decodeWsMessageData(part)).join('');
  }
  return String(data ?? '');
}
export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'close' | 'error' | 'message', listener: (event: unknown) => void): void;
  removeEventListener?(
    type: 'open' | 'close' | 'error' | 'message',
    listener: (event: unknown) => void,
  ): void;
}

export type WebSocketConstructor = new (url: string) => WebSocketLike;

export interface MultiOpsRpcClientOptions {
  baseUrl?: string;
  WebSocketCtor?: WebSocketConstructor;
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  autoReconnect?: boolean;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
}

export class RpcClientError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'RpcClientError';
    this.code = code;
    this.data = data;
  }
}

/**
 * Strongly-typed JSON-RPC 2.0 WebSocket + HTTP client for MultiOps Daemon (`multiopsd`).
 * Works identically in Electron/browser (`globalThis.WebSocket`) and Node tests (`ws`).
 */
export class MultiOpsRpcClient {
  private httpUrl: string;
  private wsUrl: string;
  private readonly wsCtor?: WebSocketConstructor;
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly autoReconnect: boolean;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;

  private ws: WebSocketLike | null = null;
  private connectPromise: Promise<void> | null = null;
  private connectionState: ConnectionState = 'disconnected';
  private intentionalClose = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  private nextId = 1;
  private readonly pending = new Map<number, PendingRpcCall>();
  private readonly taskLastSeq = new Map<string, number>();

  private readonly notificationListeners = new Set<(notif: DaemonNotification) => void>();
  private readonly stateListeners = new Set<(state: ConnectionState) => void>();

  constructor(options: MultiOpsRpcClientOptions = {}) {
    const urls = normalizeDaemonUrls(options.baseUrl ?? 'http://127.0.0.1:4210');
    this.httpUrl = urls.httpUrl;
    this.wsUrl = urls.wsUrl;
    this.wsCtor = options.WebSocketCtor ?? (globalThis.WebSocket as unknown as WebSocketConstructor | undefined);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.requestTimeoutMs = options.requestTimeoutMs ?? 45_000;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000;
    this.autoReconnect = options.autoReconnect ?? true;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 400;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 12_000;
  }

  getHttpUrl(): string {
    return this.httpUrl;
  }

  getWsUrl(): string {
    return this.wsUrl;
  }

  getConnectionState(): ConnectionState {
    return this.connectionState;
  }

  getTaskLastSeq(taskId: string): number {
    return this.taskLastSeq.get(taskId) ?? 0;
  }

  getTrackedSubscriptions(): ReadonlyMap<string, number> {
    return this.taskLastSeq;
  }

  onNotification(listener: (notif: DaemonNotification) => void): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  onConnectionStateChange(listener: (state: ConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  async setBaseUrl(newBaseUrl: string): Promise<void> {
    const urls = normalizeDaemonUrls(newBaseUrl);
    if (urls.httpUrl === this.httpUrl && urls.wsUrl === this.wsUrl) {
      return;
    }
    this.disconnect();
    this.httpUrl = urls.httpUrl;
    this.wsUrl = urls.wsUrl;
    this.taskLastSeq.clear();
  }

  private setConnectionState(next: ConnectionState): void {
    if (this.connectionState === next) {
      return;
    }
    this.connectionState = next;
    for (const listener of this.stateListeners) {
      try {
        listener(next);
      } catch {
        // Isolate subscriber listener errors
      }
    }
  }

  async connect(): Promise<void> {
    if (this.ws && this.ws.readyState === WS_OPEN) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    const WsCtor = this.wsCtor;
    if (!WsCtor) {
      throw new Error('No WebSocket implementation available in current runtime');
    }

    this.intentionalClose = false;
    this.clearReconnectTimer();
    this.setConnectionState(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

    this.connectPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = new WsCtor(this.wsUrl);
      this.ws = ws;

      const onOpen = () => {
        if (this.ws !== ws) {
          return;
        }
        this.connectPromise = null;
        this.reconnectAttempt = 0;
        this.setConnectionState('connected');
        this.startHeartbeat();
        settled = true;
        resolve();
        void this.resubscribeAllTrackedTasks();
      };

      const onMessage = (ev: unknown) => {
        if (this.ws !== ws) {
          return;
        }
        const payload =
          typeof ev === 'object' && ev !== null && 'data' in ev
            ? (ev as { data: unknown }).data
            : ev;
        this.handleRawWsMessage(decodeWsMessageData(payload));
      };

      const onError = (ev: unknown) => {
        if (!settled) {
          settled = true;
          this.connectPromise = null;
          const errMsg =
            typeof ev === 'object' && ev !== null && 'message' in ev
              ? String((ev as { message: unknown }).message)
              : `WebSocket connection failed (${this.wsUrl})`;
          reject(new Error(errMsg));
        }
      };

      const onClose = () => {
        if (this.ws !== ws) {
          return;
        }
        this.stopHeartbeat();
        this.ws = null;
        this.connectPromise = null;
        this.rejectAllPending(new Error('WebSocket connection closed'));

        if (!settled) {
          settled = true;
          reject(new Error(`WebSocket closed before opening (${this.wsUrl})`));
        }

        if (this.intentionalClose) {
          this.setConnectionState('disconnected');
        } else {
          this.scheduleReconnect();
        }
      };

      ws.addEventListener('open', onOpen);
      ws.addEventListener('message', onMessage);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);
    });

    return this.connectPromise;
  }

  disconnect(): void {
    this.intentionalClose = true;
    this.clearReconnectTimer();
    this.stopHeartbeat();
    this.connectPromise = null;

    const currentWs = this.ws;
    this.ws = null;
    if (currentWs) {
      try {
        currentWs.close(1000, 'Client disconnected');
      } catch {
        // Ignore close errors
      }
    }
    this.rejectAllPending(new Error('Client disconnected'));
    this.setConnectionState('disconnected');
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    if (this.heartbeatIntervalMs <= 0) {
      return;
    }
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WS_OPEN) {
        return;
      }
      void this.callWs(RPC_METHODS.SYSTEM_HEALTH, undefined, Math.min(5000, this.requestTimeoutMs)).catch(
        () => {
          // Force close to trigger reconnect when heartbeat fails
          if (this.ws && !this.intentionalClose) {
            try {
              this.ws.close(4000, 'Heartbeat timeout');
            } catch {
              // Ignore
            }
          }
        },
      );
    }, this.heartbeatIntervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (!this.autoReconnect || this.intentionalClose) {
      this.setConnectionState('disconnected');
      return;
    }
    this.clearReconnectTimer();
    this.setConnectionState('reconnecting');
    const delay = Math.min(
      this.reconnectMaxDelayMs,
      this.reconnectBaseDelayMs * Math.pow(2, this.reconnectAttempt),
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.intentionalClose) {
        return;
      }
      void this.connect().catch(() => {
        if (!this.intentionalClose) {
          this.scheduleReconnect();
        }
      });
    }, delay);
  }

  private async resubscribeAllTrackedTasks(): Promise<void> {
    const entries = Array.from(this.taskLastSeq.entries());
    for (const [taskId, lastSeq] of entries) {
      try {
        await this.callWs(RPC_METHODS.SUBSCRIBE_TASK, { taskId, afterSeq: lastSeq });
      } catch {
        // Keep tracked entry so future reconnects can retry
      }
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      if (entry.timer !== undefined) {
        clearTimeout(entry.timer);
      }
      this.pending.delete(id);
      entry.reject(err);
    }
  }

  private handleRawWsMessage(text: string): void {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }

    if ('id' in parsed && parsed.id !== undefined && parsed.id !== null) {
      const id = parsed.id as number;
      const entry = this.pending.get(id);
      if (!entry) {
        return;
      }
      this.pending.delete(id);
      if (entry.timer !== undefined) {
        clearTimeout(entry.timer);
      }

      if ('error' in parsed && parsed.error && typeof parsed.error === 'object') {
        const errObj = parsed.error as { code?: number; message?: string; data?: unknown };
        entry.reject(
          new RpcClientError(
            errObj.code ?? -32603,
            errObj.message ?? 'Unknown JSON-RPC error',
            errObj.data,
          ),
        );
      } else {
        entry.resolve(parsed.result);
      }
      return;
    }

    if ('method' in parsed && typeof parsed.method === 'string') {
      const notif = parsed as unknown as DaemonNotification;
      for (const listener of this.notificationListeners) {
        try {
          listener(notif);
        } catch {
          // Isolate listener errors
        }
      }
    }
  }

  async callWs<M extends RpcMethod>(
    method: M,
    params?: RpcMethodParams<M>,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<RpcMethodResult<M>> {
    if (!this.ws || this.ws.readyState !== WS_OPEN) {
      await this.connect();
    }
    const ws = this.ws;
    if (!ws || ws.readyState !== WS_OPEN) {
      throw new Error(`WebSocket is not open (${this.wsUrl})`);
    }

    const id = this.nextId++;
    return new Promise<RpcMethodResult<M>>((resolve, reject) => {
      // timeoutMs <= 0 disables the client-side deadline (agent turns can run indefinitely).
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`RPC call "${method}" timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : undefined;

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        ...(timer !== undefined ? { timer } : {}),
      });

      try {
        ws.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            method,
            ...(params !== undefined ? { params } : {}),
          }),
        );
      } catch (err) {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async callHttp<M extends RpcMethod>(
    method: M,
    params?: RpcMethodParams<M>,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<RpcMethodResult<M>> {
    const id = this.nextId++;
    const timeoutEnabled = timeoutMs > 0;
    const controller = timeoutEnabled ? new AbortController() : undefined;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;

    try {
      const res = await this.fetchImpl(`${this.httpUrl}/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        }),
        ...(controller ? { signal: controller.signal } : {}),
      });

      const body = (await res.json()) as {
        result?: RpcMethodResult<M>;
        error?: { code?: number; message?: string; data?: unknown };
      };

      if (body.error) {
        throw new RpcClientError(
          body.error.code ?? -32603,
          body.error.message ?? `HTTP RPC failed (${res.status})`,
          body.error.data,
        );
      }
      if (!res.ok) {
        throw new Error(`HTTP RPC returned status ${res.status}`);
      }
      return body.result as RpcMethodResult<M>;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  async call<M extends RpcMethod>(
    method: M,
    params?: RpcMethodParams<M>,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<RpcMethodResult<M>> {
    if (this.ws && this.ws.readyState === WS_OPEN) {
      return this.callWs(method, params, timeoutMs);
    }
    if (method === RPC_METHODS.SUBSCRIBE_TASK || method === RPC_METHODS.UNSUBSCRIBE_TASK) {
      return this.callWs(method, params, timeoutMs);
    }
    return this.callHttp(method, params, timeoutMs);
  }

  async fetchHealth(timeoutMs = 5000): Promise<SystemHealthResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.httpUrl}/health`, {
        method: 'GET',
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Health check failed with HTTP ${res.status}`);
      }
      return (await res.json()) as SystemHealthResult;
    } finally {
      clearTimeout(timer);
    }
  }

    // ---------------------------------------------------------------------------
  // Strongly-Typed RPC Methods
  // ---------------------------------------------------------------------------

  systemHealth(): Promise<SystemHealthResult> {
    return this.call(RPC_METHODS.SYSTEM_HEALTH);
  }

  systemInfo(): Promise<SystemInfoResult> {
    return this.call(RPC_METHODS.SYSTEM_INFO);
  }

  refreshHarnesses(): Promise<SystemRefreshHarnessesResult> {
    return this.call(RPC_METHODS.SYSTEM_REFRESH_HARNESSES);
  }

  listDirectories(path?: string): Promise<SystemListDirectoriesResult> {
    return this.call(
      RPC_METHODS.SYSTEM_LIST_DIRECTORIES,
      path !== undefined ? { path } : {},
    );
  }

  pickDirectory(
    params: SystemPickDirectoryParams = {},
  ): Promise<SystemPickDirectoryResult> {
    return this.call(
      RPC_METHODS.SYSTEM_PICK_DIRECTORY,
      params,
      Math.max(this.requestTimeoutMs, 180_000),
    );
  }

  listHardwareMechanisms(
    params: RagMechanismsListParams = {},
  ): Promise<RagMechanismsListResult> {
    return this.call(RPC_METHODS.RAG_MECHANISMS_LIST, params);
  }

  overrideHardwareMechanism(
    params: RagMechanismsOverrideParams,
  ): Promise<RagMechanismsOverrideResult> {
    return this.call(RPC_METHODS.RAG_MECHANISMS_OVERRIDE, params);
  }

  listTasks(): Promise<TaskListResult> {
    return this.call(RPC_METHODS.TASK_LIST);
  }

  getTask(taskId: string): Promise<TaskGetResult> {
    return this.call(RPC_METHODS.TASK_GET, { taskId });
  }

  createTask(params: TaskCreateParams): Promise<TaskCreateResult> {
    return this.call(RPC_METHODS.TASK_CREATE, params);
  }

  deleteTask(taskId: string): Promise<TaskDeleteResult> {
    return this.call(RPC_METHODS.TASK_DELETE, { taskId });
  }

  updateRoleBinding(
    params: TaskUpdateRoleBindingParams,
  ): Promise<TaskUpdateRoleBindingResult> {
    return this.call(RPC_METHODS.TASK_UPDATE_ROLE_BINDING, params);
  }

  listTaskDir(taskId: string, relPath = ''): Promise<TaskFsListDirResult> {
    return this.call(RPC_METHODS.TASK_FS_LIST_DIR, { taskId, relPath });
  }

  searchTaskFiles(params: TaskFsSearchFilesParams): Promise<TaskFsSearchFilesResult> {
    return this.call(RPC_METHODS.TASK_FS_SEARCH_FILES, params);
  }

  readTaskFile(params: TaskFsReadFileParams): Promise<TaskFsReadFileResult> {
    return this.call(RPC_METHODS.TASK_FS_READ_FILE, params);
  }

  writeTaskFile(params: TaskFsWriteFileParams): Promise<TaskFsWriteFileResult> {
    return this.call(RPC_METHODS.TASK_FS_WRITE_FILE, params);
  }

  listSessions(taskId?: string): Promise<SessionListResult> {
    return this.call(RPC_METHODS.SESSION_LIST, taskId ? { taskId } : {});
  }

  getSessionTranscript(params: SessionGetTranscriptParams): Promise<SessionGetTranscriptResult> {
    return this.call(RPC_METHODS.SESSION_GET_TRANSCRIPT, params);
  }

  abortSession(params: SessionAbortParams): Promise<SessionAbortResult> {
    return this.call(RPC_METHODS.SESSION_ABORT, params);
  }

  queryRag(params: RagQueryParams): Promise<RagQueryResult> {
    return this.call(RPC_METHODS.RAG_QUERY, params);
  }

  ragStats(): Promise<RagStatsResult> {
    return this.call(RPC_METHODS.RAG_STATS);
  }

  meshSnapshot(
    projectId: string,
    options: { afterSeq?: number; limit?: number } = {},
  ): Promise<MeshSnapshotResult> {
    return this.call(RPC_METHODS.MESH_SNAPSHOT, {
      projectId,
      ...(options.afterSeq !== undefined ? { afterSeq: options.afterSeq } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    });
  }

  meshRoster(projectId: string): Promise<MeshRosterResult> {
    return this.call(RPC_METHODS.MESH_ROSTER, { projectId });
  }

  meshPost(params: MeshPostParams): Promise<MeshPostResult> {
    return this.call(RPC_METHODS.MESH_POST, params);
  }

  meshSpawnMember(params: MeshMemberSpawnParams): Promise<MeshMemberSpawnResult> {
    return this.call(RPC_METHODS.MESH_MEMBER_SPAWN, params);
  }

  meshStopMember(params: MeshMemberStopParams): Promise<MeshMemberStopResult> {
    return this.call(RPC_METHODS.MESH_MEMBER_STOP, params);
  }

  meshUpdateMember(params: MeshMemberUpdateParams): Promise<MeshMemberUpdateResult> {
    return this.call(RPC_METHODS.MESH_MEMBER_UPDATE, params);
  }

  meshExtendRouter(params: MeshRouterExtendParams): Promise<MeshRouterExtendResult> {
    return this.call(RPC_METHODS.MESH_ROUTER_EXTEND, params);
  }

  meshPause(projectId: string, reason?: string): Promise<MeshPauseResult> {
    return this.call(RPC_METHODS.MESH_PAUSE, {
      projectId,
      ...(reason !== undefined && reason.length > 0 ? { reason } : {}),
    });
  }

  meshResume(projectId: string): Promise<MeshResumeResult> {
    return this.call(RPC_METHODS.MESH_RESUME, { projectId });
  }

  async subscribeTask(taskId: string, afterSeq?: number): Promise<SubscribeTaskResult> {
    const seq = afterSeq ?? this.taskLastSeq.get(taskId) ?? 0;
    this.taskLastSeq.set(taskId, seq);
    return this.callWs(RPC_METHODS.SUBSCRIBE_TASK, { taskId, afterSeq: seq });
  }

  async unsubscribeTask(taskId: string): Promise<UnsubscribeTaskResult> {
    this.taskLastSeq.delete(taskId);
    if (!this.ws || this.ws.readyState !== WS_OPEN) {
      return { unsubscribed: false, taskId };
    }
    return this.callWs(RPC_METHODS.UNSUBSCRIBE_TASK, { taskId });
  }
}
