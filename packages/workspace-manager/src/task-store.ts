import fs from 'node:fs/promises';
import path from 'node:path';
import {
  AgentCommsMessageSchema,
  OutboxEntrySchema,
  TaskCheckpointSchema,
  TaskMetaSchema,
  WorkflowEventEnvelopeSchema,
  type AgentCommsMessage,
  type OutboxEntry,
  type TaskCheckpoint,
  type TaskMeta,
  type WorkflowEventEnvelope,
} from '@multiops/contracts';
import {
  appendJsonlLine,
  readJsonFile,
  readJsonlFile,
  writeFileAtomic,
  writeJsonAtomic,
} from './atomic-fs.js';

export type AppendEventInput = Omit<WorkflowEventEnvelope, 'seq' | 'timestamp'> & {
  timestamp?: string;
};

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === 'object' && err !== null && 'code' in err;
}

function assertSafeIdentifier(value: string, label: string): void {
  if (
    value.length === 0 ||
    value === '.' ||
    value === '..' ||
    /[\\/:*?"<>|\0]/.test(value) ||
    value.includes('..')
  ) {
    throw new Error(`Invalid ${label}: "${value}"`);
  }
}

/**
 * Canonical filesystem layout for a single operator generation task under `<baseDir>/tasks/<taskId>/`.
 */
export class TaskWorkspaceLayout {
  readonly baseDir: string;
  readonly taskId: string;
  readonly taskDir: string;
  readonly taskMetaFile: string;
  readonly eventsFile: string;
  readonly checkpointFile: string;
  readonly outboxFile: string;
  readonly agentMessagesFile: string;
  readonly frozenDir: string;
  readonly stage1Dir: string;
  readonly stage2Dir: string;
  readonly stage2StateFile: string;
  readonly stage2RepoDir: string;
  readonly stage2BranchesDir: string;
  readonly stage2DispatchesDir: string;
  readonly stage3Dir: string;
  readonly deliveryDir: string;
  /** Collaboration v2 host-managed mailbox directory (`stage2/collaboration`). */
  readonly collaborationDir: string;
  /** Per-task SQLite database for collaboration v2 records. */
  readonly collaborationDbFile: string;
  /** Controlled root directory for collaboration artifacts (v2 blobs and legacy files). */
  readonly collaborationArtifactsDir: string;
  /** Agent Mesh project directory (`mesh`). */
  readonly meshDir: string;
  /** Per-project SQLite database for Agent Mesh roster, messages, deliveries and events. */
  readonly meshDbFile: string;

  constructor(baseDir: string, taskId: string) {
    assertSafeIdentifier(taskId, 'taskId');
    this.baseDir = path.resolve(baseDir);
    this.taskId = taskId;
    this.taskDir = path.join(this.baseDir, 'tasks', taskId);
    this.taskMetaFile = path.join(this.taskDir, 'task.json');
    this.eventsFile = path.join(this.taskDir, 'events.jsonl');
    this.checkpointFile = path.join(this.taskDir, 'checkpoint.json');
    this.outboxFile = path.join(this.taskDir, 'outbox.jsonl');
    this.agentMessagesFile = path.join(this.taskDir, 'agent_messages.jsonl');
    this.frozenDir = path.join(this.taskDir, 'frozen');
    this.stage1Dir = path.join(this.taskDir, 'stage1');
    this.stage2Dir = path.join(this.taskDir, 'stage2');
    this.stage2StateFile = path.join(this.stage2Dir, 'strategy_state.json');
    this.stage2RepoDir = path.join(this.stage2Dir, 'repo.git');
    this.stage2BranchesDir = path.join(this.stage2Dir, 'branches');
    this.stage2DispatchesDir = path.join(this.stage2Dir, 'dispatches');
    this.stage3Dir = path.join(this.taskDir, 'stage3');
    this.deliveryDir = path.join(this.taskDir, 'delivery');
    this.collaborationDir = path.join(this.stage2Dir, 'collaboration');
    this.collaborationDbFile = path.join(this.collaborationDir, 'collaboration.sqlite');
    this.collaborationArtifactsDir = path.join(this.collaborationDir, 'artifacts');
    this.meshDir = path.join(this.taskDir, 'mesh');
    this.meshDbFile = path.join(this.meshDir, 'mesh.sqlite');
  }

  /** Return the Stage 3 clean-build directory path for a given verification attempt (>= 1). */
  getCleanBuildDir(attempt: number): string {
    if (!Number.isInteger(attempt) || attempt < 1) {
      throw new Error(`Stage 3 clean build attempt must be a positive integer, got ${attempt}`);
    }
    return path.join(this.stage3Dir, `clean-build-${attempt}`);
  }

  /** Return the Stage 3 isolated audit directory for a given attempt (>= 1). */
  getStage3AuditDir(attempt: number): string {
    if (!Number.isInteger(attempt) || attempt < 1) {
      throw new Error(`Stage 3 audit attempt must be a positive integer, got ${attempt}`);
    }
    return path.join(this.stage3Dir, `audit-${attempt}`);
  }

  /** Return the Stage 2 dispatch archive directory path for a given `dispatchId`. */
  getDispatchDir(dispatchId: string): string {
    assertSafeIdentifier(dispatchId, 'dispatchId');
    return path.join(this.stage2DispatchesDir, dispatchId);
  }
}

/**
 * Pure local directory + atomic JSON/JSONL persistence manager for MultiOps tasks (ADR-003).
 */
export class TaskWorkspaceManager {
  readonly baseDir: string;
  private readonly lastSeqCache = new Map<string, number>();
  private readonly eventQueues = new Map<string, Promise<void>>();

  constructor(baseDir: string) {
    this.baseDir = path.resolve(baseDir);
  }

  /** Resolve the canonical directory and file layout for `taskId`. */
  getLayout(taskId: string): TaskWorkspaceLayout {
    return new TaskWorkspaceLayout(this.baseDir, taskId);
  }

  private async withTaskEventLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.eventQueues.get(taskId) ?? Promise.resolve();
    let releaseCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });

    const chained = previous.then(() => current);
    this.eventQueues.set(taskId, chained);

    await previous;
    try {
      return await fn();
    } finally {
      releaseCurrent();
      if (this.eventQueues.get(taskId) === chained) {
        this.eventQueues.delete(taskId);
      }
    }
  }

  /**
   * Initialize the full directory tree for a task and persist `task.json`, `checkpoint.json`,
   * `events.jsonl`, and `outbox.jsonl`.
   */
  async createTaskWorkspace(
    taskMeta: TaskMeta,
    initialCheckpoint: TaskCheckpoint,
  ): Promise<TaskWorkspaceLayout> {
    const validatedMeta = TaskMetaSchema.parse(taskMeta);
    const validatedCheckpoint = TaskCheckpointSchema.parse(initialCheckpoint);

    if (validatedMeta.taskId !== validatedCheckpoint.taskId) {
      throw new Error(
        `taskId mismatch between taskMeta ("${validatedMeta.taskId}") and initialCheckpoint ("${validatedCheckpoint.taskId}")`,
      );
    }

    const layout = this.getLayout(validatedMeta.taskId);

    try {
      await fs.access(layout.taskMetaFile);
      throw new Error(`Task workspace already exists for taskId "${validatedMeta.taskId}"`);
    } catch (err) {
      if (!isErrnoException(err) || err.code !== 'ENOENT') {
        throw err;
      }
    }

    await Promise.all([
      fs.mkdir(layout.taskDir, { recursive: true }),
      fs.mkdir(layout.frozenDir, { recursive: true }),
      fs.mkdir(layout.stage1Dir, { recursive: true }),
      fs.mkdir(layout.stage2Dir, { recursive: true }),
      fs.mkdir(layout.stage2BranchesDir, { recursive: true }),
      fs.mkdir(layout.stage2DispatchesDir, { recursive: true }),
      fs.mkdir(layout.stage3Dir, { recursive: true }),
      fs.mkdir(layout.deliveryDir, { recursive: true }),
    ]);

    await writeJsonAtomic(layout.taskMetaFile, validatedMeta);
    await writeJsonAtomic(layout.checkpointFile, validatedCheckpoint);
    await writeFileAtomic(layout.eventsFile, '');
    await writeFileAtomic(layout.outboxFile, '');
    await writeFileAtomic(layout.agentMessagesFile, '');
    this.lastSeqCache.set(validatedMeta.taskId, validatedCheckpoint.lastSeq);

    return layout;
  }

  /** Load and validate static task metadata from `task.json`. */
  async loadTaskMeta(taskId: string): Promise<TaskMeta> {
    const layout = this.getLayout(taskId);
    return readJsonFile(layout.taskMetaFile, TaskMetaSchema);
  }

  /**
   * Atomically read, update and validate `task.json`. Used when Stage 1 receives the
   * requirement prompt after task creation.
   */
  async updateTaskMeta(
    taskId: string,
    updater: (meta: TaskMeta) => TaskMeta,
  ): Promise<TaskMeta> {
    const layout = this.getLayout(taskId);
    return this.withTaskEventLock(taskId, async () => {
      const current = await this.loadTaskMeta(taskId);
      const next = TaskMetaSchema.parse(updater(current));
      if (next.taskId !== layout.taskId) {
        throw new Error(
          `Updated taskId "${next.taskId}" does not match target workspace "${layout.taskId}"`,
        );
      }
      await writeJsonAtomic(layout.taskMetaFile, next);
      return next;
    });
  }

  /**
   * Assign a monotonically increasing `seq` and durably append an event to `events.jsonl`.
   */
  async appendEvent(
    taskId: string,
    eventWithoutSeq: AppendEventInput,
  ): Promise<WorkflowEventEnvelope> {
    const layout = this.getLayout(taskId);

    return this.withTaskEventLock(layout.taskId, async () => {
      if (eventWithoutSeq.taskId !== layout.taskId) {
        throw new Error(
          `Event taskId "${eventWithoutSeq.taskId}" does not match target workspace "${layout.taskId}"`,
        );
      }

      let currentMaxSeq = this.lastSeqCache.get(layout.taskId);
      if (currentMaxSeq === undefined) {
        const existing = await readJsonlFile(layout.eventsFile, WorkflowEventEnvelopeSchema, {
          allowMissing: true,
        });
        currentMaxSeq = existing.reduce((max, item) => (item.seq > max ? item.seq : max), 0);
      }

      const nextSeq = currentMaxSeq + 1;
      const envelope = WorkflowEventEnvelopeSchema.parse({
        ...eventWithoutSeq,
        timestamp: eventWithoutSeq.timestamp ?? new Date().toISOString(),
        seq: nextSeq,
      });

      await appendJsonlLine(layout.eventsFile, envelope);
      this.lastSeqCache.set(layout.taskId, nextSeq);
      return envelope;
    });
  }

  /**
   * Read workflow events from `events.jsonl`, optionally returning only events with `seq > afterSeq`.
   */
  async readEvents(taskId: string, afterSeq?: number): Promise<WorkflowEventEnvelope[]> {
    const layout = this.getLayout(taskId);
    return readJsonlFile(
      layout.eventsFile,
      WorkflowEventEnvelopeSchema,
      afterSeq !== undefined ? { afterSeq, allowMissing: true } : { allowMissing: true },
    );
  }

  /** Atomically persist the materialized `checkpoint.json`. */
  async saveCheckpoint(taskId: string, checkpoint: TaskCheckpoint): Promise<void> {
    const layout = this.getLayout(taskId);
    const validated = TaskCheckpointSchema.parse(checkpoint);
    if (validated.taskId !== layout.taskId) {
      throw new Error(
        `Checkpoint taskId "${validated.taskId}" does not match target workspace "${layout.taskId}"`,
      );
    }
    await writeJsonAtomic(layout.checkpointFile, validated);
  }

  /** Read and Zod-validate `checkpoint.json`. */
  async loadCheckpoint(taskId: string): Promise<TaskCheckpoint> {
    const layout = this.getLayout(taskId);
    return readJsonFile(layout.checkpointFile, TaskCheckpointSchema);
  }

  /** Append a transactional outbox entry to `outbox.jsonl`. */
  async appendOutbox(taskId: string, entry: OutboxEntry): Promise<void> {
    const layout = this.getLayout(taskId);
    const validated = OutboxEntrySchema.parse(entry);
    if (validated.taskId !== layout.taskId) {
      throw new Error(
        `Outbox entry taskId "${validated.taskId}" does not match target workspace "${layout.taskId}"`,
      );
    }
    await appendJsonlLine(layout.outboxFile, validated);
  }

  /** Read all transactional outbox entries from `outbox.jsonl`. */
  async readOutbox(taskId: string): Promise<OutboxEntry[]> {
    const layout = this.getLayout(taskId);
    return readJsonlFile(layout.outboxFile, OutboxEntrySchema, { allowMissing: true });
  }

  /** Append one structured agent-to-agent message, assigning a monotonic per-task seq. */
  async appendAgentCommsMessage(
    taskId: string,
    input: Omit<AgentCommsMessage, 'seq'>,
  ): Promise<AgentCommsMessage> {
    const layout = this.getLayout(taskId);
    return this.withTaskEventLock(taskId, async () => {
      const existing = await readJsonlFile(
        layout.agentMessagesFile,
        AgentCommsMessageSchema,
        { allowMissing: true },
      );
      const seq = existing.reduce((max, item) => Math.max(max, item.seq), 0) + 1;
      const message = AgentCommsMessageSchema.parse({
        ...input,
        taskId: layout.taskId,
        seq,
      });
      await appendJsonlLine(layout.agentMessagesFile, message);
      return message;
    });
  }

  /** Read structured agent messages, optionally after a known sequence. */
  async readAgentCommsMessages(
    taskId: string,
    afterSeq = 0,
  ): Promise<AgentCommsMessage[]> {
    const layout = this.getLayout(taskId);
    const messages = await readJsonlFile(layout.agentMessagesFile, AgentCommsMessageSchema, {
      allowMissing: true,
    });
    return messages.filter((message) => message.seq > afterSeq);
  }

  private readonly stage2SnapshotSeq = new Map<string, number>();
  private readonly stage2SnapshotQueues = new Map<string, Promise<void>>();

  /** Atomically persist opaque strategy state together with its snapshot sequence. */
  async saveStage2Snapshot<T>(
    taskId: string,
    state: T,
    stageRevision: number,
  ): Promise<{ snapshotSeq: number; stageRevision: number }> {
    const previous = this.stage2SnapshotQueues.get(taskId) ?? Promise.resolve();
    let resolveCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      resolveCurrent = resolve;
    });
    const chained = previous.then(() => current);
    this.stage2SnapshotQueues.set(taskId, chained);
    await previous;
    try {
      const layout = this.getLayout(taskId);
      const diskSeq = (await this.loadStage2Snapshot<T>(taskId))?.snapshotSeq ?? 0;
      const remembered = this.stage2SnapshotSeq.get(taskId) ?? 0;
      const snapshotSeq = Math.max(diskSeq, remembered) + 1;
      await writeJsonAtomic(layout.stage2StateFile, {
        schemaVersion: '1.0',
        snapshotSeq,
        stageRevision,
        state,
      });
      this.stage2SnapshotSeq.set(taskId, snapshotSeq);
      return { snapshotSeq, stageRevision };
    } finally {
      resolveCurrent();
      if (this.stage2SnapshotQueues.get(taskId) === chained) {
        this.stage2SnapshotQueues.delete(taskId);
      }
    }
  }

  /** Read snapshot metadata; legacy bare strategy JSON is treated as sequence 0. */
  async loadStage2Snapshot<T = unknown>(
    taskId: string,
  ): Promise<{ state: T; snapshotSeq?: number; stageRevision?: number } | undefined> {
    const layout = this.getLayout(taskId);
    try {
      const raw = await readJsonFile<unknown>(layout.stage2StateFile);
      if (
        typeof raw === 'object' &&
        raw !== null &&
        !Array.isArray(raw) &&
        (raw as Record<string, unknown>)['schemaVersion'] === '1.0' &&
        'state' in raw
      ) {
        const record = raw as {
          state: T;
          snapshotSeq?: number;
          stageRevision?: number;
        };
        return {
          state: record.state,
          ...(record.snapshotSeq !== undefined ? { snapshotSeq: record.snapshotSeq } : {}),
          ...(record.stageRevision !== undefined ? { stageRevision: record.stageRevision } : {}),
        };
      }
      return { state: raw as T };
    } catch (err) {
      if (isErrnoException(err) && err.code === 'ENOENT') {
        return undefined;
      }
      throw err;
    }
  }

  /** Atomically persist Stage 2 strategy opaque state (legacy entry point). */
  async saveStage2State<T>(taskId: string, state: T): Promise<void> {
    await this.saveStage2Snapshot(taskId, state, 0);
  }

  /** Load Stage 2 strategy opaque state from `stage2/strategy_state.json`, or `undefined` if absent. */
  async loadStage2State<T = unknown>(taskId: string): Promise<T | undefined> {
    return (await this.loadStage2Snapshot<T>(taskId))?.state;
  }

  /**
   * Create a brand new empty Stage 3 clean-build directory (`stage3/clean-build-<attempt>`).
   * Fails if the directory already exists to enforce clean-build isolation.
   */
  async createCleanBuildDir(taskId: string, attempt: number): Promise<string> {
    const layout = this.getLayout(taskId);
    const cleanBuildDir = layout.getCleanBuildDir(attempt);
    await fs.mkdir(layout.stage3Dir, { recursive: true });
    await fs.mkdir(cleanBuildDir);
    return cleanBuildDir;
  }
}
