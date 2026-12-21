import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { DatabaseSync as NodeDatabaseSync } from 'node:sqlite';
import { ZodError, type ZodTypeAny } from 'zod';
import {
  AgentCommsMessageSchema,
  CollaborationAgentSessionSchema,
  CollaborationArtifactKindSchema,
  CollaborationArtifactRefSchema,
  CollaborationArtifactSchema,
  CollaborationAssignmentSchema,
  CollaborationCommandReceiptSchema,
  CollaborationDeliverySchema,
  CollaborationDispatchAttemptSchema,
  CollaborationEventSchema,
  CollaborationGateKindSchema,
  CollaborationGateResolutionSchema,
  CollaborationGateSchema,
  CollaborationGateScopeKindSchema,
  CollaborationLegacyImportResponseSchema,
  CollaborationMessageSchema,
  CollaborationMimeSchema,
  CollaborationReadRequestSchema,
  CollaborationReadResponseSchema,
  CollaborationRunSchema,
  CollaborationSenderSchema,
  CollaborationSessionBindingSchema,
  CollaborationTargetSchema,
  CollaborationTurnSchema,
  CollaborationTypedPayloadSchema,
  TaskBriefSchema,
  deriveCollaborationRecipientKey,
  isTerminalDispatchState,
  type CollaborationAgentSession,
  type CollaborationArtifact,
  type CollaborationArtifactOrigin,
  type CollaborationArtifactRef,
  type CollaborationAssignment,
  type CollaborationAssignmentStatus,
  type CollaborationCommandReceipt,
  type CollaborationDelivery,
  type CollaborationDeliveryStatus,
  type CollaborationDispatchAttempt,
  type CollaborationDispatchExecutionState,
  type CollaborationEvent,
  type CollaborationEventType,
  type CollaborationGate,
  type CollaborationGateKind,
  type CollaborationGateResolution,
  type CollaborationGateScopeKind,
  type CollaborationGateStatus,
  type CollaborationLegacyImportResponse,
  type CollaborationMessage,
  type CollaborationMessageKind,
  type CollaborationMessageOrigin,
  type CollaborationReadRequest,
  type CollaborationReadRequestInput,
  type CollaborationReadResponse,
  type CollaborationRun,
  type CollaborationSenderInput,
  type CollaborationSessionBinding,
  type CollaborationSessionOwnership,
  type CollaborationTarget,
  type CollaborationTurn,
  type CollaborationTurnStatus,
  type CollaborationTypedPayload,
  type CollaborationWorkerOutcome,
} from '@multiops/contracts';
import { writeFileAtomic } from './atomic-fs.js';
import type { TaskWorkspaceLayout } from './task-store.js';

// ---------------------------------------------------------------------------
// Errors & capability probing
// ---------------------------------------------------------------------------

export type CollaborationStoreErrorCode =
  | 'CONFLICT'
  | 'NOT_FOUND'
  | 'VALIDATION'
  | 'FORBIDDEN'
  | 'UNAVAILABLE'
  | 'CORRUPTED';

export class CollaborationStoreError extends Error {
  readonly code: CollaborationStoreErrorCode;

  constructor(code: CollaborationStoreErrorCode, message: string) {
    super(message);
    this.name = 'CollaborationStoreError';
    this.code = code;
  }
}

export class CollaborationConflictError extends CollaborationStoreError {
  constructor(message: string) {
    super('CONFLICT', message);
    this.name = 'CollaborationConflictError';
  }
}

export class CollaborationNotFoundError extends CollaborationStoreError {
  constructor(message: string) {
    super('NOT_FOUND', message);
    this.name = 'CollaborationNotFoundError';
  }
}

export class CollaborationValidationError extends CollaborationStoreError {
  constructor(message: string) {
    super('VALIDATION', message);
    this.name = 'CollaborationValidationError';
  }
}

export class CollaborationAccessError extends CollaborationStoreError {
  constructor(message: string) {
    super('FORBIDDEN', message);
    this.name = 'CollaborationAccessError';
  }
}

export class CollaborationUnavailableError extends CollaborationStoreError {
  constructor(message: string) {
    super('UNAVAILABLE', message);
    this.name = 'CollaborationUnavailableError';
  }
}

interface SqliteModuleShape {
  DatabaseSync: new (filePath: string) => NodeDatabaseSync;
}

const nodeRequire = createRequire(import.meta.url);

function loadNodeSqliteModule(): SqliteModuleShape {
  try {
    const mod = nodeRequire('node:sqlite') as Partial<SqliteModuleShape> | undefined;
    if (!mod || typeof mod.DatabaseSync !== 'function') {
      throw new Error('node:sqlite does not export DatabaseSync');
    }
    return mod as SqliteModuleShape;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new CollaborationUnavailableError(
      `Built-in node:sqlite is unavailable in this Node.js runtime (${process.version}). ` +
        'The collaboration v2 store requires a runtime with node:sqlite (Node.js >= 22.13; Electron >= 38 bundles a compatible Node.js). ' +
        `The legacy v1 mailbox remains available. (${detail})`,
    );
  }
}

/** True when the current runtime can load the built-in `node:sqlite` module. */
export function isCollaborationSqliteAvailable(): boolean {
  try {
    loadNodeSqliteModule();
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
type SqlParam = string | number | null;

function formatZodError(err: unknown): string {
  if (err instanceof ZodError) {
    return err.issues
      .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`)
      .join('; ');
  }
  return err instanceof Error ? err.message : String(err);
}

function parseInput<T>(schema: ZodTypeAny, value: unknown, label: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new CollaborationValidationError(`Invalid ${label}: ${formatZodError(result.error)}`);
  }
  return result.data as T;
}

function parseStored<T>(schema: ZodTypeAny, value: unknown, label: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new CollaborationStoreError(
      'CORRUPTED',
      `Stored ${label} is invalid: ${formatZodError(result.error)}`,
    );
  }
  return result.data as T;
}

function requireField<T>(value: T | undefined, label: string): T {
  if (value === undefined) {
    throw new CollaborationStoreError('CORRUPTED', `Missing required stored field: ${label}`);
  }
  return value;
}

function rowStr(row: Row, key: string): string {
  const value = row[key];
  if (typeof value === 'string') return value;
  throw new CollaborationStoreError('CORRUPTED', `Expected string column "${key}"`);
}

function rowOptStr(row: Row, key: string): string | undefined {
  const value = row[key];
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') return value;
  throw new CollaborationStoreError('CORRUPTED', `Expected string/null column "${key}"`);
}

function rowNum(row: Row, key: string): number {
  const value = row[key];
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  throw new CollaborationStoreError('CORRUPTED', `Expected numeric column "${key}"`);
}

function rowOptNum(row: Row, key: string): number | undefined {
  const value = row[key];
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  throw new CollaborationStoreError('CORRUPTED', `Expected numeric/null column "${key}"`);
}

function rowBool(row: Row, key: string): boolean {
  return rowNum(row, key) !== 0;
}

function rowJson(row: Row, key: string): unknown {
  const raw = rowStr(row, key);
  try {
    return JSON.parse(raw) as unknown;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CollaborationStoreError('CORRUPTED', `Invalid JSON in column "${key}": ${message}`);
  }
}

function rowOptJson(row: Row, key: string): unknown {
  const raw = rowOptStr(row, key);
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CollaborationStoreError('CORRUPTED', `Invalid JSON in column "${key}": ${message}`);
  }
}

function toJsonSafe(value: unknown): unknown {
  const raw = JSON.stringify(value);
  if (raw === undefined) {
    throw new CollaborationValidationError('Value is not JSON-serializable');
  }
  return JSON.parse(raw) as unknown;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => canonicalize(entry));
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = canonicalize(record[key]);
    }
    return sorted;
  }
  return value;
}

/** Deterministic JSON string with sorted object keys, used for hashes and receipts. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(toJsonSafe(value)));
}

function sha256Bytes(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function sha256Text(text: string): string {
  return sha256Bytes(Buffer.from(text, 'utf8'));
}

function normalizeLimit(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) {
    throw new CollaborationValidationError(`limit must be a positive integer, got ${value}`);
  }
  return Math.min(value, max);
}

function inferMime(name: string): string {
  const ext = path.extname(name).toLowerCase();
  switch (ext) {
    case '.md':
    case '.markdown':
      return 'text/markdown';
    case '.json':
      return 'application/json';
    case '.txt':
    case '.log':
      return 'text/plain';
    case '.diff':
    case '.patch':
      return 'text/x-diff';
    case '.html':
    case '.htm':
      return 'text/html';
    case '.yaml':
    case '.yml':
      return 'application/yaml';
    default:
      return 'application/octet-stream';
  }
}

function normalizeIsoTimestamp(value: string, fallback: string): string {
  const time = Date.parse(value);
  if (Number.isNaN(time)) return fallback;
  return new Date(time).toISOString();
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === 'object' && err !== null && 'code' in err;
}

function lexicalRelativeInside(root: string, candidate: string): string | undefined {
  const rootResolved = path.resolve(root);
  const candidateResolved = path.resolve(candidate);
  const rel = path.relative(rootResolved, candidateResolved);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
  return rel;
}

function realRelativeInside(rootReal: string, targetReal: string): string | undefined {
  const rootCmp = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  const targetCmp = process.platform === 'win32' ? targetReal.toLowerCase() : targetReal;
  const rel = path.relative(rootCmp, targetCmp);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
  return rel;
}

const SAFE_ARTIFACT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_RELATIVE_PATH_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// ---------------------------------------------------------------------------
// Public input / output types
// ---------------------------------------------------------------------------

export interface CollaborationStoreOptions {
  /** Override the per-task SQLite file path (must stay inside the task directory). */
  dbFile?: string;
  /** Override the controlled artifact root directory (must stay inside the task directory). */
  artifactRoot?: string;
  /** Maximum accepted artifact size in bytes (default 16 MiB). */
  maxArtifactBytes?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => string;
  /** Injectable id factory for deterministic tests. */
  idFactory?: (prefix: string) => string;
}

export interface EnsureRunInput {
  taskId?: string;
  stageRevision: number;
  epoch?: number;
  runId?: string;
}

export interface EnsureRunResult {
  run: CollaborationRun;
  created: boolean;
}

export interface RecordAssignmentInput {
  runId: string;
  assignmentId?: string;
  strategyStepId: string;
  slot: string;
  planIndex: number;
  brief: unknown;
  branchId?: string;
  status?: CollaborationAssignmentStatus;
}

export interface EnsureAgentSessionInput {
  runId: string;
  sessionId?: string;
  role: string;
  branchId?: string;
  provider: string;
  providerSessionId?: string | null;
  supportsResume?: boolean;
  workingDir?: string;
  ownership?: CollaborationSessionOwnership;
  ownershipEpoch?: number;
}

export interface BindSessionDispatchInput {
  sessionId: string;
  dispatchId: string;
  turnId?: string;
}

export interface UpdateSessionOwnershipInput {
  sessionId: string;
  ownership: CollaborationSessionOwnership;
  expectedEpoch?: number;
}

export interface CreateDispatchAttemptInput {
  runId: string;
  dispatchId?: string;
  assignmentId: string;
  retryOf?: string;
  branchId?: string;
  role?: string;
  sessionId: string;
  ownerEpoch?: number;
  worktreeRef?: string;
}

export interface StartDispatchInput {
  dispatchId: string;
  ownerEpoch: number;
  worktreeRef?: string;
}

export interface HeartbeatDispatchInput {
  dispatchId: string;
  ownerEpoch: number;
  at?: string;
}

/**
 * Park a live dispatch on a durable interaction (阶段3). Non-terminal by design:
 * the attempt keeps its identity, worktree lease and session binding so the same
 * attempt can resume once the answer/gate resolution lands.
 */
export interface WaitForInteractionInput {
  dispatchId: string;
  ownerEpoch: number;
  /** `waiting_reply` (question outstanding) or `waiting_gate` (human gate outstanding). */
  executionState: 'waiting_reply' | 'waiting_gate';
  reason?: string;
  at?: string;
}

export interface ResumeWaitingDispatchInput {
  dispatchId: string;
  ownerEpoch: number;
  reason?: string;
}

export interface SettleDispatchInput {
  dispatchId: string;
  ownerEpoch: number;
  executionState: CollaborationDispatchExecutionState;
  workerOutcome?: CollaborationWorkerOutcome;
  worktreeRef?: string;
}

export interface AppendMessageInput {
  messageId?: string;
  from: CollaborationSenderInput;
  to: CollaborationTarget;
  kind: CollaborationMessageKind;
  threadId?: string;
  replyToId?: string;
  assignmentId?: string;
  dispatchId?: string;
  branchId?: string;
  subject: string;
  body: string;
  typedPayload?: CollaborationTypedPayload;
  artifactRefs?: CollaborationArtifactRef[];
  metadata?: Record<string, unknown>;
  createdAt?: string;
}

export interface AppendMessageResult {
  message: CollaborationMessage;
  deliveries: CollaborationDelivery[];
}

export interface SendMessageInput {
  runId: string;
  actor: string;
  requestId: string;
  operation?: string;
  expectedStageRevision?: number;
  message: AppendMessageInput;
}

export interface SendMessageResult extends AppendMessageResult {
  receipt: CollaborationCommandReceipt;
  replayed: boolean;
}

export interface IdempotentCommandKey {
  runId: string;
  actor: string;
  operation: string;
  requestId: string;
}

export interface IdempotentCommandResult<T> {
  receipt: CollaborationCommandReceipt;
  result: T;
  replayed: boolean;
}

export interface ListMessagesOptions {
  afterSeq?: number;
  limit?: number;
  kind?: CollaborationMessageKind;
  threadId?: string;
  branchId?: string;
  dispatchId?: string;
  assignmentId?: string;
  origin?: CollaborationMessageOrigin;
  /** Defaults to true; set false to exclude legacy history-only messages. */
  includeLegacy?: boolean;
}

export interface ListMessagesResult {
  messages: CollaborationMessage[];
  nextSeq: number;
  hasMore: boolean;
}

export interface ListDeliveriesOptions {
  afterSeq?: number;
  limit?: number;
  status?: CollaborationDeliveryStatus;
  recipientKey?: string;
  messageId?: string;
}

export interface ListDeliveriesResult {
  deliveries: CollaborationDelivery[];
  nextSeq: number;
  hasMore: boolean;
}

export interface ListEventsOptions {
  afterSeq?: number;
  limit?: number;
}

export interface ListEventsResult {
  events: CollaborationEvent[];
  nextSeq: number;
  hasMore: boolean;
}

export interface UpdateDeliveryStatusInput {
  deliveryId: string;
  status: CollaborationDeliveryStatus;
  expectedStatus?: CollaborationDeliveryStatus;
  turnId?: string;
  result?: unknown;
  reason?: string;
}

export interface BeginTurnInput {
  runId: string;
  sessionId: string;
  dispatchId?: string;
  turnId?: string;
  deliveryIds?: string[];
  limit?: number;
  inputSummary?: string;
}

export interface BeginTurnResult {
  turn: CollaborationTurn;
  deliveries: CollaborationDelivery[];
  messages: CollaborationMessage[];
}

export interface FinishTurnDeliveryUpdate {
  deliveryId: string;
  status: CollaborationDeliveryStatus;
  result?: unknown;
  reason?: string;
}

export interface FinishTurnInput {
  turnId: string;
  status: Exclude<CollaborationTurnStatus, 'open'>;
  providerTurnId?: string | null;
  outputRefs?: string[];
  consumptionResult?: string;
  deliveryUpdates?: FinishTurnDeliveryUpdate[];
}

export interface FinishTurnResult {
  turn: CollaborationTurn;
  deliveries: CollaborationDelivery[];
}

export interface CreateGateInput {
  runId: string;
  gateId?: string;
  kind: CollaborationGateKind;
  target: CollaborationTarget;
  sourceMessageId?: string;
  scopeKind?: CollaborationGateScopeKind;
  scopeId?: string;
  allowedResponders?: string[];
  options?: string[];
}

export interface GateReplyInput {
  actor?: string;
  requestId?: string;
  operation?: string;
  from: CollaborationSenderInput;
  to?: CollaborationTarget;
  kind?: CollaborationMessageKind;
  subject: string;
  body: string;
  typedPayload?: CollaborationTypedPayload;
  artifactRefs?: CollaborationArtifactRef[];
  metadata?: Record<string, unknown>;
}

export interface ResolveGateInput {
  gateId: string;
  runId?: string;
  expectedVersion: number;
  responder: string;
  decision: string;
  message?: string;
  instruction?: string;
  reply?: GateReplyInput | false;
  actor?: string;
  requestId?: string;
  operation?: string;
}

export interface ResolveGateResult {
  gate: CollaborationGate;
  reply?: AppendMessageResult;
  receipt?: CollaborationCommandReceipt;
  replayed: boolean;
}

export interface SaveArtifactInput {
  runId: string;
  artifactId?: string;
  assignmentId?: string;
  dispatchId?: string;
  messageId?: string;
  candidateRef?: string;
  kind: string;
  name: string;
  mime?: string;
  content: string | Uint8Array;
  createdAt?: string;
}

export interface ReadArtifactResult {
  artifact: CollaborationArtifact;
  content: Uint8Array;
}

export interface ReadLegacyArtifactResult {
  path: string;
  bytes: number;
  sha256: string;
  content: Uint8Array;
}

export interface ImportLegacyMessagesOptions {
  /** Override legacy JSONL path (must resolve inside the task directory). */
  legacyFilePath?: string;
}

/** Minimal sync view of collaborative DB operations available inside a transaction. */
export class CollaborationTransaction {
  readonly runId: string;
  private readonly store: CollaborationStore;

  constructor(store: CollaborationStore, runId: string) {
    this.store = store;
    this.runId = runId;
  }

  appendMessage(input: AppendMessageInput): AppendMessageResult {
    return this.store.appendMessageInTransaction(this.runId, input);
  }

  updateDeliveryStatus(input: UpdateDeliveryStatusInput): CollaborationDelivery {
    return this.store.updateDeliveryStatusInTransaction(input);
  }

  resolveGate(input: ResolveGateInput): ResolveGateResult {
    return this.store.resolveGateInTransaction({ ...input, runId: input.runId ?? this.runId });
  }

  createGate(input: CreateGateInput): CollaborationGate {
    return this.store.createGateInTransaction({ ...input, runId: this.runId });
  }
}

// ---------------------------------------------------------------------------
// Store implementation
// ---------------------------------------------------------------------------

const DELIVERY_TRANSITIONS: Readonly<
  Record<CollaborationDeliveryStatus, readonly CollaborationDeliveryStatus[]>
> = {
  pending: ['claimed', 'cancelled'],
  claimed: ['acked', 'failed', 'cancelled', 'unknown', 'pending'],
  unknown: ['acked', 'failed', 'cancelled'],
  acked: [],
  failed: [],
  cancelled: [],
};

/**
 * Per-task durable collaboration v2 store backed by built-in `node:sqlite`.
 *
 * - One SQLite file per task (`<taskDir>/stage2/collaboration/collaboration.sqlite`),
 *   so every task is isolated by construction and runs are scoped by
 *   `(taskId, stageRevision)`.
 * - All multi-row mutations run inside `BEGIN IMMEDIATE` transactions, making
 *   message + delivery + receipt / gate / artifact records atomic.
 * - Artifact blobs live under the controlled directory
 *   `<taskDir>/stage2/collaboration/artifacts`; absolute paths are never trusted
 *   and path traversal / symlink escape is rejected through realpath checks.
 */
export class CollaborationStore {
  readonly taskId: string;
  readonly taskDir: string;
  readonly dbFile: string;
  readonly artifactRoot: string;

  private readonly db: NodeDatabaseSync;
  private readonly now: () => string;
  private readonly idFactory: (prefix: string) => string;
  private readonly maxArtifactBytes: number;
  private transactionDepth = 0;
  private closed = false;

  constructor(layout: TaskWorkspaceLayout, options: CollaborationStoreOptions = {}) {
    this.taskId = layout.taskId;
    this.taskDir = path.resolve(layout.taskDir);
    this.dbFile = path.resolve(options.dbFile ?? layout.collaborationDbFile);
    this.artifactRoot = path.resolve(options.artifactRoot ?? layout.collaborationArtifactsDir);
    this.maxArtifactBytes = options.maxArtifactBytes ?? 16 * 1024 * 1024;
    this.now = options.now ?? (() => new Date().toISOString());
    this.idFactory = options.idFactory ?? ((prefix) => `${prefix}-${crypto.randomUUID()}`);

    if (
      !Number.isInteger(this.maxArtifactBytes) ||
      this.maxArtifactBytes < 1
    ) {
      throw new CollaborationValidationError('maxArtifactBytes must be a positive integer');
    }
    if (lexicalRelativeInside(this.taskDir, this.dbFile) === undefined) {
      throw new CollaborationValidationError(
        `Collaboration database path must stay inside task directory: "${this.dbFile}"`,
      );
    }
    if (lexicalRelativeInside(this.taskDir, this.artifactRoot) === undefined) {
      throw new CollaborationValidationError(
        `Collaboration artifact root must stay inside task directory: "${this.artifactRoot}"`,
      );
    }

    const sqlite = loadNodeSqliteModule();
    fs.mkdirSync(path.dirname(this.dbFile), { recursive: true });
    fs.mkdirSync(this.artifactRoot, { recursive: true });
    this.db = new sqlite.DatabaseSync(this.dbFile);
    this.db.exec(
      'PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;',
    );
    this.migrate();
  }

  /** Collaboration schema version persisted in the `meta` table. */
  get schemaVersion(): string {
    const row = this.getRow("SELECT value FROM collab_meta WHERE key = 'schema_version'");
    return row ? rowStr(row, 'value') : '1';
  }

  /** Close the underlying database connection. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  // -------------------------------------------------------------------------
  // SQLite plumbing
  // -------------------------------------------------------------------------

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS collab_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS collab_runs (
        run_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        stage_revision INTEGER NOT NULL CHECK(stage_revision >= 0),
        epoch INTEGER NOT NULL CHECK(epoch >= 0),
        status TEXT NOT NULL CHECK(status IN ('active','paused','closed')),
        closed_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        closed_at TEXT,
        UNIQUE(task_id, stage_revision)
      );
      CREATE TABLE IF NOT EXISTS collab_assignments (
        assignment_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES collab_runs(run_id) ON DELETE CASCADE,
        strategy_step_id TEXT NOT NULL,
        slot TEXT NOT NULL,
        plan_index INTEGER NOT NULL CHECK(plan_index >= 0),
        branch_id TEXT NOT NULL,
        brief_json TEXT NOT NULL,
        brief_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(run_id, strategy_step_id, slot)
      );
      CREATE TABLE IF NOT EXISTS collab_agent_sessions (
        session_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES collab_runs(run_id) ON DELETE CASCADE,
        task_id TEXT NOT NULL,
        role TEXT NOT NULL,
        branch_id TEXT,
        provider TEXT NOT NULL,
        provider_session_id TEXT,
        supports_resume INTEGER NOT NULL,
        working_dir TEXT,
        ownership TEXT NOT NULL,
        ownership_epoch INTEGER NOT NULL CHECK(ownership_epoch >= 0),
        active_dispatch_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS collab_dispatch_attempts (
        dispatch_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES collab_runs(run_id) ON DELETE CASCADE,
        assignment_id TEXT NOT NULL REFERENCES collab_assignments(assignment_id) ON DELETE CASCADE,
        attempt_no INTEGER NOT NULL CHECK(attempt_no >= 1),
        retry_of TEXT,
        branch_id TEXT NOT NULL,
        role TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES collab_agent_sessions(session_id) ON DELETE CASCADE,
        owner_epoch INTEGER NOT NULL CHECK(owner_epoch >= 0),
        execution_state TEXT NOT NULL,
        worker_outcome TEXT,
        liveness TEXT NOT NULL,
        worktree_ref TEXT,
        lease_owner TEXT,
        lease_expires_at TEXT,
        last_heartbeat_at TEXT,
        settled_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(assignment_id, attempt_no)
      );
      CREATE TABLE IF NOT EXISTS collab_session_bindings (
        binding_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES collab_agent_sessions(session_id) ON DELETE CASCADE,
        run_id TEXT NOT NULL REFERENCES collab_runs(run_id) ON DELETE CASCADE,
        dispatch_id TEXT NOT NULL REFERENCES collab_dispatch_attempts(dispatch_id) ON DELETE CASCADE,
        turn_id TEXT,
        branch_id TEXT,
        ownership_epoch INTEGER NOT NULL,
        bound_at TEXT NOT NULL,
        unbound_at TEXT,
        UNIQUE(session_id, dispatch_id)
      );
      CREATE TABLE IF NOT EXISTS collab_messages (
        run_id TEXT NOT NULL REFERENCES collab_runs(run_id) ON DELETE CASCADE,
        message_id TEXT NOT NULL,
        seq INTEGER NOT NULL CHECK(seq >= 1),
        task_id TEXT NOT NULL,
        stage_revision INTEGER NOT NULL,
        origin TEXT NOT NULL CHECK(origin IN ('v2','legacy_import')),
        history_only INTEGER NOT NULL DEFAULT 0,
        from_json TEXT NOT NULL,
        to_json TEXT NOT NULL,
        kind TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        reply_to_id TEXT,
        assignment_id TEXT,
        dispatch_id TEXT,
        branch_id TEXT,
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        typed_payload_json TEXT,
        artifact_refs_json TEXT NOT NULL DEFAULT '[]',
        metadata_json TEXT,
        legacy_seq INTEGER,
        created_at TEXT NOT NULL,
        PRIMARY KEY(run_id, message_id),
        UNIQUE(run_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_collab_messages_run_seq
        ON collab_messages(run_id, seq);
      CREATE TABLE IF NOT EXISTS collab_deliveries (
        delivery_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES collab_runs(run_id) ON DELETE CASCADE,
        message_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        recipient_key TEXT NOT NULL,
        recipient_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','claimed','acked','failed','cancelled','unknown')),
        turn_id TEXT,
        claimed_at TEXT,
        acked_at TEXT,
        failed_at TEXT,
        cancelled_at TEXT,
        result_json TEXT,
        reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(message_id, recipient_key),
        FOREIGN KEY(run_id, message_id) REFERENCES collab_messages(run_id, message_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_collab_deliveries_run_seq
        ON collab_deliveries(run_id, seq);
      CREATE INDEX IF NOT EXISTS idx_collab_deliveries_recipient
        ON collab_deliveries(run_id, recipient_key, status);
      CREATE TABLE IF NOT EXISTS collab_command_receipts (
        run_id TEXT NOT NULL REFERENCES collab_runs(run_id) ON DELETE CASCADE,
        actor TEXT NOT NULL,
        operation TEXT NOT NULL,
        request_id TEXT NOT NULL,
        receipt_id TEXT NOT NULL UNIQUE,
        request_hash TEXT NOT NULL,
        request_json TEXT NOT NULL,
        result_json TEXT NOT NULL,
        related_message_id TEXT,
        related_delivery_ids_json TEXT NOT NULL DEFAULT '[]',
        related_artifact_ids_json TEXT NOT NULL DEFAULT '[]',
        related_gate_id TEXT,
        related_dispatch_id TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY(run_id, actor, operation, request_id)
      );
      CREATE TABLE IF NOT EXISTS collab_turns (
        turn_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES collab_runs(run_id) ON DELETE CASCADE,
        session_id TEXT NOT NULL,
        dispatch_id TEXT,
        input_delivery_ids_json TEXT NOT NULL,
        input_summary TEXT NOT NULL,
        provider_turn_id TEXT,
        status TEXT NOT NULL CHECK(status IN ('open','completed','failed','aborted','unknown')),
        output_refs_json TEXT NOT NULL DEFAULT '[]',
        consumption_result TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_collab_turns_one_open_per_session
        ON collab_turns(session_id) WHERE status = 'open';
      CREATE TABLE IF NOT EXISTS collab_gates (
        gate_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES collab_runs(run_id) ON DELETE CASCADE,
        task_id TEXT NOT NULL,
        stage_revision INTEGER NOT NULL,
        kind TEXT NOT NULL,
        target_json TEXT NOT NULL,
        source_message_id TEXT,
        scope_kind TEXT NOT NULL,
        scope_id TEXT,
        allowed_responders_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL,
        status_reason TEXT,
        options_json TEXT NOT NULL DEFAULT '[]',
        resolution_json TEXT,
        version INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        resolved_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_collab_gates_run
        ON collab_gates(run_id, status);
      CREATE TABLE IF NOT EXISTS collab_artifacts (
        artifact_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES collab_runs(run_id) ON DELETE CASCADE,
        task_id TEXT NOT NULL,
        stage_revision INTEGER NOT NULL,
        assignment_id TEXT,
        dispatch_id TEXT,
        message_id TEXT,
        candidate_ref TEXT,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        bytes INTEGER NOT NULL CHECK(bytes >= 0),
        sha256 TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        origin TEXT NOT NULL CHECK(origin IN ('v2','legacy_import')),
        legacy_path TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_collab_artifacts_run
        ON collab_artifacts(run_id);
      CREATE TABLE IF NOT EXISTS collab_events (
        stream_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES collab_runs(run_id) ON DELETE CASCADE,
        task_id TEXT NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_collab_events_run_seq
        ON collab_events(run_id, stream_seq);
      INSERT OR IGNORE INTO collab_meta (key, value) VALUES ('schema_version', '1');
      INSERT OR IGNORE INTO collab_meta (key, value) VALUES ('store', 'multiops-collaboration-v2');
    `);
  }

  private transaction<T>(fn: () => T): T {
    if (this.closed) {
      throw new CollaborationValidationError('CollaborationStore is closed');
    }
    if (this.transactionDepth > 0) {
      this.transactionDepth += 1;
      try {
        return fn();
      } finally {
        this.transactionDepth -= 1;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.transactionDepth = 1;
    try {
      const result = fn();
      if (
        typeof result === 'object' &&
        result !== null &&
        typeof (result as { then?: unknown }).then === 'function'
      ) {
        throw new CollaborationValidationError(
          'Collaboration transaction callbacks must be synchronous',
        );
      }
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure; the original error is more useful.
      }
      throw err;
    } finally {
      this.transactionDepth = 0;
    }
  }

  private run(sql: string, params: SqlParam[] = []): { changes: number; lastInsertRowid: number } {
    const result = this.db.prepare(sql).run(...params);
    return {
      changes: Number(result.changes),
      lastInsertRowid: Number(result.lastInsertRowid),
    };
  }

  private getRow(sql: string, params: SqlParam[] = []): Row | undefined {
    const row = this.db.prepare(sql).get(...params);
    return row as Row | undefined;
  }

  private allRows(sql: string, params: SqlParam[] = []): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }

  private appendEvent(runId: string, type: CollaborationEventType, payload: unknown): CollaborationEvent {
    const runRow = this.getRow('SELECT task_id FROM collab_runs WHERE run_id = ?', [runId]);
    if (!runRow) {
      throw new CollaborationNotFoundError(`Collaboration run "${runId}" not found`);
    }
    const taskId = rowStr(runRow, 'task_id');
    const createdAt = this.now();
    const payloadJson = canonicalJson(payload ?? {});
    const inserted = this.run(
      'INSERT INTO collab_events (run_id, task_id, type, payload_json, created_at) VALUES (?,?,?,?,?)',
      [runId, taskId, type, payloadJson, createdAt],
    );
    return parseStored<CollaborationEvent>(
      CollaborationEventSchema,
      {
        streamSeq: inserted.lastInsertRowid,
        runId,
        taskId,
        type,
        payload: JSON.parse(payloadJson) as unknown,
        createdAt,
      },
      'collaboration event',
    );
  }

  // -------------------------------------------------------------------------
  // Row mapping
  // -------------------------------------------------------------------------

  private rowToRun(row: Row): CollaborationRun {
    const closedReason = rowOptStr(row, 'closed_reason');
    const closedAt = rowOptStr(row, 'closed_at');
    return parseStored<CollaborationRun>(
      CollaborationRunSchema,
      {
        runId: rowStr(row, 'run_id'),
        taskId: rowStr(row, 'task_id'),
        stageRevision: rowNum(row, 'stage_revision'),
        epoch: rowNum(row, 'epoch'),
        status: rowStr(row, 'status'),
        ...(closedReason !== undefined ? { closedReason } : {}),
        ...(closedAt !== undefined ? { closedAt } : {}),
        createdAt: rowStr(row, 'created_at'),
        updatedAt: rowStr(row, 'updated_at'),
      },
      'collaboration run',
    );
  }

  private rowToAssignment(row: Row): CollaborationAssignment {
    return parseStored<CollaborationAssignment>(
      CollaborationAssignmentSchema,
      {
        assignmentId: rowStr(row, 'assignment_id'),
        runId: rowStr(row, 'run_id'),
        strategyStepId: rowStr(row, 'strategy_step_id'),
        slot: rowStr(row, 'slot'),
        planIndex: rowNum(row, 'plan_index'),
        branchId: rowStr(row, 'branch_id'),
        brief: rowJson(row, 'brief_json'),
        status: rowStr(row, 'status'),
        createdAt: rowStr(row, 'created_at'),
        updatedAt: rowStr(row, 'updated_at'),
      },
      'collaboration assignment',
    );
  }

  private rowToSession(row: Row): CollaborationAgentSession {
    const branchId = rowOptStr(row, 'branch_id');
    const workingDir = rowOptStr(row, 'working_dir');
    const activeDispatchId = rowOptStr(row, 'active_dispatch_id');
    return parseStored<CollaborationAgentSession>(
      CollaborationAgentSessionSchema,
      {
        sessionId: rowStr(row, 'session_id'),
        runId: rowStr(row, 'run_id'),
        taskId: rowStr(row, 'task_id'),
        role: rowStr(row, 'role'),
        ...(branchId !== undefined ? { branchId } : {}),
        provider: rowStr(row, 'provider'),
        providerSessionId: rowOptStr(row, 'provider_session_id') ?? null,
        supportsResume: rowBool(row, 'supports_resume'),
        ...(workingDir !== undefined ? { workingDir } : {}),
        ownership: rowStr(row, 'ownership'),
        ownershipEpoch: rowNum(row, 'ownership_epoch'),
        ...(activeDispatchId !== undefined ? { activeDispatchId } : {}),
        createdAt: rowStr(row, 'created_at'),
        updatedAt: rowStr(row, 'updated_at'),
      },
      'collaboration agent session',
    );
  }

  private rowToDispatch(row: Row): CollaborationDispatchAttempt {
    const retryOf = rowOptStr(row, 'retry_of');
    const workerOutcome = rowOptStr(row, 'worker_outcome');
    const worktreeRef = rowOptStr(row, 'worktree_ref');
    const leaseOwner = rowOptStr(row, 'lease_owner');
    const leaseExpiresAt = rowOptStr(row, 'lease_expires_at');
    const lastHeartbeatAt = rowOptStr(row, 'last_heartbeat_at');
    const settledAt = rowOptStr(row, 'settled_at');
    return parseStored<CollaborationDispatchAttempt>(
      CollaborationDispatchAttemptSchema,
      {
        dispatchId: rowStr(row, 'dispatch_id'),
        runId: rowStr(row, 'run_id'),
        assignmentId: rowStr(row, 'assignment_id'),
        attemptNo: rowNum(row, 'attempt_no'),
        ...(retryOf !== undefined ? { retryOf } : {}),
        branchId: rowStr(row, 'branch_id'),
        role: rowStr(row, 'role'),
        sessionId: rowStr(row, 'session_id'),
        ownerEpoch: rowNum(row, 'owner_epoch'),
        executionState: rowStr(row, 'execution_state'),
        ...(workerOutcome !== undefined ? { workerOutcome } : {}),
        liveness: rowStr(row, 'liveness'),
        ...(worktreeRef !== undefined ? { worktreeRef } : {}),
        ...(leaseOwner !== undefined ? { leaseOwner } : {}),
        ...(leaseExpiresAt !== undefined ? { leaseExpiresAt } : {}),
        ...(lastHeartbeatAt !== undefined ? { lastHeartbeatAt } : {}),
        ...(settledAt !== undefined ? { settledAt } : {}),
        createdAt: rowStr(row, 'created_at'),
        updatedAt: rowStr(row, 'updated_at'),
      },
      'collaboration dispatch attempt',
    );
  }

  private rowToBinding(row: Row): CollaborationSessionBinding {
    const turnId = rowOptStr(row, 'turn_id');
    const branchId = rowOptStr(row, 'branch_id');
    const unboundAt = rowOptStr(row, 'unbound_at');
    return parseStored<CollaborationSessionBinding>(
      CollaborationSessionBindingSchema,
      {
        bindingId: rowStr(row, 'binding_id'),
        sessionId: rowStr(row, 'session_id'),
        runId: rowStr(row, 'run_id'),
        dispatchId: rowStr(row, 'dispatch_id'),
        ...(turnId !== undefined ? { turnId } : {}),
        ...(branchId !== undefined ? { branchId } : {}),
        ownershipEpoch: rowNum(row, 'ownership_epoch'),
        boundAt: rowStr(row, 'bound_at'),
        ...(unboundAt !== undefined ? { unboundAt } : {}),
      },
      'collaboration session binding',
    );
  }

  private rowToMessage(row: Row): CollaborationMessage {
    const replyToId = rowOptStr(row, 'reply_to_id');
    const assignmentId = rowOptStr(row, 'assignment_id');
    const dispatchId = rowOptStr(row, 'dispatch_id');
    const branchId = rowOptStr(row, 'branch_id');
    const typedPayload = rowOptJson(row, 'typed_payload_json');
    const metadata = rowOptJson(row, 'metadata_json');
    const legacySeq = rowOptNum(row, 'legacy_seq');
    return parseStored<CollaborationMessage>(
      CollaborationMessageSchema,
      {
        version: 2,
        messageId: rowStr(row, 'message_id'),
        seq: rowNum(row, 'seq'),
        runId: rowStr(row, 'run_id'),
        taskId: rowStr(row, 'task_id'),
        stageRevision: rowNum(row, 'stage_revision'),
        origin: rowStr(row, 'origin'),
        historyOnly: rowBool(row, 'history_only'),
        from: rowJson(row, 'from_json'),
        to: rowJson(row, 'to_json'),
        kind: rowStr(row, 'kind'),
        threadId: rowStr(row, 'thread_id'),
        ...(replyToId !== undefined ? { replyToId } : {}),
        ...(assignmentId !== undefined ? { assignmentId } : {}),
        ...(dispatchId !== undefined ? { dispatchId } : {}),
        ...(branchId !== undefined ? { branchId } : {}),
        subject: rowStr(row, 'subject'),
        body: rowStr(row, 'body'),
        ...(typedPayload !== undefined ? { typedPayload } : {}),
        artifactRefs: rowJson(row, 'artifact_refs_json'),
        ...(metadata !== undefined ? { metadata } : {}),
        ...(legacySeq !== undefined ? { legacySeq } : {}),
        createdAt: rowStr(row, 'created_at'),
      },
      'collaboration message',
    );
  }

  private rowToDelivery(row: Row): CollaborationDelivery {
    const turnId = rowOptStr(row, 'turn_id');
    const claimedAt = rowOptStr(row, 'claimed_at');
    const ackedAt = rowOptStr(row, 'acked_at');
    const failedAt = rowOptStr(row, 'failed_at');
    const cancelledAt = rowOptStr(row, 'cancelled_at');
    const result = rowOptJson(row, 'result_json');
    const reason = rowOptStr(row, 'reason');
    return parseStored<CollaborationDelivery>(
      CollaborationDeliverySchema,
      {
        deliveryId: rowStr(row, 'delivery_id'),
        runId: rowStr(row, 'run_id'),
        messageId: rowStr(row, 'message_id'),
        seq: rowNum(row, 'seq'),
        recipientKey: rowStr(row, 'recipient_key'),
        recipient: rowJson(row, 'recipient_json'),
        status: rowStr(row, 'status'),
        ...(turnId !== undefined ? { turnId } : {}),
        ...(claimedAt !== undefined ? { claimedAt } : {}),
        ...(ackedAt !== undefined ? { ackedAt } : {}),
        ...(failedAt !== undefined ? { failedAt } : {}),
        ...(cancelledAt !== undefined ? { cancelledAt } : {}),
        ...(result !== undefined ? { result } : {}),
        ...(reason !== undefined ? { reason } : {}),
        createdAt: rowStr(row, 'created_at'),
        updatedAt: rowStr(row, 'updated_at'),
      },
      'collaboration delivery',
    );
  }

  private rowToReceipt(row: Row): CollaborationCommandReceipt {
    const relatedMessageId = rowOptStr(row, 'related_message_id');
    const relatedGateId = rowOptStr(row, 'related_gate_id');
    const relatedDispatchId = rowOptStr(row, 'related_dispatch_id');
    return parseStored<CollaborationCommandReceipt>(
      CollaborationCommandReceiptSchema,
      {
        receiptId: rowStr(row, 'receipt_id'),
        runId: rowStr(row, 'run_id'),
        actor: rowStr(row, 'actor'),
        operation: rowStr(row, 'operation'),
        requestId: rowStr(row, 'request_id'),
        requestHash: rowStr(row, 'request_hash'),
        result: rowJson(row, 'result_json'),
        ...(relatedMessageId !== undefined ? { relatedMessageId } : {}),
        relatedDeliveryIds: rowJson(row, 'related_delivery_ids_json'),
        relatedArtifactIds: rowJson(row, 'related_artifact_ids_json'),
        ...(relatedGateId !== undefined ? { relatedGateId } : {}),
        ...(relatedDispatchId !== undefined ? { relatedDispatchId } : {}),
        createdAt: rowStr(row, 'created_at'),
      },
      'collaboration command receipt',
    );
  }

  private rowToTurn(row: Row): CollaborationTurn {
    const dispatchId = rowOptStr(row, 'dispatch_id');
    const providerTurnId = rowOptStr(row, 'provider_turn_id');
    const consumptionResult = rowOptStr(row, 'consumption_result');
    const finishedAt = rowOptStr(row, 'finished_at');
    return parseStored<CollaborationTurn>(
      CollaborationTurnSchema,
      {
        turnId: rowStr(row, 'turn_id'),
        runId: rowStr(row, 'run_id'),
        sessionId: rowStr(row, 'session_id'),
        ...(dispatchId !== undefined ? { dispatchId } : {}),
        inputDeliveryIds: rowJson(row, 'input_delivery_ids_json'),
        inputSummary: rowStr(row, 'input_summary'),
        providerTurnId: providerTurnId ?? null,
        status: rowStr(row, 'status'),
        outputRefs: rowJson(row, 'output_refs_json'),
        ...(consumptionResult !== undefined ? { consumptionResult } : {}),
        createdAt: rowStr(row, 'created_at'),
        updatedAt: rowStr(row, 'updated_at'),
        ...(finishedAt !== undefined ? { finishedAt } : {}),
      },
      'collaboration turn',
    );
  }

  private rowToGate(row: Row): CollaborationGate {
    const sourceMessageId = rowOptStr(row, 'source_message_id');
    const scopeId = rowOptStr(row, 'scope_id');
    const statusReason = rowOptStr(row, 'status_reason');
    const resolution = rowOptJson(row, 'resolution_json');
    const resolvedAt = rowOptStr(row, 'resolved_at');
    return parseStored<CollaborationGate>(
      CollaborationGateSchema,
      {
        gateId: rowStr(row, 'gate_id'),
        runId: rowStr(row, 'run_id'),
        taskId: rowStr(row, 'task_id'),
        stageRevision: rowNum(row, 'stage_revision'),
        kind: rowStr(row, 'kind'),
        target: rowJson(row, 'target_json'),
        ...(sourceMessageId !== undefined ? { sourceMessageId } : {}),
        scopeKind: rowStr(row, 'scope_kind'),
        ...(scopeId !== undefined ? { scopeId } : {}),
        allowedResponders: rowJson(row, 'allowed_responders_json'),
        status: rowStr(row, 'status'),
        ...(statusReason !== undefined ? { statusReason } : {}),
        options: rowJson(row, 'options_json'),
        ...(resolution !== undefined ? { resolution } : {}),
        version: rowNum(row, 'version'),
        createdAt: rowStr(row, 'created_at'),
        updatedAt: rowStr(row, 'updated_at'),
        ...(resolvedAt !== undefined ? { resolvedAt } : {}),
      },
      'collaboration gate',
    );
  }

  private rowToArtifact(row: Row): CollaborationArtifact {
    const assignmentId = rowOptStr(row, 'assignment_id');
    const dispatchId = rowOptStr(row, 'dispatch_id');
    const messageId = rowOptStr(row, 'message_id');
    const candidateRef = rowOptStr(row, 'candidate_ref');
    const legacyPath = rowOptStr(row, 'legacy_path');
    return parseStored<CollaborationArtifact>(
      CollaborationArtifactSchema,
      {
        artifactId: rowStr(row, 'artifact_id'),
        runId: rowStr(row, 'run_id'),
        taskId: rowStr(row, 'task_id'),
        stageRevision: rowNum(row, 'stage_revision'),
        ...(assignmentId !== undefined ? { assignmentId } : {}),
        ...(dispatchId !== undefined ? { dispatchId } : {}),
        ...(messageId !== undefined ? { messageId } : {}),
        ...(candidateRef !== undefined ? { candidateRef } : {}),
        kind: rowStr(row, 'kind'),
        name: rowStr(row, 'name'),
        mime: rowStr(row, 'mime'),
        bytes: rowNum(row, 'bytes'),
        sha256: rowStr(row, 'sha256'),
        relativePath: rowStr(row, 'relative_path'),
        origin: rowStr(row, 'origin'),
        ...(legacyPath !== undefined ? { legacyPath } : {}),
        createdAt: rowStr(row, 'created_at'),
      },
      'collaboration artifact',
    );
  }

  private writeDeliveryRow(delivery: CollaborationDelivery): void {
    this.run(
      `UPDATE collab_deliveries SET
        message_id = ?, seq = ?, recipient_key = ?, recipient_json = ?, status = ?,
        turn_id = ?, claimed_at = ?, acked_at = ?, failed_at = ?, cancelled_at = ?,
        result_json = ?, reason = ?, updated_at = ?
       WHERE delivery_id = ?`,
      [
        delivery.messageId,
        delivery.seq,
        delivery.recipientKey,
        JSON.stringify(delivery.recipient),
        delivery.status,
        delivery.turnId ?? null,
        delivery.claimedAt ?? null,
        delivery.ackedAt ?? null,
        delivery.failedAt ?? null,
        delivery.cancelledAt ?? null,
        delivery.result !== undefined ? canonicalJson(delivery.result) : null,
        delivery.reason ?? null,
        delivery.updatedAt,
        delivery.deliveryId,
      ],
    );
  }

  private writeGateRow(gate: CollaborationGate): void {
    this.run(
      `UPDATE collab_gates SET
        target_json = ?, source_message_id = ?, scope_kind = ?, scope_id = ?,
        allowed_responders_json = ?, status = ?, status_reason = ?, options_json = ?,
        resolution_json = ?, version = ?, updated_at = ?, resolved_at = ?
       WHERE gate_id = ?`,
      [
        JSON.stringify(gate.target),
        gate.sourceMessageId ?? null,
        gate.scopeKind,
        gate.scopeId ?? null,
        JSON.stringify(gate.allowedResponders),
        gate.status,
        gate.statusReason ?? null,
        JSON.stringify(gate.options),
        gate.resolution !== undefined ? canonicalJson(gate.resolution) : null,
        gate.version,
        gate.updatedAt,
        gate.resolvedAt ?? null,
        gate.gateId,
      ],
    );
  }

  private insertMessageRow(message: CollaborationMessage): void {
    this.run(
      `INSERT INTO collab_messages (
        run_id, message_id, seq, task_id, stage_revision, origin, history_only,
        from_json, to_json, kind, thread_id, reply_to_id, assignment_id, dispatch_id,
        branch_id, subject, body, typed_payload_json, artifact_refs_json, metadata_json,
        legacy_seq, created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        message.runId,
        message.messageId,
        message.seq,
        message.taskId,
        message.stageRevision,
        message.origin,
        message.historyOnly ? 1 : 0,
        JSON.stringify(message.from),
        JSON.stringify(message.to),
        message.kind,
        message.threadId,
        message.replyToId ?? null,
        message.assignmentId ?? null,
        message.dispatchId ?? null,
        message.branchId ?? null,
        message.subject,
        message.body,
        message.typedPayload !== undefined ? canonicalJson(message.typedPayload) : null,
        JSON.stringify(message.artifactRefs),
        message.metadata !== undefined ? canonicalJson(message.metadata) : null,
        message.legacySeq ?? null,
        message.createdAt,
      ],
    );
  }

  private insertDeliveryRow(delivery: CollaborationDelivery): void {
    this.run(
      `INSERT INTO collab_deliveries (
        delivery_id, run_id, message_id, seq, recipient_key, recipient_json, status,
        turn_id, claimed_at, acked_at, failed_at, cancelled_at, result_json, reason,
        created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        delivery.deliveryId,
        delivery.runId,
        delivery.messageId,
        delivery.seq,
        delivery.recipientKey,
        JSON.stringify(delivery.recipient),
        delivery.status,
        delivery.turnId ?? null,
        delivery.claimedAt ?? null,
        delivery.ackedAt ?? null,
        delivery.failedAt ?? null,
        delivery.cancelledAt ?? null,
        delivery.result !== undefined ? canonicalJson(delivery.result) : null,
        delivery.reason ?? null,
        delivery.createdAt,
        delivery.updatedAt,
      ],
    );
  }

  // -------------------------------------------------------------------------
  // Lookup helpers
  // -------------------------------------------------------------------------

  private requireRun(runId: string): CollaborationRun {
    const row = this.getRow('SELECT * FROM collab_runs WHERE run_id = ?', [runId]);
    if (!row) {
      throw new CollaborationNotFoundError(`Collaboration run "${runId}" not found`);
    }
    return this.rowToRun(row);
  }

  private requireAssignment(assignmentId: string): CollaborationAssignment {
    const row = this.getRow('SELECT * FROM collab_assignments WHERE assignment_id = ?', [
      assignmentId,
    ]);
    if (!row) {
      throw new CollaborationNotFoundError(`Collaboration assignment "${assignmentId}" not found`);
    }
    return this.rowToAssignment(row);
  }

  private requireSession(sessionId: string): CollaborationAgentSession {
    const row = this.getRow('SELECT * FROM collab_agent_sessions WHERE session_id = ?', [
      sessionId,
    ]);
    if (!row) {
      throw new CollaborationNotFoundError(`Collaboration session "${sessionId}" not found`);
    }
    return this.rowToSession(row);
  }

  private requireDispatch(dispatchId: string): CollaborationDispatchAttempt {
    const row = this.getRow('SELECT * FROM collab_dispatch_attempts WHERE dispatch_id = ?', [
      dispatchId,
    ]);
    if (!row) {
      throw new CollaborationNotFoundError(`Collaboration dispatch attempt "${dispatchId}" not found`);
    }
    return this.rowToDispatch(row);
  }

  private requireDelivery(deliveryId: string): CollaborationDelivery {
    const row = this.getRow('SELECT * FROM collab_deliveries WHERE delivery_id = ?', [deliveryId]);
    if (!row) {
      throw new CollaborationNotFoundError(`Collaboration delivery "${deliveryId}" not found`);
    }
    return this.rowToDelivery(row);
  }

  private requireMessage(runId: string, messageId: string): CollaborationMessage {
    const row = this.getRow('SELECT * FROM collab_messages WHERE run_id = ? AND message_id = ?', [
      runId,
      messageId,
    ]);
    if (!row) {
      throw new CollaborationNotFoundError(
        `Collaboration message "${messageId}" not found in run "${runId}"`,
      );
    }
    return this.rowToMessage(row);
  }

  private getMessageInternal(runId: string, messageId: string): CollaborationMessage | undefined {
    const row = this.getRow('SELECT * FROM collab_messages WHERE run_id = ? AND message_id = ?', [
      runId,
      messageId,
    ]);
    return row ? this.rowToMessage(row) : undefined;
  }

  private requireGate(gateId: string): CollaborationGate {
    const row = this.getRow('SELECT * FROM collab_gates WHERE gate_id = ?', [gateId]);
    if (!row) {
      throw new CollaborationNotFoundError(`Collaboration gate "${gateId}" not found`);
    }
    return this.rowToGate(row);
  }

  private getArtifactRowById(runId: string, artifactId: string): Row | undefined {
    return this.getRow('SELECT * FROM collab_artifacts WHERE artifact_id = ? AND run_id = ?', [
      artifactId,
      runId,
    ]);
  }

  private requireArtifact(runId: string, artifactId: string): CollaborationArtifact {
    const row = this.getArtifactRowById(runId, artifactId);
    if (row) return this.rowToArtifact(row);
    const anyRow = this.getRow('SELECT run_id FROM collab_artifacts WHERE artifact_id = ?', [
      artifactId,
    ]);
    if (anyRow) {
      throw new CollaborationAccessError(
        `Artifact "${artifactId}" belongs to run "${rowStr(anyRow, 'run_id')}" and is not accessible from run "${runId}"`,
      );
    }
    throw new CollaborationNotFoundError(
      `Collaboration artifact "${artifactId}" not found in run "${runId}"`,
    );
  }

  // -------------------------------------------------------------------------
  // Run lifecycle
  // -------------------------------------------------------------------------

  async ensureRun(input: EnsureRunInput): Promise<EnsureRunResult> {
    if (input.taskId !== undefined && input.taskId !== this.taskId) {
      throw new CollaborationValidationError(
        `Run taskId "${input.taskId}" does not match store task "${this.taskId}"`,
      );
    }
    if (!Number.isInteger(input.stageRevision) || input.stageRevision < 0) {
      throw new CollaborationValidationError(
        `stageRevision must be a non-negative integer, got ${String(input.stageRevision)}`,
      );
    }
    if (
      input.epoch !== undefined &&
      (!Number.isInteger(input.epoch) || input.epoch < 0)
    ) {
      throw new CollaborationValidationError(`epoch must be a non-negative integer`);
    }
    if (input.runId !== undefined && input.runId.trim().length === 0) {
      throw new CollaborationValidationError('runId must be a non-empty string');
    }

    return this.transaction(() => {
      const existingRow = this.getRow(
        'SELECT * FROM collab_runs WHERE task_id = ? AND stage_revision = ?',
        [this.taskId, input.stageRevision],
      );
      if (existingRow) {
        const existing = this.rowToRun(existingRow);
        if (input.runId !== undefined && input.runId !== existing.runId) {
          throw new CollaborationConflictError(
            `Collaboration run for task "${this.taskId}" stageRevision ${input.stageRevision} already exists as "${existing.runId}", cannot recreate as "${input.runId}"`,
          );
        }
        if (input.epoch !== undefined && input.epoch !== existing.epoch) {
          throw new CollaborationConflictError(
            `Collaboration run "${existing.runId}" is at epoch ${existing.epoch}, requested ${input.epoch}`,
          );
        }
        return { run: existing, created: false };
      }

      const runId = input.runId ?? this.idFactory('run');
      if (this.getRow('SELECT run_id FROM collab_runs WHERE run_id = ?', [runId])) {
        throw new CollaborationConflictError(`Collaboration run id "${runId}" already exists`);
      }
      const now = this.now();
      const run = parseInput<CollaborationRun>(
        CollaborationRunSchema,
        {
          runId,
          taskId: this.taskId,
          stageRevision: input.stageRevision,
          epoch: input.epoch ?? 0,
          status: 'active',
          createdAt: now,
          updatedAt: now,
        },
        'collaboration run',
      );
      this.run(
        `INSERT INTO collab_runs (
          run_id, task_id, stage_revision, epoch, status, closed_reason,
          created_at, updated_at, closed_at
        ) VALUES (?,?,?,?,?,?,?,?,?)`,
        [
          run.runId,
          run.taskId,
          run.stageRevision,
          run.epoch,
          run.status,
          null,
          run.createdAt,
          run.updatedAt,
          null,
        ],
      );
      this.appendEvent(run.runId, 'run.created', {
        stageRevision: run.stageRevision,
        epoch: run.epoch,
      });
      return { run, created: true };
    });
  }

  async getRun(runId: string): Promise<CollaborationRun | undefined> {
    const row = this.getRow('SELECT * FROM collab_runs WHERE run_id = ?', [runId]);
    return row ? this.rowToRun(row) : undefined;
  }

  async getRunByStageRevision(stageRevision: number): Promise<CollaborationRun | undefined> {
    const row = this.getRow(
      'SELECT * FROM collab_runs WHERE task_id = ? AND stage_revision = ?',
      [this.taskId, stageRevision],
    );
    return row ? this.rowToRun(row) : undefined;
  }

  async listRuns(): Promise<CollaborationRun[]> {
    return this.allRows(
      'SELECT * FROM collab_runs WHERE task_id = ? ORDER BY stage_revision ASC, created_at ASC',
      [this.taskId],
    ).map((row) => this.rowToRun(row));
  }

  async pauseRun(runId: string): Promise<CollaborationRun> {
    return this.transaction(() => {
      const run = this.requireRun(runId);
      if (run.status === 'closed') {
        throw new CollaborationConflictError(`Collaboration run "${runId}" is closed`);
      }
      if (run.status === 'paused') return run;
      const now = this.now();
      this.run('UPDATE collab_runs SET status = ?, updated_at = ? WHERE run_id = ?', [
        'paused',
        now,
        runId,
      ]);
      this.appendEvent(runId, 'run.paused', {});
      return this.requireRun(runId);
    });
  }

  async resumeRun(runId: string): Promise<CollaborationRun> {
    return this.transaction(() => {
      const run = this.requireRun(runId);
      if (run.status === 'closed') {
        throw new CollaborationConflictError(`Collaboration run "${runId}" is closed`);
      }
      if (run.status === 'active') return run;
      const now = this.now();
      const nextEpoch = run.epoch + 1;
      this.run(
        'UPDATE collab_runs SET status = ?, epoch = ?, updated_at = ? WHERE run_id = ?',
        ['active', nextEpoch, now, runId],
      );
      this.appendEvent(runId, 'run.resumed', { epoch: nextEpoch });
      return this.requireRun(runId);
    });
  }

  async closeRun(runId: string, reason: string): Promise<CollaborationRun> {
    const trimmedReason = reason.trim();
    if (trimmedReason.length === 0) {
      throw new CollaborationValidationError('closeRun requires a non-empty reason');
    }
    return this.transaction(() => {
      const run = this.requireRun(runId);
      if (run.status === 'closed') return run;
      const now = this.now();
      const cancelReason = `run_closed: ${trimmedReason}`;

      const activeDeliveries = this.allRows(
        `SELECT * FROM collab_deliveries WHERE run_id = ? AND status IN ('pending','claimed')`,
        [runId],
      );
      for (const row of activeDeliveries) {
        const delivery = this.rowToDelivery(row);
        this.transitionDeliveryInternal(delivery, {
          status: 'cancelled',
          reason: cancelReason,
          at: now,
        });
      }

      const openTurns = this.allRows(
        `SELECT * FROM collab_turns WHERE run_id = ? AND status = 'open'`,
        [runId],
      );
      for (const row of openTurns) {
        const turn = this.rowToTurn(row);
        const updated = parseInput<CollaborationTurn>(
          CollaborationTurnSchema,
          {
            ...turn,
            status: 'aborted',
            consumptionResult: cancelReason,
            finishedAt: now,
            updatedAt: now,
          },
          'collaboration turn',
        );
        this.run(
          `UPDATE collab_turns SET status = ?, consumption_result = ?, finished_at = ?, updated_at = ?
           WHERE turn_id = ?`,
          [
            updated.status,
            updated.consumptionResult ?? null,
            updated.finishedAt ?? null,
            updated.updatedAt,
            updated.turnId,
          ],
        );
        this.appendEvent(runId, 'turn.finished', {
          turnId: updated.turnId,
          status: updated.status,
        });
      }

      const pendingGates = this.allRows(
        `SELECT * FROM collab_gates WHERE run_id = ? AND status = 'pending'`,
        [runId],
      );
      for (const row of pendingGates) {
        const gate = this.rowToGate(row);
        const updated = parseInput<CollaborationGate>(
          CollaborationGateSchema,
          {
            ...gate,
            status: 'cancelled',
            statusReason: cancelReason,
            updatedAt: now,
          },
          'collaboration gate',
        );
        this.writeGateRow(updated);
        this.appendEvent(runId, 'gate.cancelled', {
          gateId: updated.gateId,
          reason: cancelReason,
        });
      }

      this.run(
        `UPDATE collab_runs SET status = 'closed', closed_reason = ?, closed_at = ?, updated_at = ?
         WHERE run_id = ?`,
        [trimmedReason, now, now, runId],
      );
      this.appendEvent(runId, 'run.closed', { reason: trimmedReason });
      return this.requireRun(runId);
    });
  }

  // -------------------------------------------------------------------------
  // Assignments
  // -------------------------------------------------------------------------

  async recordAssignment(
    input: RecordAssignmentInput,
  ): Promise<{ assignment: CollaborationAssignment; created: boolean }> {
    return this.transaction(() => {
      const run = this.requireRun(input.runId);
      if (run.status === 'closed') {
        throw new CollaborationConflictError(`Collaboration run "${run.runId}" is closed`);
      }
      const brief = parseInput<CollaborationAssignment['brief']>(
        TaskBriefSchema,
        input.brief,
        'assignment brief',
      );
      const branchId = input.branchId ?? brief.branchId;
      if (branchId !== brief.branchId) {
        throw new CollaborationValidationError(
          `Assignment branchId "${branchId}" does not match brief.branchId "${brief.branchId}"`,
        );
      }
      const now = this.now();
      const assignmentId = input.assignmentId ?? this.idFactory('asgn');
      if (typeof assignmentId !== 'string' || assignmentId.trim().length === 0) {
        throw new CollaborationValidationError('assignmentId must be a non-empty string');
      }
      const candidate = parseInput<CollaborationAssignment>(
        CollaborationAssignmentSchema,
        {
          assignmentId,
          runId: run.runId,
          strategyStepId: input.strategyStepId,
          slot: input.slot,
          planIndex: input.planIndex,
          branchId,
          brief,
          status: input.status ?? 'planned',
          createdAt: now,
          updatedAt: now,
        },
        'collaboration assignment',
      );
      const briefHash = sha256Text(canonicalJson(brief));
      const existingRow = this.getRow(
        'SELECT * FROM collab_assignments WHERE run_id = ? AND strategy_step_id = ? AND slot = ?',
        [run.runId, candidate.strategyStepId, candidate.slot],
      );
      if (existingRow) {
        const existing = this.rowToAssignment(existingRow);
        if (
          rowStr(existingRow, 'brief_hash') !== briefHash ||
          existing.planIndex !== candidate.planIndex ||
          existing.branchId !== candidate.branchId
        ) {
          throw new CollaborationConflictError(
            `Assignment slot "${candidate.strategyStepId}/${candidate.slot}" already exists in run "${run.runId}" with different content`,
          );
        }
        return { assignment: existing, created: false };
      }
      if (
        this.getRow('SELECT assignment_id FROM collab_assignments WHERE assignment_id = ?', [
          candidate.assignmentId,
        ])
      ) {
        throw new CollaborationConflictError(
          `Collaboration assignment id "${candidate.assignmentId}" already exists`,
        );
      }
      this.run(
        `INSERT INTO collab_assignments (
          assignment_id, run_id, strategy_step_id, slot, plan_index, branch_id,
          brief_json, brief_hash, status, created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [
          candidate.assignmentId,
          candidate.runId,
          candidate.strategyStepId,
          candidate.slot,
          candidate.planIndex,
          candidate.branchId,
          canonicalJson(candidate.brief),
          briefHash,
          candidate.status,
          candidate.createdAt,
          candidate.updatedAt,
        ],
      );
      this.appendEvent(run.runId, 'assignment.recorded', {
        assignmentId: candidate.assignmentId,
        strategyStepId: candidate.strategyStepId,
        slot: candidate.slot,
        branchId: candidate.branchId,
        planIndex: candidate.planIndex,
      });
      return { assignment: candidate, created: true };
    });
  }

  async updateAssignmentStatus(input: {
    assignmentId: string;
    status: CollaborationAssignmentStatus;
  }): Promise<CollaborationAssignment> {
    return this.transaction(() => {
      const assignment = this.requireAssignment(input.assignmentId);
      const run = this.requireRun(assignment.runId);
      if (run.status === 'closed') {
        throw new CollaborationConflictError(`Collaboration run "${run.runId}" is closed`);
      }
      const updated = parseInput<CollaborationAssignment>(
        CollaborationAssignmentSchema,
        { ...assignment, status: input.status, updatedAt: this.now() },
        'collaboration assignment',
      );
      this.run(
        'UPDATE collab_assignments SET status = ?, updated_at = ? WHERE assignment_id = ?',
        [updated.status, updated.updatedAt, updated.assignmentId],
      );
      this.appendEvent(assignment.runId, 'assignment.updated', {
        assignmentId: updated.assignmentId,
        status: updated.status,
      });
      return updated;
    });
  }

  async getAssignment(assignmentId: string): Promise<CollaborationAssignment | undefined> {
    const row = this.getRow('SELECT * FROM collab_assignments WHERE assignment_id = ?', [
      assignmentId,
    ]);
    return row ? this.rowToAssignment(row) : undefined;
  }

  async listAssignments(runId: string): Promise<CollaborationAssignment[]> {
    this.requireRun(runId);
    return this.allRows(
      'SELECT * FROM collab_assignments WHERE run_id = ? ORDER BY plan_index ASC, created_at ASC',
      [runId],
    ).map((row) => this.rowToAssignment(row));
  }

  // -------------------------------------------------------------------------
  // Agent sessions & session bindings
  // -------------------------------------------------------------------------

  async ensureAgentSession(input: EnsureAgentSessionInput): Promise<CollaborationAgentSession> {
    return this.transaction(() => {
      const run = this.requireRun(input.runId);
      const sessionId = input.sessionId ?? this.idFactory('sess');
      const now = this.now();
      const existingRow = this.getRow('SELECT * FROM collab_agent_sessions WHERE session_id = ?', [
        sessionId,
      ]);
      if (existingRow) {
        const existing = this.rowToSession(existingRow);
        if (existing.runId !== run.runId || existing.taskId !== this.taskId) {
          throw new CollaborationConflictError(
            `Session "${sessionId}" already exists in run "${existing.runId}"`,
          );
        }
        if (existing.role !== input.role) {
          throw new CollaborationConflictError(
            `Session "${sessionId}" role mismatch: existing "${existing.role}", requested "${input.role}"`,
          );
        }
        if (input.branchId !== undefined && existing.branchId !== input.branchId) {
          throw new CollaborationConflictError(
            `Session "${sessionId}" branch mismatch: existing "${existing.branchId ?? ''}", requested "${input.branchId}"`,
          );
        }
        const providerSessionId =
          input.providerSessionId !== undefined
            ? input.providerSessionId
            : existing.providerSessionId;
        const updated = parseInput<CollaborationAgentSession>(
          CollaborationAgentSessionSchema,
          {
            ...existing,
            provider: input.provider ?? existing.provider,
            providerSessionId,
            supportsResume: input.supportsResume ?? existing.supportsResume,
            ...(input.workingDir !== undefined ? { workingDir: input.workingDir } : {}),
            updatedAt: now,
          },
          'collaboration agent session',
        );
        const changed =
          updated.provider !== existing.provider ||
          updated.providerSessionId !== existing.providerSessionId ||
          updated.supportsResume !== existing.supportsResume ||
          updated.workingDir !== existing.workingDir;
        if (changed) {
          this.run(
            `UPDATE collab_agent_sessions SET provider = ?, provider_session_id = ?,
              supports_resume = ?, working_dir = ?, updated_at = ?
             WHERE session_id = ?`,
            [
              updated.provider,
              updated.providerSessionId,
              updated.supportsResume ? 1 : 0,
              updated.workingDir ?? null,
              updated.updatedAt,
              updated.sessionId,
            ],
          );
          this.appendEvent(run.runId, 'session.ensured', {
            sessionId: updated.sessionId,
            providerSessionId: updated.providerSessionId,
            updated: true,
          });
        }
        return updated;
      }
      if (run.status === 'closed') {
        throw new CollaborationConflictError(`Collaboration run "${run.runId}" is closed`);
      }
      const ownershipEpoch = input.ownershipEpoch ?? run.epoch;
      if (!Number.isInteger(ownershipEpoch) || ownershipEpoch < 0) {
        throw new CollaborationValidationError('ownershipEpoch must be a non-negative integer');
      }
      const session = parseInput<CollaborationAgentSession>(
        CollaborationAgentSessionSchema,
        {
          sessionId,
          runId: run.runId,
          taskId: this.taskId,
          role: input.role,
          ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
          provider: input.provider,
          providerSessionId: input.providerSessionId ?? null,
          supportsResume: input.supportsResume ?? false,
          ...(input.workingDir !== undefined ? { workingDir: input.workingDir } : {}),
          ownership: input.ownership ?? 'host',
          ownershipEpoch,
          createdAt: now,
          updatedAt: now,
        },
        'collaboration agent session',
      );
      this.run(
        `INSERT INTO collab_agent_sessions (
          session_id, run_id, task_id, role, branch_id, provider, provider_session_id,
          supports_resume, working_dir, ownership, ownership_epoch, active_dispatch_id,
          created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          session.sessionId,
          session.runId,
          session.taskId,
          session.role,
          session.branchId ?? null,
          session.provider,
          session.providerSessionId,
          session.supportsResume ? 1 : 0,
          session.workingDir ?? null,
          session.ownership,
          session.ownershipEpoch,
          session.activeDispatchId ?? null,
          session.createdAt,
          session.updatedAt,
        ],
      );
      this.appendEvent(run.runId, 'session.ensured', {
        sessionId: session.sessionId,
        role: session.role,
        branchId: session.branchId ?? null,
      });
      return session;
    });
  }

  async getAgentSession(sessionId: string): Promise<CollaborationAgentSession | undefined> {
    const row = this.getRow('SELECT * FROM collab_agent_sessions WHERE session_id = ?', [
      sessionId,
    ]);
    return row ? this.rowToSession(row) : undefined;
  }

  async listAgentSessions(runId: string): Promise<CollaborationAgentSession[]> {
    this.requireRun(runId);
    return this.allRows(
      'SELECT * FROM collab_agent_sessions WHERE run_id = ? ORDER BY created_at ASC, session_id ASC',
      [runId],
    ).map((row) => this.rowToSession(row));
  }

  async bindSessionDispatch(
    input: BindSessionDispatchInput,
  ): Promise<CollaborationSessionBinding> {
    return this.transaction(() => {
      const session = this.requireSession(input.sessionId);
      const attempt = this.requireDispatch(input.dispatchId);
      if (session.runId !== attempt.runId) {
        throw new CollaborationConflictError(
          `Session "${session.sessionId}" and dispatch "${attempt.dispatchId}" belong to different runs`,
        );
      }
      if (attempt.sessionId !== session.sessionId) {
        throw new CollaborationConflictError(
          `Dispatch attempt "${attempt.dispatchId}" is bound to logical session "${attempt.sessionId}", not "${session.sessionId}"`,
        );
      }
      if (session.role !== attempt.role) {
        throw new CollaborationConflictError(
          `Session role "${session.role}" does not match dispatch role "${attempt.role}"`,
        );
      }
      if (
        session.branchId !== undefined &&
        attempt.branchId !== session.branchId
      ) {
        throw new CollaborationConflictError(
          `Session branch "${session.branchId}" does not match dispatch branch "${attempt.branchId}"`,
        );
      }
      if (input.turnId !== undefined) {
        const turnRow = this.getRow('SELECT * FROM collab_turns WHERE turn_id = ?', [input.turnId]);
        if (!turnRow) {
          throw new CollaborationNotFoundError(`Collaboration turn "${input.turnId}" not found`);
        }
        if (rowStr(turnRow, 'session_id') !== session.sessionId) {
          throw new CollaborationConflictError(
            `Turn "${input.turnId}" belongs to a different session`,
          );
        }
      }
      const existingRow = this.getRow(
        'SELECT * FROM collab_session_bindings WHERE session_id = ? AND dispatch_id = ?',
        [session.sessionId, attempt.dispatchId],
      );
      if (existingRow) {
        return this.rowToBinding(existingRow);
      }
      const now = this.now();
      const binding = parseInput<CollaborationSessionBinding>(
        CollaborationSessionBindingSchema,
        {
          bindingId: this.idFactory('bind'),
          sessionId: session.sessionId,
          runId: session.runId,
          dispatchId: attempt.dispatchId,
          ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
          branchId: attempt.branchId,
          ownershipEpoch: session.ownershipEpoch,
          boundAt: now,
        },
        'collaboration session binding',
      );
      this.run(
        `INSERT INTO collab_session_bindings (
          binding_id, session_id, run_id, dispatch_id, turn_id, branch_id,
          ownership_epoch, bound_at, unbound_at
        ) VALUES (?,?,?,?,?,?,?,?,?)`,
        [
          binding.bindingId,
          binding.sessionId,
          binding.runId,
          binding.dispatchId,
          binding.turnId ?? null,
          binding.branchId ?? null,
          binding.ownershipEpoch,
          binding.boundAt,
          null,
        ],
      );
      this.run(
        'UPDATE collab_agent_sessions SET active_dispatch_id = ?, updated_at = ? WHERE session_id = ?',
        [attempt.dispatchId, now, session.sessionId],
      );
      this.appendEvent(session.runId, 'session.bound', {
        sessionId: session.sessionId,
        dispatchId: attempt.dispatchId,
        bindingId: binding.bindingId,
      });
      return binding;
    });
  }

  async updateSessionOwnership(
    input: UpdateSessionOwnershipInput,
  ): Promise<CollaborationAgentSession> {
    return this.transaction(() => {
      const session = this.requireSession(input.sessionId);
      if (
        input.expectedEpoch !== undefined &&
        input.expectedEpoch !== session.ownershipEpoch
      ) {
        throw new CollaborationConflictError(
          `Session "${session.sessionId}" ownership epoch conflict: expected ${input.expectedEpoch}, actual ${session.ownershipEpoch}`,
        );
      }
      if (session.ownership === input.ownership) return session;
      const now = this.now();
      const updated = parseInput<CollaborationAgentSession>(
        CollaborationAgentSessionSchema,
        {
          ...session,
          ownership: input.ownership,
          ownershipEpoch: session.ownershipEpoch + 1,
          updatedAt: now,
        },
        'collaboration agent session',
      );
      this.run(
        `UPDATE collab_agent_sessions SET ownership = ?, ownership_epoch = ?, updated_at = ?
         WHERE session_id = ?`,
        [updated.ownership, updated.ownershipEpoch, updated.updatedAt, updated.sessionId],
      );
      this.appendEvent(session.runId, 'session.ownership_changed', {
        sessionId: updated.sessionId,
        ownership: updated.ownership,
        ownershipEpoch: updated.ownershipEpoch,
      });
      return updated;
    });
  }

  // -------------------------------------------------------------------------
  // Dispatch attempts
  // -------------------------------------------------------------------------

  async createDispatchAttempt(
    input: CreateDispatchAttemptInput,
  ): Promise<CollaborationDispatchAttempt> {
    return this.transaction(() => {
      const run = this.requireRun(input.runId);
      if (run.status === 'closed') {
        throw new CollaborationConflictError(`Collaboration run "${run.runId}" is closed`);
      }
      const assignment = this.requireAssignment(input.assignmentId);
      if (assignment.runId !== run.runId) {
        throw new CollaborationConflictError(
          `Assignment "${assignment.assignmentId}" belongs to a different run`,
        );
      }
      const branchId = input.branchId ?? assignment.branchId;
      if (branchId !== assignment.branchId) {
        throw new CollaborationValidationError(
          `Dispatch branchId "${branchId}" does not match assignment branch "${assignment.branchId}"`,
        );
      }
      const session = this.requireSession(input.sessionId);
      if (session.runId !== run.runId) {
        throw new CollaborationConflictError(
          `Session "${session.sessionId}" belongs to a different run`,
        );
      }
      if (session.branchId !== undefined && session.branchId !== branchId) {
        throw new CollaborationConflictError(
          `Session branch "${session.branchId}" does not match dispatch branch "${branchId}"`,
        );
      }
      const role = input.role ?? session.role;
      if (role !== session.role) {
        throw new CollaborationConflictError(
          `Dispatch role "${role}" does not match session role "${session.role}"`,
        );
      }
      const ownerEpoch = input.ownerEpoch ?? run.epoch;
      if (ownerEpoch !== run.epoch) {
        throw new CollaborationConflictError(
          `Dispatch ownerEpoch ${ownerEpoch} does not match current run epoch ${run.epoch}`,
        );
      }
      const activeOnBranch = this.allRows(
        `SELECT * FROM collab_dispatch_attempts
         WHERE run_id = ? AND branch_id = ? AND owner_epoch = ?
           AND execution_state NOT IN ('completed','failed','cancelled','unknown')`,
        [run.runId, branchId, ownerEpoch],
      );
      if (activeOnBranch.length > 0) {
        throw new CollaborationConflictError(
          `Branch "${branchId}" already has an active dispatch attempt "${rowStr(activeOnBranch[0]!, 'dispatch_id')}"`,
        );
      }
      if (input.retryOf !== undefined) {
        const prior = this.requireDispatch(input.retryOf);
        if (
          prior.runId !== run.runId ||
          prior.assignmentId !== assignment.assignmentId ||
          prior.branchId !== branchId
        ) {
          throw new CollaborationConflictError(
            `retryOf "${input.retryOf}" does not match this assignment/branch/run`,
          );
        }
      }
      const maxRow = this.getRow(
        'SELECT COALESCE(MAX(attempt_no), 0) AS max_no FROM collab_dispatch_attempts WHERE assignment_id = ?',
        [assignment.assignmentId],
      );
      const attemptNo = rowNum(requireField(maxRow, 'max attempt_no query'), 'max_no') + 1;
      const dispatchId = input.dispatchId ?? this.idFactory('dsp');
      if (this.getRow('SELECT dispatch_id FROM collab_dispatch_attempts WHERE dispatch_id = ?', [
        dispatchId,
      ])) {
        throw new CollaborationConflictError(
          `Collaboration dispatch attempt "${dispatchId}" already exists`,
        );
      }
      const now = this.now();
      const attempt = parseInput<CollaborationDispatchAttempt>(
        CollaborationDispatchAttemptSchema,
        {
          dispatchId,
          runId: run.runId,
          assignmentId: assignment.assignmentId,
          attemptNo,
          ...(input.retryOf !== undefined ? { retryOf: input.retryOf } : {}),
          branchId,
          role,
          sessionId: session.sessionId,
          ownerEpoch,
          executionState: 'planned',
          liveness: 'unknown',
          ...(input.worktreeRef !== undefined ? { worktreeRef: input.worktreeRef } : {}),
          createdAt: now,
          updatedAt: now,
        },
        'collaboration dispatch attempt',
      );
      this.run(
        `INSERT INTO collab_dispatch_attempts (
          dispatch_id, run_id, assignment_id, attempt_no, retry_of, branch_id, role,
          session_id, owner_epoch, execution_state, worker_outcome, liveness,
          worktree_ref, lease_owner, lease_expires_at, last_heartbeat_at, settled_at,
          created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          attempt.dispatchId,
          attempt.runId,
          attempt.assignmentId,
          attempt.attemptNo,
          attempt.retryOf ?? null,
          attempt.branchId,
          attempt.role,
          attempt.sessionId,
          attempt.ownerEpoch,
          attempt.executionState,
          null,
          attempt.liveness,
          attempt.worktreeRef ?? null,
          attempt.leaseOwner ?? null,
          attempt.leaseExpiresAt ?? null,
          attempt.lastHeartbeatAt ?? null,
          attempt.settledAt ?? null,
          attempt.createdAt,
          attempt.updatedAt,
        ],
      );
      this.appendEvent(run.runId, 'dispatch.created', {
        dispatchId: attempt.dispatchId,
        assignmentId: attempt.assignmentId,
        attemptNo: attempt.attemptNo,
        branchId: attempt.branchId,
        sessionId: attempt.sessionId,
        ownerEpoch: attempt.ownerEpoch,
      });
      return attempt;
    });
  }

  async getDispatchAttempt(
    dispatchId: string,
  ): Promise<CollaborationDispatchAttempt | undefined> {
    const row = this.getRow('SELECT * FROM collab_dispatch_attempts WHERE dispatch_id = ?', [
      dispatchId,
    ]);
    return row ? this.rowToDispatch(row) : undefined;
  }

  async listDispatchAttempts(
    runId: string,
    opts: { assignmentId?: string; branchId?: string } = {},
  ): Promise<CollaborationDispatchAttempt[]> {
    this.requireRun(runId);
    const where = ['run_id = ?'];
    const params: SqlParam[] = [runId];
    if (opts.assignmentId !== undefined) {
      where.push('assignment_id = ?');
      params.push(opts.assignmentId);
    }
    if (opts.branchId !== undefined) {
      where.push('branch_id = ?');
      params.push(opts.branchId);
    }
    return this.allRows(
      `SELECT * FROM collab_dispatch_attempts WHERE ${where.join(' AND ')}
       ORDER BY attempt_no ASC, created_at ASC`,
      params,
    ).map((row) => this.rowToDispatch(row));
  }

  private assertAttemptEpoch(
    attempt: CollaborationDispatchAttempt,
    run: CollaborationRun,
    ownerEpoch: number,
  ): void {
    if (!Number.isInteger(ownerEpoch) || ownerEpoch < 0) {
      throw new CollaborationValidationError('ownerEpoch must be a non-negative integer');
    }
    if (ownerEpoch !== attempt.ownerEpoch || ownerEpoch !== run.epoch) {
      throw new CollaborationConflictError(
        `Stale dispatch epoch for "${attempt.dispatchId}": provided ${ownerEpoch}, attempt epoch ${attempt.ownerEpoch}, run epoch ${run.epoch}`,
      );
    }
  }

  async startDispatch(input: StartDispatchInput): Promise<CollaborationDispatchAttempt> {
    return this.transaction(() => {
      const attempt = this.requireDispatch(input.dispatchId);
      const run = this.requireRun(attempt.runId);
      if (run.status === 'closed') {
        throw new CollaborationConflictError(`Collaboration run "${run.runId}" is closed`);
      }
      this.assertAttemptEpoch(attempt, run, input.ownerEpoch);
      if (isTerminalDispatchState(attempt.executionState)) {
        throw new CollaborationConflictError(
          `Dispatch attempt "${attempt.dispatchId}" is already settled (${attempt.executionState})`,
        );
      }
      const now = this.now();
      const updated = parseInput<CollaborationDispatchAttempt>(
        CollaborationDispatchAttemptSchema,
        {
          ...attempt,
          executionState: 'running',
          liveness: 'alive',
          ...(input.worktreeRef !== undefined ? { worktreeRef: input.worktreeRef } : {}),
          lastHeartbeatAt: now,
          updatedAt: now,
        },
        'collaboration dispatch attempt',
      );
      this.run(
        `UPDATE collab_dispatch_attempts SET execution_state = ?, liveness = ?,
          worktree_ref = ?, last_heartbeat_at = ?, updated_at = ?
         WHERE dispatch_id = ?`,
        [
          updated.executionState,
          updated.liveness,
          updated.worktreeRef ?? null,
          updated.lastHeartbeatAt ?? null,
          updated.updatedAt,
          updated.dispatchId,
        ],
      );
      this.appendEvent(run.runId, 'dispatch.updated', {
        dispatchId: updated.dispatchId,
        executionState: updated.executionState,
      });
      return updated;
    });
  }

  async heartbeatDispatch(
    input: HeartbeatDispatchInput,
  ): Promise<CollaborationDispatchAttempt> {
    return this.transaction(() => {
      const attempt = this.requireDispatch(input.dispatchId);
      const run = this.requireRun(attempt.runId);
      this.assertAttemptEpoch(attempt, run, input.ownerEpoch);
      if (isTerminalDispatchState(attempt.executionState)) {
        throw new CollaborationConflictError(
          `Dispatch attempt "${attempt.dispatchId}" is already settled (${attempt.executionState})`,
        );
      }
      const at = input.at ?? this.now();
      const updated = parseInput<CollaborationDispatchAttempt>(
        CollaborationDispatchAttemptSchema,
        {
          ...attempt,
          liveness: 'alive',
          lastHeartbeatAt: at,
          updatedAt: at,
        },
        'collaboration dispatch attempt',
      );
      this.run(
        `UPDATE collab_dispatch_attempts SET liveness = ?, last_heartbeat_at = ?, updated_at = ?
         WHERE dispatch_id = ?`,
        [updated.liveness, updated.lastHeartbeatAt ?? null, updated.updatedAt, updated.dispatchId],
      );
      this.appendEvent(run.runId, 'dispatch.heartbeat', {
        dispatchId: updated.dispatchId,
        at,
      });
      return updated;
    });
  }

  /**
   * Park a live dispatch on an outstanding interaction without settling it.
   *
   * The attempt keeps its identity, branch/worktree reference, session binding and
   * owner epoch, so a restart can tell "waiting for an answer" apart from "finished"
   * and resume the *same* attempt once the reply lands. Idempotent: re-parking with
   * the same target state returns the attempt unchanged.
   */
  async waitForInteraction(
    input: WaitForInteractionInput,
  ): Promise<CollaborationDispatchAttempt> {
    return this.transaction(() => {
      const attempt = this.requireDispatch(input.dispatchId);
      const run = this.requireRun(attempt.runId);
      if (run.status === 'closed') {
        throw new CollaborationConflictError(`Collaboration run "${run.runId}" is closed`);
      }
      this.assertAttemptEpoch(attempt, run, input.ownerEpoch);
      if (isTerminalDispatchState(attempt.executionState)) {
        throw new CollaborationConflictError(
          `Dispatch attempt "${attempt.dispatchId}" is already settled (${attempt.executionState})`,
        );
      }
      if (attempt.executionState === input.executionState) {
        return attempt;
      }
      const now = input.at ?? this.now();
      const updated = parseInput<CollaborationDispatchAttempt>(
        CollaborationDispatchAttemptSchema,
        {
          ...attempt,
          executionState: input.executionState,
          liveness: 'idle',
          updatedAt: now,
        },
        'collaboration dispatch attempt',
      );
      this.run(
        `UPDATE collab_dispatch_attempts SET execution_state = ?, liveness = ?, updated_at = ?
         WHERE dispatch_id = ?`,
        [updated.executionState, updated.liveness, updated.updatedAt, updated.dispatchId],
      );
      this.appendEvent(run.runId, 'dispatch.waiting', {
        dispatchId: updated.dispatchId,
        executionState: updated.executionState,
        reason: input.reason ?? 'awaiting interaction',
      });
      return updated;
    });
  }

  /**
   * Move a parked dispatch back to `running` once its answer/resolution is durable.
   * Terminal attempts are rejected so a settled dispatch never resumes.
   */
  async resumeWaitingDispatch(
    input: ResumeWaitingDispatchInput,
  ): Promise<CollaborationDispatchAttempt> {
    return this.transaction(() => {
      const attempt = this.requireDispatch(input.dispatchId);
      const run = this.requireRun(attempt.runId);
      this.assertAttemptEpoch(attempt, run, input.ownerEpoch);
      if (isTerminalDispatchState(attempt.executionState)) {
        throw new CollaborationConflictError(
          `Dispatch attempt "${attempt.dispatchId}" is already settled (${attempt.executionState})`,
        );
      }
      if (attempt.executionState === 'running') return attempt;
      if (
        attempt.executionState !== 'waiting_reply' &&
        attempt.executionState !== 'waiting_gate'
      ) {
        throw new CollaborationConflictError(
          `Dispatch attempt "${attempt.dispatchId}" is ${attempt.executionState}, expected a waiting state`,
        );
      }
      const now = this.now();
      const updated = parseInput<CollaborationDispatchAttempt>(
        CollaborationDispatchAttemptSchema,
        {
          ...attempt,
          executionState: 'running',
          liveness: 'alive',
          lastHeartbeatAt: now,
          updatedAt: now,
        },
        'collaboration dispatch attempt',
      );
      this.run(
        `UPDATE collab_dispatch_attempts SET execution_state = ?, liveness = ?,
          last_heartbeat_at = ?, updated_at = ? WHERE dispatch_id = ?`,
        [
          updated.executionState,
          updated.liveness,
          updated.lastHeartbeatAt ?? null,
          updated.updatedAt,
          updated.dispatchId,
        ],
      );
      this.appendEvent(run.runId, 'dispatch.resumed', {
        dispatchId: updated.dispatchId,
        reason: input.reason ?? 'interaction resolved',
      });
      return updated;
    });
  }

  async settleDispatch(input: SettleDispatchInput): Promise<CollaborationDispatchAttempt> {
    return this.transaction(() => {
      const attempt = this.requireDispatch(input.dispatchId);
      const run = this.requireRun(attempt.runId);
      this.assertAttemptEpoch(attempt, run, input.ownerEpoch);
      const state = input.executionState;
      if (!isTerminalDispatchState(state)) {
        throw new CollaborationValidationError(
          `settleDispatch requires a terminal execution state, got "${state}"`,
        );
      }
      const defaultOutcome: Record<
        'completed' | 'failed' | 'cancelled' | 'unknown',
        CollaborationWorkerOutcome
      > = {
        completed: 'completed',
        failed: 'failed',
        cancelled: 'cancelled',
        unknown: 'unknown',
      };
      const workerOutcome = input.workerOutcome ?? defaultOutcome[state as keyof typeof defaultOutcome]!;
      if (isTerminalDispatchState(attempt.executionState)) {
        if (
          attempt.executionState === state &&
          (attempt.workerOutcome ?? 'unknown') === workerOutcome
        ) {
          return attempt;
        }
        throw new CollaborationConflictError(
          `Dispatch attempt "${attempt.dispatchId}" already settled as ${attempt.executionState}/${attempt.workerOutcome ?? 'unknown'}`,
        );
      }
      const now = this.now();
      const updated = parseInput<CollaborationDispatchAttempt>(
        CollaborationDispatchAttemptSchema,
        {
          ...attempt,
          executionState: state,
          workerOutcome,
          liveness: state === 'unknown' ? 'unknown' : 'exited',
          ...(input.worktreeRef !== undefined ? { worktreeRef: input.worktreeRef } : {}),
          settledAt: now,
          updatedAt: now,
        },
        'collaboration dispatch attempt',
      );
      this.run(
        `UPDATE collab_dispatch_attempts SET execution_state = ?, worker_outcome = ?,
          liveness = ?, worktree_ref = ?, settled_at = ?, updated_at = ?
         WHERE dispatch_id = ?`,
        [
          updated.executionState,
          updated.workerOutcome ?? null,
          updated.liveness,
          updated.worktreeRef ?? null,
          updated.settledAt ?? null,
          updated.updatedAt,
          updated.dispatchId,
        ],
      );
      this.appendEvent(run.runId, 'dispatch.settled', {
        dispatchId: updated.dispatchId,
        executionState: updated.executionState,
        workerOutcome: updated.workerOutcome,
      });
      return updated;
    });
  }

  // -------------------------------------------------------------------------
  // Messages & deliveries
  // -------------------------------------------------------------------------

  async appendMessage(runId: string, input: AppendMessageInput): Promise<AppendMessageResult> {
    return this.transaction(() => this.appendMessageInTransaction(runId, input));
  }

  /** @internal Used by CollaborationTransaction callbacks. */
  appendMessageInTransaction(
    runId: string,
    input: AppendMessageInput,
  ): AppendMessageResult {
    const run = this.requireRun(runId);
    if (run.status === 'closed') {
      throw new CollaborationConflictError(`Collaboration run "${runId}" is closed`);
    }

    const from = parseInput<CollaborationMessage['from']>(
      CollaborationSenderSchema,
      input.from,
      'message sender',
    );
    if (from.verifiedBy !== 'host') {
      throw new CollaborationValidationError(
        'appendMessage requires a host-verified sender (verifiedBy: "host")',
      );
    }
    this.validateSenderInRun(run, from);

    const rawTarget = parseInput<CollaborationTarget>(
      CollaborationTargetSchema,
      input.to,
      'message target',
    );
    const resolved = this.resolveTargetInRun(run, rawTarget);
    if (
      rawTarget.kind === 'dispatch' &&
      input.dispatchId !== undefined &&
      input.dispatchId !== rawTarget.dispatchId
    ) {
      throw new CollaborationValidationError(
        `Message dispatchId "${input.dispatchId}" does not match target dispatch "${rawTarget.dispatchId}"`,
      );
    }

    let dispatchId =
      input.dispatchId ?? (rawTarget.kind === 'dispatch' ? rawTarget.dispatchId : undefined);
    let assignmentId = input.assignmentId;
    let branchId =
      input.branchId ?? (rawTarget.kind === 'student' ? rawTarget.branchId : undefined);

    let dispatchAttempt = resolved.dispatchAttempt;
    // A message addressed to a branch's Student session auto-binds to the
    // branch's live dispatch attempt (or the attempt matching an explicit
    // assignmentId) when the caller did not name a dispatch explicitly.
    if (!dispatchAttempt && rawTarget.kind === 'student' && dispatchId === undefined) {
      const activeAttempts = this.allRows(
        `SELECT * FROM collab_dispatch_attempts
         WHERE run_id = ? AND branch_id = ? AND owner_epoch = ?
           AND execution_state NOT IN ('completed','failed','cancelled','unknown')
         ORDER BY attempt_no DESC`,
        [run.runId, rawTarget.branchId, run.epoch],
      ).map((row) => this.rowToDispatch(row));
      const chosen =
        assignmentId !== undefined
          ? activeAttempts.find((candidate) => candidate.assignmentId === assignmentId)
          : activeAttempts[0];
      if (chosen) {
        dispatchAttempt = chosen;
        dispatchId = chosen.dispatchId;
        if (assignmentId === undefined) assignmentId = chosen.assignmentId;
      }
    }
    if (dispatchId !== undefined) {
      const attempt =
        dispatchAttempt && dispatchAttempt.dispatchId === dispatchId
          ? dispatchAttempt
          : this.requireDispatch(dispatchId);
      if (attempt.runId !== run.runId) {
        throw new CollaborationNotFoundError(
          `Dispatch attempt "${dispatchId}" not found in run "${run.runId}"`,
        );
      }
      dispatchAttempt = attempt;
      if (assignmentId === undefined) assignmentId = attempt.assignmentId;
      if (branchId === undefined) branchId = attempt.branchId;
      if (assignmentId !== attempt.assignmentId) {
        throw new CollaborationConflictError(
          `Message assignmentId "${assignmentId}" does not match dispatch attempt assignment "${attempt.assignmentId}"`,
        );
      }
      if (branchId !== attempt.branchId) {
        throw new CollaborationConflictError(
          `Message branchId "${branchId}" does not match dispatch attempt branch "${attempt.branchId}"`,
        );
      }
    }

    if (assignmentId !== undefined) {
      const assignment = this.requireAssignment(assignmentId);
      if (assignment.runId !== run.runId) {
        throw new CollaborationNotFoundError(
          `Assignment "${assignmentId}" not found in run "${run.runId}"`,
        );
      }
      if (dispatchAttempt && dispatchAttempt.assignmentId !== assignmentId) {
        throw new CollaborationConflictError(
          `Dispatch attempt "${dispatchAttempt.dispatchId}" does not belong to assignment "${assignmentId}"`,
        );
      }
      if (branchId === undefined) branchId = assignment.branchId;
      if (branchId !== assignment.branchId) {
        throw new CollaborationConflictError(
          `Message branchId "${branchId}" does not match assignment branch "${assignment.branchId}"`,
        );
      }
    }

    if (rawTarget.kind === 'student' && branchId !== rawTarget.branchId) {
      throw new CollaborationConflictError(
        `Message branchId "${branchId ?? ''}" does not match target branch "${rawTarget.branchId}"`,
      );
    }
    if (
      dispatchAttempt &&
      branchId !== undefined &&
      branchId !== dispatchAttempt.branchId
    ) {
      throw new CollaborationConflictError(
        `Message branchId "${branchId}" does not match dispatch attempt branch "${dispatchAttempt.branchId}"`,
      );
    }

    let threadId = input.threadId;
    if (input.replyToId !== undefined) {
      const original = this.getMessageInternal(run.runId, input.replyToId);
      if (!original) {
        throw new CollaborationNotFoundError(
          `Reply target "${input.replyToId}" not found in run "${run.runId}"`,
        );
      }
      if (threadId !== undefined && threadId !== original.threadId) {
        throw new CollaborationConflictError(
          `Reply threadId "${threadId}" does not match original thread "${original.threadId}"`,
        );
      }
      threadId = original.threadId;
    }

    const messageId = input.messageId ?? this.idFactory('msg');
    if (typeof messageId !== 'string' || messageId.trim().length === 0) {
      throw new CollaborationValidationError('messageId must be a non-empty string');
    }
    if (this.getMessageInternal(run.runId, messageId)) {
      throw new CollaborationConflictError(
        `Collaboration message "${messageId}" already exists in run "${run.runId}"`,
      );
    }
    if (threadId === undefined) threadId = messageId;

    const artifactRefs: CollaborationArtifactRef[] = [];
    for (const rawRef of input.artifactRefs ?? []) {
      const ref = parseInput<CollaborationArtifactRef>(
        CollaborationArtifactRefSchema,
        rawRef,
        'message artifact reference',
      );
      const artifact = this.requireArtifact(run.runId, ref.artifactId);
      if (
        artifact.sha256 !== ref.sha256 ||
        artifact.bytes !== ref.bytes ||
        artifact.mime !== ref.mime ||
        artifact.name !== ref.name ||
        artifact.kind !== ref.kind
      ) {
        throw new CollaborationConflictError(
          `Artifact reference "${ref.artifactId}" does not match stored artifact metadata`,
        );
      }
      artifactRefs.push(ref);
    }

    const createdAt = input.createdAt ?? this.now();
    let typedPayload: CollaborationTypedPayload | undefined;
    if (input.typedPayload !== undefined) {
      typedPayload = parseInput<CollaborationTypedPayload>(
        CollaborationTypedPayloadSchema,
        input.typedPayload,
        'message typed payload',
      );
    }

    const maxRow = this.getRow(
      'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM collab_messages WHERE run_id = ?',
      [run.runId],
    );
    const nextSeq = rowNum(requireField(maxRow, 'max seq query'), 'max_seq') + 1;

    const message = parseInput<CollaborationMessage>(
      CollaborationMessageSchema,
      {
        version: 2,
        messageId,
        seq: nextSeq,
        runId: run.runId,
        taskId: run.taskId,
        stageRevision: run.stageRevision,
        origin: 'v2',
        historyOnly: false,
        from,
        to: resolved.target,
        kind: input.kind,
        threadId,
        ...(input.replyToId !== undefined ? { replyToId: input.replyToId } : {}),
        ...(assignmentId !== undefined ? { assignmentId } : {}),
        ...(dispatchId !== undefined ? { dispatchId } : {}),
        ...(branchId !== undefined ? { branchId } : {}),
        subject: input.subject,
        body: input.body,
        ...(typedPayload !== undefined ? { typedPayload } : {}),
        artifactRefs,
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
        createdAt,
      },
      'collaboration message',
    );

    this.insertMessageRow(message);

    const now = this.now();
    const delivery = parseInput<CollaborationDelivery>(
      CollaborationDeliverySchema,
      {
        deliveryId: this.idFactory('dlv'),
        runId: run.runId,
        messageId: message.messageId,
        seq: message.seq,
        recipientKey: resolved.recipientKey,
        recipient: resolved.target,
        status: 'pending',
        createdAt: now,
        updatedAt: now,
      },
      'collaboration delivery',
    );
    this.insertDeliveryRow(delivery);
    this.appendEvent(run.runId, 'message.appended', {
      messageId: message.messageId,
      seq: message.seq,
      kind: message.kind,
      threadId: message.threadId,
      deliveryIds: [delivery.deliveryId],
      recipientKeys: [delivery.recipientKey],
    });
    return { message, deliveries: [delivery] };
  }

  private validateSenderInRun(run: CollaborationRun, from: CollaborationMessage['from']): void {
    if (from.role === 'user') {
      if (!from.userId) {
        throw new CollaborationValidationError('User sender requires userId');
      }
      if (from.sessionId || from.dispatchId) {
        throw new CollaborationValidationError('User sender cannot carry sessionId or dispatchId');
      }
      return;
    }
    if (!from.sessionId && !from.dispatchId) {
      throw new CollaborationValidationError(
        'Host-verified agent sender requires sessionId or dispatchId',
      );
    }
    let session: CollaborationAgentSession | undefined;
    if (from.sessionId !== undefined) {
      session = this.requireSession(from.sessionId);
      if (session.runId !== run.runId) {
        throw new CollaborationConflictError(
          `Sender session "${from.sessionId}" belongs to a different run`,
        );
      }
      if (session.role !== from.role) {
        throw new CollaborationConflictError(
          `Sender role "${from.role}" does not match session role "${session.role}"`,
        );
      }
      if (
        from.branchId !== undefined &&
        session.branchId !== undefined &&
        from.branchId !== session.branchId
      ) {
        throw new CollaborationConflictError(
          `Sender branchId "${from.branchId}" does not match session branch "${session.branchId}"`,
        );
      }
    }
    if (from.dispatchId !== undefined) {
      const attempt = this.requireDispatch(from.dispatchId);
      if (attempt.runId !== run.runId) {
        throw new CollaborationConflictError(
          `Sender dispatch "${from.dispatchId}" belongs to a different run`,
        );
      }
      if (attempt.role !== from.role) {
        throw new CollaborationConflictError(
          `Sender role "${from.role}" does not match dispatch role "${attempt.role}"`,
        );
      }
      if (
        from.branchId !== undefined &&
        from.branchId !== attempt.branchId
      ) {
        throw new CollaborationConflictError(
          `Sender branchId "${from.branchId}" does not match dispatch branch "${attempt.branchId}"`,
        );
      }
      if (session && attempt.sessionId !== session.sessionId) {
        throw new CollaborationConflictError(
          `Sender dispatch "${from.dispatchId}" is bound to session "${attempt.sessionId}", not "${session.sessionId}"`,
        );
      }
    }
  }

  private resolveTargetInRun(
    run: CollaborationRun,
    target: CollaborationTarget,
  ): { target: CollaborationTarget; recipientKey: string; dispatchAttempt?: CollaborationDispatchAttempt } {
    switch (target.kind) {
      case 'leader': {
        let session: CollaborationAgentSession;
        if (target.sessionId !== undefined) {
          session = this.requireSession(target.sessionId);
          if (session.runId !== run.runId) {
            throw new CollaborationNotFoundError(
              `Leader session "${target.sessionId}" not found in run "${run.runId}"`,
            );
          }
          if (session.role !== 'stage2_leader') {
            throw new CollaborationConflictError(
              `Session "${target.sessionId}" is not a Stage 2 Leader session (role "${session.role}")`,
            );
          }
          if (session.ownership === 'released') {
            throw new CollaborationConflictError(
              `Leader session "${session.sessionId}" has been released and cannot receive messages`,
            );
          }
        } else {
          const sessions = this.allRows(
            `SELECT * FROM collab_agent_sessions
             WHERE run_id = ? AND role = 'stage2_leader'
             ORDER BY created_at ASC`,
            [run.runId],
          ).map((row) => this.rowToSession(row));
          const active = sessions.filter((candidate) => candidate.ownership !== 'released');
          if (active.length === 0) {
            if (sessions.length > 0) {
              throw new CollaborationConflictError(
                `All Leader sessions in run "${run.runId}" have been released`,
              );
            }
            throw new CollaborationNotFoundError(
              `No active Leader session in run "${run.runId}"`,
            );
          }
          if (active.length > 1) {
            throw new CollaborationConflictError(
              `Ambiguous Leader session in run "${run.runId}": multiple active leader sessions exist`,
            );
          }
          session = active[0]!;
        }
        const resolvedTarget: CollaborationTarget = {
          kind: 'leader',
          sessionId: session.sessionId,
        };
        return { target: resolvedTarget, recipientKey: deriveCollaborationRecipientKey(resolvedTarget) };
      }
      case 'student': {
        let session: CollaborationAgentSession;
        if (target.sessionId !== undefined) {
          session = this.requireSession(target.sessionId);
          if (session.runId !== run.runId) {
            throw new CollaborationNotFoundError(
              `Student session "${target.sessionId}" not found in run "${run.runId}"`,
            );
          }
          if (session.role !== 'stage2_subagent') {
            throw new CollaborationConflictError(
              `Session "${target.sessionId}" is not a Stage 2 Student session (role "${session.role}")`,
            );
          }
          if (session.branchId !== target.branchId) {
            throw new CollaborationConflictError(
              `Student session "${target.sessionId}" is bound to branch "${session.branchId ?? ''}", not "${target.branchId}"`,
            );
          }
          if (session.ownership === 'released') {
            throw new CollaborationConflictError(
              `Student session "${session.sessionId}" has been released and cannot receive messages`,
            );
          }
        } else {
          const sessions = this.allRows(
            `SELECT * FROM collab_agent_sessions
             WHERE run_id = ? AND role = 'stage2_subagent' AND branch_id = ?
             ORDER BY created_at ASC`,
            [run.runId, target.branchId],
          ).map((row) => this.rowToSession(row));
          const active = sessions.filter((candidate) => candidate.ownership !== 'released');
          if (active.length === 0) {
            if (sessions.length > 0) {
              throw new CollaborationConflictError(
                `All Student sessions for branch "${target.branchId}" in run "${run.runId}" have been released`,
              );
            }
            throw new CollaborationNotFoundError(
              `No active Student session for branch "${target.branchId}" in run "${run.runId}"`,
            );
          }
          if (active.length > 1) {
            throw new CollaborationConflictError(
              `Ambiguous Student session for branch "${target.branchId}" in run "${run.runId}"`,
            );
          }
          session = active[0]!;
        }
        const resolvedTarget: CollaborationTarget = {
          kind: 'student',
          branchId: target.branchId,
          sessionId: session.sessionId,
        };
        return { target: resolvedTarget, recipientKey: deriveCollaborationRecipientKey(resolvedTarget) };
      }
      case 'dispatch': {
        const attempt = this.requireDispatch(target.dispatchId);
        if (attempt.runId !== run.runId) {
          throw new CollaborationNotFoundError(
            `Dispatch attempt "${target.dispatchId}" not found in run "${run.runId}"`,
          );
        }
        if (isTerminalDispatchState(attempt.executionState)) {
          throw new CollaborationConflictError(
            `Dispatch attempt "${target.dispatchId}" is already settled (${attempt.executionState})`,
          );
        }
        const resolvedTarget: CollaborationTarget = {
          kind: 'dispatch',
          dispatchId: attempt.dispatchId,
        };
        return {
          target: resolvedTarget,
          recipientKey: deriveCollaborationRecipientKey(resolvedTarget),
          dispatchAttempt: attempt,
        };
      }
      case 'user':
      case 'role': {
        return { target, recipientKey: deriveCollaborationRecipientKey(target) };
      }
    }
  }

  private extractRelated(result: unknown): {
    relatedMessageId?: string;
    relatedDeliveryIds: string[];
    relatedArtifactIds: string[];
    relatedGateId?: string;
    relatedDispatchId?: string;
  } {
    const relatedDeliveryIds = new Set<string>();
    const relatedArtifactIds = new Set<string>();
    let relatedMessageId: string | undefined;
    let relatedGateId: string | undefined;
    let relatedDispatchId: string | undefined;
    const visited = new Set<object>();

    const record = (value: unknown): Record<string, unknown> | undefined =>
      value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;

    const visit = (value: unknown, depth: number): void => {
      if (depth > 5 || value === null || typeof value !== 'object') return;
      if (visited.has(value)) return;
      visited.add(value);
      if (Array.isArray(value)) {
        for (const entry of value) {
          const entryRecord = record(entry);
          if (entryRecord) {
            if (typeof entryRecord['deliveryId'] === 'string') {
              relatedDeliveryIds.add(entryRecord['deliveryId']);
            }
            if (
              typeof entryRecord['artifactId'] === 'string' &&
              typeof entryRecord['sha256'] === 'string'
            ) {
              relatedArtifactIds.add(entryRecord['artifactId']);
            }
          }
          visit(entry, depth + 1);
        }
        return;
      }
      const obj = value as Record<string, unknown>;
      if (
        typeof obj['messageId'] === 'string' &&
        typeof obj['seq'] === 'number' &&
        record(obj['from']) !== undefined
      ) {
        relatedMessageId ??= obj['messageId'];
      }
      if (typeof obj['gateId'] === 'string' && typeof obj['version'] === 'number') {
        relatedGateId ??= obj['gateId'];
      }
      if (typeof obj['dispatchId'] === 'string' && typeof obj['attemptNo'] === 'number') {
        relatedDispatchId ??= obj['dispatchId'];
      }
      if (
        typeof obj['artifactId'] === 'string' &&
        typeof obj['sha256'] === 'string' &&
        typeof obj['relativePath'] === 'string'
      ) {
        relatedArtifactIds.add(obj['artifactId']);
      }
      if (typeof obj['gateId'] === 'string' && obj['version'] === undefined) {
        relatedGateId ??= obj['gateId'];
      }
      if (
        typeof obj['dispatchId'] === 'string' &&
        typeof obj['executionState'] === 'string' &&
        typeof obj['attemptNo'] !== 'number'
      ) {
        relatedDispatchId ??= obj['dispatchId'];
      }
      const artifactIds = obj['artifactIds'];
      if (Array.isArray(artifactIds)) {
        for (const id of artifactIds) {
          if (typeof id === 'string') relatedArtifactIds.add(id);
        }
      }
      for (const entry of Object.values(obj)) {
        visit(entry, depth + 1);
      }
    };

    visit(result, 0);
    return {
      ...(relatedMessageId !== undefined ? { relatedMessageId } : {}),
      relatedDeliveryIds: [...relatedDeliveryIds],
      relatedArtifactIds: [...relatedArtifactIds],
      ...(relatedGateId !== undefined ? { relatedGateId } : {}),
      ...(relatedDispatchId !== undefined ? { relatedDispatchId } : {}),
    };
  }

  private executeIdempotentInTransaction<T>(
    runId: string,
    key: { actor: string; operation: string; requestId: string },
    request: unknown,
    fn: (tx: CollaborationTransaction) => T,
  ): IdempotentCommandResult<T> {
    if (key.actor.trim().length === 0) {
      throw new CollaborationValidationError('Idempotent command requires a non-empty actor');
    }
    if (key.operation.trim().length === 0) {
      throw new CollaborationValidationError('Idempotent command requires a non-empty operation');
    }
    if (key.requestId.trim().length === 0) {
      throw new CollaborationValidationError('Idempotent command requires a non-empty requestId');
    }
    this.requireRun(runId);
    const requestJson = canonicalJson({ request });
    const requestHash = sha256Text(requestJson);
    const existingRow = this.getRow(
      `SELECT * FROM collab_command_receipts
       WHERE run_id = ? AND actor = ? AND operation = ? AND request_id = ?`,
      [runId, key.actor, key.operation, key.requestId],
    );
    if (existingRow) {
      if (rowStr(existingRow, 'request_hash') !== requestHash) {
        throw new CollaborationConflictError(
          `Idempotency conflict for (runId="${runId}", actor="${key.actor}", operation="${key.operation}", requestId="${key.requestId}"): request content differs from the original request`,
        );
      }
      const receipt = this.rowToReceipt(existingRow);
      return { receipt, result: receipt.result as T, replayed: true };
    }
    const tx = new CollaborationTransaction(this, runId);
    const rawResult = fn(tx);
    if (
      typeof rawResult === 'object' &&
      rawResult !== null &&
      typeof (rawResult as { then?: unknown }).then === 'function'
    ) {
      throw new CollaborationValidationError(
        'Idempotent collaboration command callbacks must be synchronous',
      );
    }
    const resultJson = canonicalJson(rawResult);
    const resultPlain = JSON.parse(resultJson) as unknown;
    const related = this.extractRelated(resultPlain);
    const receipt = parseInput<CollaborationCommandReceipt>(
      CollaborationCommandReceiptSchema,
      {
        receiptId: this.idFactory('rcpt'),
        runId,
        actor: key.actor,
        operation: key.operation,
        requestId: key.requestId,
        requestHash,
        result: resultPlain,
        ...related,
        createdAt: this.now(),
      },
      'collaboration command receipt',
    );
    this.run(
      `INSERT INTO collab_command_receipts (
        run_id, actor, operation, request_id, receipt_id, request_hash, request_json,
        result_json, related_message_id, related_delivery_ids_json,
        related_artifact_ids_json, related_gate_id, related_dispatch_id, created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        receipt.runId,
        receipt.actor,
        receipt.operation,
        receipt.requestId,
        receipt.receiptId,
        receipt.requestHash,
        requestJson,
        resultJson,
        receipt.relatedMessageId ?? null,
        JSON.stringify(receipt.relatedDeliveryIds),
        JSON.stringify(receipt.relatedArtifactIds),
        receipt.relatedGateId ?? null,
        receipt.relatedDispatchId ?? null,
        receipt.createdAt,
      ],
    );
    this.appendEvent(runId, 'receipt.recorded', {
      receiptId: receipt.receiptId,
      operation: receipt.operation,
      requestId: receipt.requestId,
    });
    return { receipt, result: resultPlain as T, replayed: false };
  }

  async runIdempotentCommand<T>(
    key: IdempotentCommandKey,
    request: unknown,
    fn: (tx: CollaborationTransaction) => T,
  ): Promise<IdempotentCommandResult<T>> {
    return this.transaction(() => {
      this.requireRun(key.runId);
      return this.executeIdempotentInTransaction(
        key.runId,
        { actor: key.actor, operation: key.operation, requestId: key.requestId },
        request,
        fn,
      );
    });
  }

  async sendMessage(input: SendMessageInput): Promise<SendMessageResult> {
    const operation = input.operation ?? 'send';
    if (input.actor.trim().length === 0) {
      throw new CollaborationValidationError('sendMessage requires a non-empty actor');
    }
    if (input.requestId.trim().length === 0) {
      throw new CollaborationValidationError('sendMessage requires a non-empty requestId');
    }
    const requestPayload = {
      expectedStageRevision: input.expectedStageRevision ?? null,
      message: input.message,
    };
    return this.transaction(() => {
      const run = this.requireRun(input.runId);
      if (
        input.expectedStageRevision !== undefined &&
        run.stageRevision !== input.expectedStageRevision
      ) {
        throw new CollaborationConflictError(
          `Stage revision mismatch for run "${run.runId}": expected ${input.expectedStageRevision}, actual ${run.stageRevision}`,
        );
      }
      if (run.status === 'closed') {
        throw new CollaborationConflictError(`Collaboration run "${run.runId}" is closed`);
      }
      const outcome = this.executeIdempotentInTransaction<AppendMessageResult>(
        input.runId,
        { actor: input.actor, operation, requestId: input.requestId },
        requestPayload,
        (tx) => tx.appendMessage(input.message),
      );
      if (!outcome.replayed) {
        return { ...outcome.result, receipt: outcome.receipt, replayed: false };
      }
      const raw = outcome.result as Partial<AppendMessageResult> | undefined;
      const message = parseInput<CollaborationMessage>(
        CollaborationMessageSchema,
        raw?.message,
        'replayed message',
      );
      const deliveries = (Array.isArray(raw?.deliveries) ? raw!.deliveries : []).map((entry) =>
        parseInput<CollaborationDelivery>(CollaborationDeliverySchema, entry, 'replayed delivery'),
      );
      return { message, deliveries, receipt: outcome.receipt, replayed: true };
    });
  }

  async getCommandReceipt(input: {
    runId: string;
    actor: string;
    operation: string;
    requestId: string;
  }): Promise<CollaborationCommandReceipt | undefined> {
    const row = this.getRow(
      `SELECT * FROM collab_command_receipts
       WHERE run_id = ? AND actor = ? AND operation = ? AND request_id = ?`,
      [input.runId, input.actor, input.operation, input.requestId],
    );
    return row ? this.rowToReceipt(row) : undefined;
  }

  async getMessage(runId: string, messageId: string): Promise<CollaborationMessage | undefined> {
    this.requireRun(runId);
    return this.getMessageInternal(runId, messageId);
  }

  async listMessages(runId: string, opts: ListMessagesOptions = {}): Promise<ListMessagesResult> {
    this.requireRun(runId);
    const afterSeq = opts.afterSeq ?? 0;
    if (!Number.isInteger(afterSeq) || afterSeq < 0) {
      throw new CollaborationValidationError('afterSeq must be a non-negative integer');
    }
    const limit = normalizeLimit(opts.limit, 100, 500);
    const where = ['run_id = ?', 'seq > ?'];
    const params: SqlParam[] = [runId, afterSeq];
    if (opts.kind !== undefined) {
      where.push('kind = ?');
      params.push(opts.kind);
    }
    if (opts.threadId !== undefined) {
      where.push('thread_id = ?');
      params.push(opts.threadId);
    }
    if (opts.branchId !== undefined) {
      where.push('branch_id = ?');
      params.push(opts.branchId);
    }
    if (opts.dispatchId !== undefined) {
      where.push('dispatch_id = ?');
      params.push(opts.dispatchId);
    }
    if (opts.assignmentId !== undefined) {
      where.push('assignment_id = ?');
      params.push(opts.assignmentId);
    }
    if (opts.origin !== undefined) {
      where.push('origin = ?');
      params.push(opts.origin);
    }
    if (opts.includeLegacy === false) {
      where.push('history_only = 0');
    }
    const rows = this.allRows(
      `SELECT * FROM collab_messages WHERE ${where.join(' AND ')}
       ORDER BY seq ASC LIMIT ?`,
      [...params, limit + 1],
    );
    const hasMore = rows.length > limit;
    const messages = rows.slice(0, limit).map((row) => this.rowToMessage(row));
    const nextSeq = messages.length > 0 ? messages[messages.length - 1]!.seq : afterSeq;
    return { messages, nextSeq, hasMore };
  }

  async listDeliveries(
    runId: string,
    opts: ListDeliveriesOptions = {},
  ): Promise<ListDeliveriesResult> {
    this.requireRun(runId);
    const afterSeq = opts.afterSeq ?? 0;
    if (!Number.isInteger(afterSeq) || afterSeq < 0) {
      throw new CollaborationValidationError('afterSeq must be a non-negative integer');
    }
    const limit = normalizeLimit(opts.limit, 100, 500);
    const where = ['run_id = ?', 'seq > ?'];
    const params: SqlParam[] = [runId, afterSeq];
    if (opts.status !== undefined) {
      where.push('status = ?');
      params.push(opts.status);
    }
    if (opts.recipientKey !== undefined) {
      where.push('recipient_key = ?');
      params.push(opts.recipientKey);
    }
    if (opts.messageId !== undefined) {
      where.push('message_id = ?');
      params.push(opts.messageId);
    }
    const rows = this.allRows(
      `SELECT * FROM collab_deliveries WHERE ${where.join(' AND ')}
       ORDER BY seq ASC, delivery_id ASC LIMIT ?`,
      [...params, limit + 1],
    );
    const hasMore = rows.length > limit;
    const deliveries = rows.slice(0, limit).map((row) => this.rowToDelivery(row));
    const nextSeq =
      deliveries.length > 0 ? deliveries[deliveries.length - 1]!.seq : afterSeq;
    return { deliveries, nextSeq, hasMore };
  }

  async getDelivery(deliveryId: string): Promise<CollaborationDelivery | undefined> {
    const row = this.getRow('SELECT * FROM collab_deliveries WHERE delivery_id = ?', [deliveryId]);
    return row ? this.rowToDelivery(row) : undefined;
  }

  async updateDeliveryStatus(
    input: UpdateDeliveryStatusInput,
  ): Promise<CollaborationDelivery> {
    return this.transaction(() => this.updateDeliveryStatusInTransaction(input));
  }

  /** @internal Used by CollaborationTransaction callbacks. */
  updateDeliveryStatusInTransaction(
    input: UpdateDeliveryStatusInput,
  ): CollaborationDelivery {
    const current = this.requireDelivery(input.deliveryId);
    if (input.expectedStatus !== undefined && current.status !== input.expectedStatus) {
      throw new CollaborationConflictError(
        `Delivery "${current.deliveryId}" status is ${current.status}, expected ${input.expectedStatus}`,
      );
    }
    return this.transitionDeliveryInternal(current, {
      status: input.status,
      ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
      ...(input.result !== undefined ? { result: input.result } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    });
  }

  private transitionDeliveryInternal(
    current: CollaborationDelivery,
    update: {
      status: CollaborationDeliveryStatus;
      turnId?: string;
      result?: unknown;
      reason?: string;
      at?: string;
    },
  ): CollaborationDelivery {
    const allowed = DELIVERY_TRANSITIONS[current.status];
    if (!allowed.includes(update.status)) {
      throw new CollaborationConflictError(
        `Invalid delivery transition ${current.status} -> ${update.status} for "${current.deliveryId}"`,
      );
    }
    const at = update.at ?? this.now();
    const base: Record<string, unknown> = {
      deliveryId: current.deliveryId,
      runId: current.runId,
      messageId: current.messageId,
      seq: current.seq,
      recipientKey: current.recipientKey,
      recipient: current.recipient,
      status: update.status,
      createdAt: current.createdAt,
      updatedAt: at,
    };
    if (update.status === 'pending') {
      // Requeued delivery: clear claim/turn state.
    } else if (update.status === 'claimed') {
      base['claimedAt'] = at;
      const turnId = update.turnId ?? current.turnId;
      if (turnId !== undefined) base['turnId'] = turnId;
    } else if (update.status === 'acked') {
      if (current.claimedAt !== undefined) base['claimedAt'] = current.claimedAt;
      base['ackedAt'] = at;
      const turnId = update.turnId ?? current.turnId;
      if (turnId !== undefined) base['turnId'] = turnId;
      if (update.result !== undefined) base['result'] = update.result;
    } else if (update.status === 'failed') {
      if (current.claimedAt !== undefined) base['claimedAt'] = current.claimedAt;
      base['failedAt'] = at;
      base['reason'] = update.reason ?? current.reason ?? 'delivery_failed';
      const turnId = update.turnId ?? current.turnId;
      if (turnId !== undefined) base['turnId'] = turnId;
      if (update.result !== undefined) base['result'] = update.result;
    } else if (update.status === 'cancelled') {
      if (current.claimedAt !== undefined) base['claimedAt'] = current.claimedAt;
      base['cancelledAt'] = at;
      base['reason'] = update.reason ?? current.reason ?? 'cancelled';
      const turnId = update.turnId ?? current.turnId;
      if (turnId !== undefined) base['turnId'] = turnId;
    } else if (update.status === 'unknown') {
      if (current.claimedAt !== undefined) base['claimedAt'] = current.claimedAt;
      const turnId = update.turnId ?? current.turnId;
      if (turnId !== undefined) base['turnId'] = turnId;
      if (update.reason !== undefined) base['reason'] = update.reason;
      if (update.result !== undefined) base['result'] = update.result;
    }
    const next = parseInput<CollaborationDelivery>(
      CollaborationDeliverySchema,
      base,
      'collaboration delivery',
    );
    this.writeDeliveryRow(next);
    this.appendEvent(current.runId, 'delivery.updated', {
      deliveryId: next.deliveryId,
      messageId: next.messageId,
      status: next.status,
      ...(next.turnId !== undefined ? { turnId: next.turnId } : {}),
      ...(next.reason !== undefined ? { reason: next.reason } : {}),
    });
    return next;
  }

  // -------------------------------------------------------------------------
  // Turns (claim / ack consumption)
  // -------------------------------------------------------------------------

  async beginTurn(input: BeginTurnInput): Promise<BeginTurnResult> {
    return this.transaction(() => {
      const run = this.requireRun(input.runId);
      if (run.status === 'closed') {
        throw new CollaborationConflictError(`Collaboration run "${run.runId}" is closed`);
      }
      const session = this.requireSession(input.sessionId);
      if (session.runId !== run.runId) {
        throw new CollaborationNotFoundError(
          `Session "${input.sessionId}" not found in run "${run.runId}"`,
        );
      }
      if (session.ownership === 'released') {
        throw new CollaborationConflictError(
          `Session "${session.sessionId}" has been released and cannot start a turn`,
        );
      }
      const openRow = this.getRow(
        `SELECT * FROM collab_turns WHERE session_id = ? AND status = 'open'`,
        [session.sessionId],
      );
      if (openRow) {
        throw new CollaborationConflictError(
          `Session "${session.sessionId}" already has an open turn "${rowStr(openRow, 'turn_id')}"`,
        );
      }
      const effectiveDispatchId = input.dispatchId ?? session.activeDispatchId;
      if (input.dispatchId !== undefined) {
        const attempt = this.requireDispatch(input.dispatchId);
        if (attempt.runId !== run.runId) {
          throw new CollaborationNotFoundError(
            `Dispatch attempt "${input.dispatchId}" not found in run "${run.runId}"`,
          );
        }
        if (attempt.sessionId !== session.sessionId) {
          throw new CollaborationConflictError(
            `Dispatch attempt "${attempt.dispatchId}" is bound to session "${attempt.sessionId}", not "${session.sessionId}"`,
          );
        }
      }

      let selected: CollaborationDelivery[];
      const allowedRecipientKeys = new Set<string>([`session:${session.sessionId}`]);
      if (effectiveDispatchId !== undefined) {
        allowedRecipientKeys.add(`dispatch:${effectiveDispatchId}`);
      }
      if (input.deliveryIds !== undefined) {
        selected = [];
        for (const deliveryId of input.deliveryIds) {
          const delivery = this.requireDelivery(deliveryId);
          if (delivery.runId !== run.runId) {
            throw new CollaborationNotFoundError(
              `Delivery "${deliveryId}" not found in run "${run.runId}"`,
            );
          }
          if (delivery.status !== 'pending') {
            throw new CollaborationConflictError(
              `Delivery "${deliveryId}" is ${delivery.status}, expected pending`,
            );
          }
          if (!allowedRecipientKeys.has(delivery.recipientKey)) {
            throw new CollaborationAccessError(
              `Delivery "${deliveryId}" (${delivery.recipientKey}) is not addressed to session "${session.sessionId}"`,
            );
          }
          selected.push(delivery);
        }
      } else {
        const limit = normalizeLimit(input.limit, 20, 200);
        const keys = [`session:${session.sessionId}`];
        if (effectiveDispatchId !== undefined) {
          keys.push(`dispatch:${effectiveDispatchId}`);
        }
        const placeholders = keys.map(() => '?').join(',');
        const rows = this.allRows(
          `SELECT * FROM collab_deliveries
           WHERE run_id = ? AND status = 'pending' AND recipient_key IN (${placeholders})
           ORDER BY seq ASC, delivery_id ASC LIMIT ?`,
          [run.runId, ...keys, limit],
        );
        selected = rows.map((row) => this.rowToDelivery(row));
      }

      for (const delivery of selected) {
        const message = this.requireMessage(run.runId, delivery.messageId);
        if (message.historyOnly) {
          throw new CollaborationConflictError(
            `Delivery "${delivery.deliveryId}" targets history-only legacy message "${message.messageId}"`,
          );
        }
      }

      const now = this.now();
      const turnId = input.turnId ?? this.idFactory('turn');
      if (this.getRow('SELECT turn_id FROM collab_turns WHERE turn_id = ?', [turnId])) {
        throw new CollaborationConflictError(`Collaboration turn "${turnId}" already exists`);
      }
      const turn = parseInput<CollaborationTurn>(
        CollaborationTurnSchema,
        {
          turnId,
          runId: run.runId,
          sessionId: session.sessionId,
          ...(effectiveDispatchId !== undefined ? { dispatchId: effectiveDispatchId } : {}),
          inputDeliveryIds: selected.map((delivery) => delivery.deliveryId),
          inputSummary: input.inputSummary ?? '',
          providerTurnId: null,
          status: 'open',
          outputRefs: [],
          createdAt: now,
          updatedAt: now,
        },
        'collaboration turn',
      );
      this.run(
        `INSERT INTO collab_turns (
          turn_id, run_id, session_id, dispatch_id, input_delivery_ids_json,
          input_summary, provider_turn_id, status, output_refs_json,
          consumption_result, created_at, updated_at, finished_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          turn.turnId,
          turn.runId,
          turn.sessionId,
          turn.dispatchId ?? null,
          JSON.stringify(turn.inputDeliveryIds),
          turn.inputSummary,
          null,
          turn.status,
          JSON.stringify(turn.outputRefs),
          null,
          turn.createdAt,
          turn.updatedAt,
          null,
        ],
      );
      const updatedDeliveries: CollaborationDelivery[] = [];
      for (const delivery of selected) {
        updatedDeliveries.push(
          this.transitionDeliveryInternal(delivery, {
            status: 'claimed',
            turnId: turn.turnId,
            at: now,
          }),
        );
      }
      this.appendEvent(run.runId, 'turn.started', {
        turnId: turn.turnId,
        sessionId: turn.sessionId,
        inputDeliveryIds: turn.inputDeliveryIds,
      });
      const messages = selected.map((delivery) =>
        this.requireMessage(run.runId, delivery.messageId),
      );
      return { turn, deliveries: updatedDeliveries, messages };
    });
  }

  async finishTurn(input: FinishTurnInput): Promise<FinishTurnResult> {
    return this.transaction(() => {
      const row = this.getRow('SELECT * FROM collab_turns WHERE turn_id = ?', [input.turnId]);
      if (!row) {
        throw new CollaborationNotFoundError(`Collaboration turn "${input.turnId}" not found`);
      }
      const turn = this.rowToTurn(row);
      if (turn.status !== 'open') {
        throw new CollaborationConflictError(
          `Collaboration turn "${turn.turnId}" is already ${turn.status}`,
        );
      }
      if (!['completed', 'failed', 'aborted', 'unknown'].includes(input.status)) {
        throw new CollaborationValidationError(
          `finishTurn requires a terminal status, got "${String(input.status)}"`,
        );
      }
      const now = this.now();
      const updates: FinishTurnDeliveryUpdate[] =
        input.deliveryUpdates ??
        turn.inputDeliveryIds.map((deliveryId) => {
          switch (input.status) {
            case 'completed':
              return {
                deliveryId,
                status: 'acked' as const,
                result: { turnId: turn.turnId },
              };
            case 'failed':
              return {
                deliveryId,
                status: 'failed' as const,
                reason: 'turn_failed',
              };
            case 'aborted':
              return { deliveryId, status: 'pending' as const };
            case 'unknown':
              return {
                deliveryId,
                status: 'unknown' as const,
                reason: 'turn_outcome_unknown',
              };
          }
        });

      for (const update of updates) {
        if (!turn.inputDeliveryIds.includes(update.deliveryId)) {
          throw new CollaborationValidationError(
            `Delivery "${update.deliveryId}" is not an input of turn "${turn.turnId}"`,
          );
        }
        const delivery = this.requireDelivery(update.deliveryId);
        if (delivery.runId !== turn.runId) {
          throw new CollaborationNotFoundError(
            `Delivery "${update.deliveryId}" not found in run "${turn.runId}"`,
          );
        }
        this.transitionDeliveryInternal(delivery, {
          status: update.status,
          ...(update.result !== undefined ? { result: update.result } : {}),
          ...(update.reason !== undefined ? { reason: update.reason } : {}),
          at: now,
        });
      }

      const updatedTurn = parseInput<CollaborationTurn>(
        CollaborationTurnSchema,
        {
          ...turn,
          providerTurnId:
            input.providerTurnId === undefined ? turn.providerTurnId : input.providerTurnId,
          status: input.status,
          outputRefs: input.outputRefs ?? turn.outputRefs,
          ...(input.consumptionResult !== undefined
            ? { consumptionResult: input.consumptionResult }
            : turn.consumptionResult !== undefined
              ? { consumptionResult: turn.consumptionResult }
              : {}),
          updatedAt: now,
          finishedAt: now,
        },
        'collaboration turn',
      );
      this.run(
        `UPDATE collab_turns SET provider_turn_id = ?, status = ?, output_refs_json = ?,
          consumption_result = ?, finished_at = ?, updated_at = ?
         WHERE turn_id = ?`,
        [
          updatedTurn.providerTurnId,
          updatedTurn.status,
          JSON.stringify(updatedTurn.outputRefs),
          updatedTurn.consumptionResult ?? null,
          updatedTurn.finishedAt ?? null,
          updatedTurn.updatedAt,
          updatedTurn.turnId,
        ],
      );
      this.appendEvent(turn.runId, 'turn.finished', {
        turnId: updatedTurn.turnId,
        status: updatedTurn.status,
      });
      const deliveries = turn.inputDeliveryIds.map((deliveryId) =>
        this.requireDelivery(deliveryId),
      );
      return { turn: updatedTurn, deliveries };
    });
  }

  async getTurn(turnId: string): Promise<CollaborationTurn | undefined> {
    const row = this.getRow('SELECT * FROM collab_turns WHERE turn_id = ?', [turnId]);
    return row ? this.rowToTurn(row) : undefined;
  }

  async listTurns(runId: string): Promise<CollaborationTurn[]> {
    this.requireRun(runId);
    return this.allRows(
      'SELECT * FROM collab_turns WHERE run_id = ? ORDER BY created_at ASC, turn_id ASC',
      [runId],
    ).map((row) => this.rowToTurn(row));
  }

  // -------------------------------------------------------------------------
  // Gates
  // -------------------------------------------------------------------------

  async createGate(input: CreateGateInput): Promise<CollaborationGate> {
    return this.transaction(() => this.createGateInTransaction(input));
  }

  /** @internal Used by CollaborationTransaction callbacks. */
  createGateInTransaction(input: CreateGateInput): CollaborationGate {
    const run = this.requireRun(input.runId);
    if (run.status === 'closed') {
      throw new CollaborationConflictError(`Collaboration run "${run.runId}" is closed`);
    }
    const kind = parseInput<CollaborationGateKind>(
      CollaborationGateKindSchema,
      input.kind,
      'gate kind',
    );
    const target = parseInput<CollaborationTarget>(
      CollaborationTargetSchema,
      input.target,
      'gate target',
    );
    const scopeKind = parseInput<CollaborationGateScopeKind>(
      CollaborationGateScopeKindSchema,
      input.scopeKind ?? 'run',
      'gate scopeKind',
    );
    if (scopeKind !== 'run' && input.scopeId === undefined) {
      throw new CollaborationValidationError(
        `Gate scope "${scopeKind}" requires scopeId`,
      );
    }
    if (input.sourceMessageId !== undefined) {
      this.requireMessage(run.runId, input.sourceMessageId);
    }
    const gateId = input.gateId ?? this.idFactory('gate');
    if (gateId.trim().length === 0) {
      throw new CollaborationValidationError('gateId must be a non-empty string');
    }
    if (this.getRow('SELECT gate_id FROM collab_gates WHERE gate_id = ?', [gateId])) {
      throw new CollaborationConflictError(`Collaboration gate "${gateId}" already exists`);
    }
    const now = this.now();
    const gate = parseInput<CollaborationGate>(
      CollaborationGateSchema,
      {
        gateId,
        runId: run.runId,
        taskId: run.taskId,
        stageRevision: run.stageRevision,
        kind,
        target,
        ...(input.sourceMessageId !== undefined
          ? { sourceMessageId: input.sourceMessageId }
          : {}),
        scopeKind,
        ...(input.scopeId !== undefined ? { scopeId: input.scopeId } : {}),
        allowedResponders: input.allowedResponders ?? [],
        status: 'pending',
        options: input.options ?? [],
        version: 1,
        createdAt: now,
        updatedAt: now,
      },
      'collaboration gate',
    );
    this.run(
      `INSERT INTO collab_gates (
        gate_id, run_id, task_id, stage_revision, kind, target_json, source_message_id,
        scope_kind, scope_id, allowed_responders_json, status, status_reason,
        options_json, resolution_json, version, created_at, updated_at, resolved_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        gate.gateId,
        gate.runId,
        gate.taskId,
        gate.stageRevision,
        gate.kind,
        JSON.stringify(gate.target),
        gate.sourceMessageId ?? null,
        gate.scopeKind,
        gate.scopeId ?? null,
        JSON.stringify(gate.allowedResponders),
        gate.status,
        null,
        JSON.stringify(gate.options),
        null,
        gate.version,
        gate.createdAt,
        gate.updatedAt,
        null,
      ],
    );
    this.appendEvent(run.runId, 'gate.created', {
      gateId: gate.gateId,
      kind: gate.kind,
      scopeKind: gate.scopeKind,
      scopeId: gate.scopeId ?? null,
    });
    return gate;
  }

  async getGate(gateId: string): Promise<CollaborationGate | undefined> {
    const row = this.getRow('SELECT * FROM collab_gates WHERE gate_id = ?', [gateId]);
    return row ? this.rowToGate(row) : undefined;
  }

  async listGates(
    runId: string,
    opts: { status?: CollaborationGateStatus } = {},
  ): Promise<CollaborationGate[]> {
    this.requireRun(runId);
    if (opts.status !== undefined) {
      return this.allRows(
        'SELECT * FROM collab_gates WHERE run_id = ? AND status = ? ORDER BY created_at ASC',
        [runId, opts.status],
      ).map((row) => this.rowToGate(row));
    }
    return this.allRows('SELECT * FROM collab_gates WHERE run_id = ? ORDER BY created_at ASC', [
      runId,
    ]).map((row) => this.rowToGate(row));
  }

  async resolveGate(input: ResolveGateInput): Promise<ResolveGateResult> {
    return this.transaction(() => {
      const gateRow = this.getRow('SELECT * FROM collab_gates WHERE gate_id = ?', [input.gateId]);
      if (!gateRow) {
        throw new CollaborationNotFoundError(`Collaboration gate "${input.gateId}" not found`);
      }
      const gate = this.rowToGate(gateRow);
      if (input.runId !== undefined && input.runId !== gate.runId) {
        throw new CollaborationConflictError(
          `Gate "${input.gateId}" belongs to run "${gate.runId}", not "${input.runId}"`,
        );
      }
      const requestPayload = {
        gateId: input.gateId,
        expectedVersion: input.expectedVersion,
        responder: input.responder,
        decision: input.decision,
        message: input.message ?? null,
        instruction: input.instruction ?? null,
        reply: input.reply ?? null,
      };
      if (input.actor !== undefined && input.requestId !== undefined) {
        const outcome = this.executeIdempotentInTransaction<ResolveGateResult>(
          gate.runId,
          {
            actor: input.actor,
            operation: input.operation ?? 'resolveGate',
            requestId: input.requestId,
          },
          requestPayload,
          (tx) => this.resolveGateInTransaction(input),
        );
        if (!outcome.replayed) {
          const plain = outcome.result;
          return { ...plain, receipt: outcome.receipt, replayed: false };
        }
        const stored = outcome.result as Partial<ResolveGateResult> | undefined;
        const replayedGate = parseInput<CollaborationGate>(
          CollaborationGateSchema,
          stored?.gate,
          'replayed gate',
        );
        let reply: AppendMessageResult | undefined;
        if (stored?.reply !== undefined) {
          reply = {
            message: parseInput<CollaborationMessage>(
              CollaborationMessageSchema,
              stored.reply.message,
              'replayed reply message',
            ),
            deliveries: stored.reply.deliveries.map((entry) =>
              parseInput<CollaborationDelivery>(
                CollaborationDeliverySchema,
                entry,
                'replayed reply delivery',
              ),
            ),
          };
        }
        return {
          gate: replayedGate,
          ...(reply !== undefined ? { reply } : {}),
          receipt: outcome.receipt,
          replayed: true,
        };
      }
      const tx = new CollaborationTransaction(this, gate.runId);
      const result = this.resolveGateInTransactionInternal(input, gate, tx);
      return { ...result, replayed: false };
    });
  }

  /** @internal Used by CollaborationTransaction callbacks. */
  resolveGateInTransaction(input: ResolveGateInput): ResolveGateResult {
    const gateRow = this.getRow('SELECT * FROM collab_gates WHERE gate_id = ?', [input.gateId]);
    if (!gateRow) {
      throw new CollaborationNotFoundError(`Collaboration gate "${input.gateId}" not found`);
    }
    const gate = this.rowToGate(gateRow);
    const tx = new CollaborationTransaction(this, gate.runId);
    return this.resolveGateInTransactionInternal(input, gate, tx);
  }

  private resolveGateInTransactionInternal(
    input: ResolveGateInput,
    gate: CollaborationGate,
    tx: CollaborationTransaction,
  ): ResolveGateResult {
    const run = this.requireRun(gate.runId);
    if (run.status === 'closed') {
      throw new CollaborationConflictError(`Collaboration run "${run.runId}" is closed`);
    }
    if (gate.status !== 'pending') {
      throw new CollaborationConflictError(
        `Gate "${gate.gateId}" is already ${gate.status}`,
      );
    }
    if (gate.version !== input.expectedVersion) {
      throw new CollaborationConflictError(
        `Gate version conflict: expected ${input.expectedVersion}, actual ${gate.version}`,
      );
    }
    if (
      gate.allowedResponders.length > 0 &&
      !gate.allowedResponders.includes(input.responder)
    ) {
      throw new CollaborationAccessError(
        `Responder "${input.responder}" is not allowed to resolve gate "${gate.gateId}"`,
      );
    }
    const now = this.now();
    const resolution: CollaborationGateResolution = parseInput<CollaborationGateResolution>(
      CollaborationGateResolutionSchema,
      {
        decision: input.decision,
        responder: input.responder,
        ...(input.message !== undefined ? { message: input.message } : {}),
        ...(input.instruction !== undefined ? { instruction: input.instruction } : {}),
        resolvedAt: now,
      },
      'gate resolution',
    );
    const updatedGate = parseInput<CollaborationGate>(
      CollaborationGateSchema,
      {
        ...gate,
        status: 'resolved',
        resolution,
        resolvedAt: now,
        updatedAt: now,
        version: gate.version + 1,
      },
      'collaboration gate',
    );
    this.writeGateRow(updatedGate);
    this.appendEvent(run.runId, 'gate.resolved', {
      gateId: updatedGate.gateId,
      responder: input.responder,
      decision: input.decision,
      version: updatedGate.version,
    });

    let reply: AppendMessageResult | undefined;
    if (input.reply !== undefined && input.reply !== false) {
      const replyInput = input.reply;
      const sourceMessage =
        gate.sourceMessageId !== undefined
          ? this.getMessageInternal(run.runId, gate.sourceMessageId)
          : undefined;
      const replyKind: CollaborationMessageKind =
        replyInput.kind ??
        (gate.sourceMessageId !== undefined ? 'reply' : 'decision_gate');
      const replyMessage: AppendMessageInput = {
        from: replyInput.from,
        to: replyInput.to ?? gate.target,
        kind: replyKind,
        threadId: sourceMessage?.threadId ?? gate.gateId,
        ...(gate.sourceMessageId !== undefined ? { replyToId: gate.sourceMessageId } : {}),
        ...(sourceMessage?.assignmentId !== undefined
          ? { assignmentId: sourceMessage.assignmentId }
          : {}),
        ...(sourceMessage?.dispatchId !== undefined
          ? { dispatchId: sourceMessage.dispatchId }
          : {}),
        ...(sourceMessage?.branchId !== undefined
          ? { branchId: sourceMessage.branchId }
          : {}),
        subject: replyInput.subject,
        body: replyInput.body,
        ...(replyInput.typedPayload !== undefined
          ? { typedPayload: replyInput.typedPayload }
          : {}),
        ...(replyInput.artifactRefs !== undefined
          ? { artifactRefs: replyInput.artifactRefs }
          : {}),
        ...(replyInput.metadata !== undefined ? { metadata: replyInput.metadata } : {}),
      };
      if (replyInput.actor !== undefined && replyInput.requestId !== undefined) {
        const replyOutcome = this.executeIdempotentInTransaction<AppendMessageResult>(
          run.runId,
          {
            actor: replyInput.actor,
            operation: replyInput.operation ?? 'resolveGate.reply',
            requestId: replyInput.requestId,
          },
          { replyMessage },
          (replyTx) => replyTx.appendMessage(replyMessage),
        );
        reply = replyOutcome.result;
      } else {
        reply = tx.appendMessage(replyMessage);
      }
    }
    return { gate: updatedGate, ...(reply !== undefined ? { reply } : {}), replayed: false };
  }

  // -------------------------------------------------------------------------
  // Events & read facade
  // -------------------------------------------------------------------------

  async listEvents(runId: string, opts: ListEventsOptions = {}): Promise<ListEventsResult> {
    this.requireRun(runId);
    const afterSeq = opts.afterSeq ?? 0;
    if (!Number.isInteger(afterSeq) || afterSeq < 0) {
      throw new CollaborationValidationError('afterSeq must be a non-negative integer');
    }
    const limit = normalizeLimit(opts.limit, 100, 500);
    const rows = this.allRows(
      `SELECT * FROM collab_events WHERE run_id = ? AND stream_seq > ?
       ORDER BY stream_seq ASC LIMIT ?`,
      [runId, afterSeq, limit + 1],
    );
    const hasMore = rows.length > limit;
    const events = rows.slice(0, limit).map((row) =>
      parseStored<CollaborationEvent>(
        CollaborationEventSchema,
        {
          streamSeq: rowNum(row, 'stream_seq'),
          runId: rowStr(row, 'run_id'),
          taskId: rowStr(row, 'task_id'),
          type: rowStr(row, 'type'),
          payload: rowJson(row, 'payload_json'),
          createdAt: rowStr(row, 'created_at'),
        },
        'collaboration event',
      ),
    );
    const nextSeq = events.length > 0 ? events[events.length - 1]!.streamSeq : afterSeq;
    return { events, nextSeq, hasMore };
  }

  /**
   * Read-only facade aligned with the daemon/Desktop read contract. Reading never
   * advances delivery state (no implicit ack).
   */
  async read(request: CollaborationReadRequestInput): Promise<CollaborationReadResponse> {
    const req = parseInput<CollaborationReadRequest>(
      CollaborationReadRequestSchema,
      request,
      'collaboration read request',
    );
    this.requireRun(req.runId);
    const limit = req.limit ?? 100;
    switch (req.view) {
      case 'messages': {
        const result = await this.listMessages(req.runId, {
          ...(req.afterSeq !== undefined ? { afterSeq: req.afterSeq } : {}),
          limit,
          ...(req.kind !== undefined ? { kind: req.kind } : {}),
          ...(req.threadId !== undefined ? { threadId: req.threadId } : {}),
          ...(req.branchId !== undefined ? { branchId: req.branchId } : {}),
          ...(req.dispatchId !== undefined ? { dispatchId: req.dispatchId } : {}),
          ...(req.assignmentId !== undefined ? { assignmentId: req.assignmentId } : {}),
          ...(req.origin !== undefined ? { origin: req.origin } : {}),
          ...(req.includeLegacy !== undefined ? { includeLegacy: req.includeLegacy } : {}),
        });
        return parseInput<CollaborationReadResponse>(
          CollaborationReadResponseSchema,
          {
            runId: req.runId,
            messages: result.messages,
            deliveries: [],
            events: [],
            nextSeq: result.nextSeq,
            hasMore: result.hasMore,
          },
          'collaboration read response',
        );
      }
      case 'deliveries': {
        const result = await this.listDeliveries(req.runId, {
          ...(req.afterSeq !== undefined ? { afterSeq: req.afterSeq } : {}),
          limit,
          ...(req.status !== undefined ? { status: req.status } : {}),
          ...(req.recipientKey !== undefined ? { recipientKey: req.recipientKey } : {}),
        });
        return parseInput<CollaborationReadResponse>(
          CollaborationReadResponseSchema,
          {
            runId: req.runId,
            messages: [],
            deliveries: result.deliveries,
            events: [],
            nextSeq: result.nextSeq,
            hasMore: result.hasMore,
          },
          'collaboration read response',
        );
      }
      case 'inbox': {
        const result = await this.listDeliveries(req.runId, {
          ...(req.afterSeq !== undefined ? { afterSeq: req.afterSeq } : {}),
          limit,
          ...(req.status !== undefined ? { status: req.status } : {}),
          ...(req.recipientKey !== undefined ? { recipientKey: req.recipientKey } : {}),
        });
        const seen = new Set<string>();
        const messages: CollaborationMessage[] = [];
        for (const delivery of result.deliveries) {
          if (seen.has(delivery.messageId)) continue;
          seen.add(delivery.messageId);
          const message = this.getMessageInternal(req.runId, delivery.messageId);
          if (message) messages.push(message);
        }
        return parseInput<CollaborationReadResponse>(
          CollaborationReadResponseSchema,
          {
            runId: req.runId,
            messages,
            deliveries: result.deliveries,
            events: [],
            nextSeq: result.nextSeq,
            hasMore: result.hasMore,
          },
          'collaboration read response',
        );
      }
      case 'events': {
        const result = await this.listEvents(req.runId, {
          ...(req.afterSeq !== undefined ? { afterSeq: req.afterSeq } : {}),
          limit,
        });
        return parseInput<CollaborationReadResponse>(
          CollaborationReadResponseSchema,
          {
            runId: req.runId,
            messages: [],
            deliveries: [],
            events: result.events,
            nextSeq: result.nextSeq,
            hasMore: result.hasMore,
          },
          'collaboration read response',
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // Artifacts
  // -------------------------------------------------------------------------

  private resolveArtifactRootReal(): string {
    try {
      return fs.realpathSync(this.artifactRoot);
    } catch (err) {
      if (isErrnoException(err) && err.code === 'ENOENT') {
        throw new CollaborationNotFoundError('Collaboration artifact root does not exist');
      }
      throw err;
    }
  }

  private resolveArtifactFile(relativePath: string): string {
    if (path.isAbsolute(relativePath)) {
      throw new CollaborationAccessError(
        `Artifact relative path must not be absolute: "${relativePath}"`,
      );
    }
    const segments = relativePath.split(/[\\/]+/);
    if (
      segments.length === 0 ||
      segments.some(
        (segment) =>
          segment.length === 0 ||
          segment === '.' ||
          segment === '..' ||
          !SAFE_RELATIVE_PATH_SEGMENT.test(segment),
      )
    ) {
      throw new CollaborationAccessError(`Unsafe artifact relative path: "${relativePath}"`);
    }
    const candidate = path.resolve(this.artifactRoot, relativePath);
    if (lexicalRelativeInside(this.artifactRoot, candidate) === undefined) {
      throw new CollaborationAccessError(
        `Artifact path escapes controlled directory: "${relativePath}"`,
      );
    }
    return candidate;
  }

  private assertInsideArtifactRootReal(candidate: string, label: string): string {
    const rootReal = this.resolveArtifactRootReal();
    let targetReal: string;
    try {
      targetReal = fs.realpathSync(candidate);
    } catch (err) {
      if (isErrnoException(err) && err.code === 'ENOENT') {
        throw new CollaborationStoreError(
          'CORRUPTED',
          `${label} is missing on disk: "${candidate}"`,
        );
      }
      throw new CollaborationAccessError(
        `${label} cannot be resolved: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (realRelativeInside(rootReal, targetReal) === undefined) {
      throw new CollaborationAccessError(
        `${label} resolves outside the controlled artifact directory: "${candidate}"`,
      );
    }
    return targetReal;
  }

  async saveArtifact(input: SaveArtifactInput): Promise<CollaborationArtifact> {
    const kind = parseInput<string>(
      CollaborationArtifactKindSchema,
      input.kind,
      'artifact kind',
    );
    if (
      typeof input.name !== 'string' ||
      input.name.trim().length === 0 ||
      input.name.length > 255 ||
      /[\u0000-\u001f]/.test(input.name)
    ) {
      throw new CollaborationValidationError('Artifact name must be 1-255 printable characters');
    }
    const artifactId = input.artifactId ?? this.idFactory('art');
    if (!SAFE_ARTIFACT_ID.test(artifactId)) {
      throw new CollaborationValidationError(
        `Invalid artifactId "${artifactId}": must be a safe identifier without path separators`,
      );
    }
    const mime = parseInput<string>(
      CollaborationMimeSchema,
      input.mime ?? inferMime(input.name),
      'artifact mime',
    );
    const bytes = typeof input.content === 'string' ? Buffer.from(input.content, 'utf8') : Buffer.from(input.content);
    if (bytes.byteLength > this.maxArtifactBytes) {
      throw new CollaborationValidationError(
        `Artifact size ${bytes.byteLength} bytes exceeds limit of ${this.maxArtifactBytes} bytes`,
      );
    }
    const sha256 = sha256Bytes(bytes);
    // Blob names include a content hash prefix so concurrent writers cannot clobber
    // each other's bytes for the same logical artifactId.
    const relativePath = `objects/${artifactId}-${sha256.slice(0, 16)}.blob`;

    // Pre-check run/references and duplicate artifact id before writing any blob.
    const run = this.requireRun(input.runId);
    if (run.status === 'closed') {
      throw new CollaborationConflictError(`Collaboration run "${run.runId}" is closed`);
    }
    if (input.assignmentId !== undefined) {
      const assignment = this.requireAssignment(input.assignmentId);
      if (assignment.runId !== run.runId) {
        throw new CollaborationNotFoundError(
          `Assignment "${input.assignmentId}" not found in run "${run.runId}"`,
        );
      }
    }
    if (input.dispatchId !== undefined) {
      const attempt = this.requireDispatch(input.dispatchId);
      if (attempt.runId !== run.runId) {
        throw new CollaborationNotFoundError(
          `Dispatch attempt "${input.dispatchId}" not found in run "${run.runId}"`,
        );
      }
      if (
        input.assignmentId !== undefined &&
        attempt.assignmentId !== input.assignmentId
      ) {
        throw new CollaborationConflictError(
          `Dispatch attempt "${input.dispatchId}" does not belong to assignment "${input.assignmentId}"`,
        );
      }
    }
    if (input.messageId !== undefined) {
      this.requireMessage(run.runId, input.messageId);
    }
    const existingRow = this.getRow('SELECT * FROM collab_artifacts WHERE artifact_id = ?', [
      artifactId,
    ]);
    if (existingRow) {
      const existing = this.rowToArtifact(existingRow);
      if (
        existing.runId === run.runId &&
        existing.sha256 === sha256 &&
        existing.bytes === bytes.byteLength &&
        existing.mime === mime &&
        existing.kind === kind &&
        existing.name === input.name
      ) {
        return existing;
      }
      throw new CollaborationConflictError(
        `Collaboration artifact "${artifactId}" already exists with different content or metadata`,
      );
    }

    const blobPath = this.resolveArtifactFile(relativePath);
    await writeFileAtomic(blobPath, bytes);

    try {
      return this.transaction(() => {
        const recheck = this.getRow('SELECT * FROM collab_artifacts WHERE artifact_id = ?', [
          artifactId,
        ]);
        if (recheck) {
          throw new CollaborationConflictError(
            `Collaboration artifact "${artifactId}" already exists`,
          );
        }
        const createdAt = input.createdAt ?? this.now();
        const artifact = parseInput<CollaborationArtifact>(
          CollaborationArtifactSchema,
          {
            artifactId,
            runId: run.runId,
            taskId: this.taskId,
            stageRevision: run.stageRevision,
            ...(input.assignmentId !== undefined ? { assignmentId: input.assignmentId } : {}),
            ...(input.dispatchId !== undefined ? { dispatchId: input.dispatchId } : {}),
            ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
            ...(input.candidateRef !== undefined ? { candidateRef: input.candidateRef } : {}),
            kind,
            name: input.name,
            mime,
            bytes: bytes.byteLength,
            sha256,
            relativePath,
            origin: 'v2' satisfies CollaborationArtifactOrigin,
            createdAt,
          },
          'collaboration artifact',
        );
        this.run(
          `INSERT INTO collab_artifacts (
            artifact_id, run_id, task_id, stage_revision, assignment_id, dispatch_id,
            message_id, candidate_ref, kind, name, mime, bytes, sha256, relative_path,
            origin, legacy_path, created_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            artifact.artifactId,
            artifact.runId,
            artifact.taskId,
            artifact.stageRevision,
            artifact.assignmentId ?? null,
            artifact.dispatchId ?? null,
            artifact.messageId ?? null,
            artifact.candidateRef ?? null,
            artifact.kind,
            artifact.name,
            artifact.mime,
            artifact.bytes,
            artifact.sha256,
            artifact.relativePath,
            artifact.origin,
            artifact.legacyPath ?? null,
            artifact.createdAt,
          ],
        );
        this.appendEvent(run.runId, 'artifact.saved', {
          artifactId: artifact.artifactId,
          kind: artifact.kind,
          bytes: artifact.bytes,
          sha256: artifact.sha256,
        });
        return artifact;
      });
    } catch (err) {
      // Do not leave unreferenced blobs behind when the DB transaction fails.
      const row = this.getRow('SELECT relative_path FROM collab_artifacts WHERE artifact_id = ?', [
        artifactId,
      ]);
      if (!row) {
        await fsp.rm(blobPath, { force: true }).catch(() => undefined);
      }
      throw err;
    }
  }

  async getArtifact(
    runId: string,
    artifactId: string,
  ): Promise<CollaborationArtifact | undefined> {
    this.requireRun(runId);
    const row = this.getArtifactRowById(runId, artifactId);
    return row ? this.rowToArtifact(row) : undefined;
  }

  async listArtifacts(
    runId: string,
    opts: { assignmentId?: string; dispatchId?: string; kind?: string } = {},
  ): Promise<CollaborationArtifact[]> {
    this.requireRun(runId);
    const where = ['run_id = ?'];
    const params: SqlParam[] = [runId];
    if (opts.assignmentId !== undefined) {
      where.push('assignment_id = ?');
      params.push(opts.assignmentId);
    }
    if (opts.dispatchId !== undefined) {
      where.push('dispatch_id = ?');
      params.push(opts.dispatchId);
    }
    if (opts.kind !== undefined) {
      where.push('kind = ?');
      params.push(opts.kind);
    }
    return this.allRows(
      `SELECT * FROM collab_artifacts WHERE ${where.join(' AND ')} ORDER BY created_at ASC, artifact_id ASC`,
      params,
    ).map((row) => this.rowToArtifact(row));
  }

  async readArtifact(
    runId: string,
    artifactId: string,
    auth: { assignmentId?: string; dispatchId?: string } = {},
  ): Promise<ReadArtifactResult> {
    this.requireRun(runId);
    const artifact = this.requireArtifact(runId, artifactId);
    if (auth.assignmentId !== undefined && artifact.assignmentId !== auth.assignmentId) {
      throw new CollaborationAccessError(
        `Artifact "${artifactId}" does not belong to assignment "${auth.assignmentId}"`,
      );
    }
    if (auth.dispatchId !== undefined && artifact.dispatchId !== auth.dispatchId) {
      throw new CollaborationAccessError(
        `Artifact "${artifactId}" does not belong to dispatch "${auth.dispatchId}"`,
      );
    }
    if (artifact.origin === 'legacy_import' && artifact.legacyPath !== undefined) {
      const legacy = await this.readLegacyArtifact(runId, artifact.legacyPath);
      if (legacy.sha256 !== artifact.sha256 || legacy.bytes !== artifact.bytes) {
        throw new CollaborationStoreError(
          'CORRUPTED',
          `Legacy artifact "${artifactId}" content no longer matches recorded digest`,
        );
      }
      return { artifact, content: legacy.content };
    }
    const blobPath = this.resolveArtifactFile(artifact.relativePath);
    const realPath = this.assertInsideArtifactRootReal(blobPath, `Artifact "${artifactId}"`);
    const stat = await fsp.stat(realPath);
    if (!stat.isFile()) {
      throw new CollaborationAccessError(`Artifact "${artifactId}" is not a regular file`);
    }
    if (stat.size > this.maxArtifactBytes) {
      throw new CollaborationValidationError(
        `Artifact "${artifactId}" on disk exceeds size limit of ${this.maxArtifactBytes} bytes`,
      );
    }
    const content = new Uint8Array(await fsp.readFile(realPath));
    if (content.byteLength !== artifact.bytes || sha256Bytes(content) !== artifact.sha256) {
      throw new CollaborationStoreError(
        'CORRUPTED',
        `Artifact "${artifactId}" failed integrity verification (bytes/sha256 mismatch)`,
      );
    }
    return { artifact, content };
  }

  async readArtifactText(
    runId: string,
    artifactId: string,
    auth: { assignmentId?: string; dispatchId?: string } = {},
  ): Promise<{ artifact: CollaborationArtifact; text: string }> {
    const result = await this.readArtifact(runId, artifactId, auth);
    return { artifact: result.artifact, text: Buffer.from(result.content).toString('utf8') };
  }

  /**
   * Read a legacy v1 collaboration artifact path. Only paths whose real location
   * stays within the controlled task artifact directory are accepted.
   */
  async readLegacyArtifact(runId: string, rawPath: string): Promise<ReadLegacyArtifactResult> {
    this.requireRun(runId);
    if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
      throw new CollaborationValidationError('Legacy artifact path must be non-empty');
    }
    const candidate = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : path.resolve(this.artifactRoot, rawPath);
    if (lexicalRelativeInside(this.artifactRoot, candidate) === undefined) {
      throw new CollaborationAccessError(
        `Legacy artifact path escapes controlled directory: "${rawPath}"`,
      );
    }
    const realPath = this.assertInsideArtifactRootReal(candidate, `Legacy artifact "${rawPath}"`);
    const stat = await fsp.stat(realPath);
    if (!stat.isFile()) {
      throw new CollaborationAccessError(`Legacy artifact "${rawPath}" is not a regular file`);
    }
    if (stat.size > this.maxArtifactBytes) {
      throw new CollaborationValidationError(
        `Legacy artifact "${rawPath}" exceeds size limit of ${this.maxArtifactBytes} bytes`,
      );
    }
    const content = new Uint8Array(await fsp.readFile(realPath));
    return {
      path: realPath,
      bytes: content.byteLength,
      sha256: sha256Bytes(content),
      content,
    };
  }

  // -------------------------------------------------------------------------
  // Legacy agent_messages.jsonl import (history-only projection)
  // -------------------------------------------------------------------------

  /**
   * Import legacy v1 `agent_messages.jsonl` records into `runId` as history-only
   * projections. Message IDs and original seqs are preserved in `legacySeq` (and
   * used as the run `seq` when free); no deliveries are created, so imported
   * messages can never be re-injected into execution. The import is idempotent.
   */
  async importLegacyMessages(
    runId: string,
    opts: ImportLegacyMessagesOptions = {},
  ): Promise<CollaborationLegacyImportResponse> {
    const run = this.requireRun(runId);
    const legacyFile =
      opts.legacyFilePath !== undefined
        ? path.resolve(this.taskDir, opts.legacyFilePath)
        : path.join(this.taskDir, 'agent_messages.jsonl');
    if (lexicalRelativeInside(this.taskDir, legacyFile) === undefined) {
      throw new CollaborationAccessError(
        `Legacy mailbox path must stay inside task directory: "${legacyFile}"`,
      );
    }

    let raw: string;
    try {
      if (fs.existsSync(legacyFile)) {
        const realFile = fs.realpathSync(legacyFile);
        const rootReal = fs.realpathSync(this.taskDir);
        if (realRelativeInside(rootReal, realFile) === undefined) {
          throw new CollaborationAccessError(
            `Legacy mailbox path resolves outside task directory: "${legacyFile}"`,
          );
        }
        raw = await fsp.readFile(realFile, 'utf8');
      } else {
        raw = '';
      }
    } catch (err) {
      if (isErrnoException(err) && err.code === 'ENOENT') {
        raw = '';
      } else {
        throw err;
      }
    }

    const lines = raw.split(/\r?\n/);
    return this.transaction(() => {
      const currentRun = this.requireRun(run.runId);
      if (currentRun.taskId !== run.taskId) {
        throw new CollaborationConflictError('Collaboration run task changed unexpectedly');
      }
      let total = 0;
      let imported = 0;
      let alreadyPresent = 0;
      let skippedOtherRevision = 0;
      let skippedInvalid = 0;

      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        total += 1;
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(trimmed) as unknown;
        } catch {
          skippedInvalid += 1;
          continue;
        }
        const legacyParsed = AgentCommsMessageSchema.safeParse(parsedJson);
        if (!legacyParsed.success) {
          skippedInvalid += 1;
          continue;
        }
        const legacy = legacyParsed.data;
        if (legacy.taskId !== currentRun.taskId) {
          skippedInvalid += 1;
          continue;
        }
        if (legacy.stageRevision !== currentRun.stageRevision) {
          skippedOtherRevision += 1;
          continue;
        }

        const existing = this.getMessageInternal(currentRun.runId, legacy.messageId);
        if (existing) {
          const matches =
            existing.origin === 'legacy_import' &&
            existing.legacySeq === legacy.seq &&
            existing.from.role === legacy.fromRole &&
            existing.kind === legacy.kind &&
            existing.subject === legacy.subject &&
            existing.body === legacy.body &&
            existing.branchId === legacy.branchId &&
            existing.replyToId === legacy.replyToId &&
            existing.to.kind === 'role' &&
            existing.to.role === legacy.toRole;
          if (matches) {
            alreadyPresent += 1;
            continue;
          }
          throw new CollaborationConflictError(
            `Legacy message "${legacy.messageId}" conflicts with existing collaboration message in run "${currentRun.runId}"`,
          );
        }

        let seq = legacy.seq;
        const seqTaken =
          seq < 1 ||
          this.getRow('SELECT message_id FROM collab_messages WHERE run_id = ? AND seq = ?', [
            currentRun.runId,
            seq,
          ]) !== undefined;
        if (seqTaken) {
          const maxRow = this.getRow(
            'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM collab_messages WHERE run_id = ?',
            [currentRun.runId],
          );
          seq = rowNum(requireField(maxRow, 'max seq query'), 'max_seq') + 1;
        }

        let threadId = legacy.messageId;
        if (legacy.replyToId !== undefined) {
          const original = this.getMessageInternal(currentRun.runId, legacy.replyToId);
          threadId = original?.threadId ?? legacy.replyToId;
        }
        const createdAt = normalizeIsoTimestamp(legacy.timestamp, this.now());
        const candidateMessage = {
          version: 2,
          messageId: legacy.messageId,
          seq,
          runId: currentRun.runId,
          taskId: currentRun.taskId,
          stageRevision: currentRun.stageRevision,
          origin: 'legacy_import',
          historyOnly: true,
          from: {
            role: legacy.fromRole,
            ...(legacy.branchId !== undefined ? { branchId: legacy.branchId } : {}),
            verifiedBy: 'legacy_import',
          },
          to: { kind: 'role', role: legacy.toRole },
          kind: legacy.kind,
          threadId,
          ...(legacy.replyToId !== undefined ? { replyToId: legacy.replyToId } : {}),
          ...(legacy.branchId !== undefined ? { branchId: legacy.branchId } : {}),
          subject: legacy.subject,
          body: legacy.body,
          artifactRefs: [],
          ...(legacy.metadata !== undefined ? { metadata: legacy.metadata } : {}),
          legacySeq: legacy.seq,
          createdAt,
        };
        const parsedMessage = CollaborationMessageSchema.safeParse(candidateMessage);
        if (!parsedMessage.success) {
          skippedInvalid += 1;
          continue;
        }
        const message = parsedMessage.data;
        this.insertMessageRow(message);
        this.appendEvent(currentRun.runId, 'message.legacy_imported', {
          messageId: message.messageId,
          seq: message.seq,
          legacySeq: message.legacySeq,
          kind: message.kind,
        });
        imported += 1;
      }

      return parseInput<CollaborationLegacyImportResponse>(
        CollaborationLegacyImportResponseSchema,
        {
          runId: currentRun.runId,
          total,
          imported,
          alreadyPresent,
          skippedOtherRevision,
          skippedInvalid,
        },
        'legacy import response',
      );
    });
  }
}
