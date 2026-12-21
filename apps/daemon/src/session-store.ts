import fs from 'node:fs/promises';
import path from 'node:path';
import {
  buildNativeResumeCommand,
  getBuiltinPreset,
  HarnessSessionRegistry,
  resolveRuntimeProfile,
  type ManagedSessionRecord,
} from '@multiops/agent-harness';
import {
  CoordinatorBriefingSchema,
  ProtocolDriverTypeSchema,
  StandardAgentEventSchema,
  TaskMetaSchema,
  type ProtocolDriverType,
  type RoleHarnessBinding,
  type RuntimeProfile,
  type StandardAgentEvent,
  type TaskMeta,
} from '@multiops/contracts';
import {
  appendJsonlLine,
  readJsonFile,
  readJsonlFile,
  writeJsonAtomic,
} from '@multiops/workspace-manager';
import { z } from 'zod';
import {
  discoverNativeTaskSessions,
  readNativeProviderTranscript,
  type DiscoveredNativeTaskSession,
  type NativeTaskDiscoveryOptions,
  type NativeTranscriptOptions,
} from './native-transcript.js';

export const SessionTranscriptKindSchema = z.enum([
  'user_message',
  'thinking',
  'assistant_text',
  'tool_started',
  'tool_finished',
  'runtime_request',
  'status',
  'usage',
]);

export type SessionTranscriptKind = z.infer<typeof SessionTranscriptKindSchema>;

export const SessionTranscriptEntrySchema = z.object({
  index: z.number().int().positive(),
  dispatchId: z.string().min(1),
  taskId: z.string().min(1).optional(),
  role: z.string().min(1),
  timestamp: z.string(),
  kind: SessionTranscriptKindSchema,
  content: z.string().optional(),
  meta: z.record(z.unknown()).optional(),
});

export type SessionTranscriptEntry = z.infer<typeof SessionTranscriptEntrySchema>;

export interface TaskTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
}

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

const PersistedSessionRecordSchema = z.object({
  dispatchId: z.string().min(1),
  parentDispatchId: z.string().min(1).optional(),
  taskId: z.string().min(1).optional(),
  branchId: z.string().min(1).optional(),
  role: z.string().min(1),
  instanceId: z.string().min(1),
  presetId: z.string().min(1),
  protocolDriver: ProtocolDriverTypeSchema,
  workingDirectory: z.string().min(1),
  providerSessionId: z.string().min(1).optional(),
  ownershipState: z.enum(['managed_running', 'managed_idle', 'handed_off_to_user', 'closed']),
  nativeResumeCommand: z.string().min(1).optional(),
  nativeResumeEnv: z.record(z.string()).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const PersistedSessionsDocumentSchema = z.union([
  z.object({
    schemaVersion: z.string().optional(),
    taskId: z.string().min(1).optional(),
    updatedAt: z.string().optional(),
    sessions: z.array(PersistedSessionRecordSchema),
  }),
  z.array(PersistedSessionRecordSchema),
]);

export interface AppendTranscriptInput {
  dispatchId: string;
  taskId?: string;
  role: string;
  timestamp?: string;
  kind: SessionTranscriptKind;
  content?: string;
  meta?: Record<string, unknown>;
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === 'object' && err !== null && 'code' in err;
}

function sanitizeFilenameToken(value: string): string {
  const cleaned = value.replace(/[\\/:*?"<>|\0]/g, '_').replace(/\.\./g, '_');
  return cleaned.length > 0 ? cleaned : 'session';
}

export function summarizeEnvelopeUserMessage(perTurnPrompt: string, maxChars = 2000): string {
  const trimmed = perTurnPrompt.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `${trimmed.slice(0, maxChars)}\n... [truncated ${trimmed.length - maxChars} chars]`;
}

export function standardEventToTranscriptPayload(event: StandardAgentEvent): {
  kind: SessionTranscriptKind;
  content?: string;
  meta: Record<string, unknown>;
} {
  switch (event.type) {
    case 'session.started':
      return {
        kind: 'status',
        content: `Session started (${event.providerSessionId})`,
        meta: {
          eventType: event.type,
          providerSessionId: event.providerSessionId,
          ...(event.pid !== undefined ? { pid: event.pid } : {}),
        },
      };
    case 'thinking.delta':
      return {
        kind: 'thinking',
        content: event.text,
        meta: { eventType: event.type },
      };
    case 'text.delta':
      return {
        kind: 'assistant_text',
        content: event.text,
        meta: { eventType: event.type },
      };
    case 'tool.started':
      return {
        kind: 'tool_started',
        content: event.argsSummary ? `${event.toolName}(${event.argsSummary})` : event.toolName,
        meta: {
          eventType: event.type,
          callId: event.callId,
          toolName: event.toolName,
          argsSummary: event.argsSummary,
        },
      };
    case 'tool.finished':
      return {
        kind: 'tool_finished',
        content: event.resultSummary,
        meta: {
          eventType: event.type,
          callId: event.callId,
          ok: event.ok,
          resultSummary: event.resultSummary,
          durationMs: event.durationMs,
        },
      };
    case 'runtime.request':
      return {
        kind: 'runtime_request',
        content:
          typeof event.payload === 'string'
            ? event.payload
            : JSON.stringify(event.payload),
        meta: {
          eventType: event.type,
          requestId: event.requestId,
          requestKind: event.kind,
          payload: event.payload,
        },
      };
    case 'usage.updated':
      return {
        kind: 'usage',
        content: `Tokens: input=${event.inputTokens}, output=${event.outputTokens}${
          event.cachedTokens !== undefined ? `, cached=${event.cachedTokens}` : ''
        }`,
        meta: {
          eventType: event.type,
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
          ...(event.cachedTokens !== undefined ? { cachedTokens: event.cachedTokens } : {}),
        },
      };
    case 'turn.terminal':
      return {
        kind: 'status',
        content: `Turn ${event.status}${event.errorCode ? ` (${event.errorCode})` : ''}`,
        meta: {
          eventType: event.type,
          status: event.status,
          ...(event.errorCode !== undefined ? { errorCode: event.errorCode } : {}),
        },
      };
  }
}

/**
 * Disk-backed persistence for per-task ManagedSessionRecord indexes (`tasks/<taskId>/sessions.json`)
 * and per-dispatch real-time transcripts (`tasks/<taskId>/sessions/<dispatchId>.jsonl`).
 */
export class SessionStore {
  readonly homeDir: string;
  private readonly nextIndexByDispatch = new Map<string, number>();
  private readonly dispatchLocks = new Map<string, Promise<void>>();
  private readonly taskSessionLocks = new Map<string, Promise<void>>();

  constructor(homeDir: string) {
    this.homeDir = path.resolve(homeDir);
  }

  getTaskSessionsIndexPath(taskId: string): string {
    return path.join(this.homeDir, 'tasks', sanitizeFilenameToken(taskId), 'sessions.json');
  }

  getTranscriptPath(taskId: string | undefined, dispatchId: string): string {
    const safeDispatch = sanitizeFilenameToken(dispatchId);
    if (taskId) {
      return path.join(
        this.homeDir,
        'tasks',
        sanitizeFilenameToken(taskId),
        'sessions',
        `${safeDispatch}.jsonl`,
      );
    }
    return path.join(this.homeDir, 'sessions', `${safeDispatch}.jsonl`);
  }

  private async withDispatchLock<T>(dispatchId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.dispatchLocks.get(dispatchId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.dispatchLocks.set(dispatchId, settled);
    try {
      return await next;
    } finally {
      if (this.dispatchLocks.get(dispatchId) === settled) {
        this.dispatchLocks.delete(dispatchId);
      }
    }
  }

  private async withTaskSessionLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.taskSessionLocks.get(taskId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.taskSessionLocks.set(taskId, settled);
    try {
      return await next;
    } finally {
      if (this.taskSessionLocks.get(taskId) === settled) {
        this.taskSessionLocks.delete(taskId);
      }
    }
  }

  async persistTaskSessions(
    taskId: string,
    sessions: readonly ManagedSessionRecord[],
  ): Promise<void> {
    const targetPath = this.getTaskSessionsIndexPath(taskId);
    await this.withTaskSessionLock(taskId, async () => {
      const sorted = [...sessions].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      await writeJsonAtomic(targetPath, {
        schemaVersion: '1.0',
        taskId,
        updatedAt: new Date().toISOString(),
        sessions: sorted,
      });
    });
  }

  async appendTranscriptEntry(input: AppendTranscriptInput): Promise<SessionTranscriptEntry> {
    const filePath = this.getTranscriptPath(input.taskId, input.dispatchId);
    return this.withDispatchLock(input.dispatchId, async () => {
      let nextIndex = this.nextIndexByDispatch.get(input.dispatchId);
      if (nextIndex === undefined) {
        const existing = await readJsonlFile(filePath, SessionTranscriptEntrySchema, {
          allowMissing: true,
        });
        const maxIndex = existing.reduce((max, item) => (item.index > max ? item.index : max), 0);
        nextIndex = maxIndex + 1;
      }

      const entry = SessionTranscriptEntrySchema.parse({
        index: nextIndex,
        dispatchId: input.dispatchId,
        ...(input.taskId ? { taskId: input.taskId } : {}),
        role: input.role,
        timestamp: input.timestamp ?? new Date().toISOString(),
        kind: input.kind,
        ...(input.content !== undefined ? { content: input.content } : {}),
        ...(input.meta !== undefined ? { meta: input.meta } : {}),
      });

      await appendJsonlLine(filePath, entry);
      this.nextIndexByDispatch.set(input.dispatchId, nextIndex + 1);
      return entry;
    });
  }

  async aggregateTaskTokenUsage(taskId: string): Promise<TaskTokenUsage> {
    const sessionsDir = path.join(
      this.homeDir,
      'tasks',
      sanitizeFilenameToken(taskId),
      'sessions',
    );
    let entries: Array<{ isFile(): boolean; name: string }>;
    try {
      entries = await fs.readdir(sessionsDir, { withFileTypes: true });
    } catch {
      return { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0 };
    }

    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      let transcriptEntries: SessionTranscriptEntry[];
      try {
        transcriptEntries = await readJsonlFile(
          path.join(sessionsDir, entry.name),
          SessionTranscriptEntrySchema,
          { allowMissing: true },
        );
      } catch {
        continue;
      }
      for (const item of transcriptEntries) {
        if (item.kind !== 'usage') continue;
        inputTokens += nonNegativeInt(item.meta?.inputTokens);
        outputTokens += nonNegativeInt(item.meta?.outputTokens);
        cachedTokens += nonNegativeInt(item.meta?.cachedTokens);
      }
    }
    return {
      inputTokens,
      outputTokens,
      cachedTokens,
      totalTokens: inputTokens + outputTokens,
    };
  }

  async readTranscript(
    taskId: string | undefined,
    dispatchId: string,
    afterIndex = 0,
    opts?: {
      session?: ManagedSessionRecord;
      nativeOpts?: NativeTranscriptOptions;
    },
  ): Promise<SessionTranscriptEntry[]> {
    const resolvedPath = await this.resolveExistingTranscriptPath(taskId, dispatchId);
    let entries = resolvedPath
      ? await readJsonlFile(resolvedPath, SessionTranscriptEntrySchema, {
          allowMissing: true,
        })
      : [];
    entries.sort((a, b) => a.index - b.index);

    const hasBackfilledEntries = entries.some((e) => e.meta?.backfilledFrom !== undefined);
    const hasRichLocalEntries = entries.some(
      (e) => !e.meta?.backfilledFrom && (e.kind === 'user_message' || e.kind === 'tool_started'),
    );

    if (
      opts?.session?.providerSessionId &&
      (entries.length === 0 || hasBackfilledEntries || !hasRichLocalEntries)
    ) {
      const nativeEntries = await readNativeProviderTranscript(opts.session, opts.nativeOpts);
      const nativeIsRicher =
        nativeEntries.length > 0 &&
        (entries.length === 0 ||
          nativeEntries.length > entries.length ||
          nativeEntries.some((e) => e.kind === 'tool_started' || e.kind === 'user_message'));

      if (nativeIsRicher) {
        const followUps = entries.filter(
          (e) => !e.meta?.backfilledFrom && (hasBackfilledEntries || e.meta?.source === 'in_page'),
        );
        if (followUps.length > 0) {
          const baseLen = nativeEntries.length;
          entries = [
            ...nativeEntries,
            ...followUps.map((entry, idx) => ({
              ...entry,
              index: baseLen + idx + 1,
            })),
          ];
        } else {
          entries = nativeEntries;
        }
      }
    }

    if (afterIndex > 0) {
      return entries.filter((e) => e.index > afterIndex);
    }
    return entries;
  }

  private async resolveExistingTranscriptPath(
    taskId: string | undefined,
    dispatchId: string,
  ): Promise<string | undefined> {
    const directPath = this.getTranscriptPath(taskId, dispatchId);
    try {
      await fs.access(directPath);
      return directPath;
    } catch {
      if (taskId) {
        return undefined;
      }
    }

    const tasksDir = path.join(this.homeDir, 'tasks');
    try {
      const entries = await fs.readdir(tasksDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const candidate = this.getTranscriptPath(entry.name, dispatchId);
        try {
          await fs.access(candidate);
          return candidate;
        } catch {
          // continue searching
        }
      }
    } catch {
      // ignore missing tasks dir
    }
    return undefined;
  }

  /**
   * Restore persisted sessions across all `tasks/*` directories into `sessionRegistry`.
   * For historical tasks lacking `sessions.json`, gently backfills visible summaries from
   * `events.jsonl` or `e2e_summary.json` without failing if missing or incomplete.
   */
  async restoreAllSessions(
    sessionRegistry: HarnessSessionRegistry,
    customProfiles: readonly RuntimeProfile[] = [],
    nativeDiscoveryOpts?: NativeTaskDiscoveryOptions,
  ): Promise<ManagedSessionRecord[]> {
    const tasksDir = path.join(this.homeDir, 'tasks');
    let dirEntries;
    try {
      dirEntries = await fs.readdir(tasksDir, { withFileTypes: true });
    } catch (err) {
      if (isErrnoException(err) && err.code === 'ENOENT') {
        return [];
      }
      throw err;
    }

    const restored: ManagedSessionRecord[] = [];
    for (const dirEntry of dirEntries) {
      if (!dirEntry.isDirectory()) {
        continue;
      }
      const taskId = dirEntry.name;
      const sessionsFile = this.getTaskSessionsIndexPath(taskId);
      let loadedFromDisk = false;

      try {
        const rawDoc = await readJsonFile(sessionsFile, PersistedSessionsDocumentSchema);
        const records = Array.isArray(rawDoc) ? rawDoc : rawDoc.sessions;
        let normalizedAny = false;
        const normalizedRecords: ManagedSessionRecord[] = [];

        for (const rec of records) {
          const normalized: ManagedSessionRecord =
            rec.ownershipState === 'managed_running'
              ? {
                  ...rec,
                  ownershipState: 'managed_idle',
                  updatedAt: new Date().toISOString(),
                }
              : { ...rec };
          if (normalized.ownershipState !== rec.ownershipState) {
            normalizedAny = true;
          }
          normalizedRecords.push(normalized);
        }

        const reconciled = await this.reconcileNativeTaskSessions(
          taskId,
          normalizedRecords,
          customProfiles,
          nativeDiscoveryOpts,
        ).catch(() => ({ records: normalizedRecords, changed: false }));

        if (normalizedAny || reconciled.changed) {
          await this.persistTaskSessions(taskId, reconciled.records).catch(() => undefined);
        }

        for (const rec of reconciled.records) {
          restored.push(sessionRegistry.restore(rec));
        }
        loadedFromDisk = true;
      } catch (err) {
        if (!isErrnoException(err) || err.code !== 'ENOENT') {
          // Corrupt or unreadable sessions.json: fall back gently without failing startup.
        }
      }

      if (!loadedFromDisk) {
        const backfilled = await this.tryBackfillLegacyTaskSessions(
          taskId,
          sessionRegistry,
          customProfiles,
          nativeDiscoveryOpts,
        ).catch(() => []);
        restored.push(...backfilled);
      }
    }

    return restored;
  }

  private async loadTaskRoleResolver(
    taskDir: string,
    customProfiles: readonly RuntimeProfile[],
  ): Promise<{
    taskMeta: TaskMeta | undefined;
    resolveRoleBinding: (role: string) => {
      instanceId: string;
      presetId: string;
      protocolDriver: ProtocolDriverType;
      profile?: RuntimeProfile;
    };
  }> {
    const taskMetaPath = path.join(taskDir, 'task.json');
    let taskMeta: TaskMeta | undefined;
    try {
      taskMeta = await readJsonFile(taskMetaPath, TaskMetaSchema);
    } catch {
      taskMeta = undefined;
    }

    const resolveRoleBinding = (
      role: string,
    ): {
      instanceId: string;
      presetId: string;
      protocolDriver: ProtocolDriverType;
      profile?: RuntimeProfile;
    } => {
      const binding: RoleHarnessBinding | undefined = taskMeta?.config.roleBindings.find(
        (b) => b.role === role,
      );
      if (binding) {
        try {
          const profile = resolveRuntimeProfile(binding, customProfiles);
          return {
            instanceId: binding.instanceId,
            presetId: profile.profileId,
            protocolDriver: profile.protocolDriver,
            profile,
          };
        } catch {
          // fall through
        }
      }
      const fallbackPreset = getBuiltinPreset('codex-exec');
      return {
        instanceId: binding?.instanceId ?? `${role}-legacy`,
        presetId: binding?.presetId ?? fallbackPreset?.profileId ?? 'codex-exec',
        protocolDriver: binding?.protocolDriver ?? fallbackPreset?.protocolDriver ?? 'jsonl-cli',
        profile: fallbackPreset,
      };
    };

    return { taskMeta, resolveRoleBinding };
  }

  async reconcileNativeTaskSessions(
    taskId: string,
    existingRecords: ManagedSessionRecord[],
    customProfiles: readonly RuntimeProfile[] = [],
    nativeDiscoveryOpts?: NativeTaskDiscoveryOptions,
  ): Promise<{ records: ManagedSessionRecord[]; changed: boolean }> {
    const discovered = await discoverNativeTaskSessions(taskId, nativeDiscoveryOpts);
    if (discovered.length === 0) {
      return { records: existingRecords, changed: false };
    }

    const taskDir = path.join(this.homeDir, 'tasks', sanitizeFilenameToken(taskId));
    const { resolveRoleBinding } = await this.loadTaskRoleResolver(taskDir, customProfiles);
    const records = existingRecords.map((r) => ({ ...r }));
    let changed = false;

    const usedProviderIds = new Set<string>();
    const usedDispatchIds = new Set<string>();
    for (const rec of records) {
      usedDispatchIds.add(rec.dispatchId);
      if (rec.providerSessionId) {
        usedProviderIds.add(rec.providerSessionId);
      }
    }

    const bucketKey = (role: string, branchId?: string): string => `${role}::${branchId ?? ''}`;

    const unlinkedByBucket = new Map<string, ManagedSessionRecord[]>();
    for (const rec of records) {
      if (rec.providerSessionId) continue;
      const key = bucketKey(rec.role, rec.branchId);
      const list = unlinkedByBucket.get(key) ?? [];
      list.push(rec);
      unlinkedByBucket.set(key, list);
    }

    const candidatesByBucket = new Map<string, DiscoveredNativeTaskSession[]>();
    for (const cand of discovered) {
      if (usedProviderIds.has(cand.providerSessionId)) continue;
      const key = bucketKey(cand.role, cand.branchId);
      const list = candidatesByBucket.get(key) ?? [];
      list.push(cand);
      candidatesByBucket.set(key, list);
    }

    for (const [key, unlinked] of unlinkedByBucket.entries()) {
      const cands = candidatesByBucket.get(key);
      if (!cands || cands.length === 0) continue;

      unlinked.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      cands.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

      const buildResumeForNative = (
        profile: RuntimeProfile | undefined,
        provider: 'codex' | 'claude',
        providerSessionId: string,
        workingDirectory: string,
      ) => {
        const effectiveProfile =
          profile && profile.resumeStrategy?.mode !== 'none'
            ? profile
            : getBuiltinPreset(provider === 'codex' ? 'codex' : 'claude-code') ?? profile;
        return effectiveProfile
          ? buildNativeResumeCommand(effectiveProfile, providerSessionId, workingDirectory)
          : undefined;
      };

      const applyMatch = (rec: ManagedSessionRecord, cand: DiscoveredNativeTaskSession): void => {
        const targetWorkDir = cand.relativeSubdir
          ? path.join(taskDir, ...cand.relativeSubdir.split('/'))
          : taskDir;
        rec.providerSessionId = cand.providerSessionId;
        rec.workingDirectory = targetWorkDir;

        const nativePresetId = cand.provider === 'codex' ? 'codex-exec' : 'claude-code';
        const profile =
          getBuiltinPreset(rec.presetId) ??
          getBuiltinPreset(nativePresetId) ??
          resolveRoleBinding(rec.role).profile;
        const cmd = buildResumeForNative(
          profile,
          cand.provider,
          cand.providerSessionId,
          targetWorkDir,
        );
        if (cmd) {
          rec.nativeResumeCommand = cmd.command;
          if (Object.keys(cmd.env).length > 0) {
            rec.nativeResumeEnv = cmd.env;
          }
        }
        usedProviderIds.add(cand.providerSessionId);
        changed = true;
      };

      if (unlinked.length === cands.length) {
        for (let i = 0; i < unlinked.length; i += 1) {
          applyMatch(unlinked[i]!, cands[i]!);
        }
      } else {
        const remaining = [...cands];
        for (const rec of unlinked) {
          if (remaining.length === 0) break;
          const recMs = Date.parse(rec.createdAt);
          let bestIdx = 0;
          if (!Number.isNaN(recMs)) {
            let bestDiff = Infinity;
            for (let i = 0; i < remaining.length; i += 1) {
              const candMs = Date.parse(remaining[i]!.createdAt);
              const diff = Number.isNaN(candMs) ? Infinity : Math.abs(candMs - recMs);
              if (diff < bestDiff) {
                bestDiff = diff;
                bestIdx = i;
              }
            }
          }
          const [matched] = remaining.splice(bestIdx, 1);
          if (matched) {
            applyMatch(rec, matched);
          }
        }
      }
    }

    for (const cand of discovered) {
      if (usedProviderIds.has(cand.providerSessionId)) {
        continue;
      }

      let dispatchId = `native-${cand.role}-${cand.providerSessionId.slice(0, 8)}`;
      if (usedDispatchIds.has(dispatchId)) {
        dispatchId = `native-${cand.role}-${cand.providerSessionId}`;
      }
      usedDispatchIds.add(dispatchId);
      usedProviderIds.add(cand.providerSessionId);

      const resolved = resolveRoleBinding(cand.role);
      const presetId = cand.provider === 'codex' ? 'codex-exec' : 'claude-code';
      const profile = getBuiltinPreset(presetId) ?? resolved.profile;
      const workingDirectory = cand.relativeSubdir
        ? path.join(taskDir, ...cand.relativeSubdir.split('/'))
        : taskDir;
      const resumeProfile =
        profile && profile.resumeStrategy?.mode !== 'none'
          ? profile
          : getBuiltinPreset(cand.provider === 'codex' ? 'codex' : 'claude-code') ?? profile;
      const nativeCmd = resumeProfile
        ? buildNativeResumeCommand(resumeProfile, cand.providerSessionId, workingDirectory)
        : undefined;

      records.push({
        dispatchId,
        taskId,
        ...(cand.branchId ? { branchId: cand.branchId } : {}),
        role: cand.role,
        instanceId: resolved.instanceId,
        presetId,
        protocolDriver: profile?.protocolDriver ?? resolved.protocolDriver,
        workingDirectory,
        providerSessionId: cand.providerSessionId,
        ownershipState: 'managed_idle',
        ...(nativeCmd ? { nativeResumeCommand: nativeCmd.command } : {}),
        ...(nativeCmd && Object.keys(nativeCmd.env).length > 0
          ? { nativeResumeEnv: nativeCmd.env }
          : {}),
        createdAt: cand.createdAt,
        updatedAt: cand.updatedAt,
      });
      changed = true;
    }

    records.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return { records, changed };
  }

  private async tryBackfillLegacyTaskSessions(
    taskId: string,
    sessionRegistry: HarnessSessionRegistry,
    customProfiles: readonly RuntimeProfile[],
    nativeDiscoveryOpts?: NativeTaskDiscoveryOptions,
  ): Promise<ManagedSessionRecord[]> {
    const taskDir = path.join(this.homeDir, 'tasks', sanitizeFilenameToken(taskId));
    const eventsPath = path.join(taskDir, 'events.jsonl');
    const summaryPath = path.join(taskDir, 'e2e_summary.json');
    const { taskMeta, resolveRoleBinding } = await this.loadTaskRoleResolver(
      taskDir,
      customProfiles,
    );

    const rawEvents: Array<{
      seq?: number;
      timestamp?: string;
      type?: string;
      payload?: unknown;
    }> = [];
    try {
      const text = await fs.readFile(eventsPath, 'utf8');
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          rawEvents.push(JSON.parse(trimmed) as (typeof rawEvents)[number]);
        } catch {
          // ignore malformed line
        }
      }
    } catch {
      // ignore missing events.jsonl
    }

    const sessionsByDispatch = new Map<string, ManagedSessionRecord>();
    const entriesByDispatch = new Map<string, Array<Omit<AppendTranscriptInput, 'dispatchId'>>>();
    const activeDispatchByRole = new Map<string, string>();
    let legacyCounter = 0;

    const pushEntry = (
      dispatchId: string,
      entry: Omit<AppendTranscriptInput, 'dispatchId'>,
    ): void => {
      let list = entriesByDispatch.get(dispatchId);
      if (!list) {
        list = [];
        entriesByDispatch.set(dispatchId, list);
      }
      list.push(entry);
    };

    const ensureSession = (
      dispatchId: string,
      role: string,
      timestamp: string,
      opts: {
        branchId?: string;
        providerSessionId?: string;
        workingDirectory?: string;
        presetIdOverride?: string;
      } = {},
    ): ManagedSessionRecord => {
      const existing = sessionsByDispatch.get(dispatchId);
      if (existing) {
        if (opts.providerSessionId && !existing.providerSessionId) {
          existing.providerSessionId = opts.providerSessionId;
          const resolved = resolveRoleBinding(role);
          if (resolved.profile) {
            const cmd = buildNativeResumeCommand(
              resolved.profile,
              opts.providerSessionId,
              existing.workingDirectory,
            );
            if (cmd) {
              existing.nativeResumeCommand = cmd.command;
              if (Object.keys(cmd.env).length > 0) {
                existing.nativeResumeEnv = cmd.env;
              }
            }
          }
        }
        if (timestamp > existing.updatedAt) {
          existing.updatedAt = timestamp;
        }
        return existing;
      }

      const resolved = resolveRoleBinding(role);
      const workingDirectory = opts.workingDirectory ?? taskDir;
      const presetId = opts.presetIdOverride ?? resolved.presetId;
      const profile =
        (opts.presetIdOverride ? getBuiltinPreset(opts.presetIdOverride) : undefined) ??
        resolved.profile;
      const nativeCmd =
        opts.providerSessionId && profile
          ? buildNativeResumeCommand(profile, opts.providerSessionId, workingDirectory)
          : undefined;

      const rec: ManagedSessionRecord = {
        dispatchId,
        taskId,
        ...(opts.branchId ? { branchId: opts.branchId } : {}),
        role,
        instanceId: resolved.instanceId,
        presetId,
        protocolDriver: profile?.protocolDriver ?? resolved.protocolDriver,
        workingDirectory,
        ...(opts.providerSessionId ? { providerSessionId: opts.providerSessionId } : {}),
        ownershipState: 'managed_idle',
        ...(nativeCmd ? { nativeResumeCommand: nativeCmd.command } : {}),
        ...(nativeCmd && Object.keys(nativeCmd.env).length > 0
          ? { nativeResumeEnv: nativeCmd.env }
          : {}),
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      sessionsByDispatch.set(dispatchId, rec);
      return rec;
    };

    for (const ev of rawEvents) {
      const ts = typeof ev.timestamp === 'string' ? ev.timestamp : new Date().toISOString();
      if (ev.type === 'agent.event' && ev.payload && typeof ev.payload === 'object') {
        const payload = ev.payload as { role?: unknown; event?: unknown };
        const role = typeof payload.role === 'string' ? payload.role : 'stage1_design';
        const parsedAgentEvent = StandardAgentEventSchema.safeParse(payload.event);
        if (!parsedAgentEvent.success) {
          continue;
        }
        const agentEv = parsedAgentEvent.data;
        let dispatchId = activeDispatchByRole.get(role);
        if (agentEv.type === 'session.started' || !dispatchId) {
          if (agentEv.type === 'session.started' || !dispatchId) {
            legacyCounter += 1;
            dispatchId = `legacy-${taskId}-${role}-${legacyCounter}`;
            activeDispatchByRole.set(role, dispatchId);
          }
        }
        ensureSession(dispatchId, role, ts, {
          providerSessionId:
            agentEv.type === 'session.started' ? agentEv.providerSessionId : undefined,
        });
        const converted = standardEventToTranscriptPayload(agentEv);
        pushEntry(dispatchId, {
          taskId,
          role,
          timestamp: ts,
          kind: converted.kind,
          content: converted.content,
          meta: converted.meta,
        });
      } else if (ev.type === 'stage2.domain' && ev.payload && typeof ev.payload === 'object') {
        const domain = ev.payload as {
          kind?: string;
          dispatchId?: string;
          branchId?: string;
          summary?: {
            dispatchId?: string;
            branchId?: string;
            outcome?: string;
            changeSummary?: string;
            candidateRef?: string;
          };
        };
        if (domain.kind === 'dispatch.completed' && domain.summary?.dispatchId) {
          const dispId = domain.summary.dispatchId;
          const branchId = domain.summary.branchId ?? domain.branchId;
          const workDir = branchId
            ? path.join(taskDir, 'stage2', 'branches', branchId)
            : taskDir;
          ensureSession(dispId, 'stage2_subagent', ts, {
            branchId,
            workingDirectory: workDir,
          });
          if (domain.summary.changeSummary) {
            pushEntry(dispId, {
              taskId,
              role: 'stage2_subagent',
              timestamp: ts,
              kind: 'assistant_text',
              content: domain.summary.changeSummary,
              meta: {
                backfilledFrom: 'events.jsonl',
                outcome: domain.summary.outcome,
                ...(domain.summary.candidateRef
                  ? { candidateRef: domain.summary.candidateRef }
                  : {}),
              },
            });
          }
        }
      } else if (ev.type === 'coordinator.briefing') {
        const parsed = CoordinatorBriefingSchema.safeParse(ev.payload);
        if (!parsed.success) {
          continue;
        }
        const b = parsed.data;
        const coordDispatchId = `legacy-${taskId}-coordinator`;
        ensureSession(coordDispatchId, 'coordinator', b.createdAt, {
          presetIdOverride: b.presetId,
          workingDirectory: taskDir,
        });
        if (b.userQuestion) {
          pushEntry(coordDispatchId, {
            taskId,
            role: 'coordinator',
            timestamp: b.createdAt,
            kind: 'user_message',
            content: b.userQuestion,
            meta: { backfilledFrom: 'events.jsonl', briefingId: b.briefingId },
          });
        }
        pushEntry(coordDispatchId, {
          taskId,
          role: 'coordinator',
          timestamp: b.createdAt,
          kind: 'assistant_text',
          content: `**${b.headline}**\n\n${b.summaryMarkdown}`,
          meta: {
            backfilledFrom: 'events.jsonl',
            briefingId: b.briefingId,
            kind: b.kind,
            triggerState: b.triggerState,
          },
        });
      }
    }

    if (sessionsByDispatch.size === 0) {
      try {
        const summaryRaw = await readJsonFile<Record<string, unknown>>(summaryPath);
        const ts =
          typeof summaryRaw['completedAt'] === 'string'
            ? summaryRaw['completedAt']
            : taskMeta?.createdAt ?? new Date().toISOString();
        const summaryDispatchId = `legacy-${taskId}-summary`;
        ensureSession(summaryDispatchId, 'coordinator', ts, { workingDirectory: taskDir });
        pushEntry(summaryDispatchId, {
          taskId,
          role: 'coordinator',
          timestamp: ts,
          kind: 'assistant_text',
          content: JSON.stringify(summaryRaw, null, 2),
          meta: { backfilledFrom: 'e2e_summary.json' },
        });
      } catch {
        // No e2e_summary.json either: leave empty without failing.
      }
    }

    const initialRecords = Array.from(sessionsByDispatch.values());
    const reconciled = await this.reconcileNativeTaskSessions(
      taskId,
      initialRecords,
      customProfiles,
      nativeDiscoveryOpts,
    ).catch(() => ({ records: initialRecords, changed: false }));

    if (reconciled.records.length === 0) {
      return [];
    }

    const backfilledRecords: ManagedSessionRecord[] = [];
    for (const rec of reconciled.records) {
      const restored = sessionRegistry.restore(rec);
      backfilledRecords.push(restored);
      const entries = entriesByDispatch.get(rec.dispatchId) ?? [];
      for (const entry of entries) {
        await this.appendTranscriptEntry({
          ...entry,
          dispatchId: rec.dispatchId,
        });
      }
    }

    await this.persistTaskSessions(taskId, backfilledRecords).catch(() => undefined);
    return backfilledRecords;
  }
}
