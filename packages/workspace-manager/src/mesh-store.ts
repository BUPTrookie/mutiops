import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { DatabaseSync as NodeDatabaseSync } from 'node:sqlite';
import { ZodError, type ZodTypeAny } from 'zod';
import {
  MeshCandidateRecordSchema,
  MeshDeliverySchema,
  MeshEventSchema,
  MeshMessageSchema,
  MeshPostMessageInputSchema,
  MeshRoleProfileSchema,
  MeshRouterConfigSchema,
  MeshSpecVersionSummarySchema,
  MeshWorkspaceModeSchema,
  ProjectMemberInputSchema,
  ProjectMemberPermissionsSchema,
  ProjectMemberSchema,
  ProjectMemberStateSchema,
  type MeshCandidateRecord,
  type MeshChannel,
  type MeshDelivery,
  type MeshEvent,
  type MeshEventDraft,
  type MeshMessage,
  type MeshPostMessageInput,
  type MeshRecentRagEvent,
  type MeshRoleProfile,
  type MeshRouterConfig,
  type MeshSpecVersionSummary,
  type MeshStagnationSummary,
  type MeshWorkspaceMode,
  type ProjectMember,
  type ProjectMemberInput,
  type ProjectMemberPermissions,
  type ProjectMemberState,
} from '@multiops/contracts';
import type { TaskWorkspaceLayout } from './task-store.js';

// ---------------------------------------------------------------------------
// Errors & capability probing
// ---------------------------------------------------------------------------

export type MeshStoreErrorCode =
  | 'CONFLICT'
  | 'NOT_FOUND'
  | 'VALIDATION'
  | 'FORBIDDEN'
  | 'UNAVAILABLE'
  | 'CORRUPTED';

export class MeshStoreError extends Error {
  readonly code: MeshStoreErrorCode;

  constructor(code: MeshStoreErrorCode, message: string) {
    super(message);
    this.name = 'MeshStoreError';
    this.code = code;
  }
}

export class MeshNotFoundError extends MeshStoreError {
  constructor(message: string) {
    super('NOT_FOUND', message);
    this.name = 'MeshNotFoundError';
  }
}

export class MeshValidationError extends MeshStoreError {
  constructor(message: string) {
    super('VALIDATION', message);
    this.name = 'MeshValidationError';
  }
}

export class MeshConflictError extends MeshStoreError {
  constructor(message: string) {
    super('CONFLICT', message);
    this.name = 'MeshConflictError';
  }
}

export class MeshUnavailableError extends MeshStoreError {
  constructor(message: string) {
    super('UNAVAILABLE', message);
    this.name = 'MeshUnavailableError';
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
    throw new MeshUnavailableError(
      `Built-in node:sqlite is unavailable in this Node.js runtime (${process.version}). ` +
        `The Agent Mesh store requires a runtime with node:sqlite. (${detail})`,
    );
  }
}

/** True when the current runtime can load the built-in `node:sqlite` module. */
export function isMeshSqliteAvailable(): boolean {
  try {
    loadNodeSqliteModule();
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Mention parsing
// ---------------------------------------------------------------------------

/**
 * Extract `@agent` mentions from free text.
 *
 * Special tokens `all` and `user` are always recognized; other tokens must match a known
 * member id. Tokens that are part of an email-like word (e.g. `a@b.com`) are ignored.
 */
export function extractMentions(text: string, knownAgentIds: readonly string[]): string[] {
  const known = new Set(knownAgentIds);
  const seen = new Set<string>();
  const mentions: string[] = [];
  const pattern = /(^|[^A-Za-z0-9._%+-])@([A-Za-z0-9][A-Za-z0-9_-]*)/g;
  for (const match of text.matchAll(pattern)) {
    const token = match[2];
    if (!token) continue;
    if (token !== 'all' && token !== 'user' && !known.has(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    mentions.push(token);
  }
  return mentions;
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
    throw new MeshValidationError(`Invalid ${label}: ${formatZodError(result.error)}`);
  }
  return result.data as T;
}

function parseStored<T>(schema: ZodTypeAny, value: unknown, label: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new MeshStoreError('CORRUPTED', `Stored ${label} is invalid: ${formatZodError(result.error)}`);
  }
  return result.data as T;
}

function rowStr(row: Row, key: string): string {
  const value = row[key];
  if (typeof value === 'string') return value;
  throw new MeshStoreError('CORRUPTED', `Expected string column "${key}"`);
}

function rowOptStr(row: Row, key: string): string | undefined {
  const value = row[key];
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') return value;
  throw new MeshStoreError('CORRUPTED', `Expected string/null column "${key}"`);
}

function rowNum(row: Row, key: string): number {
  const value = row[key];
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  throw new MeshStoreError('CORRUPTED', `Expected numeric column "${key}"`);
}

function rowOptNum(row: Row, key: string): number | undefined {
  const value = row[key];
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  throw new MeshStoreError('CORRUPTED', `Expected numeric/null column "${key}"`);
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
    throw new MeshStoreError('CORRUPTED', `Invalid JSON in column "${key}": ${message}`);
  }
}

function toJson(value: unknown): string {
  const raw = JSON.stringify(value);
  if (raw === undefined) {
    throw new MeshValidationError('Value is not JSON-serializable');
  }
  return raw;
}

function normalizeLimit(limit: number | undefined, fallback = 200): number {
  if (limit === undefined) return fallback;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new MeshValidationError(`limit must be a positive integer, got ${String(limit)}`);
  }
  return limit;
}

// ---------------------------------------------------------------------------
// Store options & result types
// ---------------------------------------------------------------------------

export interface MeshStoreOptions {
  onEvent?: (event: MeshEvent) => void;
  now?: () => string;
  idFactory?: (prefix: string) => string;
  /** Override database file (defaults to `<taskDir>/mesh/mesh.sqlite`). */
  dbFile?: string;
}

export interface PostMessageResult {
  message: MeshMessage;
  deliveries: MeshDelivery[];
}

export interface MeshListMessagesOptions {
  channel?: MeshChannel;
  afterSeq?: number;
  limit?: number;
  participantAgentId?: string;
}

export interface MeshListInboxOptions {
  afterSeq?: number;
  limit?: number;
}

export interface UpdateMemberStateOptions {
  statusLine?: string;
  providerSessionId?: string;
}

export interface MeshMemberPatch {
  state?: ProjectMemberState;
  statusLine?: string;
  providerSessionId?: string;
  model?: string;
  reasoningEffort?: string;
  branchId?: string;
  worktreePath?: string;
}

export interface MeshMemberConfigPatch {
  harnessPresetId?: string;
  /** `null` or an empty string clears the member override back to the default model. */
  model?: string | null;
  /** `null` or an empty string clears the member override back to the default effort. */
  reasoningEffort?: string | null;
  roleProfile?: MeshRoleProfile;
  workspaceMode?: MeshWorkspaceMode;
  permissions?: Partial<ProjectMemberPermissions>;
}

export interface RecordSpecVersionInput {
  version?: number;
  operatorName: string;
  kernelLanguage: string;
  frozenAt?: string;
  frozenByAgentId: string;
  contractSha256: string;
  caseCount: number;
}

export interface ListCandidatesOptions {
  specVersion?: number;
  agentId?: string;
}

export interface RecordCandidateOptions {
  /** Set false for non-verification updates (e.g. profiling metrics) to avoid duplicate gate events. */
  emitEvent?: boolean;
}

export type MeshCandidatePatch = Partial<
  Pick<
    MeshCandidateRecord,
    | 'parentCandidateId'
    | 'hypothesis'
    | 'iterationLayer'
    | 'fidelityTier'
    | 'bottleneckType'
    | 'statusTag'
    | 'notes'
    | 'buildOk'
    | 'verifyOk'
    | 'antiCheatClean'
    | 'medianLatencyUs'
    | 'deviceLatencyUs'
    | 'speedupVsBase'
    | 'ratioVsSealedRef'
    | 'sealedGenId'
    | 'disasmVerdict'
    | 'verificationEvidence'
  >
>;

export interface UpdateCandidateOptions {
  emitEvent?: boolean;
}

export interface StagnationSummaryOptions {
  specVersion?: number;
  windowW?: number;
  minGainThreshold?: number;
}

export interface ListRecentRagEventsOptions {
  limit?: number;
}

/**
 * Preferred latency metric for comparing candidates: device-side measured latency when
 * available, otherwise the host-event median. Callers comparing multiple candidates should
 * restrict to candidates sharing the chosen basis (device if any candidate has it) to avoid
 * mixing host-only legacy candidates with device-measured ones.
 */
export function effectiveCandidateLatencyUs(
  candidate: Pick<MeshCandidateRecord, 'deviceLatencyUs' | 'medianLatencyUs'>,
): number | undefined {
  return candidate.deviceLatencyUs ?? candidate.medianLatencyUs;
}

// ---------------------------------------------------------------------------
// MeshStore
// ---------------------------------------------------------------------------

/**
 * Project-level Agent Mesh persistence backed by `node:sqlite`.
 *
 * Tables:
 * - `mesh_members`: roster, live state, status line, provider session, permissions, branch.
 * - `mesh_messages`: board + direct messages with monotonic `seq`.
 * - `mesh_deliveries`: one row per (message, target agent); explicit ack only.
 * - `mesh_state`: router config (paused, concurrency cap, hop fuse).
 * - `mesh_events`: append-only audit + WebSocket push stream.
 */
export class MeshStore {
  readonly projectId: string;
  readonly taskId: string;
  readonly dbFile: string;

  private readonly db: NodeDatabaseSync;
  private readonly now: () => string;
  private readonly idFactory: (prefix: string) => string;
  private readonly onEvent: ((event: MeshEvent) => void) | undefined;
  private transactionDepth = 0;
  private eventBuffer: MeshEvent[] = [];
  private closed = false;

  constructor(layout: TaskWorkspaceLayout, options: MeshStoreOptions = {}) {
    this.projectId = layout.taskId;
    this.taskId = layout.taskId;
    this.dbFile = path.resolve(options.dbFile ?? layout.meshDbFile);
    this.now = options.now ?? (() => new Date().toISOString());
    this.idFactory = options.idFactory ?? ((prefix) => `${prefix}-${crypto.randomUUID()}`);
    this.onEvent = options.onEvent;

    const sqlite = loadNodeSqliteModule();
    fs.mkdirSync(path.dirname(this.dbFile), { recursive: true });
    this.db = new sqlite.DatabaseSync(this.dbFile);
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;');
    this.migrate();
  }

  /** Close the underlying database connection. Idempotent and Windows-safe. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // Ignore double-close / already-closed handles.
    }
  }

  // -------------------------------------------------------------------------
  // SQLite plumbing
  // -------------------------------------------------------------------------

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mesh_members (
        agent_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        role_summary TEXT NOT NULL DEFAULT '',
        role_profile TEXT,
        workspace_mode TEXT,
        harness_preset_id TEXT NOT NULL,
        model TEXT,
        reasoning_effort TEXT,
        worktree_path TEXT NOT NULL,
        branch_id TEXT,
        state TEXT NOT NULL CHECK(state IN ('working','waiting','paused','stopped','error')),
        status_line TEXT NOT NULL DEFAULT '',
        provider_session_id TEXT,
        permissions_json TEXT NOT NULL,
        parent_agent_id TEXT,
        unread_count INTEGER NOT NULL DEFAULT 0 CHECK(unread_count >= 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mesh_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL UNIQUE,
        project_id TEXT NOT NULL,
        channel TEXT NOT NULL CHECK(channel IN ('board','direct')),
        from_agent_id TEXT NOT NULL,
        to_json TEXT NOT NULL,
        mentions_json TEXT NOT NULL,
        subject TEXT,
        body TEXT NOT NULL,
        refs_json TEXT NOT NULL,
        thread_id TEXT,
        reply_to_message_id TEXT,
        hop_count INTEGER NOT NULL DEFAULT 0 CHECK(hop_count >= 0),
        requires_human_reply INTEGER,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mesh_messages_channel_seq ON mesh_messages(channel, seq);

      CREATE TABLE IF NOT EXISTS mesh_deliveries (
        delivery_id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES mesh_messages(message_id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','delivered','acked')),
        created_at TEXT NOT NULL,
        delivered_at TEXT,
        acked_at TEXT,
        UNIQUE(message_id, agent_id)
      );
      CREATE INDEX IF NOT EXISTS idx_mesh_deliveries_agent_status ON mesh_deliveries(agent_id, status);

      CREATE TABLE IF NOT EXISTS mesh_state (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0, 1)),
        max_concurrent_agents INTEGER NOT NULL DEFAULT 4 CHECK(max_concurrent_agents > 0),
        max_auto_hops INTEGER NOT NULL DEFAULT 16 CHECK(max_auto_hops > 0)
      );
      INSERT OR IGNORE INTO mesh_state (id, paused, max_concurrent_agents, max_auto_hops)
        VALUES (1, 0, 4, 16);

      CREATE TABLE IF NOT EXISTS mesh_events (
        event_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mesh_spec_versions (
        version INTEGER PRIMARY KEY CHECK(version > 0),
        operator_name TEXT NOT NULL,
        kernel_language TEXT NOT NULL,
        frozen_at TEXT NOT NULL,
        frozen_by_agent_id TEXT NOT NULL,
        contract_sha256 TEXT NOT NULL,
        case_count INTEGER NOT NULL CHECK(case_count >= 0),
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mesh_candidates (
        candidate_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        branch_id TEXT NOT NULL,
        spec_version INTEGER NOT NULL,
        kernel_language TEXT NOT NULL,
        build_ok INTEGER NOT NULL CHECK(build_ok IN (0, 1)),
        verify_ok INTEGER NOT NULL CHECK(verify_ok IN (0, 1)),
        anti_cheat_clean INTEGER NOT NULL CHECK(anti_cheat_clean IN (0, 1)),
        median_latency_us REAL,
        device_latency_us REAL,
        speedup_vs_base REAL,
        ratio_vs_sealed_ref REAL,
        sealed_gen_id TEXT,
        disasm_verdict TEXT,
        verification_evidence_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mesh_candidates_agent_spec
        ON mesh_candidates(agent_id, spec_version);
    `);
    // Additive, idempotent migration for Phase M4 self-iteration columns.
    const candidateColumns = new Set(
      this.allRows('PRAGMA table_info(mesh_candidates)').map((row) => rowStr(row, 'name')),
    );
    const additions: Array<[string, string]> = [
      ['parent_candidate_id', 'TEXT'],
      ['hypothesis', 'TEXT'],
      ['iteration_layer', 'TEXT'],
      ['fidelity_tier', 'TEXT'],
      ['bottleneck_type', 'TEXT'],
      ['status_tag', 'TEXT'],
      ['notes', 'TEXT'],
      ['device_latency_us', 'REAL'],
    ];
    for (const [column, definition] of additions) {
      if (!candidateColumns.has(column)) {
        this.db.exec(`ALTER TABLE mesh_candidates ADD COLUMN ${column} ${definition}`);
      }
    }
    // Additive, idempotent migration for Phase M5 role profile / workspace mode columns.
    const memberColumns = new Set(
      this.allRows('PRAGMA table_info(mesh_members)').map((row) => rowStr(row, 'name')),
    );
    const memberAdditions: Array<[string, string]> = [
      ['role_profile', 'TEXT'],
      ['workspace_mode', 'TEXT'],
    ];
    for (const [column, definition] of memberAdditions) {
      if (!memberColumns.has(column)) {
        this.db.exec(`ALTER TABLE mesh_members ADD COLUMN ${column} ${definition}`);
      }
    }
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new MeshValidationError('MeshStore is closed');
    }
  }

  private transaction<T>(fn: () => T): T {
    this.ensureOpen();
    if (this.transactionDepth > 0) {
      this.transactionDepth += 1;
      try {
        return fn();
      } finally {
        this.transactionDepth -= 1;
      }
    }
    const bufferStart = this.eventBuffer.length;
    this.db.exec('BEGIN IMMEDIATE');
    this.transactionDepth = 1;
    try {
      const result = fn();
      if (
        typeof result === 'object' &&
        result !== null &&
        typeof (result as { then?: unknown }).then === 'function'
      ) {
        throw new MeshValidationError('MeshStore transaction callbacks must be synchronous');
      }
      this.db.exec('COMMIT');
      this.transactionDepth = 0;
      this.flushEvents();
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure; the original error is more useful.
      }
      this.eventBuffer.length = bufferStart;
      this.transactionDepth = 0;
      throw err;
    }
  }

  private flushEvents(): void {
    if (this.transactionDepth > 0 || !this.onEvent) {
      this.eventBuffer.length = 0;
      return;
    }
    const events = this.eventBuffer.splice(0, this.eventBuffer.length);
    for (const event of events) {
      try {
        this.onEvent(event);
      } catch {
        // Event listeners must never break persistence.
      }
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
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }

  private allRows(sql: string, params: SqlParam[] = []): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }

  // -------------------------------------------------------------------------
  // Row mapping
  // -------------------------------------------------------------------------

  private rowToMember(row: Row): ProjectMember {
    return parseStored<ProjectMember>(
      ProjectMemberSchema,
      {
        agentId: rowStr(row, 'agent_id'),
        displayName: rowStr(row, 'display_name'),
        roleSummary: rowStr(row, 'role_summary'),
        roleProfile: rowOptStr(row, 'role_profile'),
        workspaceMode: rowOptStr(row, 'workspace_mode'),
        harnessPresetId: rowStr(row, 'harness_preset_id'),
        model: rowOptStr(row, 'model'),
        reasoningEffort: rowOptStr(row, 'reasoning_effort'),
        worktreePath: rowStr(row, 'worktree_path'),
        branchId: rowOptStr(row, 'branch_id'),
        state: rowStr(row, 'state'),
        statusLine: rowStr(row, 'status_line'),
        providerSessionId: rowOptStr(row, 'provider_session_id'),
        permissions: rowJson(row, 'permissions_json'),
        parentAgentId: rowOptStr(row, 'parent_agent_id'),
        unreadCount: rowNum(row, 'unread_count'),
        createdAt: rowStr(row, 'created_at'),
        updatedAt: rowStr(row, 'updated_at'),
      },
      'member',
    );
  }

  private rowToMessage(row: Row): MeshMessage {
    const requiresHumanReply = rowOptNum(row, 'requires_human_reply');
    return parseStored<MeshMessage>(
      MeshMessageSchema,
      {
        messageId: rowStr(row, 'message_id'),
        seq: rowNum(row, 'seq'),
        projectId: rowStr(row, 'project_id'),
        channel: rowStr(row, 'channel'),
        fromAgentId: rowStr(row, 'from_agent_id'),
        toAgentIds: rowJson(row, 'to_json'),
        mentions: rowJson(row, 'mentions_json'),
        subject: rowOptStr(row, 'subject'),
        body: rowStr(row, 'body'),
        refs: rowJson(row, 'refs_json'),
        threadId: rowOptStr(row, 'thread_id'),
        replyToMessageId: rowOptStr(row, 'reply_to_message_id'),
        hopCount: rowNum(row, 'hop_count'),
        requiresHumanReply: requiresHumanReply === undefined ? undefined : requiresHumanReply !== 0,
        createdAt: rowStr(row, 'created_at'),
      },
      'message',
    );
  }

  private rowToDelivery(row: Row): MeshDelivery {
    return parseStored<MeshDelivery>(
      MeshDeliverySchema,
      {
        deliveryId: rowStr(row, 'delivery_id'),
        messageId: rowStr(row, 'message_id'),
        agentId: rowStr(row, 'agent_id'),
        status: rowStr(row, 'status'),
        createdAt: rowStr(row, 'created_at'),
        deliveredAt: rowOptStr(row, 'delivered_at'),
        ackedAt: rowOptStr(row, 'acked_at'),
      },
      'delivery',
    );
  }

  private rowToSpecVersion(row: Row): MeshSpecVersionSummary {
    return parseStored<MeshSpecVersionSummary>(
      MeshSpecVersionSummarySchema,
      {
        version: rowNum(row, 'version'),
        operatorName: rowStr(row, 'operator_name'),
        kernelLanguage: rowStr(row, 'kernel_language'),
        frozenAt: rowStr(row, 'frozen_at'),
        frozenByAgentId: rowStr(row, 'frozen_by_agent_id'),
        contractSha256: rowStr(row, 'contract_sha256'),
        caseCount: rowNum(row, 'case_count'),
      },
      'spec version',
    );
  }

  private rowToCandidate(row: Row): MeshCandidateRecord {
    const evidenceRaw = rowOptStr(row, 'verification_evidence_json');
    let verificationEvidence: Record<string, unknown> | undefined;
    if (evidenceRaw !== undefined) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(evidenceRaw) as unknown;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new MeshStoreError(
          'CORRUPTED',
          `Invalid JSON in column "verification_evidence_json": ${message}`,
        );
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new MeshStoreError(
          'CORRUPTED',
          'Stored candidate verification evidence is not an object',
        );
      }
      verificationEvidence = parsed as Record<string, unknown>;
    }
    const medianLatencyUs = rowOptNum(row, 'median_latency_us');
    const deviceLatencyUs = rowOptNum(row, 'device_latency_us');
    const speedupVsBase = rowOptNum(row, 'speedup_vs_base');
    const ratioVsSealedRef = rowOptNum(row, 'ratio_vs_sealed_ref');
    return parseStored<MeshCandidateRecord>(
      MeshCandidateRecordSchema,
      {
        candidateId: rowStr(row, 'candidate_id'),
        agentId: rowStr(row, 'agent_id'),
        branchId: rowStr(row, 'branch_id'),
        specVersion: rowNum(row, 'spec_version'),
        kernelLanguage: rowStr(row, 'kernel_language'),
        buildOk: rowBool(row, 'build_ok'),
        verifyOk: rowBool(row, 'verify_ok'),
        antiCheatClean: rowBool(row, 'anti_cheat_clean'),
        ...(medianLatencyUs !== undefined ? { medianLatencyUs } : {}),
        ...(deviceLatencyUs !== undefined ? { deviceLatencyUs } : {}),
        ...(speedupVsBase !== undefined ? { speedupVsBase } : {}),
        ...(ratioVsSealedRef !== undefined ? { ratioVsSealedRef } : {}),
        ...(rowOptStr(row, 'sealed_gen_id') !== undefined
          ? { sealedGenId: rowOptStr(row, 'sealed_gen_id') }
          : {}),
        ...(rowOptStr(row, 'disasm_verdict') !== undefined
          ? { disasmVerdict: rowOptStr(row, 'disasm_verdict') }
          : {}),
        ...(verificationEvidence !== undefined ? { verificationEvidence } : {}),
        ...(rowOptStr(row, 'parent_candidate_id') !== undefined
          ? { parentCandidateId: rowOptStr(row, 'parent_candidate_id') }
          : {}),
        ...(rowOptStr(row, 'hypothesis') !== undefined
          ? { hypothesis: rowOptStr(row, 'hypothesis') }
          : {}),
        ...(rowOptStr(row, 'iteration_layer') !== undefined
          ? { iterationLayer: rowOptStr(row, 'iteration_layer') }
          : {}),
        ...(rowOptStr(row, 'fidelity_tier') !== undefined
          ? { fidelityTier: rowOptStr(row, 'fidelity_tier') }
          : {}),
        ...(rowOptStr(row, 'bottleneck_type') !== undefined
          ? { bottleneckType: rowOptStr(row, 'bottleneck_type') }
          : {}),
        ...(rowOptStr(row, 'status_tag') !== undefined
          ? { statusTag: rowOptStr(row, 'status_tag') }
          : {}),
        ...(rowOptStr(row, 'notes') !== undefined ? { notes: rowOptStr(row, 'notes') } : {}),
        createdAt: rowStr(row, 'created_at'),
      },
      'candidate',
    );
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  private emitEvent(draft: MeshEventDraft): MeshEvent {
    const createdAt = this.now();
    const inserted = this.run(
      'INSERT INTO mesh_events (project_id, kind, payload_json, created_at) VALUES (?, ?, ?, ?)',
      [this.projectId, draft.kind, toJson(draft), createdAt],
    );
    const event = parseStored<MeshEvent>(
      MeshEventSchema,
      {
        ...draft,
        projectId: this.projectId,
        eventSeq: inserted.lastInsertRowid,
        createdAt,
      },
      'event',
    );
    this.eventBuffer.push(event);
    return event;
  }

  /** Append a domain event (allocates `eventSeq`, fills project/timestamp, emits to listener). */
  appendEvent(draft: MeshEventDraft): MeshEvent {
    return this.transaction(() => this.emitEvent(draft));
  }

  listEvents(afterEventSeq = 0, limit = 200): MeshEvent[] {
    this.ensureOpen();
    const safeLimit = normalizeLimit(limit);
    const rows = this.allRows(
      'SELECT * FROM mesh_events WHERE event_seq > ? ORDER BY event_seq ASC LIMIT ?',
      [afterEventSeq, safeLimit],
    );
    return rows.map((row) => {
      const payload = rowJson(row, 'payload_json');
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new MeshStoreError('CORRUPTED', 'Stored event payload is not an object');
      }
      return parseStored<MeshEvent>(
        MeshEventSchema,
        {
          ...(payload as Record<string, unknown>),
          projectId: rowStr(row, 'project_id'),
          eventSeq: rowNum(row, 'event_seq'),
          createdAt: rowStr(row, 'created_at'),
        },
        'event',
      );
    });
  }

  // -------------------------------------------------------------------------
  // Authoritative spec versions & candidate gates
  // -------------------------------------------------------------------------

  recordSpecVersion(input: RecordSpecVersionInput): MeshSpecVersionSummary {
    return this.transaction(() => {
      const latest = this.getLatestSpecVersion();
      const version = input.version ?? (latest ? latest.version + 1 : 1);
      const summary = parseInput<MeshSpecVersionSummary>(
        MeshSpecVersionSummarySchema,
        {
          version,
          operatorName: input.operatorName,
          kernelLanguage: input.kernelLanguage,
          frozenAt: input.frozenAt ?? this.now(),
          frozenByAgentId: input.frozenByAgentId,
          contractSha256: input.contractSha256,
          caseCount: input.caseCount,
        },
        'spec version',
      );
      if (this.getRow('SELECT 1 AS present FROM mesh_spec_versions WHERE version = ?', [version])) {
        throw new MeshConflictError(`Spec version v${version} already exists`);
      }
      this.run(
        `INSERT INTO mesh_spec_versions (
          version, operator_name, kernel_language, frozen_at, frozen_by_agent_id,
          contract_sha256, case_count, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          summary.version,
          summary.operatorName,
          summary.kernelLanguage,
          summary.frozenAt,
          summary.frozenByAgentId,
          summary.contractSha256,
          summary.caseCount,
          this.now(),
        ],
      );
      this.emitEvent({ kind: 'gate.spec_frozen', specVersion: summary });
      return summary;
    });
  }

  getLatestSpecVersion(): MeshSpecVersionSummary | undefined {
    this.ensureOpen();
    const row = this.getRow(
      'SELECT * FROM mesh_spec_versions ORDER BY version DESC LIMIT 1',
    );
    return row ? this.rowToSpecVersion(row) : undefined;
  }

  listSpecVersions(): MeshSpecVersionSummary[] {
    this.ensureOpen();
    return this.allRows('SELECT * FROM mesh_spec_versions ORDER BY version ASC').map((row) =>
      this.rowToSpecVersion(row),
    );
  }

  recordCandidate(
    input: MeshCandidateRecord,
    options: RecordCandidateOptions = {},
  ): MeshCandidateRecord {
    const parsed = parseInput<MeshCandidateRecord>(MeshCandidateRecordSchema, input, 'candidate');
    return this.transaction(() => {
      const existing = this.getCandidate(parsed.candidateId);
      const now = this.now();
      const candidate = parseStored<MeshCandidateRecord>(
        MeshCandidateRecordSchema,
        {
          ...parsed,
          createdAt: existing?.createdAt ?? parsed.createdAt,
        },
        'candidate',
      );
      const evidenceJson =
        candidate.verificationEvidence !== undefined
          ? toJson(candidate.verificationEvidence)
          : null;
      this.run(
        `INSERT INTO mesh_candidates (
          candidate_id, agent_id, branch_id, spec_version, kernel_language, build_ok,
          verify_ok, anti_cheat_clean, median_latency_us, device_latency_us, speedup_vs_base, ratio_vs_sealed_ref,
          sealed_gen_id, disasm_verdict, verification_evidence_json, parent_candidate_id,
          hypothesis, iteration_layer, fidelity_tier, bottleneck_type, status_tag, notes,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(candidate_id) DO UPDATE SET
          agent_id = excluded.agent_id,
          branch_id = excluded.branch_id,
          spec_version = excluded.spec_version,
          kernel_language = excluded.kernel_language,
          build_ok = excluded.build_ok,
          verify_ok = excluded.verify_ok,
          anti_cheat_clean = excluded.anti_cheat_clean,
          median_latency_us = excluded.median_latency_us,
          device_latency_us = excluded.device_latency_us,
          speedup_vs_base = excluded.speedup_vs_base,
          ratio_vs_sealed_ref = excluded.ratio_vs_sealed_ref,
          sealed_gen_id = excluded.sealed_gen_id,
          disasm_verdict = excluded.disasm_verdict,
          verification_evidence_json = excluded.verification_evidence_json,
          parent_candidate_id = excluded.parent_candidate_id,
          hypothesis = excluded.hypothesis,
          iteration_layer = excluded.iteration_layer,
          fidelity_tier = excluded.fidelity_tier,
          bottleneck_type = excluded.bottleneck_type,
          status_tag = excluded.status_tag,
          notes = excluded.notes,
          updated_at = excluded.updated_at`,
        [
          candidate.candidateId,
          candidate.agentId,
          candidate.branchId,
          candidate.specVersion,
          candidate.kernelLanguage,
          candidate.buildOk ? 1 : 0,
          candidate.verifyOk ? 1 : 0,
          candidate.antiCheatClean ? 1 : 0,
          candidate.medianLatencyUs ?? null,
          candidate.deviceLatencyUs ?? null,
          candidate.speedupVsBase ?? null,
          candidate.ratioVsSealedRef ?? null,
          candidate.sealedGenId ?? null,
          candidate.disasmVerdict ?? null,
          evidenceJson,
          candidate.parentCandidateId ?? null,
          candidate.hypothesis ?? null,
          candidate.iterationLayer ?? null,
          candidate.fidelityTier ?? null,
          candidate.bottleneckType ?? null,
          candidate.statusTag ?? null,
          candidate.notes ?? null,
          candidate.createdAt,
          now,
        ],
      );
      if (options.emitEvent !== false) {
        this.emitEvent({ kind: 'gate.verified', candidate });
      }
      return candidate;
    });
  }

  getCandidate(candidateId: string): MeshCandidateRecord | undefined {
    this.ensureOpen();
    const row = this.getRow('SELECT * FROM mesh_candidates WHERE candidate_id = ?', [candidateId]);
    return row ? this.rowToCandidate(row) : undefined;
  }

  listCandidates(options: ListCandidatesOptions = {}): MeshCandidateRecord[] {
    this.ensureOpen();
    const clauses: string[] = [];
    const params: SqlParam[] = [];
    if (options.specVersion !== undefined) {
      clauses.push('spec_version = ?');
      params.push(options.specVersion);
    }
    if (options.agentId !== undefined) {
      clauses.push('agent_id = ?');
      params.push(options.agentId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.allRows(
      `SELECT * FROM mesh_candidates ${where} ORDER BY created_at ASC, rowid ASC`,
      params,
    ).map((row) => this.rowToCandidate(row));
  }

  getBestCandidate(specVersion?: number): MeshCandidateRecord | undefined {
    const verified = this.listCandidates(
      specVersion !== undefined ? { specVersion } : {},
    ).filter((candidate) => candidate.verifyOk && candidate.antiCheatClean);
    if (verified.length === 0) return undefined;
    const deviceMeasured = verified.filter((candidate) => candidate.deviceLatencyUs !== undefined);
    const useDevice = deviceMeasured.length > 0;
    const pool = useDevice ? deviceMeasured : verified;
    const latencyOf = (candidate: MeshCandidateRecord): number | undefined =>
      useDevice ? candidate.deviceLatencyUs : candidate.medianLatencyUs;
    const sorted = [...pool].sort((a, b) => {
      const aLatency = latencyOf(a);
      const bLatency = latencyOf(b);
      if (aLatency !== undefined && bLatency !== undefined) {
        if (aLatency !== bLatency) return aLatency - bLatency;
      } else if (aLatency !== undefined) {
        return -1;
      } else if (bLatency !== undefined) {
        return 1;
      }
      return a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0;
    });
    return sorted[0];
  }

  markCandidateSealed(
    candidateId: string,
    patch: { sealedGenId: string; disasmVerdict?: MeshCandidateRecord['disasmVerdict'] },
  ): MeshCandidateRecord {
    return this.transaction(() => {
      const existing = this.getCandidate(candidateId);
      if (!existing) {
        throw new MeshNotFoundError(`Mesh candidate "${candidateId}" not found`);
      }
      const next = parseStored<MeshCandidateRecord>(
        MeshCandidateRecordSchema,
        {
          ...existing,
          sealedGenId: patch.sealedGenId,
          ...(patch.disasmVerdict ? { disasmVerdict: patch.disasmVerdict } : {}),
        },
        'candidate',
      );
      this.run(
        'UPDATE mesh_candidates SET sealed_gen_id = ?, disasm_verdict = ?, updated_at = ? WHERE candidate_id = ?',
        [
          next.sealedGenId ?? null,
          next.disasmVerdict ?? null,
          this.now(),
          next.candidateId,
        ],
      );
      this.emitEvent({
        kind: 'gate.sealed',
        candidateId: next.candidateId,
        genId: patch.sealedGenId,
        ...(patch.disasmVerdict ? { disasmVerdict: patch.disasmVerdict } : {}),
      });
      return next;
    });
  }

  /** Partially update a candidate record (lineage, tags, notes, metrics) and emit `gate.verified`. */
  updateCandidate(
    candidateId: string,
    patch: MeshCandidatePatch,
    options: UpdateCandidateOptions = {},
  ): MeshCandidateRecord {
    return this.transaction(() => {
      const existing = this.getCandidate(candidateId);
      if (!existing) {
        throw new MeshNotFoundError(`Mesh candidate "${candidateId}" not found`);
      }
      const merged: Record<string, unknown> = { ...existing };
      const patchKeys: Array<keyof MeshCandidatePatch> = [
        'parentCandidateId',
        'hypothesis',
        'iterationLayer',
        'fidelityTier',
        'bottleneckType',
        'statusTag',
        'notes',
        'buildOk',
        'verifyOk',
        'antiCheatClean',
        'medianLatencyUs',
        'deviceLatencyUs',
        'speedupVsBase',
        'ratioVsSealedRef',
        'sealedGenId',
        'disasmVerdict',
        'verificationEvidence',
      ];
      for (const key of patchKeys) {
        if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
        const value = patch[key];
        if (value === undefined) {
          delete merged[key];
        } else {
          merged[key] = value;
        }
      }
      const next = parseInput<MeshCandidateRecord>(
        MeshCandidateRecordSchema,
        merged,
        'candidate',
      );
      const evidenceJson =
        next.verificationEvidence !== undefined
          ? toJson(next.verificationEvidence)
          : null;
      this.run(
        `UPDATE mesh_candidates SET
          build_ok = ?, verify_ok = ?, anti_cheat_clean = ?, median_latency_us = ?,
          device_latency_us = ?, speedup_vs_base = ?, ratio_vs_sealed_ref = ?, sealed_gen_id = ?, disasm_verdict = ?,
          verification_evidence_json = ?, parent_candidate_id = ?, hypothesis = ?,
          iteration_layer = ?, fidelity_tier = ?, bottleneck_type = ?, status_tag = ?, notes = ?,
          updated_at = ?
        WHERE candidate_id = ?`,
        [
          next.buildOk ? 1 : 0,
          next.verifyOk ? 1 : 0,
          next.antiCheatClean ? 1 : 0,
          next.medianLatencyUs ?? null,
          next.deviceLatencyUs ?? null,
          next.speedupVsBase ?? null,
          next.ratioVsSealedRef ?? null,
          next.sealedGenId ?? null,
          next.disasmVerdict ?? null,
          evidenceJson,
          next.parentCandidateId ?? null,
          next.hypothesis ?? null,
          next.iterationLayer ?? null,
          next.fidelityTier ?? null,
          next.bottleneckType ?? null,
          next.statusTag ?? null,
          next.notes ?? null,
          this.now(),
          next.candidateId,
        ],
      );
      if (options.emitEvent !== false) {
        this.emitEvent({ kind: 'gate.verified', candidate: next });
      }
      return next;
    });
  }

  /**
   * Live stagnation diagnosis for verified candidates of a spec version.
   * `roundsWithoutGain` counts verified attempts since the last substantive latency gain
   * (>= minGainThreshold relative to the previous best); reaching `windowW` marks stagnation.
   */
  getStagnationSummary(options: StagnationSummaryOptions = {}): MeshStagnationSummary {
    this.ensureOpen();
    const windowW = options.windowW ?? 3;
    if (!Number.isInteger(windowW) || windowW < 1) {
      throw new MeshValidationError(
        `stagnationWindowW must be a positive integer, got ${String(options.windowW)}`,
      );
    }
    const minGainThreshold = options.minGainThreshold ?? 0.03;
    if (!Number.isFinite(minGainThreshold) || minGainThreshold < 0) {
      throw new MeshValidationError(
        `minGainThreshold must be a non-negative finite number, got ${String(options.minGainThreshold)}`,
      );
    }
    const latest = this.getLatestSpecVersion();
    const specVersion = options.specVersion ?? latest?.version;
    const verified = this.listCandidates(specVersion !== undefined ? { specVersion } : {}).filter(
      (candidate) => candidate.verifyOk && candidate.antiCheatClean,
    );
    if (verified.length === 0) {
      return {
        ...(specVersion !== undefined ? { specVersion } : {}),
        totalVerified: 0,
        roundsWithoutGain: 0,
        stagnationWindowW: windowW,
        minGainThreshold,
        stagnated: false,
        recommendedAction: 'explore_initial',
      };
    }

    const deviceMeasured = verified.filter((candidate) => candidate.deviceLatencyUs !== undefined);
    const useDevice = deviceMeasured.length > 0;
    const latencyBasis: 'device' | 'host' = useDevice ? 'device' : 'host';
    const sequence = useDevice ? deviceMeasured : verified;
    const latencyOf = (candidate: MeshCandidateRecord): number | undefined =>
      useDevice ? candidate.deviceLatencyUs : candidate.medianLatencyUs;

    let best = sequence[0]!;
    let roundsWithoutGain = 0;
    for (let i = 1; i < sequence.length; i += 1) {
      const candidate = sequence[i]!;
      const prevLatency = latencyOf(best);
      const latency = latencyOf(candidate);
      let gained = false;
      if (latency !== undefined) {
        if (prevLatency === undefined) {
          best = candidate;
          roundsWithoutGain = 0;
          continue;
        }
        const ratio = (prevLatency - latency) / prevLatency;
        if (latency < prevLatency && ratio + 1e-12 >= minGainThreshold) {
          roundsWithoutGain = 0;
          gained = true;
        }
        if (latency <= prevLatency) {
          best = candidate;
        }
      }
      if (!gained) roundsWithoutGain += 1;
    }

    const stagnated = roundsWithoutGain >= windowW;
    const bestSealedOrDelivered =
      best.sealedGenId !== undefined || best.statusTag === 'delivered';
    const recommendedAction: MeshStagnationSummary['recommendedAction'] = !stagnated
      ? 'continue_tune'
      : bestSealedOrDelivered
        ? 'seal_and_promote'
        : 'outer_loop_refactor';
    const bestLatencyUs = latencyOf(best);

    return {
      ...(specVersion !== undefined ? { specVersion } : {}),
      totalVerified: verified.length,
      bestCandidateId: best.candidateId,
      ...(bestLatencyUs !== undefined ? { bestLatencyUs } : {}),
      latencyBasis,
      roundsWithoutGain,
      stagnationWindowW: windowW,
      minGainThreshold,
      stagnated,
      recommendedAction,
    };
  }

  /** Project recent `gate.rag_recorded` events in chronological (eventSeq ascending) order. */
  listRecentRagEvents(options: ListRecentRagEventsOptions = {}): MeshRecentRagEvent[] {
    this.ensureOpen();
    const limit = normalizeLimit(options.limit, 20);
    const rows = this.allRows(
      `SELECT * FROM mesh_events WHERE kind = 'gate.rag_recorded'
       ORDER BY event_seq DESC LIMIT ?`,
      [limit],
    );
    return rows
      .reverse()
      .map((row) => {
        const payload = rowJson(row, 'payload_json');
        if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
          throw new MeshStoreError('CORRUPTED', 'Stored event payload is not an object');
        }
        const event = parseStored<MeshEvent>(
          MeshEventSchema,
          {
            ...(payload as Record<string, unknown>),
            projectId: rowStr(row, 'project_id'),
            eventSeq: rowNum(row, 'event_seq'),
            createdAt: rowStr(row, 'created_at'),
          },
          'event',
        );
        if (event.kind !== 'gate.rag_recorded') {
          throw new MeshStoreError('CORRUPTED', 'Expected a gate.rag_recorded event payload');
        }
        return {
          eventSeq: event.eventSeq,
          collection: event.collection,
          docId: event.docId,
          title: event.title,
          reason: event.reason,
          agentId: event.agentId,
          ...(event.candidateId ? { candidateId: event.candidateId } : {}),
          createdAt: event.createdAt,
        };
      });
  }

  // -------------------------------------------------------------------------
  // Members
  // -------------------------------------------------------------------------

  getMember(agentId: string): ProjectMember | undefined {
    this.ensureOpen();
    const row = this.getRow('SELECT * FROM mesh_members WHERE agent_id = ?', [agentId]);
    return row ? this.rowToMember(row) : undefined;
  }

  listMembers(): ProjectMember[] {
    this.ensureOpen();
    return this.allRows('SELECT * FROM mesh_members ORDER BY created_at ASC, agent_id ASC').map(
      (row) => this.rowToMember(row),
    );
  }

  upsertMember(input: ProjectMemberInput): ProjectMember {
    const parsed = parseInput<ProjectMemberInput>(ProjectMemberInputSchema, input, 'member');
    return this.transaction(() => {
      const existing = this.getMember(parsed.agentId);
      const now = this.now();
      if (!existing) {
        const member = parseStored<ProjectMember>(
          ProjectMemberSchema,
          {
            ...parsed,
            unreadCount: parsed.unreadCount ?? 0,
            createdAt: parsed.createdAt ?? now,
            updatedAt: parsed.updatedAt ?? now,
          },
          'member',
        );
        this.run(
          `INSERT INTO mesh_members (
            agent_id, display_name, role_summary, role_profile, workspace_mode, harness_preset_id,
            model, reasoning_effort, worktree_path, branch_id, state, status_line,
            provider_session_id, permissions_json, parent_agent_id, unread_count, created_at,
            updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            member.agentId,
            member.displayName,
            member.roleSummary,
            member.roleProfile ?? null,
            member.workspaceMode ?? null,
            member.harnessPresetId,
            member.model ?? null,
            member.reasoningEffort ?? null,
            member.worktreePath,
            member.branchId ?? null,
            member.state,
            member.statusLine,
            member.providerSessionId ?? null,
            toJson(member.permissions),
            member.parentAgentId ?? null,
            member.unreadCount,
            member.createdAt,
            member.updatedAt,
          ],
        );
        this.emitEvent({ kind: 'member.added', member });
        return member;
      }

      const member = parseStored<ProjectMember>(
        ProjectMemberSchema,
        {
          ...existing,
          ...parsed,
          unreadCount: parsed.unreadCount ?? existing.unreadCount,
          createdAt: existing.createdAt,
          updatedAt: now,
        },
        'member',
      );
      this.run(
        `UPDATE mesh_members SET
          display_name = ?, role_summary = ?, role_profile = ?, workspace_mode = ?,
          harness_preset_id = ?, model = ?, reasoning_effort = ?, worktree_path = ?, branch_id = ?,
          state = ?, status_line = ?, provider_session_id = ?, permissions_json = ?,
          parent_agent_id = ?, unread_count = ?, updated_at = ?
        WHERE agent_id = ?`,
        [
          member.displayName,
          member.roleSummary,
          member.roleProfile ?? null,
          member.workspaceMode ?? null,
          member.harnessPresetId,
          member.model ?? null,
          member.reasoningEffort ?? null,
          member.worktreePath,
          member.branchId ?? null,
          member.state,
          member.statusLine,
          member.providerSessionId ?? null,
          toJson(member.permissions),
          member.parentAgentId ?? null,
          member.unreadCount,
          member.updatedAt,
          member.agentId,
        ],
      );
      this.emitEvent({ kind: 'member.updated', member, previousState: existing.state });
      return member;
    });
  }

  private patchMember(agentId: string, patch: MeshMemberPatch): ProjectMember {
    return this.transaction(() => {
      const existing = this.requireMember(agentId);
      if (patch.state !== undefined) {
        parseInput(ProjectMemberStateSchema, patch.state, 'member state');
      }
      const next: ProjectMember = {
        ...existing,
        ...(patch.state !== undefined ? { state: patch.state } : {}),
        ...(patch.statusLine !== undefined ? { statusLine: patch.statusLine } : {}),
        ...(patch.providerSessionId !== undefined
          ? { providerSessionId: patch.providerSessionId }
          : {}),
        ...(patch.model !== undefined ? { model: patch.model } : {}),
        ...(patch.reasoningEffort !== undefined ? { reasoningEffort: patch.reasoningEffort } : {}),
        ...(patch.branchId !== undefined ? { branchId: patch.branchId } : {}),
        ...(patch.worktreePath !== undefined ? { worktreePath: patch.worktreePath } : {}),
        updatedAt: this.now(),
      };
      const member = parseStored<ProjectMember>(ProjectMemberSchema, next, 'member');
      this.run(
        `UPDATE mesh_members SET
          state = ?, status_line = ?, provider_session_id = ?, model = ?, reasoning_effort = ?,
          branch_id = ?, worktree_path = ?, updated_at = ?
        WHERE agent_id = ?`,
        [
          member.state,
          member.statusLine,
          member.providerSessionId ?? null,
          member.model ?? null,
          member.reasoningEffort ?? null,
          member.branchId ?? null,
          member.worktreePath,
          member.updatedAt,
          member.agentId,
        ],
      );
      this.emitEvent({ kind: 'member.updated', member, previousState: existing.state });
      return member;
    });
  }

  /**
   * Update mutable member configuration (harness/model/effort/profile/permissions).
   * Switching `harnessPresetId` clears the old provider session; keeping it retains the
   * session. `model` / `reasoningEffort` accept `null` or `''` to clear the override.
   */
  updateMemberConfig(agentId: string, patch: MeshMemberConfigPatch): ProjectMember {
    return this.transaction(() => {
      const existing = this.requireMember(agentId);
      const next: Record<string, unknown> = { ...existing };
      if (patch.harnessPresetId !== undefined) {
        const trimmed = patch.harnessPresetId.trim();
        if (trimmed.length === 0) {
          throw new MeshValidationError('harnessPresetId must be a non-empty string');
        }
        next.harnessPresetId = trimmed;
        if (trimmed !== existing.harnessPresetId) {
          delete next.providerSessionId;
        }
      }
      if (patch.model !== undefined) {
        const trimmed = patch.model === null ? '' : patch.model.trim();
        if (trimmed.length === 0) delete next.model;
        else next.model = trimmed;
      }
      if (patch.reasoningEffort !== undefined) {
        const trimmed = patch.reasoningEffort === null ? '' : patch.reasoningEffort.trim();
        if (trimmed.length === 0) delete next.reasoningEffort;
        else next.reasoningEffort = trimmed;
      }
      if (patch.roleProfile !== undefined) {
        next.roleProfile = parseInput(
          MeshRoleProfileSchema,
          patch.roleProfile,
          'member roleProfile',
        );
      }
      if (patch.workspaceMode !== undefined) {
        next.workspaceMode = parseInput(
          MeshWorkspaceModeSchema,
          patch.workspaceMode,
          'member workspaceMode',
        );
      }
      if (patch.permissions !== undefined) {
        const cleaned = Object.fromEntries(
          Object.entries(patch.permissions).filter(([, value]) => value !== undefined),
        );
        next.permissions = parseInput(
          ProjectMemberPermissionsSchema,
          { ...existing.permissions, ...cleaned },
          'member permissions',
        );
      }
      next.updatedAt = this.now();
      const member = parseStored<ProjectMember>(ProjectMemberSchema, next, 'member');
      this.run(
        `UPDATE mesh_members SET
          harness_preset_id = ?, model = ?, reasoning_effort = ?, role_profile = ?, workspace_mode = ?,
          permissions_json = ?, provider_session_id = ?, updated_at = ?
        WHERE agent_id = ?`,
        [
          member.harnessPresetId,
          member.model ?? null,
          member.reasoningEffort ?? null,
          member.roleProfile ?? null,
          member.workspaceMode ?? null,
          toJson(member.permissions),
          member.providerSessionId ?? null,
          member.updatedAt,
          member.agentId,
        ],
      );
      this.emitEvent({ kind: 'member.updated', member, previousState: existing.state });
      return member;
    });
  }

  updateMemberState(
    agentId: string,
    state: ProjectMemberState,
    options: UpdateMemberStateOptions = {},
  ): ProjectMember {
    return this.patchMember(agentId, {
      state,
      ...(options.statusLine !== undefined ? { statusLine: options.statusLine } : {}),
      ...(options.providerSessionId !== undefined
        ? { providerSessionId: options.providerSessionId }
        : {}),
    });
  }

  updateMemberStatusLine(agentId: string, statusLine: string): ProjectMember {
    return this.patchMember(agentId, { statusLine });
  }

  setMemberProviderSession(agentId: string, providerSessionId: string): ProjectMember {
    return this.patchMember(agentId, { providerSessionId });
  }

  removeMember(agentId: string): boolean {
    return this.transaction(() => {
      const existing = this.getMember(agentId);
      if (!existing) return false;
      this.run('DELETE FROM mesh_members WHERE agent_id = ?', [agentId]);
      this.emitEvent({ kind: 'member.removed', agentId });
      return true;
    });
  }

  private requireMember(agentId: string): ProjectMember {
    const member = this.getMember(agentId);
    if (!member) {
      throw new MeshNotFoundError(`Mesh member "@${agentId}" not found`);
    }
    return member;
  }

  // -------------------------------------------------------------------------
  // Messages & deliveries
  // -------------------------------------------------------------------------

  postMessage(input: MeshPostMessageInput): PostMessageResult {
    const parsed = parseInput<MeshPostMessageInput>(MeshPostMessageInputSchema, input, 'message');
    if (parsed.fromAgentId !== 'user' && parsed.fromAgentId !== 'system') {
      const sender = this.getMember(parsed.fromAgentId);
      if (!sender) {
        throw new MeshValidationError(`Unknown sender "@${parsed.fromAgentId}"`);
      }
    }

    return this.transaction(() => {
      const members = this.listMembers();
      const knownIds = members.map((member) => member.agentId);
      const activeTargetIds = members
        .filter((member) => member.state !== 'stopped' && member.agentId !== parsed.fromAgentId)
        .map((member) => member.agentId);
      const mentions = extractMentions(parsed.body, knownIds);
      const targets: string[] = [];
      const seen = new Set<string>();
      const addTarget = (target: string): void => {
        if (seen.has(target)) return;
        seen.add(target);
        targets.push(target);
      };

      if (parsed.channel === 'board') {
        for (const mention of mentions) {
          if (mention === 'all') {
            for (const id of activeTargetIds) addTarget(id);
          } else if (mention === 'user') {
            addTarget('user');
          } else if (mention !== parsed.fromAgentId && knownIds.includes(mention)) {
            addTarget(mention);
          }
        }
        if (
          parsed.fromAgentId === 'user' &&
          mentions.length === 0 &&
          members.some((member) => member.agentId === 'coordinator' && member.state !== 'stopped')
        ) {
          addTarget('coordinator');
        }
      } else {
        const rawTargets = parsed.to ?? [];
        if (rawTargets.length === 0) {
          throw new MeshValidationError('Direct message requires at least one recipient in "to"');
        }
        for (const raw of rawTargets) {
          const token = raw.startsWith('@') ? raw.slice(1) : raw;
          if (token === 'user') {
            addTarget('user');
          } else if (token === 'all') {
            for (const id of activeTargetIds) addTarget(id);
          } else if (token === parsed.fromAgentId) {
            continue;
          } else if (knownIds.includes(token)) {
            addTarget(token);
          } else {
            throw new MeshValidationError(`Unknown direct message recipient "${raw}"`);
          }
        }
        if (targets.length === 0) {
          throw new MeshValidationError('Direct message has no valid recipients');
        }
      }

      let parent: MeshMessage | undefined;
      if (parsed.replyToMessageId) {
        parent = this.getMessage(parsed.replyToMessageId);
        if (!parent) {
          throw new MeshNotFoundError(`Reply target message "${parsed.replyToMessageId}" not found`);
        }
      }

      let hopCount = parsed.hopCount ?? 0;
      if (parsed.fromAgentId === 'user' || parsed.fromAgentId === 'system') {
        hopCount = 0;
      } else if (parsed.hopCount === undefined && parent) {
        hopCount = parent.hopCount + 1;
      }

      const threadId = parsed.threadId ?? parent?.threadId ?? parsed.replyToMessageId;
      const messageId = this.idFactory('msg');
      const createdAt = this.now();
      const inserted = this.run(
        `INSERT INTO mesh_messages (
          message_id, project_id, channel, from_agent_id, to_json, mentions_json, subject, body,
          refs_json, thread_id, reply_to_message_id, hop_count, requires_human_reply, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          messageId,
          this.projectId,
          parsed.channel,
          parsed.fromAgentId,
          toJson(targets),
          toJson(mentions),
          parsed.subject ?? null,
          parsed.body,
          toJson(parsed.refs ?? []),
          threadId ?? null,
          parsed.replyToMessageId ?? null,
          hopCount,
          parsed.requiresHumanReply === undefined ? null : parsed.requiresHumanReply ? 1 : 0,
          createdAt,
        ],
      );
      const seq = inserted.lastInsertRowid;

      const deliveries: MeshDelivery[] = [];
      for (const target of targets) {
        const deliveryId = this.idFactory('dlv');
        const status = target === 'user' ? 'delivered' : 'pending';
        const deliveredAt = target === 'user' ? createdAt : null;
        this.run(
          `INSERT INTO mesh_deliveries (delivery_id, message_id, agent_id, status, created_at, delivered_at, acked_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL)`,
          [deliveryId, messageId, target, status, createdAt, deliveredAt],
        );
        if (target !== 'user') {
          this.run(
            'UPDATE mesh_members SET unread_count = unread_count + 1 WHERE agent_id = ?',
            [target],
          );
        }
        deliveries.push(
          parseStored<MeshDelivery>(
            MeshDeliverySchema,
            {
              deliveryId,
              messageId,
              agentId: target,
              status,
              createdAt,
              ...(deliveredAt ? { deliveredAt } : {}),
            },
            'delivery',
          ),
        );
      }

      const message = parseStored<MeshMessage>(
        MeshMessageSchema,
        {
          messageId,
          seq,
          projectId: this.projectId,
          channel: parsed.channel,
          fromAgentId: parsed.fromAgentId,
          toAgentIds: targets,
          mentions,
          subject: parsed.subject,
          body: parsed.body,
          refs: parsed.refs ?? [],
          threadId,
          replyToMessageId: parsed.replyToMessageId,
          hopCount,
          requiresHumanReply: parsed.requiresHumanReply,
          createdAt,
        },
        'message',
      );
      this.emitEvent({ kind: 'message.posted', message, deliveries });
      return { message, deliveries };
    });
  }

  getMessage(messageId: string): MeshMessage | undefined {
    this.ensureOpen();
    const row = this.getRow('SELECT * FROM mesh_messages WHERE message_id = ?', [messageId]);
    return row ? this.rowToMessage(row) : undefined;
  }

  /** Read-only message listing; never mutates deliveries or unread counts. */
  listMessages(options: MeshListMessagesOptions = {}): MeshMessage[] {
    this.ensureOpen();
    const limit = normalizeLimit(options.limit);
    const afterSeq = options.afterSeq ?? 0;
    const clauses = ['seq > ?'];
    const params: SqlParam[] = [afterSeq];
    if (options.channel) {
      clauses.push('channel = ?');
      params.push(options.channel);
    }
    const rows = this.allRows(
      `SELECT * FROM mesh_messages WHERE ${clauses.join(' AND ')} ORDER BY seq ASC`,
      params,
    );
    let messages = rows.map((row) => this.rowToMessage(row));
    if (options.participantAgentId) {
      const participant = options.participantAgentId;
      messages = messages.filter(
        (message) =>
          message.fromAgentId === participant || message.toAgentIds.includes(participant),
      );
    }
    return messages.slice(0, limit);
  }

  /** Read-only inbox (all messages delivered to an agent regardless of ack status). */
  listInboxForMember(agentId: string, options: MeshListInboxOptions = {}): MeshMessage[] {
    this.ensureOpen();
    const limit = normalizeLimit(options.limit);
    const afterSeq = options.afterSeq ?? 0;
    const rows = this.allRows(
      `SELECT m.* FROM mesh_messages m
       JOIN mesh_deliveries d ON d.message_id = m.message_id
       WHERE d.agent_id = ? AND m.seq > ?
       ORDER BY m.seq ASC LIMIT ?`,
      [agentId, afterSeq, limit],
    );
    return rows.map((row) => this.rowToMessage(row));
  }

  /** Read-only unread messages (delivery status pending or delivered; never acks). */
  listUnreadForMember(agentId: string): MeshMessage[] {
    this.ensureOpen();
    const rows = this.allRows(
      `SELECT m.* FROM mesh_messages m
       JOIN mesh_deliveries d ON d.message_id = m.message_id
       WHERE d.agent_id = ? AND d.status IN ('pending', 'delivered')
       ORDER BY m.seq ASC`,
      [agentId],
    );
    return rows.map((row) => this.rowToMessage(row));
  }

  listDeliveriesForMember(agentId: string): MeshDelivery[] {
    this.ensureOpen();
    const rows = this.allRows(
      'SELECT * FROM mesh_deliveries WHERE agent_id = ? ORDER BY rowid ASC',
      [agentId],
    );
    return rows.map((row) => this.rowToDelivery(row));
  }

  markDeliveriesDelivered(agentId: string, messageIds: readonly string[]): number {
    if (messageIds.length === 0) return 0;
    return this.transaction(() => {
      const placeholders = messageIds.map(() => '?').join(',');
      const result = this.run(
        `UPDATE mesh_deliveries SET status = 'delivered', delivered_at = ?
         WHERE agent_id = ? AND status = 'pending' AND message_id IN (${placeholders})`,
        [this.now(), agentId, ...messageIds],
      );
      return result.changes;
    });
  }

  markDeliveriesAcked(agentId: string, messageIds: readonly string[]): number {
    if (messageIds.length === 0) return 0;
    return this.transaction(() => {
      const placeholders = messageIds.map(() => '?').join(',');
      const pendingRows = this.allRows(
        `SELECT message_id FROM mesh_deliveries
         WHERE agent_id = ? AND status IN ('pending', 'delivered') AND message_id IN (${placeholders})`,
        [agentId, ...messageIds],
      );
      if (pendingRows.length === 0) return 0;
      const now = this.now();
      const update = this.run(
        `UPDATE mesh_deliveries SET status = 'acked', acked_at = ?
         WHERE agent_id = ? AND status IN ('pending', 'delivered') AND message_id IN (${placeholders})`,
        [now, agentId, ...messageIds],
      );
      if (update.changes > 0) {
        this.run(
          `UPDATE mesh_members
           SET unread_count = MAX(0, unread_count - ?)
           WHERE agent_id = ?`,
          [update.changes, agentId],
        );
      }
      return update.changes;
    });
  }

  // -------------------------------------------------------------------------
  // Router state
  // -------------------------------------------------------------------------

  getRouterState(): MeshRouterConfig {
    this.ensureOpen();
    const row = this.getRow('SELECT * FROM mesh_state WHERE id = 1');
    if (!row) {
      return parseStored<MeshRouterConfig>(
        MeshRouterConfigSchema,
        { paused: false, maxConcurrentAgents: 4, maxAutoHops: 16 },
        'router state',
      );
    }
    return parseStored<MeshRouterConfig>(
      MeshRouterConfigSchema,
      {
        paused: rowBool(row, 'paused'),
        maxConcurrentAgents: rowNum(row, 'max_concurrent_agents'),
        maxAutoHops: rowNum(row, 'max_auto_hops'),
      },
      'router state',
    );
  }

  setRouterPaused(paused: boolean, reason?: string): MeshRouterConfig {
    return this.transaction(() => {
      const current = this.getRouterState();
      if (current.paused === paused) return current;
      this.run('UPDATE mesh_state SET paused = ? WHERE id = 1', [paused ? 1 : 0]);
      if (paused) {
        this.emitEvent({
          kind: 'router.paused',
          ...(reason !== undefined && reason.length > 0 ? { reason } : {}),
        });
      } else {
        this.emitEvent({ kind: 'router.resumed' });
      }
      return this.getRouterState();
    });
  }

  updateRouterLimits(
    limits: Partial<Pick<MeshRouterConfig, 'maxConcurrentAgents' | 'maxAutoHops'>>,
  ): MeshRouterConfig {
    return this.transaction(() => {
      const current = this.getRouterState();
      const maxConcurrentAgents = limits.maxConcurrentAgents ?? current.maxConcurrentAgents;
      const maxAutoHops = limits.maxAutoHops ?? current.maxAutoHops;
      if (!Number.isInteger(maxConcurrentAgents) || maxConcurrentAgents < 1) {
        throw new MeshValidationError('maxConcurrentAgents must be a positive integer');
      }
      if (!Number.isInteger(maxAutoHops) || maxAutoHops < 1) {
        throw new MeshValidationError('maxAutoHops must be a positive integer');
      }
      this.run(
        'UPDATE mesh_state SET max_concurrent_agents = ?, max_auto_hops = ? WHERE id = 1',
        [maxConcurrentAgents, maxAutoHops],
      );
      return this.getRouterState();
    });
  }

  getNextSeq(): number {
    this.ensureOpen();
    const row = this.getRow('SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM mesh_messages');
    return row ? rowNum(row, 'next_seq') : 1;
  }

  getNextEventSeq(): number {
    this.ensureOpen();
    const row = this.getRow('SELECT COALESCE(MAX(event_seq), 0) + 1 AS next_seq FROM mesh_events');
    return row ? rowNum(row, 'next_seq') : 1;
  }
}
