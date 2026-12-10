import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DefaultAgentHarnessRegistry,
  HarnessDriverRegistry,
  HarnessSessionRegistry,
  discoverHarnessesAndModels,
  discoverHarnessesAndModelsAsync,
  listBuiltinPresets,
  resolveHarnessExecutable,
  resolveRuntimeProfile,
  SessionOwnershipError,
  type ManagedSessionRecord,
} from '@multiops/agent-harness';
import type { DetectedHarnessInfo } from '@multiops/contracts';
import {
  HttpMcpRelayServer,
  NpuDeviceLeaseManager,
  type AscendToolchainPort,
} from '@multiops/ascend-toolchain';
import {
  FrozenSpecContractSchema,
  isTerminalState,
  TaskMetaSchema,
  type AgentRole,
  type RoleHarnessBinding,
  type RuntimeProfile,
  type Stage2DomainEvent,
  type TaskLifecycleState,
  type TaskMeta,
  type WorkflowEventEnvelope,
} from '@multiops/contracts';
import { createEmbeddingProviderFromEnv, LocalHybridRagEngine } from '@multiops/rag-engine';
import {
  DRAFT_FILENAME,
  Stage1DesignDraftSchema,
  Stage1ValidationError,
  type Stage1DesignDraft,
} from '@multiops/stage1-design';
import {
  Stage2StrategyRegistry,
  type AgentHarnessInstance,
  type AgentHarnessRegistry,
  type AgentTaskEnvelope,
  type HumanAssistanceRequest,
  type HumanAssistanceResponse,
} from '@multiops/stage2-spi';
import { createDefaultStage2Registry, resolveStage2Config } from '@multiops/stage2-strategies';
import {
  VERIFICATION_REPORT_FILENAME,
  VerificationReportSchema,
  type VerificationReport,
} from '@multiops/stage3-verify';
import {
  DurableWorkflowEngine,
  InvalidStateTransitionError,
  normalizeStage2PublicSnapshot,
  StageSkillLoader,
  WorkflowEventHub,
  type TaskAwareHarnessRegistry,
} from '@multiops/workflow-engine';
import {
  CANDIDATE_REF_PREFIX,
  readJsonFile,
  Stage2GitWorkspace,
  TaskWorkspaceManager,
} from '@multiops/workspace-manager';
import { WebSocketServer, type WebSocket } from 'ws';
import { ZodError, type ZodType } from 'zod';
import {
  buildEnvironmentFingerprint,
  createToolchainPortFromConfig,
  DaemonConfigSchema,
  expandHomePath,
  getDefaultDaemonConfig,
  type DaemonConfig,
  type DaemonConfigInput,
} from './config.js';
import { CoordinatorReporter } from './coordinator-reporter.js';
import {
  createDemoHarnessRegistry,
  wrapHarnessRegistryWithSessionTracking,
  wrapHarnessWithSessionTracking,
  type ActiveSessionStartInfo,
  type SessionNotificationAction,
  type SessionTrackingWrapperOptions,
} from './demo-harness.js';
import {
  JSON_RPC_ERROR_CODES,
  JSON_RPC_VERSION,
  JsonRpcRequestSchema,
  NOTIFICATION_METHODS,
  RPC_METHOD_SCHEMAS,
  RPC_METHODS,
  type PendingAssistanceRequest,
  type RpcMethod,
  type TaskSummary,
} from './rpc-protocol.js';
import {
  SessionStore,
  standardEventToTranscriptPayload,
  summarizeEnvelopeUserMessage,
  type AppendTranscriptInput,
  type SessionTranscriptEntry,
} from './session-store.js';
import {
  getStage2FileDiff,
  listTaskDir,
  PathContainmentError,
  readTaskFile,
  ReadOnlyTaskPathError,
  searchTaskFiles,
  TaskFsGitError,
  TaskFsInvalidTargetError,
  writeTaskFile,
} from './task-fs.js';
import { createNativeFolderPicker, type FolderPicker } from './native-folder-picker.js';

export const DAEMON_VERSION = '0.1.0';

export interface MultiOpsDaemonServerOptions {
  config?: DaemonConfigInput | DaemonConfig;
  workspaceManager?: TaskWorkspaceManager;
  ragEngine?: LocalHybridRagEngine;
  toolchainPort?: AscendToolchainPort;
  leaseManager?: NpuDeviceLeaseManager;
  strategyRegistry?: Stage2StrategyRegistry;
  harnessRegistry?: AgentHarnessRegistry;
  sessionRegistry?: HarnessSessionRegistry;
  mcpRelayServer?: HttpMcpRelayServer;
  simulateStage3Rework?: boolean;
  /** Directory containing a built renderer (`index.html`); defaults to `apps/desktop/dist/renderer`. */
  rendererDir?: string;
  /** Native folder picker; injectable so tests never open a real desktop dialog. */
  folderPicker?: FolderPicker;
}

export interface DaemonListenAddress {
  host: string;
  port: number;
  httpUrl: string;
  wsUrl: string;
  mcpRelayUrl?: string;
}

class RpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.data = data;
  }
}

interface PendingAssistanceEntry {
  request: PendingAssistanceRequest;
  resolve: (response: HumanAssistanceResponse) => void;
}

interface WsClientContext {
  ws: WebSocket;
  subscriptions: Map<string, () => void>;
  postSendHooks: Array<() => void>;
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === 'object' && err !== null && 'code' in err;
}

function setCorsHeaders(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  setCorsHeaders(res);
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(payload));
  res.end(payload);
}

const STATIC_CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ico': 'image/x-icon',
};

/** Built renderer directory for a daemon launched from either `src/` or `dist/`. */
export function resolveDefaultRendererDir(): string {
  return fileURLToPath(new URL('../../desktop/dist/renderer/', import.meta.url));
}

async function readJsonBody(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new Error('Request body exceeds maximum size');
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw.length === 0) {
    throw new SyntaxError('Empty JSON request body');
  }
  return JSON.parse(raw) as unknown;
}

function countDiffLines(patch: string): { insertions: number; deletions: number } {
  const lines = patch.split(/\r?\n/);
  let insertions = 0;
  let deletions = 0;
  for (const line of lines) {
    if (line.startsWith('+') && !line.startsWith('+++')) {
      insertions += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      deletions += 1;
    }
  }
  return { insertions, deletions };
}

function execGitReadRefs(repoDir: string): Promise<Map<string, string>> {
  return new Promise((resolve) => {
    execFile(
      'git',
      [
        '--git-dir',
        repoDir,
        'for-each-ref',
        '--format=%(refname)\t%(objectname)',
        CANDIDATE_REF_PREFIX,
      ],
      { windowsHide: true, encoding: 'utf8' },
      (err, stdout) => {
        const map = new Map<string, string>();
        if (err || !stdout) {
          resolve(map);
          return;
        }
        for (const line of stdout.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const [ref, sha] = trimmed.split('\t');
          if (ref && sha) {
            map.set(ref, sha);
          }
        }
        resolve(map);
      },
    );
  });
}

async function listDirectoryRoots(): Promise<string[]> {
  if (process.platform !== 'win32') {
    return ['/'];
  }
  const drives: string[] = [];
  await Promise.all(
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(async (letter) => {
      const root = `${letter}:\\`;
      try {
        const stat = await fs.stat(root);
        if (stat.isDirectory()) drives.push(root);
      } catch {
        // Drive does not exist or is not readable.
      }
    }),
  );
  return drives.sort();
}

function sanitizeTaskSlug(name: string): string {
  const cleaned = name
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return cleaned.length > 0 ? cleaned.slice(0, 24) : 'op';
}

function inferTaskIdFromRequestId(requestId: string): string | undefined {
  const match = /^req-(.+)-r\d+-\d+$/.exec(requestId);
  return match?.[1];
}

async function collectDeliveryFiles(
  rootDir: string,
): Promise<Array<{ relPath: string; sizeBytes: number }>> {
  const results: Array<{ relPath: string; sizeBytes: number }> = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const absPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(absPath);
      } else if (entry.isFile()) {
        const stat = await fs.stat(absPath);
        results.push({
          relPath: path.relative(rootDir, absPath).replaceAll('\\', '/'),
          sizeBytes: stat.size,
        });
      }
    }
  };
  await walk(rootDir);
  return results;
}

async function copyDirectoryContents(srcDir: string, destDir: string): Promise<string[]> {
  const copied: string[] = [];
  await fs.mkdir(destDir, { recursive: true });

  const copyRecursive = async (curSrc: string, curDest: string): Promise<void> => {
    const entries = await fs.readdir(curSrc, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const srcPath = path.join(curSrc, entry.name);
      const destPath = path.join(curDest, entry.name);
      if (entry.isDirectory()) {
        await fs.mkdir(destPath, { recursive: true });
        await copyRecursive(srcPath, destPath);
      } else if (entry.isFile()) {
        await fs.copyFile(srcPath, destPath);
        copied.push(path.relative(destDir, destPath).replaceAll('\\', '/'));
      }
    }
  };

  await copyRecursive(srcDir, destDir);
  return copied;
}

function canonicalizeJsonValue(val: unknown): unknown {
  if (Array.isArray(val)) {
    return val.map(canonicalizeJsonValue);
  }
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(val as Record<string, unknown>).sort()) {
      const child = (val as Record<string, unknown>)[key];
      if (child !== undefined) {
        out[key] = canonicalizeJsonValue(child);
      }
    }
    return out;
  }
  return val;
}

function computeProfileFingerprint(profile: RuntimeProfile): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(canonicalizeJsonValue(profile)))
    .digest('hex')
    .slice(0, 16);
}

/**
 * Mutable, collision-free harness registry delegating to a base registry and pooling
 * task-specific RoleHarnessBindings by `(instanceId, profileFingerprint)` and `(taskId, role)`.
 */
class DynamicTaskHarnessRegistry implements TaskAwareHarnessRegistry {
  private readonly pooledInstances = new Map<string, AgentHarnessInstance>();
  private readonly taskRoleInstances = new Map<
    string,
    { fingerprint: string; instance: AgentHarnessInstance }
  >();

  constructor(
    private readonly base: AgentHarnessRegistry,
    private readonly driverRegistry: HarnessDriverRegistry,
    private readonly customProfiles: readonly RuntimeProfile[],
    private readonly trackingOptions: SessionTrackingWrapperOptions,
    private readonly resolveProfile: (binding: RoleHarnessBinding) => RuntimeProfile,
  ) {}

  private getOrCreatePooledInstance(
    instanceId: string,
    profile: RuntimeProfile,
    fingerprint: string,
  ): AgentHarnessInstance {
    const baseMatch = this.base.get(instanceId);
    if (baseMatch?.profile && computeProfileFingerprint(baseMatch.profile) === fingerprint) {
      return baseMatch;
    }

    const poolKey = `${instanceId}::${fingerprint}`;
    const existing = this.pooledInstances.get(poolKey);
    if (existing) {
      return existing;
    }

    const raw = this.driverRegistry.createInstance(instanceId, profile);
    const wrapped = wrapHarnessWithSessionTracking(raw, this.trackingOptions);
    this.pooledInstances.set(poolKey, wrapped);
    return wrapped;
  }

  registerBindingsIfAbsent(bindings: readonly RoleHarnessBinding[]): void {
    for (const binding of bindings) {
      const profile = this.resolveProfile(binding);
      const fingerprint = computeProfileFingerprint(profile);
      this.getOrCreatePooledInstance(binding.instanceId, profile, fingerprint);
    }
  }

  resolveForTaskRole(taskMeta: TaskMeta, role: string): AgentHarnessInstance {
    const binding = taskMeta.config.roleBindings.find((b) => b.role === role);
    if (!binding) {
      return this.base.resolveForRole(role);
    }

    const profile = this.resolveProfile(binding);
    const fingerprint = computeProfileFingerprint(profile);
    const taskRoleKey = `${taskMeta.taskId}::${role}`;
    const cached = this.taskRoleInstances.get(taskRoleKey);
    if (cached && cached.fingerprint === fingerprint && cached.instance.instanceId === binding.instanceId) {
      return cached.instance;
    }

    const instance = this.getOrCreatePooledInstance(binding.instanceId, profile, fingerprint);
    this.taskRoleInstances.set(taskRoleKey, { fingerprint, instance });
    return instance;
  }

  resolveForRole(role: string): AgentHarnessInstance {
    return this.base.resolveForRole(role);
  }

  get(instanceId: string): AgentHarnessInstance | undefined {
    const fromBase = this.base.get(instanceId);
    if (fromBase) {
      return fromBase;
    }
    const prefix = `${instanceId}::`;
    for (const [key, inst] of this.pooledInstances.entries()) {
      if (key.startsWith(prefix)) {
        return inst;
      }
    }
    return undefined;
  }

  require(instanceId: string): AgentHarnessInstance {
    const found = this.get(instanceId);
    if (!found) {
      throw new Error(`No AgentHarnessInstance registered with id "${instanceId}"`);
    }
    return found;
  }

  list(): readonly AgentHarnessInstance[] {
    const seen = new Set<AgentHarnessInstance>(this.base.list());
    for (const inst of this.pooledInstances.values()) {
      seen.add(inst);
    }
    return Array.from(seen);
  }
}

/**
 * Headless MultiOps Daemon Server exposing HTTP (`/health`, `/rpc`) and WebSocket (`/ws`)
 * JSON-RPC 2.0 APIs, real-time workflow event streaming, cross-harness session management,
 * NPU device leasing, local hybrid RAG, and Stage 1/2/3 workflow orchestration.
 */
export class MultiOpsDaemonServer {
  readonly config: DaemonConfig;
  readonly workspaceManager: TaskWorkspaceManager;
  readonly ragEngine: LocalHybridRagEngine;
  readonly toolchainPort: AscendToolchainPort;
  readonly leaseManager: NpuDeviceLeaseManager;
  readonly strategyRegistry: Stage2StrategyRegistry;
  readonly sessionRegistry: HarnessSessionRegistry;
  readonly sessionStore: SessionStore;
  readonly harnessRegistry: AgentHarnessRegistry;
  readonly mcpRelayServer: HttpMcpRelayServer;
  readonly eventHub: WorkflowEventHub;
  readonly coordinatorReporter: CoordinatorReporter;
  readonly engine: DurableWorkflowEngine;
  readonly stageSkillLoader: StageSkillLoader;

  private readonly dynamicHarnessRegistry?: DynamicTaskHarnessRegistry;
  private readonly pendingAssistance = new Map<string, PendingAssistanceEntry>();
  private readonly backgroundRuns = new Map<string, Promise<void>>();
  private readonly backgroundSessionTurns = new Map<string, Promise<void>>();
  private readonly activeSessionHandles = new Map<string, ActiveSessionStartInfo>();
  private readonly sessionPersistQueues = new Map<string, Promise<void>>();
  private readonly taskEventPublishLocks = new Map<string, Promise<void>>();
  private readonly lastPublishedSeqByTask = new Map<string, number>();
  private readonly wsClients = new Set<WsClientContext>();
  private detectedHarnessesCache?: { at: number; result: DetectedHarnessInfo[] };
  private harnessWarmInFlight?: Promise<void>;
  private harnessDiscoveryStopped = false;
  private harnessDiscoveryGeneration = 0;

  private httpServer?: http.Server;
  private wss?: WebSocketServer;
  private address?: DaemonListenAddress;
  private readonly rendererDir: string;
  private readonly folderPicker: FolderPicker;
  private startedAtMs = Date.now();
  private initialized = false;
  private closing = false;

  constructor(options: MultiOpsDaemonServerOptions = {}) {
    this.config = options.config
      ? DaemonConfigSchema.parse(options.config)
      : getDefaultDaemonConfig();
    this.rendererDir = path.resolve(options.rendererDir ?? resolveDefaultRendererDir());
    this.folderPicker = options.folderPicker ?? createNativeFolderPicker();

    this.workspaceManager =
      options.workspaceManager ?? new TaskWorkspaceManager(this.config.homeDir);

    this.ragEngine =
      options.ragEngine ??
      new LocalHybridRagEngine({
        storeDir: path.join(this.config.homeDir, 'rag_store'),
        embeddingProvider: createEmbeddingProviderFromEnv(),
      });

    this.toolchainPort =
      options.toolchainPort ?? createToolchainPortFromConfig(this.config);

    this.leaseManager =
      options.leaseManager ??
      new NpuDeviceLeaseManager({ deviceIds: this.config.npuDeviceIds });

    this.strategyRegistry = options.strategyRegistry ?? createDefaultStage2Registry();
    this.sessionRegistry = options.sessionRegistry ?? new HarnessSessionRegistry();
    this.sessionStore = new SessionStore(this.config.homeDir);
    this.stageSkillLoader = new StageSkillLoader({
      homeDir: this.config.homeDir,
      ...(this.config.skillLibraryDir !== undefined
        ? { sharedLibraryDir: this.config.skillLibraryDir }
        : {}),
    });
    this.mcpRelayServer = options.mcpRelayServer ?? new HttpMcpRelayServer();
    const rawEventHub = new WorkflowEventHub(this.workspaceManager);
    const rawPublish = rawEventHub.publish.bind(rawEventHub);
    rawEventHub.publish = (envelope: WorkflowEventEnvelope): void => {
      const prevSeq = this.lastPublishedSeqByTask.get(envelope.taskId) ?? 0;
      if (envelope.seq <= prevSeq) {
        return;
      }
      this.lastPublishedSeqByTask.set(envelope.taskId, envelope.seq);
      rawPublish(envelope);
    };
    this.eventHub = rawEventHub;

    const onSessionChange = (action: SessionNotificationAction, session: ManagedSessionRecord) => {
      this.broadcastNotification(NOTIFICATION_METHODS.EVENT_SESSION, {
        action,
        session,
      });
      if (session.taskId) {
        this.schedulePersistTaskSessions(session.taskId);
      }
    };

    const onSessionStarted = async (info: ActiveSessionStartInfo) => {
      this.activeSessionHandles.set(info.dispatchId, info);
      const isInteractive = info.envelope.staticBriefMarkdown.includes('Mode: interactive_followup');
      const content = isInteractive
        ? info.envelope.perTurnPrompt.trim()
        : summarizeEnvelopeUserMessage(info.envelope.perTurnPrompt);
      await this.appendAndBroadcastSessionEntry({
        dispatchId: info.dispatchId,
        taskId: info.taskId,
        role: info.role,
        kind: 'user_message',
        content,
        meta: {
          instanceId: info.harness.instanceId,
          presetId: info.harness.presetId,
          protocolDriver: info.harness.protocolDriver,
          ...(isInteractive ? { interactiveFollowup: true } : {}),
        },
      });
    };

    const onAgentEvent = async (info: {
      dispatchId: string;
      taskId?: string;
      role: string;
      event: Parameters<typeof standardEventToTranscriptPayload>[0];
    }) => {
      const mapped = standardEventToTranscriptPayload(info.event);
      await this.appendAndBroadcastSessionEntry({
        dispatchId: info.dispatchId,
        taskId: info.taskId,
        role: info.role,
        kind: mapped.kind,
        content: mapped.content,
        meta: mapped.meta,
      });
    };

    const onSessionEnded = (dispatchId: string, handle: ActiveSessionStartInfo['handle']) => {
      const current = this.activeSessionHandles.get(dispatchId);
      if (current && current.handle === handle) {
        this.activeSessionHandles.delete(dispatchId);
      }
    };

    const trackingOptions: SessionTrackingWrapperOptions = {
      sessionRegistry: this.sessionRegistry,
      onSessionChange,
      onSessionStarted,
      onAgentEvent,
      onSessionEnded,
    };

    if (options.harnessRegistry) {
      this.harnessRegistry = wrapHarnessRegistryWithSessionTracking(
        options.harnessRegistry,
        trackingOptions,
      );
    } else if (this.config.demoMode) {
      this.harnessRegistry = createDemoHarnessRegistry({
        stepDelayMs: this.config.demoStepDelayMs,
        simulateStage3Rework: options.simulateStage3Rework ?? false,
        sessionRegistry: this.sessionRegistry,
        onSessionChange,
        onSessionStarted,
        onAgentEvent,
        onSessionEnded,
        roleBindings: this.config.defaultRoleBindings,
        customProfiles: this.config.customProfiles,
      });
    } else {
      const driverRegistry = new HarnessDriverRegistry();
      const executionBindings = this.config.defaultRoleBindings.map((binding) =>
        this.bindExecutionExecutable(binding),
      );
      const baseRegistry = new DefaultAgentHarnessRegistry(executionBindings, {
        driverRegistry,
        customProfiles: this.config.customProfiles,
      });
      const wrappedBase = wrapHarnessRegistryWithSessionTracking(baseRegistry, trackingOptions);
      this.dynamicHarnessRegistry = new DynamicTaskHarnessRegistry(
        wrappedBase,
        driverRegistry,
        this.config.customProfiles,
        trackingOptions,
        (binding) => this.resolveExecutionProfile(binding),
      );
      this.harnessRegistry = this.dynamicHarnessRegistry;
    }

    this.coordinatorReporter = new CoordinatorReporter({
      workspaceManager: this.workspaceManager,
      harnessRegistry: this.harnessRegistry,
      eventHub: this.eventHub,
      onBriefingGenerated: (briefing) => {
        this.broadcastNotification(NOTIFICATION_METHODS.COORDINATOR_BRIEFING, {
          taskId: briefing.taskId,
          briefing,
        });
      },
    });

    const engineWorkspaceManager = this.createCoordinatedWorkspaceManager(this.workspaceManager);

    this.engine = new DurableWorkflowEngine({
      workspaceManager: engineWorkspaceManager,
      ragEngine: this.ragEngine,
      toolchainPort: this.toolchainPort,
      leaseManager: this.leaseManager,
      strategyRegistry: this.strategyRegistry,
      harnessRegistry: this.harnessRegistry,
      stageSkillLoader: this.stageSkillLoader,
      mcpRelayServer: this.mcpRelayServer,
      eventHub: this.eventHub,
      armWallClockTimer: true,
      environmentDefaults: buildEnvironmentFingerprint(this.config),
      onHumanAssistanceRequest: (req) => this.handleHumanAssistanceRequest(req),
      onAgentMessage: (taskId, message) => {
        this.broadcastNotification(NOTIFICATION_METHODS.EVENT_AGENT_MESSAGE, {
          taskId,
          message,
        });
      },
    });

    // Prime the synchronous snapshot so the first SYSTEM_INFO is a cheap cache read;
    // live CLI probes still warm in the background after RPC traffic starts.
    this.detectedHarnessesCache = {
      at: Date.now(),
      result: discoverHarnessesAndModels(this.harnessProfilesForDiscovery(), {
        homeDir: this.discoveryUserHomeDir(),
        cacheFilePath: this.harnessModelsCacheFilePath(),
      }),
    };
  }

  /**
   * Initialize backing stores (directories, RAG index, HTTP MCP relay) and bind HTTP + WebSocket server.
   */
  async start(opts: { host?: string; port?: number } = {}): Promise<DaemonListenAddress> {
    if (this.address) {
      return this.address;
    }

    this.closing = false;
    this.harnessDiscoveryStopped = false;
    this.harnessDiscoveryGeneration += 1;
    this.startedAtMs = Date.now();
    await this.ensureInitialized();

    // Replay pending RAG writebacks from previous daemon sessions, including terminal tasks.
    void this.listAllTasksSafe()
      .then(async (tasks) => {
        for (const task of tasks) {
          await this.engine.replayRagWritebacks(task.taskId).catch(() => undefined);
        }
      })
      .catch(() => undefined);

    if (!this.mcpRelayServer.getAddress()) {
      await this.mcpRelayServer.start({ host: '127.0.0.1', port: 0 });
    }

    const host = opts.host ?? this.config.host;
    const port = opts.port ?? this.config.port;

    const httpServer = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    const wss = new WebSocketServer({
      server: httpServer,
      path: '/ws',
    });

    wss.on('connection', (ws) => {
      this.handleWsConnection(ws);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        httpServer.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        httpServer.off('error', onError);
        resolve();
      };
      httpServer.once('error', onError);
      httpServer.once('listening', onListening);
      httpServer.listen(port, host);
    });

    const bound = httpServer.address() as AddressInfo | null;
    if (!bound) {
      wss.close();
      httpServer.close();
      throw new Error('MultiOpsDaemonServer failed to acquire bound TCP address');
    }

    const publicHost =
      bound.address === '0.0.0.0' || bound.address === '::' ? '127.0.0.1' : bound.address;

    this.httpServer = httpServer;
    this.wss = wss;
    this.address = {
      host: publicHost,
      port: bound.port,
      httpUrl: `http://${publicHost}:${bound.port}`,
      wsUrl: `ws://${publicHost}:${bound.port}/ws`,
      mcpRelayUrl: this.mcpRelayServer.getAddress()?.baseUrl,
    };

    return this.address;
  }

  getAddress(): DaemonListenAddress | undefined {
    return this.address;
  }

  /**
   * Ensure home directories, RAG index, and persisted sessions are initialized.
   */
  async ensureInitialized(): Promise<void> {
    if (this.initialized) {
      return;
    }
    await fs.mkdir(path.join(this.config.homeDir, 'tasks'), { recursive: true });
    await this.ragEngine.initialize({ seedDefaultSpecs: true });
    await this.sessionStore.restoreAllSessions(this.sessionRegistry, this.config.customProfiles);
    this.initialized = true;
  }

  /**
   * Alias for `ensureInitialized()` to support explicit lifecycle initialization.
   */
  async initialize(): Promise<void> {
    return this.ensureInitialized();
  }

  /**
   * Invoke any JSON-RPC method directly in-process (useful for embedding or testing).
   */
  async invokeMethod(method: string, params?: unknown): Promise<unknown> {
    await this.ensureInitialized();
    return this.dispatchRpcMethod(method, params, undefined);
  }

  /**
   * Gracefully shut down active tasks, pending HITL prompts, WebSocket clients,
   * HTTP server, and the local HTTP MCP relay server.
   */
  async close(): Promise<void> {
    if (this.closing && !this.httpServer && !this.wss) {
      return;
    }
    this.closing = true;
    this.harnessDiscoveryStopped = true;

    // 1. Resolve any pending HITL requests with abort so active Stage 2 strategies exit cleanly.
    const nowIso = new Date().toISOString();
    for (const [requestId, entry] of this.pendingAssistance.entries()) {
      this.pendingAssistance.delete(requestId);
      entry.resolve({
        requestId,
        decision: 'abort',
        respondedAt: nowIso,
      });
    }

    // 2. Wait briefly for any background task runs to settle after interrupting.
    const activeSnapshots = await this.listAllTasksSafe();
    for (const summary of activeSnapshots) {
      if (summary.isActive) {
        await this.engine.interruptTask(summary.taskId, 'Daemon shutting down').catch(() => undefined);
      }
    }
    if (this.backgroundRuns.size > 0) {
      await Promise.allSettled(Array.from(this.backgroundRuns.values()));
    }
    for (const active of Array.from(this.activeSessionHandles.values())) {
      await active.handle.abort('Daemon shutting down').catch(() => undefined);
    }
    if (this.backgroundSessionTurns.size > 0) {
      await Promise.allSettled(Array.from(this.backgroundSessionTurns.values()));
    }
    if (this.sessionPersistQueues.size > 0) {
      await Promise.allSettled(Array.from(this.sessionPersistQueues.values()));
    }

    // 3. Unsubscribe and close all WebSocket clients.
    for (const client of Array.from(this.wsClients)) {
      for (const unsub of client.subscriptions.values()) {
        unsub();
      }
      client.subscriptions.clear();
      try {
        client.ws.close(1001, 'Daemon shutting down');
      } catch {
        // Ignore close errors during teardown
      }
    }
    this.wsClients.clear();

    if (this.wss) {
      const wss = this.wss;
      this.wss = undefined;
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    }

    if (this.httpServer) {
      const httpServer = this.httpServer;
      this.httpServer = undefined;
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        if (typeof httpServer.closeAllConnections === 'function') {
          httpServer.closeAllConnections();
        }
      });
    }

    this.address = undefined;
    await this.mcpRelayServer.close().catch(() => undefined);
  }

  // ---------------------------------------------------------------------------
  // HTTP & WebSocket Transport Handling
  // ---------------------------------------------------------------------------

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? '/';
    const pathname = rawUrl.split('?')[0] ?? '/';
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      setCorsHeaders(res);
      res.statusCode = 204;
      res.end();
      return;
    }

    if (method === 'GET' && pathname === '/health') {
      const health = this.buildHealthPayload();
      sendJson(res, 200, health);
      return;
    }

    if (pathname === '/rpc') {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST, OPTIONS');
        sendJson(res, 405, { error: 'Method Not Allowed' });
        return;
      }

      let parsedBody: unknown;
      try {
        parsedBody = await readJsonBody(req);
      } catch (err) {
        sendJson(res, 400, {
          jsonrpc: JSON_RPC_VERSION,
          id: null,
          error: {
            code: JSON_RPC_ERROR_CODES.PARSE_ERROR,
            message: err instanceof Error ? err.message : 'Parse error',
          },
        });
        return;
      }

      const response = await this.processJsonRpcMessage(parsedBody, undefined);
      if (response === undefined) {
        setCorsHeaders(res);
        res.statusCode = 202;
        res.end();
        return;
      }
      sendJson(res, 200, response);
      return;
    }

    if (
      (method === 'GET' || method === 'HEAD') &&
      pathname !== '/health' &&
      pathname !== '/rpc' &&
      pathname !== '/ws'
    ) {
      if (await this.tryServeStatic(pathname, method, res)) {
        return;
      }
    }

    sendJson(res, 404, { error: 'Not Found' });
  }

  /**
   * Serve the built renderer from `rendererDir`. Returns false when no build exists or the
   * path names a missing asset so the caller can keep the historical JSON 404 behavior.
   */
  private async tryServeStatic(
    pathname: string,
    method: string,
    res: ServerResponse,
  ): Promise<boolean> {
    const rootDir = this.rendererDir;
    const indexFile = path.join(rootDir, 'index.html');
    const hasBuild = await fs
      .stat(indexFile)
      .then((stat) => stat.isFile())
      .catch(() => false);
    if (!hasBuild) {
      return false;
    }

    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      sendJson(res, 400, { error: 'Malformed URL encoding' });
      return true;
    }
    if (decoded.includes('\0')) {
      sendJson(res, 400, { error: 'Malformed path' });
      return true;
    }

    const relative = decoded.replace(/^\/+/, '');
    const resolved = path.resolve(rootDir, relative);
    if (
      resolved !== rootDir &&
      !resolved.startsWith(rootDir.endsWith(path.sep) ? rootDir : `${rootDir}${path.sep}`)
    ) {
      sendJson(res, 403, { error: 'Forbidden' });
      return true;
    }

    let target = relative.length > 0 ? resolved : indexFile;
    let stat = await fs.stat(target).catch(() => undefined);
    if (stat?.isDirectory()) {
      target = path.join(target, 'index.html');
      stat = await fs.stat(target).catch(() => undefined);
    }
    if (!stat?.isFile()) {
      const ext = path.extname(relative).toLowerCase();
      if (ext !== '' && ext !== '.html') {
        return false;
      }
      target = indexFile;
    }

    const body = await fs.readFile(target).catch(() => undefined);
    if (!body) {
      sendJson(res, 404, { error: 'Not Found' });
      return true;
    }

    const contentType = STATIC_CONTENT_TYPES[path.extname(target).toLowerCase()];
    res.statusCode = 200;
    res.setHeader(
      'Content-Type',
      contentType ?? 'application/octet-stream',
    );
    res.setHeader('Content-Length', body.length);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (method === 'HEAD') {
      res.end();
      return true;
    }
    res.end(body);
    return true;
  }

  private handleWsConnection(ws: WebSocket): void {
    const ctx: WsClientContext = {
      ws,
      subscriptions: new Map(),
      postSendHooks: [],
    };
    this.wsClients.add(ctx);

    ws.on('message', (data) => {
      void (async () => {
        const text = typeof data === 'string' ? data : data.toString('utf8');
        let parsedBody: unknown;
        try {
          parsedBody = JSON.parse(text);
        } catch (err) {
          this.sendWsJson(ws, {
            jsonrpc: JSON_RPC_VERSION,
            id: null,
            error: {
              code: JSON_RPC_ERROR_CODES.PARSE_ERROR,
              message: err instanceof Error ? err.message : 'Invalid JSON',
            },
          });
          return;
        }

        const response = await this.processJsonRpcMessage(parsedBody, ctx);
        if (response !== undefined) {
          this.sendWsJson(ws, response);
        }
        while (ctx.postSendHooks.length > 0) {
          const hook = ctx.postSendHooks.shift()!;
          hook();
        }
      })();
    });

    const cleanup = () => {
      for (const unsub of ctx.subscriptions.values()) {
        unsub();
      }
      ctx.subscriptions.clear();
      this.wsClients.delete(ctx);
    };

    ws.on('close', cleanup);
    ws.on('error', cleanup);
  }

  private sendWsJson(ws: WebSocket, payload: unknown): void {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  private broadcastNotification(method: string, params: unknown): void {
    const frame = JSON.stringify({
      jsonrpc: JSON_RPC_VERSION,
      method,
      params,
    });
    for (const client of this.wsClients) {
      if (client.ws.readyState === client.ws.OPEN) {
        client.ws.send(frame);
      }
    }
  }

  private async processJsonRpcMessage(
    raw: unknown,
    wsClient: WsClientContext | undefined,
  ): Promise<unknown | undefined> {
    const parsedReq = JsonRpcRequestSchema.safeParse(raw);
    if (!parsedReq.success) {
      const maybeId =
        typeof raw === 'object' && raw !== null && 'id' in raw
          ? ((raw as { id?: unknown }).id as string | number | null | undefined) ?? null
          : null;
      return {
        jsonrpc: JSON_RPC_VERSION,
        id: maybeId,
        error: {
          code: JSON_RPC_ERROR_CODES.INVALID_REQUEST,
          message: 'Invalid JSON-RPC 2.0 request',
          data: parsedReq.error.issues,
        },
      };
    }

    const req = parsedReq.data;
    const isNotification = req.id === undefined;

    try {
      const result = await this.dispatchRpcMethod(req.method, req.params, wsClient, req.id);
      if (isNotification) {
        return undefined;
      }
      return {
        jsonrpc: JSON_RPC_VERSION,
        id: req.id ?? null,
        result,
      };
    } catch (err) {
      if (isNotification) {
        return undefined;
      }
      const mapped = this.mapErrorToRpc(err);
      return {
        jsonrpc: JSON_RPC_VERSION,
        id: req.id ?? null,
        error: mapped,
      };
    }
  }

  private mapErrorToRpc(err: unknown): { code: number; message: string; data?: unknown } {
    if (err instanceof RpcError) {
      return {
        code: err.code,
        message: err.message,
        ...(err.data !== undefined ? { data: err.data } : {}),
      };
    }
    if (err instanceof ZodError) {
      return {
        code: JSON_RPC_ERROR_CODES.INVALID_PARAMS,
        message: `Invalid params: ${err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
        data: err.issues,
      };
    }
    if (err instanceof InvalidStateTransitionError) {
      return {
        code: JSON_RPC_ERROR_CODES.INVALID_STATE,
        message: err.message,
      };
    }
    if (err instanceof SessionOwnershipError) {
      return {
        code: JSON_RPC_ERROR_CODES.CONFLICT,
        message: err.message,
        data: { dispatchId: err.dispatchId, currentState: err.currentState },
      };
    }
    if (err instanceof Stage1ValidationError) {
      return {
        code: JSON_RPC_ERROR_CODES.INVALID_STATE,
        message: err.message,
        data: { errors: err.errors, warnings: err.warnings },
      };
    }
    if (err instanceof PathContainmentError) {
      return {
        code: JSON_RPC_ERROR_CODES.FORBIDDEN,
        message: err.message,
        data: { kind: 'path_containment', relPath: err.relPath },
      };
    }
    if (err instanceof ReadOnlyTaskPathError) {
      return {
        code: JSON_RPC_ERROR_CODES.FORBIDDEN,
        message: err.message,
        data: { kind: 'read_only', relPath: err.relPath },
      };
    }
    if (err instanceof TaskFsInvalidTargetError) {
      return {
        code: JSON_RPC_ERROR_CODES.INVALID_PARAMS,
        message: err.message,
        data: { kind: 'invalid_target', relPath: err.relPath },
      };
    }
    if (err instanceof TaskFsGitError) {
      return {
        code: JSON_RPC_ERROR_CODES.INVALID_PARAMS,
        message: err.message,
        data: { kind: 'git_diff_error', command: err.command },
      };
    }
    if (isErrnoException(err) && err.code === 'ENOENT') {
      return {
        code: JSON_RPC_ERROR_CODES.NOT_FOUND,
        message: err.message,
      };
    }
    return {
      code: JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
      message: err instanceof Error ? err.message : String(err),
    };
  }

  private harnessProfilesForDiscovery(): ReturnType<typeof listBuiltinPresets> {
    const customIds = new Set(this.config.customProfiles.map((p) => p.profileId));
    return [
      ...listBuiltinPresets().filter((p) => !customIds.has(p.profileId)),
      ...this.config.customProfiles,
    ];
  }

  private discoveryUserHomeDir(): string {
    return this.config.userHomeDir ?? os.homedir();
  }

  private harnessModelsCacheFilePath(): string {
    return path.join(this.config.homeDir, 'harness-models-cache.json');
  }

  /** Resolve registry/PATH-only CLIs so selecting a detected harness can actually spawn it. */
  private resolveExecutionProfile(binding: RoleHarnessBinding): RuntimeProfile {
    const profile = resolveRuntimeProfile(binding, this.config.customProfiles);
    if (binding.executableOverride || !profile.executable) {
      return profile;
    }
    if (path.isAbsolute(profile.executable)) {
      return profile;
    }
    const resolved = resolveHarnessExecutable(profile.executable, {
      homeDir: this.discoveryUserHomeDir(),
    });
    return resolved ? { ...profile, executable: resolved } : profile;
  }

  private bindExecutionExecutable(binding: RoleHarnessBinding): RoleHarnessBinding {
    if (binding.executableOverride) return binding;
    const baseProfile = resolveRuntimeProfile(binding, this.config.customProfiles);
    const profile = this.resolveExecutionProfile(binding);
    if (
      !profile.executable ||
      profile.executable === baseProfile.executable
    ) {
      return binding;
    }
    return { ...binding, executableOverride: profile.executable };
  }

  private getDetectedHarnesses(forceRefresh = false): DetectedHarnessInfo[] {
    const now = Date.now();
    if (
      !forceRefresh &&
      this.detectedHarnessesCache !== undefined &&
      now - this.detectedHarnessesCache.at < 30_000
    ) {
      this.scheduleHarnessWarm();
      return structuredClone(this.detectedHarnessesCache.result);
    }
    const result = discoverHarnessesAndModels(this.harnessProfilesForDiscovery(), {
      homeDir: this.discoveryUserHomeDir(),
      cacheFilePath: this.harnessModelsCacheFilePath(),
      forceRefresh,
    });
    this.detectedHarnessesCache = { at: now, result };
    this.scheduleHarnessWarm();
    return structuredClone(result);
  }

  private scheduleHarnessWarm(): void {
    if (this.harnessDiscoveryStopped || this.closing) return;
    setImmediate(() => {
      void this.warmDetectedHarnessesInBackground();
    });
  }

  private warmDetectedHarnessesInBackground(): Promise<void> {
    if (this.harnessDiscoveryStopped || this.closing) {
      return Promise.resolve();
    }
    if (this.harnessWarmInFlight) return this.harnessWarmInFlight;
    const generation = this.harnessDiscoveryGeneration;
    const run = discoverHarnessesAndModelsAsync(
      this.harnessProfilesForDiscovery(),
      {
        homeDir: this.discoveryUserHomeDir(),
        cacheFilePath: this.harnessModelsCacheFilePath(),
        shouldPersistCache: () =>
          !this.harnessDiscoveryStopped && !this.closing,
      },
    )
      .then((result) => {
        if (
          this.harnessDiscoveryStopped ||
          this.closing ||
          generation !== this.harnessDiscoveryGeneration
        ) {
          return;
        }
        this.detectedHarnessesCache = { at: Date.now(), result };
      })
      .catch(() => undefined)
      .finally(() => {
        this.harnessWarmInFlight = undefined;
      });
    this.harnessWarmInFlight = run;
    return run;
  }

  private async refreshDetectedHarnessesAsync(
    forceRefresh = true,
  ): Promise<DetectedHarnessInfo[]> {
    const generation = ++this.harnessDiscoveryGeneration;
    const result = await discoverHarnessesAndModelsAsync(
      this.harnessProfilesForDiscovery(),
      {
        homeDir: this.discoveryUserHomeDir(),
        cacheFilePath: this.harnessModelsCacheFilePath(),
        forceRefresh,
        shouldPersistCache: () =>
          !this.harnessDiscoveryStopped && !this.closing,
      },
    );
    if (
      !this.harnessDiscoveryStopped &&
      !this.closing &&
      generation === this.harnessDiscoveryGeneration
    ) {
      this.detectedHarnessesCache = { at: Date.now(), result };
    }
    return structuredClone(result);
  }

  // ---------------------------------------------------------------------------
  // RPC Dispatcher & Method Implementations
  // ---------------------------------------------------------------------------

  private async dispatchRpcMethod(
    method: string,
    rawParams: unknown,
    wsClient: WsClientContext | undefined,
    _rpcId?: string | number | null,
  ): Promise<unknown> {
    if (!(method in RPC_METHOD_SCHEMAS)) {
      throw new RpcError(JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND, `Method not found: ${method}`);
    }

    const typedMethod = method as RpcMethod;
    const schemaEntry = RPC_METHOD_SCHEMAS[typedMethod];
    const params = schemaEntry.params.parse(rawParams);

    switch (typedMethod) {
      case RPC_METHODS.SYSTEM_HEALTH: {
        return this.buildHealthPayload();
      }

      case RPC_METHODS.SYSTEM_INFO: {
        const builtin = listBuiltinPresets();
        const customIds = new Set(this.config.customProfiles.map((p) => p.profileId));
        const harnessPresets = [
          ...builtin.filter((p) => !customIds.has(p.profileId)),
          ...this.config.customProfiles,
        ];

        return {
          homeDir: this.config.homeDir,
          toolchainMode: this.config.toolchainMode,
          demoMode: this.config.demoMode,
          npuPool: this.leaseManager.getStatus(),
          stage2Strategies: this.strategyRegistry.list().map((s) => ({
            id: s.id,
            displayName: s.displayName,
            version: s.version,
            capabilities: s.capabilities,
            execution: {
              parallelBranches: s.capabilities.supportsParallelExecution ?? false,
              multiFidelity: s.capabilities.supportsMultiFidelity ?? false,
              outerLoop: s.capabilities.supportsOuterLoopToggle,
              optionKeys: [...(s.optionKeys ?? [])],
            },
          })),
          harnessPresets,
          ragStats: this.ragEngine.getStats(),
          defaultRoleBindings: this.config.defaultRoleBindings,
          defaultBudgetLimit: this.config.defaultBudgetLimit,
          stageSkills: await this.stageSkillLoader.listAvailable(),
          detectedHarnesses: this.getDetectedHarnesses(),
        };
      }

      case RPC_METHODS.SYSTEM_REFRESH_HARNESSES: {
        return {
          detectedHarnesses: await this.refreshDetectedHarnessesAsync(true),
        };
      }

      case RPC_METHODS.SYSTEM_LIST_DIRECTORIES: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.SYSTEM_LIST_DIRECTORIES]['params']['parse']
        >;
        const requested = p.path?.trim()
          ? path.resolve(expandHomePath(p.path.trim()))
          : this.config.homeDir;
        let stat;
        try {
          stat = await fs.stat(requested);
        } catch (err) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            `Directory not found: ${requested}`,
            err instanceof Error ? err.message : String(err),
          );
        }
        if (!stat.isDirectory()) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            `Not a directory: ${requested}`,
          );
        }
        let entries;
        try {
          entries = await fs.readdir(requested, { withFileTypes: true });
        } catch (err) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            `Directory is not readable: ${requested}`,
            err instanceof Error ? err.message : String(err),
          );
        }
        const directories = entries
          .filter((entry) => entry.isDirectory())
          .map((entry) => ({
            name: entry.name,
            path: path.join(requested, entry.name),
          }))
          .sort((a, b) => a.name.localeCompare(b.name));
        const parent = path.dirname(requested);
        return {
          currentPath: requested,
          ...(parent !== requested ? { parentPath: parent } : {}),
          roots: await listDirectoryRoots(),
          directories,
        };
      }

      case RPC_METHODS.SYSTEM_PICK_DIRECTORY: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.SYSTEM_PICK_DIRECTORY]['params']['parse']
        >;
        const result = await this.folderPicker({
          ...(p.initialPath !== undefined ? { initialPath: p.initialPath } : {}),
          ...(p.title !== undefined ? { title: p.title } : {}),
        });
        const selected = result.path?.trim() ? path.resolve(expandHomePath(result.path.trim())) : null;
        return {
          path: selected,
          cancelled: result.cancelled || selected === null,
        };
      }

      case RPC_METHODS.RAG_MECHANISMS_LIST: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.RAG_MECHANISMS_LIST]['params']['parse']
        >;
        return {
          mechanisms: this.ragEngine.listHardwareMechanisms({
            ...(p.status !== undefined ? { status: p.status } : {}),
          }),
        };
      }

      case RPC_METHODS.RAG_MECHANISMS_OVERRIDE: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.RAG_MECHANISMS_OVERRIDE]['params']['parse']
        >;
        return {
          mechanism: await this.ragEngine.overrideHardwareMechanismStatus(
            p.id,
            p.status,
            p.reason,
            p.reviewer ?? 'human',
          ),
        };
      }

      case RPC_METHODS.TASK_LIST: {
        const tasks = await this.listAllTasksSafe();
        return { tasks };
      }

      case RPC_METHODS.TASK_GET: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_GET]['params']['parse']
        >;
        const snap = await this.engine.getTaskSnapshot(p.taskId);
        const layout = this.workspaceManager.getLayout(p.taskId);

        const stage1Draft = await this.readOptionalJson(
          path.join(layout.stage1Dir, DRAFT_FILENAME),
          Stage1DesignDraftSchema,
        );
        const frozenSpec = await this.readOptionalJson(
          path.join(layout.frozenDir, 'spec_contract.json'),
          FrozenSpecContractSchema,
        );
        const deliveryReport = await this.readOptionalJson(
          path.join(layout.deliveryDir, VERIFICATION_REPORT_FILENAME),
          VerificationReportSchema,
        );

        const pendingForTask: PendingAssistanceRequest[] = [];
        for (const entry of this.pendingAssistance.values()) {
          if (entry.request.taskId === p.taskId) {
            pendingForTask.push(entry.request);
          }
        }

        return {
          taskId: snap.taskId,
          isActive: snap.isActive || this.backgroundRuns.has(p.taskId),
          meta: snap.taskMeta,
          checkpoint: snap.checkpoint,
          ...(stage1Draft ? { stage1Draft } : {}),
          ...(frozenSpec ? { frozenSpec } : {}),
          ...(deliveryReport ? { deliveryReport } : {}),
          ...(pendingForTask.length > 0 ? { pendingAssistance: pendingForTask } : {}),
        };
      }

      case RPC_METHODS.TASK_UPDATE_ROLE_BINDING: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_UPDATE_ROLE_BINDING]['params']['parse']
        >;
        const meta = await this.workspaceManager.updateTaskMeta(p.taskId, (current) => {
          const index = current.config.roleBindings.findIndex(
            (binding) => binding.role === p.role,
          );
          if (index < 0) {
            throw new RpcError(
              JSON_RPC_ERROR_CODES.INVALID_PARAMS,
              `Role "${p.role}" is not configured for task "${p.taskId}"`,
            );
          }
          const nextBinding: RoleHarnessBinding = {
            ...current.config.roleBindings[index]!,
          };
          if (p.model !== undefined) {
            const model = p.model.trim();
            if (model) nextBinding.model = model;
            else delete nextBinding.model;
          }
          if (p.reasoningEffort !== undefined) {
            const reasoningEffort = p.reasoningEffort.trim();
            if (reasoningEffort) nextBinding.reasoningEffort = reasoningEffort;
            else delete nextBinding.reasoningEffort;
          }
          const roleBindings = [...current.config.roleBindings];
          roleBindings[index] = nextBinding;
          return {
            ...current,
            config: { ...current.config, roleBindings },
          };
        });
        return { taskId: p.taskId, meta };
      }

      case RPC_METHODS.TASK_CREATE: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_CREATE]['params']['parse']
        >;
        const taskId =
          p.taskId ??
          `task-${sanitizeTaskSlug(p.operatorName)}-${crypto.randomUUID().slice(0, 6)}`;

        let workspaceDir: string | undefined;
        let autoSkillLibraryDir: string | undefined;
        if (p.workspaceDir !== undefined) {
          const expanded = expandHomePath(p.workspaceDir.trim());
          if (expanded.trim().length === 0) {
            throw new RpcError(
              JSON_RPC_ERROR_CODES.INVALID_PARAMS,
              'workspaceDir must not resolve to an empty path',
            );
          }
          workspaceDir = path.resolve(expanded);
          await fs.mkdir(workspaceDir, { recursive: true });
          const stat = await fs.stat(workspaceDir);
          if (!stat.isDirectory()) {
            throw new RpcError(
              JSON_RPC_ERROR_CODES.INVALID_PARAMS,
              `workspaceDir is not a directory: ${workspaceDir}`,
            );
          }
          if (p.skillLibraryDir === undefined) {
            for (const candidate of [
              path.join(workspaceDir, '.agents', 'skills'),
              path.join(workspaceDir, 'skills'),
            ]) {
              try {
                if ((await fs.stat(candidate)).isDirectory()) {
                  autoSkillLibraryDir = workspaceDir;
                  break;
                }
              } catch {
                // No workspace-local skill library.
              }
            }
          }
        }
        const effectiveSkillLibraryDir =
          p.skillLibraryDir !== undefined
            ? path.resolve(expandHomePath(p.skillLibraryDir))
            : autoSkillLibraryDir;

        const roleBindings = p.roleBindings ?? this.config.defaultRoleBindings;
        const effectiveBudget = p.budgetLimit ?? this.config.defaultBudgetLimit;
        const strategyId = p.stage2StrategyId ?? 'leader-subagent-dual-loop';
        let resolvedStage2: ReturnType<typeof resolveStage2Config>;
        try {
          resolvedStage2 = resolveStage2Config(this.strategyRegistry, strategyId, {
            strategyOptions: p.strategyOptions,
            enableRag: p.enableRag,
            enableOuterLoop: p.enableOuterLoop,
            stagnationWindowW: p.stagnationWindowW,
            parallelBranches: p.parallelBranches,
            enableMultiFidelity: p.enableMultiFidelity,
            enableFailureTriage: p.enableFailureTriage,
            enableCrossBranchCrossover: p.enableCrossBranchCrossover,
            maxDebugRetries: p.maxDebugRetries,
            enableM0AuditOnGreen: p.enableM0AuditOnGreen,
            enableCompanionPackageExemption: p.enableCompanionPackageExemption,
            maxBranchesK: effectiveBudget.maxBranchesK,
          }, 'strict');
        } catch (err) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            err instanceof Error ? err.message : String(err),
          );
        }
        if (this.dynamicHarnessRegistry) {
          this.dynamicHarnessRegistry.registerBindingsIfAbsent(roleBindings);
        }

        const resolvedEffective = resolvedStage2.effective as Record<string, unknown>;
        // Effective values win; the preserved request fills any strategy-schema field the
        // plugin did not echo back so a nested false/9 can never fall back to a hardcoded default.
        const resolvedMaterialized = {
          ...resolvedStage2.requested,
          ...resolvedEffective,
        };
        const effectiveFlag = (key: string, fallback: boolean): boolean =>
          typeof resolvedMaterialized[key] === 'boolean'
            ? (resolvedMaterialized[key] as boolean)
            : fallback;
        const effectiveNumber = (key: string, fallback: number): number =>
          typeof resolvedMaterialized[key] === 'number'
            ? (resolvedMaterialized[key] as number)
            : fallback;
        const taskMeta: TaskMeta = TaskMetaSchema.parse({
          schemaVersion: '1.0',
          taskId,
          operatorName: p.operatorName,
          requirementPrompt: p.requirementPrompt,
          ...(p.initialInputs ? { initialInputs: p.initialInputs } : {}),
          config: {
            stage2StrategyId: strategyId,
            roleBindings,
            ...(workspaceDir !== undefined ? { workspaceDir } : {}),
            budgetLimit: effectiveBudget,
            deliveryMode: p.deliveryMode ?? { kind: 'budget_optimal' },
            // Materialize the resolved effective values, not hardcoded defaults. Nested
            // strategyOptions such as {enableRag:false, enableOuterLoop:false,
            // stagnationWindowW:9} must remain authoritative during execution.
            enableRag: effectiveFlag('enableRag', p.enableRag ?? true),
            enableOuterLoop: effectiveFlag('enableOuterLoop', p.enableOuterLoop ?? true),
            stagnationWindowW: effectiveNumber(
              'stagnationWindowW',
              p.stagnationWindowW ?? 2,
            ),
            ...(resolvedMaterialized['parallelBranches'] !== undefined
              ? { parallelBranches: resolvedMaterialized['parallelBranches'] as number }
              : p.parallelBranches !== undefined
                ? { parallelBranches: p.parallelBranches }
                : {}),
            ...(resolvedMaterialized['enableMultiFidelity'] !== undefined
              ? { enableMultiFidelity: resolvedMaterialized['enableMultiFidelity'] as boolean }
              : p.enableMultiFidelity !== undefined
                ? { enableMultiFidelity: p.enableMultiFidelity }
                : {}),
            ...(p.enableFailureTriage !== undefined
              ? { enableFailureTriage: p.enableFailureTriage }
              : {}),
            ...(p.enableCrossBranchCrossover !== undefined
              ? { enableCrossBranchCrossover: p.enableCrossBranchCrossover }
              : {}),
            ...(p.maxDebugRetries !== undefined ? { maxDebugRetries: p.maxDebugRetries } : {}),
            ...(p.enableM0AuditOnGreen !== undefined
              ? { enableM0AuditOnGreen: p.enableM0AuditOnGreen }
              : {}),
            ...(p.enableCompanionPackageExemption !== undefined
              ? { enableCompanionPackageExemption: p.enableCompanionPackageExemption }
              : {}),
            strategyOptions: resolvedEffective,
            enableStageSkills: p.enableStageSkills ?? true,
            ...(p.stageSkills !== undefined ? { stageSkills: p.stageSkills } : {}),
            ...(effectiveSkillLibraryDir !== undefined
              ? { skillLibraryDir: effectiveSkillLibraryDir }
              : {}),
          },
          environment: buildEnvironmentFingerprint(this.config),
          createdAt: new Date().toISOString(),
        });

        const snap = await this.engine.createTask(taskMeta);
        return {
          taskId: snap.taskId,
          meta: snap.taskMeta,
          checkpoint: snap.checkpoint,
        };
      }

      case RPC_METHODS.TASK_COMMS_LIST: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_COMMS_LIST]['params']['parse']
        >;
        return {
          messages: await this.workspaceManager.readAgentCommsMessages(
            p.taskId,
            p.afterSeq ?? 0,
          ),
        };
      }

      case RPC_METHODS.TASK_COMMS_SEND: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_COMMS_SEND]['params']['parse']
        >;
        return {
          message: await this.engine.postAgentCommsMessage(p.taskId, {
            fromRole: 'user',
            toRole: p.toRole,
            kind: p.kind ?? 'steering',
            subject: p.subject,
            body: p.body,
            ...(p.branchId !== undefined ? { branchId: p.branchId } : {}),
            ...(p.replyToId !== undefined ? { replyToId: p.replyToId } : {}),
          }),
        };
      }

      case RPC_METHODS.TASK_EVENTS: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_EVENTS]['params']['parse']
        >;
        // Ensure task exists
        await this.workspaceManager.loadTaskMeta(p.taskId);
        let events = await this.workspaceManager.readEvents(p.taskId, p.afterSeq);
        events.sort((a, b) => a.seq - b.seq);
        if (p.limit !== undefined && events.length > p.limit) {
          events = events.slice(0, p.limit);
        }
        const lastSeq =
          events.length > 0 ? events[events.length - 1]!.seq : p.afterSeq;
        return {
          taskId: p.taskId,
          events,
          lastSeq,
        };
      }

      case RPC_METHODS.TASK_STAGE1_RUN: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_STAGE1_RUN]['params']['parse']
        >;
        const res = await this.engine.runStage1(p.taskId, {
          requirementPrompt: p.requirementPrompt,
          timeoutMs: p.timeoutMs,
          maxAutoRepairRounds: p.maxAutoRepairRounds,
          modelOverride: p.modelOverride,
        });
        await this.runSerializedForTask(p.taskId, () =>
          this.coordinatorReporter.handleStage1DraftReady(p.taskId),
        ).catch(() => undefined);
        return {
          taskId: p.taskId,
          draft: res.draft,
          roundsUsed: res.roundsUsed,
          warnings: res.validation.warnings,
          draftPath: res.draftPath,
        };
      }

      case RPC_METHODS.TASK_STAGE1_REVISE: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_STAGE1_REVISE]['params']['parse']
        >;
        const res = await this.engine.reviseStage1Draft(p.taskId, p.feedback, {
          timeoutMs: p.timeoutMs,
          maxAutoRepairRounds: p.maxAutoRepairRounds,
          modelOverride: p.modelOverride,
        });
        await this.runSerializedForTask(p.taskId, () =>
          this.coordinatorReporter.handleStage1DraftReady(p.taskId, { revised: true }),
        ).catch(() => undefined);
        return {
          taskId: p.taskId,
          draft: res.draft,
          roundsUsed: res.roundsUsed,
          warnings: res.validation.warnings,
          draftPath: res.draftPath,
        };
      }

      case RPC_METHODS.TASK_STAGE1_FREEZE: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_STAGE1_FREEZE]['params']['parse']
        >;
        const res = await this.engine.confirmAndFreezeSpec(p.taskId, p.overrides);
        await this.runSerializedForTask(p.taskId, () =>
          this.coordinatorReporter.handleSpecFrozen(p.taskId, res.manifestSha256),
        ).catch(() => undefined);
        return {
          taskId: p.taskId,
          frozenDir: res.frozenDir,
          manifestSha256: res.manifestSha256,
          checkpoint: res.checkpoint,
        };
      }

      case RPC_METHODS.TASK_RUN: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_RUN]['params']['parse']
        >;
        const checkpoint = await this.workspaceManager.loadCheckpoint(p.taskId);
        if (checkpoint.state === 'S1_SPEC_DESIGNING') {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.INVALID_STATE,
            `Task "${p.taskId}" is still in S1_SPEC_DESIGNING; run Stage 1 and freeze spec first`,
          );
        }
        if (this.backgroundRuns.has(p.taskId)) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.CONFLICT,
            `Task "${p.taskId}" is already running`,
          );
        }
        if (isTerminalState(checkpoint.state)) {
          return {
            taskId: p.taskId,
            started: false,
            state: checkpoint.state,
          };
        }

        const runPromise = this.engine
          .runFromCurrentState(p.taskId, {
            warmupRuns: p.warmupRuns,
            repeatRuns: p.repeatRuns,
            buildTimeoutMs: p.buildTimeoutMs,
            auditTimeoutMs: p.auditTimeoutMs,
            auditModelOverride: p.auditModelOverride,
          })
          .then(() => undefined)
          .catch(() => undefined)
          .finally(() => {
            this.backgroundRuns.delete(p.taskId);
          });

        this.backgroundRuns.set(p.taskId, runPromise);

        return {
          taskId: p.taskId,
          started: true,
          state: checkpoint.state,
        };
      }

      case RPC_METHODS.TASK_INTERRUPT: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_INTERRUPT]['params']['parse']
        >;
        const checkpoint = await this.engine.interruptTask(p.taskId, p.reason);
        return {
          taskId: p.taskId,
          checkpoint,
        };
      }

      case RPC_METHODS.TASK_RECOVER: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_RECOVER]['params']['parse']
        >;
        const recovered = await this.engine.recoverInterruptedTask(p.taskId);
        let resumed = false;
        if (
          p.autoResume &&
          !isTerminalState(recovered.recoveredToState) &&
          recovered.recoveredToState !== 'S1_SPEC_DESIGNING' &&
          !this.backgroundRuns.has(p.taskId)
        ) {
          const runPromise = this.engine
            .runFromCurrentState(p.taskId)
            .then(() => undefined)
            .catch(() => undefined)
            .finally(() => {
              this.backgroundRuns.delete(p.taskId);
            });
          this.backgroundRuns.set(p.taskId, runPromise);
          resumed = true;
        }
        return {
          taskId: p.taskId,
          checkpoint: recovered.checkpoint,
          recoveredToState: recovered.recoveredToState,
          abortedOutboxCount: recovered.abortedOutboxEntries.length,
          resumed,
        };
      }

      case RPC_METHODS.TASK_STEER: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_STEER]['params']['parse']
        >;
        const res = await this.engine.steerActiveStage2(p.taskId, {
          instruction: p.instruction,
          branchId: p.branchId,
          annotations: p.annotations,
        });
        return {
          taskId: p.taskId,
          delivered: res.delivered,
          messageId: res.message.messageId,
          event: res.event,
        };
      }

      case RPC_METHODS.HUMAN_RESPOND_ASSISTANCE: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.HUMAN_RESPOND_ASSISTANCE]['params']['parse']
        >;
        const pending = this.pendingAssistance.get(p.requestId);
        if (!pending) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.NOT_FOUND,
            `No pending human assistance request with id "${p.requestId}"`,
          );
        }
        this.pendingAssistance.delete(p.requestId);
        const respondedAt = new Date().toISOString();
        pending.resolve({
          requestId: p.requestId,
          decision: p.decision,
          ...(p.instruction !== undefined ? { instruction: p.instruction } : {}),
          ...(p.selectedAction !== undefined ? { selectedAction: p.selectedAction } : {}),
          respondedAt,
        });
        this.broadcastNotification(NOTIFICATION_METHODS.EVENT_ASSISTANCE_RESOLVED, {
          requestId: p.requestId,
          taskId: pending.request.taskId,
          decision: p.decision,
          ...(p.instruction !== undefined ? { instruction: p.instruction } : {}),
          ...(p.selectedAction !== undefined ? { selectedAction: p.selectedAction } : {}),
          respondedAt,
        });
        return {
          requestId: p.requestId,
          accepted: true,
          respondedAt,
        };
      }

      case RPC_METHODS.TASK_STAGE2_BRANCHES: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_STAGE2_BRANCHES]['params']['parse']
        >;
        const taskMeta = await this.workspaceManager.loadTaskMeta(p.taskId);
        const layout = this.workspaceManager.getLayout(p.taskId);

        const repoHeadPath = path.join(layout.stage2RepoDir, 'HEAD');
        try {
          await fs.access(repoHeadPath);
        } catch (err) {
          if (isErrnoException(err) && err.code === 'ENOENT') {
            return { taskId: p.taskId, branches: [] };
          }
          throw err;
        }

        const gitWorkspace = new Stage2GitWorkspace(
          layout.stage2RepoDir,
          layout.stage2BranchesDir,
        );
        const [branches, events, refShaMap] = await Promise.all([
          gitWorkspace.listBranches(),
          this.workspaceManager.readEvents(p.taskId),
          execGitReadRefs(layout.stage2RepoDir),
        ]);

        const baseRefByBranch = new Map<string, string>();
        const candidatesByBranch = new Map<
          string,
          Array<{
            candidateId: string;
            candidateRef: string;
            commitSha: string;
            summary: string;
            metrics?: unknown;
            timestamp?: string;
          }>
        >();

        for (const ev of events) {
          if (ev.type !== 'stage2.domain' || !ev.payload || typeof ev.payload !== 'object') {
            continue;
          }
          const domain = ev.payload as Stage2DomainEvent;
          if (domain.kind === 'branch.created' && domain.fromCandidateRef) {
            baseRefByBranch.set(domain.branchId, domain.fromCandidateRef);
          } else if (domain.kind === 'candidate.committed') {
            let list = candidatesByBranch.get(domain.branchId);
            if (!list) {
              list = [];
              candidatesByBranch.set(domain.branchId, list);
            }
            const entry = {
              candidateId: domain.candidateId,
              candidateRef: domain.candidateRef,
              commitSha: refShaMap.get(domain.candidateRef) ?? '',
              summary: `Candidate ${domain.candidateId}`,
              ...(domain.metrics ? { metrics: domain.metrics } : {}),
              timestamp: ev.timestamp,
            };
            const existingIdx = list.findIndex(
              (candidate) => candidate.candidateRef === domain.candidateRef,
            );
            if (existingIdx >= 0) {
              list[existingIdx] = entry;
            } else {
              list.push(entry);
            }
          }
        }

        return {
          taskId: p.taskId,
          branches: branches.map((b) => ({
            branchId: b.branchId,
            worktreePath: b.worktreePath,
            branchName: b.branchName,
            headCommitSha: b.headCommitSha,
            ...(b.baseCandidateRef ?? baseRefByBranch.get(b.branchId)
              ? { baseCandidateRef: b.baseCandidateRef ?? baseRefByBranch.get(b.branchId) }
              : {}),
            candidates: candidatesByBranch.get(b.branchId) ?? [],
          })),
        };
      }

      case RPC_METHODS.TASK_STAGE2_DIFF: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_STAGE2_DIFF]['params']['parse']
        >;
        await this.workspaceManager.loadTaskMeta(p.taskId);
        const layout = this.workspaceManager.getLayout(p.taskId);
        const gitWorkspace = new Stage2GitWorkspace(
          layout.stage2RepoDir,
          layout.stage2BranchesDir,
        );
        const diff = await gitWorkspace.diffCandidates(p.baseRef, p.targetRef);
        const counts = countDiffLines(diff.unifiedDiff);
        return {
          taskId: p.taskId,
          baseRef: diff.baseRef,
          targetRef: diff.targetRef,
          patch: diff.unifiedDiff,
          filesChanged: diff.changedFiles,
          insertions: counts.insertions,
          deletions: counts.deletions,
        };
      }

      case RPC_METHODS.TASK_STAGE2_FILE_DIFF: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_STAGE2_FILE_DIFF]['params']['parse']
        >;
        await this.workspaceManager.loadTaskMeta(p.taskId);
        const layout = this.workspaceManager.getLayout(p.taskId);
        const result = await getStage2FileDiff(layout.taskDir, {
          branchId: p.branchId,
          baseRef: p.baseRef,
          targetRef: p.targetRef,
          filePath: p.filePath,
        });
        return {
          taskId: p.taskId,
          ...result,
        };
      }

      case RPC_METHODS.TASK_FS_LIST_DIR: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_FS_LIST_DIR]['params']['parse']
        >;
        await this.workspaceManager.loadTaskMeta(p.taskId);
        const layout = this.workspaceManager.getLayout(p.taskId);
        const result = await listTaskDir(layout.taskDir, p.relPath);
        return {
          taskId: p.taskId,
          ...result,
        };
      }

      case RPC_METHODS.TASK_FS_SEARCH_FILES: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_FS_SEARCH_FILES]['params']['parse']
        >;
        await this.workspaceManager.loadTaskMeta(p.taskId);
        const layout = this.workspaceManager.getLayout(p.taskId);
        const result = await searchTaskFiles(layout.taskDir, {
          query: p.query,
          scope: p.scope,
          limit: p.limit,
        });
        return {
          taskId: p.taskId,
          ...result,
        };
      }

      case RPC_METHODS.TASK_FS_READ_FILE: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_FS_READ_FILE]['params']['parse']
        >;
        await this.workspaceManager.loadTaskMeta(p.taskId);
        const layout = this.workspaceManager.getLayout(p.taskId);
        const result = await readTaskFile(layout.taskDir, p.relPath, p.maxBytes);
        return {
          taskId: p.taskId,
          ...result,
        };
      }

      case RPC_METHODS.TASK_FS_WRITE_FILE: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_FS_WRITE_FILE]['params']['parse']
        >;
        await this.workspaceManager.loadTaskMeta(p.taskId);
        const layout = this.workspaceManager.getLayout(p.taskId);
        const result = await writeTaskFile(layout.taskDir, p.relPath, p.content);
        return {
          taskId: p.taskId,
          ...result,
        };
      }

      case RPC_METHODS.TASK_STAGE2_STATE: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_STAGE2_STATE]['params']['parse']
        >;
        await this.workspaceManager.loadTaskMeta(p.taskId);
        const [snapshot, allEvents] = await Promise.all([
          this.workspaceManager.loadStage2Snapshot(p.taskId),
          this.workspaceManager.readEvents(p.taskId),
        ]);
        const strategyState = snapshot?.state;
        const trajectoryTypes = new Set([
          'state.transitioned',
          'stage2.domain',
          'stage2.outcome',
          'stage3.gate_result',
          'budget.updated',
          'human.steering',
        ]);
        const publicSnapshot = normalizeStage2PublicSnapshot(strategyState);
        const trajectory = allEvents.filter(
          (ev) =>
            trajectoryTypes.has(ev.type) &&
            (p.cursor === undefined || ev.seq >= p.cursor),
        );
        return {
          taskId: p.taskId,
          ...(snapshot?.snapshotSeq !== undefined
            ? { snapshotSeq: snapshot.snapshotSeq }
            : {}),
          ...(snapshot?.stageRevision !== undefined
            ? { stageRevision: snapshot.stageRevision }
            : {}),
          ...(strategyState !== undefined ? { strategyState } : {}),
          ...(publicSnapshot !== undefined ? { publicSnapshot } : {}),
          trajectoryEvents:
            p.limit !== undefined ? trajectory.slice(-p.limit) : trajectory,
        };
      }

      case RPC_METHODS.TASK_DELIVERY_INSPECT: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_DELIVERY_INSPECT]['params']['parse']
        >;
        await this.workspaceManager.loadTaskMeta(p.taskId);
        const layout = this.workspaceManager.getLayout(p.taskId);

        let exists = false;
        try {
          const stat = await fs.stat(layout.deliveryDir);
          exists = stat.isDirectory();
        } catch {
          exists = false;
        }

        if (!exists) {
          return {
            taskId: p.taskId,
            deliveryDir: layout.deliveryDir,
            exists: false,
            files: [],
          };
        }

        const [files, report, budgetStopSummary] = await Promise.all([
          collectDeliveryFiles(layout.deliveryDir),
          this.readOptionalJson(
            path.join(layout.deliveryDir, VERIFICATION_REPORT_FILENAME),
            VerificationReportSchema,
          ),
          this.readOptionalRawJson(path.join(layout.deliveryDir, 'budget_stop_summary.json')),
        ]);

        return {
          taskId: p.taskId,
          deliveryDir: layout.deliveryDir,
          exists: true,
          ...(report ? { report } : {}),
          ...(budgetStopSummary !== undefined ? { budgetStopSummary } : {}),
          files,
        };
      }

      case RPC_METHODS.TASK_DELIVERY_EXPORT: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.TASK_DELIVERY_EXPORT]['params']['parse']
        >;
        const taskMeta = await this.workspaceManager.loadTaskMeta(p.taskId);
        const layout = this.workspaceManager.getLayout(p.taskId);
        const deliveryFiles = await collectDeliveryFiles(layout.deliveryDir);
        if (deliveryFiles.length === 0) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.NOT_FOUND,
            `Delivery bundle for task "${p.taskId}" is empty or not ready`,
          );
        }

        const targetDir = path.resolve(p.targetDir);
        if (p.overwrite) {
          await fs.rm(targetDir, { recursive: true, force: true });
        } else {
          try {
            const existing = await fs.readdir(targetDir);
            if (existing.length > 0) {
              throw new RpcError(
                JSON_RPC_ERROR_CODES.CONFLICT,
                `Target export directory "${targetDir}" is not empty`,
              );
            }
          } catch (err) {
            if (!isErrnoException(err) || err.code !== 'ENOENT') {
              throw err;
            }
          }
        }

        const copied = await copyDirectoryContents(layout.deliveryDir, targetDir);
        const workspaceDir = taskMeta.config.workspaceDir;
        if (workspaceDir !== undefined) {
          const workspaceTarget = path.join(
            workspaceDir,
            `${sanitizeTaskSlug(taskMeta.operatorName)}-${p.taskId}`,
          );
          if (path.resolve(workspaceTarget) !== path.resolve(targetDir)) {
            try {
              await copyDirectoryContents(layout.deliveryDir, workspaceTarget);
            } catch (err) {
              process.stderr.write(
                `[warn] workspace delivery sync failed for ${p.taskId}: ${
                  err instanceof Error ? err.message : String(err)
                }
`,
              );
            }
          }
        }
        return {
          taskId: p.taskId,
          sourceDir: layout.deliveryDir,
          exportedDir: targetDir,
          fileCount: copied.length,
          files: copied,
        };
      }

      case RPC_METHODS.SESSION_LIST: {
        const p = params as
          | { taskId?: string }
          | undefined;
        const sessions = p?.taskId
          ? this.sessionRegistry.listByTask(p.taskId)
          : this.sessionRegistry.list();
        return { sessions };
      }

      case RPC_METHODS.SESSION_GET_TRANSCRIPT: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.SESSION_GET_TRANSCRIPT]['params']['parse']
        >;
        const session = this.sessionRegistry.get(p.dispatchId);
        if (!session) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.NOT_FOUND,
            `Unknown session dispatchId "${p.dispatchId}"`,
          );
        }
        if (p.taskId && session.taskId && session.taskId !== p.taskId) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.NOT_FOUND,
            `Session "${p.dispatchId}" does not belong to task "${p.taskId}"`,
          );
        }
        const entries = await this.sessionStore.readTranscript(
          p.taskId ?? session.taskId,
          p.dispatchId,
          p.afterIndex,
          { session },
        );
        return { session, entries };
      }

      case RPC_METHODS.SESSION_SEND_MESSAGE: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.SESSION_SEND_MESSAGE]['params']['parse']
        >;
        return this.handleSessionSendMessage(p);
      }

      case RPC_METHODS.SESSION_STEER: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.SESSION_STEER]['params']['parse']
        >;
        const session = this.sessionRegistry.get(p.dispatchId);
        if (!session) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.NOT_FOUND,
            `Unknown session dispatchId "${p.dispatchId}"`,
          );
        }
        const active = this.activeSessionHandles.get(p.dispatchId);
        if (!active || session.ownershipState !== 'managed_running') {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.INVALID_STATE,
            `Session "${p.dispatchId}" is not currently running (state: ${session.ownershipState})`,
          );
        }
        if (!active.handle.steer) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.INVALID_STATE,
            `Session "${p.dispatchId}" harness (${session.presetId}) does not support live steering`,
          );
        }
        await active.handle.steer(p.message);
        await this.appendAndBroadcastSessionEntry({
          dispatchId: p.dispatchId,
          taskId: session.taskId,
          role: session.role,
          kind: 'user_message',
          content: p.message,
          meta: { steered: true },
        });
        return {
          accepted: true,
          dispatchId: p.dispatchId,
          session: this.sessionRegistry.require(p.dispatchId),
        };
      }

      case RPC_METHODS.SESSION_ABORT: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.SESSION_ABORT]['params']['parse']
        >;
        const session = this.sessionRegistry.get(p.dispatchId);
        if (!session) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.NOT_FOUND,
            `Unknown session dispatchId "${p.dispatchId}"`,
          );
        }
        const reason = p.reason ?? 'Aborted by user';
        const active = this.activeSessionHandles.get(p.dispatchId);
        if (!active) {
          if (session.ownershipState === 'managed_running') {
            const idle = this.sessionRegistry.markIdle(p.dispatchId);
            this.broadcastNotification(NOTIFICATION_METHODS.EVENT_SESSION, {
              action: 'updated',
              session: idle,
            });
            if (idle.taskId) {
              await this.persistTaskSessionsNow(idle.taskId);
            }
          }
          return {
            aborted: false,
            dispatchId: p.dispatchId,
            session: this.sessionRegistry.require(p.dispatchId),
          };
        }

        await active.handle.abort(reason).catch(() => undefined);
        await Promise.race([
          active.handle.result.catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, 1000)),
        ]);

        await this.appendAndBroadcastSessionEntry({
          dispatchId: p.dispatchId,
          taskId: session.taskId,
          role: session.role,
          kind: 'status',
          content: `Session aborted: ${reason}`,
          meta: { eventType: 'session.aborted', aborted: true, reason },
        });

        const current = this.sessionRegistry.require(p.dispatchId);
        if (current.ownershipState === 'managed_running') {
          const idle = this.sessionRegistry.markIdle(p.dispatchId);
          this.broadcastNotification(NOTIFICATION_METHODS.EVENT_SESSION, {
            action: 'updated',
            session: idle,
          });
          if (idle.taskId) {
            await this.persistTaskSessionsNow(idle.taskId);
          }
        }
        if (this.activeSessionHandles.get(p.dispatchId)?.handle === active.handle) {
          this.activeSessionHandles.delete(p.dispatchId);
        }

        return {
          aborted: true,
          dispatchId: p.dispatchId,
          session: this.sessionRegistry.require(p.dispatchId),
        };
      }

      case RPC_METHODS.SESSION_RESPOND_REQUEST: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.SESSION_RESPOND_REQUEST]['params']['parse']
        >;
        const session = this.sessionRegistry.get(p.dispatchId);
        if (!session) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.NOT_FOUND,
            `Unknown session dispatchId "${p.dispatchId}"`,
          );
        }
        const active = this.activeSessionHandles.get(p.dispatchId);
        if (!active || !active.handle.respondToRequest) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.INVALID_STATE,
            `Session "${p.dispatchId}" has no active handle supporting runtime request responses`,
          );
        }
        await active.handle.respondToRequest(p.requestId, p.answer);
        await this.appendAndBroadcastSessionEntry({
          dispatchId: p.dispatchId,
          taskId: session.taskId,
          role: session.role,
          kind: 'status',
          content: `Responded to runtime request ${p.requestId}`,
          meta: {
            eventType: 'runtime.request_responded',
            requestId: p.requestId,
            answer: p.answer,
          },
        });
        return {
          accepted: true,
          dispatchId: p.dispatchId,
          requestId: p.requestId,
        };
      }

      case RPC_METHODS.SESSION_HANDOFF_TO_USER: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.SESSION_HANDOFF_TO_USER]['params']['parse']
        >;
        const session = this.sessionRegistry.handoffToUser(p.dispatchId);
        this.broadcastNotification(NOTIFICATION_METHODS.EVENT_SESSION, {
          action: 'handed_off',
          session,
        });
        if (session.taskId) {
          await this.persistTaskSessionsNow(session.taskId);
        }
        return {
          session,
          ...(session.nativeResumeCommand
            ? { nativeResumeCommand: session.nativeResumeCommand }
            : {}),
          ...(session.nativeResumeEnv ? { nativeResumeEnv: session.nativeResumeEnv } : {}),
          workingDirectory: session.workingDirectory,
        };
      }

      case RPC_METHODS.SESSION_RECLAIM_FROM_USER: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.SESSION_RECLAIM_FROM_USER]['params']['parse']
        >;
        const session = this.sessionRegistry.reclaimFromUser(p.dispatchId);
        this.broadcastNotification(NOTIFICATION_METHODS.EVENT_SESSION, {
          action: 'reclaimed',
          session,
        });
        if (session.taskId) {
          await this.persistTaskSessionsNow(session.taskId);
        }
        return { session };
      }

      case RPC_METHODS.RAG_QUERY: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.RAG_QUERY]['params']['parse']
        >;
        if (p.kind === 'static_specs') {
          const snippets = await this.ragEngine.queryStaticSpecs({
            queryText: p.queryText,
            operatorCategory: p.operatorCategory,
            dtypes: p.dtypes,
            topK: p.topK,
          });
          return { kind: p.kind, snippets };
        }
        if (p.kind === 'anti_patterns') {
          const snippets = await this.ragEngine.queryAntiPatterns({
            queryText: p.queryText,
            operatorCategory: p.operatorCategory,
            dominantUnit: p.dominantUnit,
            bottleneckType: p.bottleneckType,
            topK: p.topK,
            includeAntiPatterns: p.includeAntiPatterns,
          });
          return { kind: p.kind, snippets };
        }
        const refactorCases = await this.ragEngine.queryRefactorCases({
          queryText: p.queryText,
          operatorCategory: p.operatorCategory,
          dominantUnit: p.dominantUnit,
          bottleneckType: p.bottleneckType,
          topK: p.topK,
          includeAntiPatterns: p.includeAntiPatterns,
        });
        return { kind: p.kind, refactorCases };
      }

      case RPC_METHODS.RAG_STATS: {
        return this.ragEngine.getStats();
      }

      case RPC_METHODS.COORDINATOR_LIST_BRIEFINGS: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.COORDINATOR_LIST_BRIEFINGS]['params']['parse']
        >;
        const briefings = await this.coordinatorReporter.listBriefings(p.taskId);
        return { briefings };
      }

      case RPC_METHODS.COORDINATOR_REQUEST_BRIEFING: {
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.COORDINATOR_REQUEST_BRIEFING]['params']['parse']
        >;
        const briefing = await this.runSerializedForTask(p.taskId, () =>
          this.coordinatorReporter.generateBriefing(
            p.taskId,
            p.question !== undefined
              ? { kind: 'user_qa_reply', userQuestion: p.question }
              : { kind: 'on_demand_summary' },
          ),
        );
        return { briefing };
      }

      case RPC_METHODS.SUBSCRIBE_TASK: {
        if (!wsClient) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.INVALID_REQUEST,
            'subscribe.task is only supported over WebSocket (/ws)',
          );
        }
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.SUBSCRIBE_TASK]['params']['parse']
        >;
        await this.workspaceManager.loadTaskMeta(p.taskId);

        const existingUnsub = wsClient.subscriptions.get(p.taskId);
        if (existingUnsub) {
          existingUnsub();
          wsClient.subscriptions.delete(p.taskId);
        }

        // Queue historical replay events until after the subscribe RPC ack is flushed
        // by scheduling notification delivery on microtask/immediate turn after response.
        let ackSent = false;
        const pendingReplay: WorkflowEventEnvelope[] = [];
        const flushReplay = () => {
          ackSent = true;
          while (pendingReplay.length > 0) {
            const env = pendingReplay.shift()!;
            this.sendWsJson(wsClient.ws, {
              jsonrpc: JSON_RPC_VERSION,
              method: NOTIFICATION_METHODS.EVENT_WORKFLOW,
              params: {
                taskId: p.taskId,
                envelope: env,
              },
            });
          }
        };

        const unsub = await this.engine.subscribe(p.taskId, p.afterSeq, (envelope) => {
          if (!ackSent) {
            pendingReplay.push(envelope);
            return;
          }
          this.sendWsJson(wsClient.ws, {
            jsonrpc: JSON_RPC_VERSION,
            method: NOTIFICATION_METHODS.EVENT_WORKFLOW,
            params: {
              taskId: p.taskId,
              envelope,
            },
          });
        });

        wsClient.subscriptions.set(p.taskId, unsub);
        wsClient.postSendHooks.push(flushReplay);

        return {
          subscribed: true,
          taskId: p.taskId,
          afterSeq: p.afterSeq,
        };
      }

      case RPC_METHODS.UNSUBSCRIBE_TASK: {
        if (!wsClient) {
          throw new RpcError(
            JSON_RPC_ERROR_CODES.INVALID_REQUEST,
            'unsubscribe.task is only supported over WebSocket (/ws)',
          );
        }
        const p = params as ReturnType<
          (typeof RPC_METHOD_SCHEMAS)[typeof RPC_METHODS.UNSUBSCRIBE_TASK]['params']['parse']
        >;
        const unsub = wsClient.subscriptions.get(p.taskId);
        if (unsub) {
          unsub();
          wsClient.subscriptions.delete(p.taskId);
          return { unsubscribed: true, taskId: p.taskId };
        }
        return { unsubscribed: false, taskId: p.taskId };
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Internal Helpers
  // ---------------------------------------------------------------------------

  private runSerializedForTask<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.taskEventPublishLocks.get(taskId) ?? Promise.resolve();
    const resultPromise = prev.then(fn, fn);
    const settled = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    this.taskEventPublishLocks.set(taskId, settled);
    return resultPromise;
  }

  private createCoordinatedWorkspaceManager(
    base: TaskWorkspaceManager,
  ): TaskWorkspaceManager {
    const MILESTONE_TRANSITION_STATES = new Set<TaskLifecycleState>([
      'S5_REJECTED_REWORK',
      'S4_INTERRUPTED',
      'S7_DELIVERED',
      'S8_BUDGET_STOP',
    ]);

    return new Proxy(base, {
      get: (target, prop) => {
        if (prop === 'appendEvent') {
          return (
            taskId: string,
            eventWithoutSeq: Parameters<TaskWorkspaceManager['appendEvent']>[1],
          ) =>
            this.runSerializedForTask(taskId, async () => {
              if (eventWithoutSeq.type === 'state.transitioned') {
                const payload =
                  eventWithoutSeq.payload && typeof eventWithoutSeq.payload === 'object'
                    ? (eventWithoutSeq.payload as Record<string, unknown>)
                    : {};
                const toState = payload['to'] as TaskLifecycleState | undefined;
                if (toState && MILESTONE_TRANSITION_STATES.has(toState)) {
                  await this.coordinatorReporter
                    .handleLifecycleTransition(taskId, toState, payload, {
                      skipHarness: this.closing,
                    })
                    .catch(() => undefined);
                }
              }

              const envelope = await target.appendEvent(taskId, eventWithoutSeq);
              this.eventHub.publish(envelope);

              if (
                eventWithoutSeq.type === 'stage2.domain' &&
                eventWithoutSeq.payload &&
                typeof eventWithoutSeq.payload === 'object' &&
                (eventWithoutSeq.payload as { kind?: string }).kind === 'outer_loop.triggered'
              ) {
                await this.coordinatorReporter
                  .handleOuterLoopTriggered(
                    taskId,
                    eventWithoutSeq.payload as Extract<
                      Stage2DomainEvent,
                      { kind: 'outer_loop.triggered' }
                    >,
                  )
                  .catch(() => undefined);
              }

              return envelope;
            });
        }

        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  private buildHealthPayload() {
    return {
      ok: !this.closing,
      status: this.closing ? ('shutting_down' as const) : ('ready' as const),
      uptimeMs: Math.max(0, Date.now() - this.startedAtMs),
      version: DAEMON_VERSION,
      toolchainMode: this.config.toolchainMode,
      demoMode: this.config.demoMode,
      activeTaskCount: this.backgroundRuns.size,
      wsClientCount: this.wsClients.size,
      mcpRelayActiveEndpoints: this.mcpRelayServer.getActiveEndpointCount(),
      ...(this.mcpRelayServer.getAddress()?.baseUrl
        ? { mcpRelayUrl: this.mcpRelayServer.getAddress()!.baseUrl }
        : {}),
    };
  }

  private handleHumanAssistanceRequest(
    req: HumanAssistanceRequest,
  ): Promise<HumanAssistanceResponse> {
    if (this.closing) {
      return Promise.resolve({
        requestId: req.requestId,
        decision: 'abort',
        respondedAt: new Date().toISOString(),
      });
    }

    const inferredTaskId =
      inferTaskIdFromRequestId(req.requestId) ??
      Array.from(this.backgroundRuns.keys())[0] ??
      'unknown';

    const pendingReq: PendingAssistanceRequest = {
      requestId: req.requestId,
      taskId: inferredTaskId,
      ...(req.branchId ? { branchId: req.branchId } : {}),
      reason: req.reason,
      suggestedActions: req.suggestedActions,
      ...(req.contextSummary ? { contextSummary: req.contextSummary } : {}),
      requestedAt: new Date().toISOString(),
    };

    return new Promise<HumanAssistanceResponse>((resolve) => {
      this.pendingAssistance.set(req.requestId, {
        request: pendingReq,
        resolve,
      });
      this.broadcastNotification(NOTIFICATION_METHODS.EVENT_ASSISTANCE_REQUESTED, pendingReq);
    });
  }

  private async listAllTasksSafe(): Promise<TaskSummary[]> {
    const tasksDir = path.join(this.config.homeDir, 'tasks');
    let entries;
    try {
      entries = await fs.readdir(tasksDir, { withFileTypes: true });
    } catch (err) {
      if (isErrnoException(err) && err.code === 'ENOENT') {
        return [];
      }
      throw err;
    }

    const summaries: TaskSummary[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const taskId = entry.name;
      try {
        const [meta, checkpoint] = await Promise.all([
          this.workspaceManager.loadTaskMeta(taskId),
          this.workspaceManager.loadCheckpoint(taskId),
        ]);
        summaries.push({
          taskId,
          operatorName: meta.operatorName,
          state: checkpoint.state,
          stageRevision: checkpoint.stageRevision,
          stage2StrategyId: meta.config.stage2StrategyId,
          isActive: this.backgroundRuns.has(taskId),
          budgetUsage: checkpoint.budgetUsage,
          budgetLimit: meta.config.budgetLimit,
          ...(checkpoint.bestCandidate ? { bestCandidate: checkpoint.bestCandidate } : {}),
          createdAt: meta.createdAt,
          updatedAt: checkpoint.updatedAt,
        });
      } catch {
        // Skip incomplete or non-task subdirectories
      }
    }

    summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return summaries;
  }

  private schedulePersistTaskSessions(taskId: string): void {
    const prev = this.sessionPersistQueues.get(taskId) ?? Promise.resolve();
    const next = prev
      .then(() => this.sessionStore.persistTaskSessions(taskId, this.sessionRegistry.listByTask(taskId)))
      .catch(() => undefined);
    this.sessionPersistQueues.set(taskId, next);
  }

  private async persistTaskSessionsNow(taskId: string): Promise<void> {
    this.schedulePersistTaskSessions(taskId);
    await this.sessionPersistQueues.get(taskId);
  }

  private async appendAndBroadcastSessionEntry(
    input: AppendTranscriptInput,
  ): Promise<SessionTranscriptEntry> {
    const entry = await this.sessionStore.appendTranscriptEntry(input);
    this.broadcastNotification(NOTIFICATION_METHODS.SESSION_STREAM, {
      ...(input.taskId ? { taskId: input.taskId } : {}),
      dispatchId: input.dispatchId,
      role: input.role,
      entry,
    });
    return entry;
  }

  private async resolveSessionWorkingDirectory(record: ManagedSessionRecord): Promise<string> {
    try {
      const stat = await fs.stat(record.workingDirectory);
      if (stat.isDirectory()) {
        return record.workingDirectory;
      }
    } catch {
      // Fallback to task directory or daemon home directory
    }
    if (record.taskId) {
      const layout = this.workspaceManager.getLayout(record.taskId);
      try {
        const stat = await fs.stat(layout.taskDir);
        if (stat.isDirectory()) {
          return layout.taskDir;
        }
      } catch {
        // Ignore missing task directory
      }
    }
    return this.config.homeDir;
  }

  private async resolveHarnessForSession(
    record: ManagedSessionRecord,
  ): Promise<AgentHarnessInstance> {
    const taskAware = this.harnessRegistry as TaskAwareHarnessRegistry;
    if (record.taskId && typeof taskAware.resolveForTaskRole === 'function') {
      try {
        const taskMeta = await this.workspaceManager.loadTaskMeta(record.taskId);
        const hasRoleBinding = taskMeta.config.roleBindings.some((b) => b.role === record.role);
        if (hasRoleBinding) {
          return taskAware.resolveForTaskRole(taskMeta, record.role);
        }
        const syntheticMeta: TaskMeta = {
          ...taskMeta,
          config: {
            ...taskMeta.config,
            roleBindings: [
              {
                role: record.role as AgentRole,
                instanceId: record.instanceId,
                presetId: record.presetId,
                protocolDriver: record.protocolDriver,
              },
            ],
          },
        };
        return taskAware.resolveForTaskRole(syntheticMeta, record.role);
      } catch {
        // Fall through to registry lookup
      }
    }

    return (
      this.harnessRegistry.get(record.instanceId) ??
      this.harnessRegistry.resolveForRole(record.role)
    );
  }

  private async handleSessionSendMessage(params: {
    taskId?: string;
    dispatchId: string;
    message: string;
  }): Promise<{
    accepted: true;
    mode: 'steered' | 'resumed_turn' | 'restarted_with_message';
    session: ManagedSessionRecord;
  }> {
    let record = this.sessionRegistry.get(params.dispatchId);
    if (!record) {
      throw new RpcError(
        JSON_RPC_ERROR_CODES.NOT_FOUND,
        `Unknown session dispatchId "${params.dispatchId}"`,
      );
    }
    if (params.taskId && record.taskId && record.taskId !== params.taskId) {
      throw new RpcError(
        JSON_RPC_ERROR_CODES.NOT_FOUND,
        `Session "${params.dispatchId}" does not belong to task "${params.taskId}"`,
      );
    }

    if (record.ownershipState === 'closed') {
      throw new SessionOwnershipError(
        `Session "${params.dispatchId}" is closed and cannot accept messages`,
        params.dispatchId,
        record.ownershipState,
      );
    }

    if (record.ownershipState === 'handed_off_to_user') {
      record = this.sessionRegistry.reclaimFromUser(params.dispatchId);
      this.broadcastNotification(NOTIFICATION_METHODS.EVENT_SESSION, {
        action: 'reclaimed',
        session: record,
      });
      if (record.taskId) {
        await this.persistTaskSessionsNow(record.taskId);
      }
    }

    if (record.ownershipState === 'managed_running') {
      const active = this.activeSessionHandles.get(params.dispatchId);
      if (active?.handle.steer && active.harness.getCapabilities().supportsActiveSteering) {
        try {
          await active.handle.steer(params.message);
          await this.appendAndBroadcastSessionEntry({
            dispatchId: params.dispatchId,
            taskId: record.taskId,
            role: record.role,
            kind: 'user_message',
            content: params.message,
            meta: { steered: true },
          });
          return {
            accepted: true,
            mode: 'steered',
            session: this.sessionRegistry.require(params.dispatchId),
          };
        } catch {
          // Fall through to graceful abort + resume
        }
      }

      if (active) {
        await active.handle.abort('Interrupted by user follow-up message').catch(() => undefined);
        await Promise.race([
          active.handle.result.catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, 2000)),
        ]);
        if (this.activeSessionHandles.get(params.dispatchId)?.handle === active.handle) {
          this.activeSessionHandles.delete(params.dispatchId);
        }
      }

      const postAbort = this.sessionRegistry.require(params.dispatchId);
      if (postAbort.ownershipState === 'managed_running') {
        const idle = this.sessionRegistry.markIdle(params.dispatchId);
        this.broadcastNotification(NOTIFICATION_METHODS.EVENT_SESSION, {
          action: 'updated',
          session: idle,
        });
      }
      await this.appendAndBroadcastSessionEntry({
        dispatchId: params.dispatchId,
        taskId: record.taskId,
        role: record.role,
        kind: 'status',
        content: 'Interrupted active turn for user follow-up message',
        meta: { eventType: 'session.interrupted_for_followup' },
      });
      record = this.sessionRegistry.require(params.dispatchId);
    }

    const harness = await this.resolveHarnessForSession(record);
    const workingDirectory = await this.resolveSessionWorkingDirectory(record);
    const canResume =
      Boolean(record.providerSessionId) && harness.getCapabilities().supportsSessionResume;
    const mode: 'resumed_turn' | 'restarted_with_message' = canResume
      ? 'resumed_turn'
      : 'restarted_with_message';

    const staticBriefMarkdown = [
      '# MultiOps Interactive Session Takeover',
      '',
      '- Mode: interactive_followup',
      ...(record.taskId ? [`- Task ID: ${record.taskId}`] : []),
      `- Role: ${record.role}`,
      `- Dispatch ID: ${record.dispatchId}`,
      '- Instruction: Answer or act directly on the user follow-up message in this session context.',
    ].join('\n');

    const buildEnvelope = (resumeId?: string): AgentTaskEnvelope => ({
      dispatchId: record.dispatchId,
      role: record.role as AgentRole,
      workingDirectory,
      readOnlyPaths:
        record.role === 'coordinator' || record.role === 'stage3_verify'
          ? [workingDirectory]
          : [],
      permissionMode:
        record.role === 'coordinator' || record.role === 'stage3_verify'
          ? 'read_only'
          : 'workspace_write',
      ...(resumeId ? { resumeSessionId: resumeId } : {}),
      staticBriefMarkdown,
      perTurnPrompt: params.message,
      timeoutMs: 120_000,
      abortSignal: new AbortController().signal,
    });

    const handle = await harness.execute(
      buildEnvelope(canResume ? record.providerSessionId : undefined),
    );

    const runFollowup = async (
      initialHandle: Awaited<ReturnType<AgentHarnessInstance['execute']>>,
      attemptedResume: boolean,
    ): Promise<void> => {
      const drainEvents = (async () => {
        for await (const _ev of initialHandle.events) {
          // Events are persisted & broadcast in real time by wrapHarnessWithSessionTracking
        }
      })();
      const [, execResult] = await Promise.all([drainEvents, initialHandle.result]);

      if (execResult.status === 'failed' && execResult.resumeRejected && attemptedResume) {
        await this.appendAndBroadcastSessionEntry({
          dispatchId: record.dispatchId,
          taskId: record.taskId,
          role: record.role,
          kind: 'status',
          content: 'Provider rejected session resume; restarting turn cleanly with message',
          meta: { eventType: 'session.resume_rejected' },
        });
        const retryHandle = await harness.execute(buildEnvelope(undefined));
        const retryDrain = (async () => {
          for await (const _ev of retryHandle.events) {
            // Tracked by wrapper
          }
        })();
        await Promise.all([retryDrain, retryHandle.result]);
      }
    };

    const turnPromise = runFollowup(handle, canResume)
      .catch(async (err) => {
        await this.appendAndBroadcastSessionEntry({
          dispatchId: record.dispatchId,
          taskId: record.taskId,
          role: record.role,
          kind: 'status',
          content: `Follow-up turn error: ${err instanceof Error ? err.message : String(err)}`,
          meta: { eventType: 'session.followup_error' },
        }).catch(() => undefined);
      })
      .finally(() => {
        if (this.backgroundSessionTurns.get(params.dispatchId) === turnPromise) {
          this.backgroundSessionTurns.delete(params.dispatchId);
        }
      });

    this.backgroundSessionTurns.set(params.dispatchId, turnPromise);

    return {
      accepted: true,
      mode,
      session: this.sessionRegistry.require(params.dispatchId),
    };
  }

  private async readOptionalJson<T>(
    filePath: string,
    schema: ZodType<T>,
  ): Promise<T | undefined> {
    try {
      return await readJsonFile(filePath, schema);
    } catch (err) {
      if (isErrnoException(err) && err.code === 'ENOENT') {
        return undefined;
      }
      throw err;
    }
  }

  private async readOptionalRawJson(filePath: string): Promise<unknown | undefined> {
    try {
      return await readJsonFile<unknown>(filePath);
    } catch (err) {
      if (isErrnoException(err) && err.code === 'ENOENT') {
        return undefined;
      }
      throw err;
    }
  }
}

export async function startDaemonServer(
  options: MultiOpsDaemonServerOptions & { host?: string; port?: number } = {},
): Promise<{ server: MultiOpsDaemonServer; address: DaemonListenAddress }> {
  const { host, port, ...serverOpts } = options;
  const server = new MultiOpsDaemonServer(serverOpts);
  const address = await server.start({ host, port });
  return { server, address };
}

export type { Stage1DesignDraft, VerificationReport };
