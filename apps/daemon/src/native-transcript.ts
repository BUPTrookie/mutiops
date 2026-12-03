import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ManagedSessionRecord } from '@multiops/agent-harness';
import type { SessionTranscriptEntry, SessionTranscriptKind } from './session-store.js';

export interface NativeTranscriptOptions {
  codexHome?: string;
  claudeConfigDir?: string;
  maxEntries?: number;
  maxFileBytes?: number;
}

export interface NativeTaskDiscoveryOptions {
  codexSessionsDir?: string;
  claudeProjectsDir?: string;
  codexHome?: string;
  claudeConfigDir?: string;
}

export interface DiscoveredNativeTaskSession {
  provider: 'codex' | 'claude';
  providerSessionId: string;
  role: string;
  branchId?: string;
  createdAt: string;
  updatedAt: string;
  cwd: string;
  relativeSubdir: string;
}

const DEFAULT_MAX_ENTRIES = 2000;
const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_SEARCH_DEPTH = 6;

interface DraftEntry {
  timestamp: string;
  kind: SessionTranscriptKind;
  content?: string;
  meta?: Record<string, unknown>;
}

function isSafeSessionId(providerSessionId: string): boolean {
  if (!providerSessionId || providerSessionId.length > 256) {
    return false;
  }
  return !/[\\/\0]|\.\./.test(providerSessionId);
}

function summarizeText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `${trimmed.slice(0, maxChars)}\n... [truncated ${trimmed.length - maxChars} chars]`;
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === 'string') {
        parts.push(item);
      } else if (item && typeof item === 'object') {
        const record = item as Record<string, unknown>;
        if (typeof record.text === 'string') {
          parts.push(record.text);
        }
      }
    }
    return parts.join('\n');
  }
  if (content && typeof content === 'object') {
    const record = content as Record<string, unknown>;
    if (typeof record.text === 'string') {
      return record.text;
    }
    try {
      return JSON.stringify(content);
    } catch {
      return '';
    }
  }
  return '';
}

async function findFileRecursive(
  rootDir: string,
  matcher: (filename: string) => boolean,
  depth = 0,
): Promise<string | undefined> {
  if (depth > MAX_SEARCH_DEPTH) {
    return undefined;
  }
  let dirEntries;
  try {
    dirEntries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch {
    return undefined;
  }

  for (const entry of dirEntries) {
    if (entry.isFile() && matcher(entry.name)) {
      return path.join(rootDir, entry.name);
    }
  }

  for (const entry of dirEntries) {
    if (entry.isDirectory()) {
      const found = await findFileRecursive(path.join(rootDir, entry.name), matcher, depth + 1);
      if (found) {
        return found;
      }
    }
  }

  return undefined;
}

async function readBoundedTextFile(filePath: string, maxFileBytes: number): Promise<string> {
  const stat = await fs.stat(filePath);
  if (!stat.isFile() || stat.size === 0) {
    return '';
  }
  if (stat.size <= maxFileBytes) {
    return fs.readFile(filePath, 'utf8');
  }

  const handle = await fs.open(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(maxFileBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxFileBytes, 0);
    const chunk = buffer.subarray(0, bytesRead).toString('utf8');
    const lastNewline = chunk.lastIndexOf('\n');
    return lastNewline >= 0 ? chunk.slice(0, lastNewline) : chunk;
  } finally {
    await handle.close();
  }
}

function parseCodexLine(rawLine: string, fallbackTimestamp: string): DraftEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') {
    return [];
  }

  const obj = parsed as Record<string, unknown>;
  const timestamp = typeof obj.timestamp === 'string' ? obj.timestamp : fallbackTimestamp;
  const lineType = obj.type;
  const payload =
    obj.payload && typeof obj.payload === 'object'
      ? (obj.payload as Record<string, unknown>)
      : undefined;

  if (!payload) {
    return [];
  }

  if (lineType === 'session_meta') {
    const sid = typeof payload.session_id === 'string' ? payload.session_id : undefined;
    return [
      {
        timestamp,
        kind: 'status',
        content: sid ? `Session started (${sid})` : 'Session started',
        meta: {
          source: 'native_codex',
          eventType: 'session_meta',
          ...(typeof payload.model_provider === 'string'
            ? { modelProvider: payload.model_provider }
            : {}),
          ...(typeof payload.cwd === 'string' ? { cwd: payload.cwd } : {}),
        },
      },
    ];
  }

  if (lineType === 'event_msg') {
    const payloadType = payload.type;
    if (payloadType === 'task_started') {
      return [
        {
          timestamp,
          kind: 'status',
          content: 'Turn started',
          meta: { source: 'native_codex', eventType: 'task_started' },
        },
      ];
    }
    if (payloadType === 'task_complete') {
      return [
        {
          timestamp,
          kind: 'status',
          content: 'Turn completed',
          meta: {
            source: 'native_codex',
            eventType: 'task_complete',
            ...(typeof payload.duration_ms === 'number'
              ? { durationMs: payload.duration_ms }
              : {}),
          },
        },
      ];
    }
    if (payloadType === 'user_message' && typeof payload.message === 'string') {
      const text = payload.message.trim();
      return text ? [{ timestamp, kind: 'user_message', content: text }] : [];
    }
    if (payloadType === 'agent_message' && typeof payload.message === 'string') {
      const text = payload.message.trim();
      return text ? [{ timestamp, kind: 'assistant_text', content: text }] : [];
    }
    if (payloadType === 'agent_reasoning' && typeof payload.text === 'string') {
      const text = payload.text.trim();
      return text ? [{ timestamp, kind: 'thinking', content: text }] : [];
    }
    return [];
  }

  if (lineType === 'response_item') {
    const itemType = payload.type;
    if (itemType === 'message') {
      const role = payload.role;
      const text = extractTextContent(payload.content).trim();
      if (!text) {
        return [];
      }
      if (role === 'user') {
        return [{ timestamp, kind: 'user_message', content: text }];
      }
      if (role === 'assistant') {
        return [{ timestamp, kind: 'assistant_text', content: text }];
      }
      return [];
    }

    if (itemType === 'reasoning') {
      const summaryText = extractTextContent(payload.summary).trim();
      if (summaryText) {
        return [{ timestamp, kind: 'thinking', content: summaryText }];
      }
      const rawText = typeof payload.text === 'string' ? payload.text.trim() : '';
      return rawText ? [{ timestamp, kind: 'thinking', content: rawText }] : [];
    }

    if (itemType === 'function_call' || itemType === 'custom_tool_call') {
      const toolName = typeof payload.name === 'string' && payload.name ? payload.name : 'tool';
      const callId = typeof payload.call_id === 'string' ? payload.call_id : undefined;
      const rawArgs = payload.arguments ?? payload.input;
      let argsText = '';
      if (typeof rawArgs === 'string') {
        argsText = rawArgs;
      } else if (rawArgs !== undefined) {
        try {
          argsText = JSON.stringify(rawArgs);
        } catch {
          argsText = '';
        }
      }
      const argsSummary = argsText ? summarizeText(argsText, 400) : '';
      return [
        {
          timestamp,
          kind: 'tool_started',
          content: argsSummary ? `${toolName}(${argsSummary})` : toolName,
          meta: {
            source: 'native_codex',
            ...(callId ? { callId } : {}),
            toolName,
            ...(argsSummary ? { argsSummary } : {}),
          },
        },
      ];
    }

    if (itemType === 'function_call_output' || itemType === 'custom_tool_call_output') {
      const callId = typeof payload.call_id === 'string' ? payload.call_id : undefined;
      const outputText = extractTextContent(payload.output);
      const resultSummary = summarizeText(outputText, 800);
      return [
        {
          timestamp,
          kind: 'tool_finished',
          content: resultSummary,
          meta: {
            source: 'native_codex',
            ...(callId ? { callId } : {}),
            ok: true,
            resultSummary,
          },
        },
      ];
    }
  }

  return [];
}

function parseClaudeLine(rawLine: string, fallbackTimestamp: string): DraftEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') {
    return [];
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.isMeta === true) {
    return [];
  }

  const timestamp = typeof obj.timestamp === 'string' ? obj.timestamp : fallbackTimestamp;
  const lineType = obj.type;
  const message =
    obj.message && typeof obj.message === 'object'
      ? (obj.message as Record<string, unknown>)
      : undefined;

  if (!message) {
    return [];
  }

  const content = message.content;

  if (lineType === 'user' || message.role === 'user') {
    if (typeof content === 'string') {
      const text = content.trim();
      return text ? [{ timestamp, kind: 'user_message', content: text }] : [];
    }
    if (Array.isArray(content)) {
      const drafts: DraftEntry[] = [];
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'text' && typeof b.text === 'string') {
          const text = b.text.trim();
          if (text) {
            drafts.push({ timestamp, kind: 'user_message', content: text });
          }
        } else if (b.type === 'tool_result') {
          const callId = typeof b.tool_use_id === 'string' ? b.tool_use_id : undefined;
          const ok = b.is_error !== true;
          const resultSummary = summarizeText(extractTextContent(b.content), 800);
          drafts.push({
            timestamp,
            kind: 'tool_finished',
            content: resultSummary,
            meta: {
              source: 'native_claude',
              ...(callId ? { callId } : {}),
              ok,
              resultSummary,
            },
          });
        }
      }
      return drafts;
    }
    return [];
  }

  if (lineType === 'assistant' || message.role === 'assistant') {
    if (typeof content === 'string') {
      const text = content.trim();
      return text ? [{ timestamp, kind: 'assistant_text', content: text }] : [];
    }
    if (Array.isArray(content)) {
      const drafts: DraftEntry[] = [];
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'thinking' && typeof b.thinking === 'string') {
          const text = b.thinking.trim();
          if (text) {
            drafts.push({ timestamp, kind: 'thinking', content: text });
          }
        } else if (b.type === 'text' && typeof b.text === 'string') {
          const text = b.text.trim();
          if (text) {
            drafts.push({ timestamp, kind: 'assistant_text', content: text });
          }
        } else if (b.type === 'tool_use') {
          const toolName = typeof b.name === 'string' && b.name ? b.name : 'tool';
          const callId = typeof b.id === 'string' ? b.id : undefined;
          let argsText = '';
          if (b.input !== undefined) {
            try {
              argsText = typeof b.input === 'string' ? b.input : JSON.stringify(b.input);
            } catch {
              argsText = '';
            }
          }
          const argsSummary = argsText ? summarizeText(argsText, 400) : '';
          drafts.push({
            timestamp,
            kind: 'tool_started',
            content: argsSummary ? `${toolName}(${argsSummary})` : toolName,
            meta: {
              source: 'native_claude',
              ...(callId ? { callId } : {}),
              toolName,
              ...(argsSummary ? { argsSummary } : {}),
            },
          });
        }
      }
      return drafts;
    }
  }

  return [];
}

/**
 * Read-only fallback reader for native Codex / Claude Code JSONL transcripts
 * when a legacy session has a `providerSessionId` but no local daemon transcript.
 */
export async function readNativeProviderTranscript(
  session: ManagedSessionRecord,
  opts?: NativeTranscriptOptions,
): Promise<SessionTranscriptEntry[]> {
  try {
    const providerSessionId = session.providerSessionId;
    if (!providerSessionId || !isSafeSessionId(providerSessionId)) {
      return [];
    }

    const isCodex = session.presetId.includes('codex');
    const isClaude = session.presetId === 'claude-code';
    if (!isCodex && !isClaude) {
      return [];
    }

    let filePath: string | undefined;
    if (isCodex) {
      const codexHome =
        opts?.codexHome ?? process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
      const sessionsRoot = path.join(codexHome, 'sessions');
      filePath = await findFileRecursive(sessionsRoot, (name) =>
        name.endsWith(`${providerSessionId}.jsonl`),
      );
    } else {
      const claudeConfigDir =
        opts?.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
      const projectsRoot = path.join(claudeConfigDir, 'projects');
      filePath = await findFileRecursive(
        projectsRoot,
        (name) => name === `${providerSessionId}.jsonl`,
      );
    }

    if (!filePath) {
      return [];
    }

    const maxFileBytes = opts?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    const maxEntries = opts?.maxEntries ?? DEFAULT_MAX_ENTRIES;
    if (maxEntries <= 0 || maxFileBytes <= 0) {
      return [];
    }

    const raw = await readBoundedTextFile(filePath, maxFileBytes);
    if (!raw) {
      return [];
    }

    const fallbackTimestamp = session.updatedAt || session.createdAt || new Date().toISOString();
    const lines = raw.split(/\r?\n/);
    const entries: SessionTranscriptEntry[] = [];

    for (const line of lines) {
      if (!line.trim()) continue;
      const drafts = isCodex
        ? parseCodexLine(line, fallbackTimestamp)
        : parseClaudeLine(line, fallbackTimestamp);
      for (const draft of drafts) {
        entries.push({
          index: entries.length + 1,
          dispatchId: session.dispatchId,
          ...(session.taskId ? { taskId: session.taskId } : {}),
          role: session.role,
          timestamp: draft.timestamp,
          kind: draft.kind,
          ...(draft.content !== undefined ? { content: draft.content } : {}),
          ...(draft.meta !== undefined ? { meta: draft.meta } : {}),
        });
        if (entries.length >= maxEntries) {
          return entries;
        }
      }
    }

    return entries;
  } catch {
    return [];
  }
}

const DISCOVERY_HEAD_BYTES = 8192;
const DISCOVERY_INSPECT_BYTES = 256 * 1024;
const DISCOVERY_TAIL_BYTES = 4096;

async function collectJsonlFiles(rootDir: string, depth = 0, out: string[] = []): Promise<string[]> {
  if (depth > MAX_SEARCH_DEPTH) {
    return out;
  }
  let dirEntries;
  try {
    dirEntries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }

  for (const entry of dirEntries) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      out.push(fullPath);
    } else if (entry.isDirectory()) {
      await collectJsonlFiles(fullPath, depth + 1, out);
    }
  }
  return out;
}

async function readHeadChunk(filePath: string, maxBytes: number): Promise<string> {
  const handle = await fs.open(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

async function readTailTimestamp(filePath: string, fallback: string): Promise<string> {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile() || stat.size === 0) {
      return fallback;
    }
    const readSize = Math.min(stat.size, DISCOVERY_TAIL_BYTES);
    const offset = Math.max(0, stat.size - readSize);
    const handle = await fs.open(filePath, 'r');
    try {
      const buffer = Buffer.allocUnsafe(readSize);
      const { bytesRead } = await handle.read(buffer, 0, readSize, offset);
      const text = buffer.subarray(0, bytesRead).toString('utf8');
      const lines = text.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i]?.trim();
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (typeof parsed.timestamp === 'string' && parsed.timestamp) {
            return parsed.timestamp;
          }
        } catch {
          // ignore partial/malformed tail line
        }
      }
    } finally {
      await handle.close();
    }
    return stat.mtime.toISOString();
  } catch {
    return fallback;
  }
}

function matchTaskCwd(cwd: string, taskId: string): { relativeSubdir: string } | null {
  const normalized = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  const marker = `/tasks/${taskId}`;
  const idx = normalized.indexOf(marker);
  if (idx === -1) {
    return null;
  }
  const rest = normalized.slice(idx + marker.length);
  if (rest !== '' && !rest.startsWith('/')) {
    return null;
  }
  return { relativeSubdir: rest.replace(/^\/+/, '') };
}

function inferRoleFromSubdir(
  relativeSubdir: string,
  inspectUserPrompt: () => Promise<string>,
): Promise<{ role: string; branchId?: string }> {
  if (!relativeSubdir) {
    return Promise.resolve({ role: 'coordinator' });
  }
  if (relativeSubdir === 'stage1' || relativeSubdir.startsWith('stage1/')) {
    return Promise.resolve({ role: 'stage1_design' });
  }
  if (relativeSubdir === 'stage3' || relativeSubdir.startsWith('stage3/')) {
    return Promise.resolve({ role: 'stage3_verify' });
  }
  const branchMatch = /^stage2\/branches\/([^/]+)(?:\/|$)/.exec(relativeSubdir);
  if (branchMatch) {
    const branchId = branchMatch[1];
    return inspectUserPrompt().then((promptText) => {
      const isLeader =
        promptText.includes('# Leader Decision Turn') ||
        promptText.includes('Leader Decision Turn');
      return {
        role: isLeader ? 'stage2_leader' : 'stage2_subagent',
        branchId,
      };
    });
  }
  if (relativeSubdir === 'stage2' || relativeSubdir.startsWith('stage2/')) {
    return inspectUserPrompt().then((promptText) => ({
      role:
        promptText.includes('# Leader Decision Turn') || promptText.includes('Leader Decision Turn')
          ? 'stage2_leader'
          : 'stage2_subagent',
    }));
  }
  return Promise.resolve({ role: 'coordinator' });
}

function extractFirstCodexUserPrompt(rawChunk: string): string {
  for (const line of rawChunk.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    const obj = parsed as Record<string, unknown>;
    const payload =
      obj.payload && typeof obj.payload === 'object'
        ? (obj.payload as Record<string, unknown>)
        : undefined;
    if (!payload) continue;

    if (obj.type === 'event_msg' && payload.type === 'user_message' && typeof payload.message === 'string') {
      const text = payload.message.trim();
      if (text && !text.startsWith('# AGENTS.md instructions')) {
        return text;
      }
    }
    if (obj.type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
      const text = extractTextContent(payload.content).trim();
      if (text && !text.startsWith('# AGENTS.md instructions')) {
        return text;
      }
    }
  }
  return '';
}

function extractFirstClaudeUserPrompt(rawChunk: string): string {
  for (const line of rawChunk.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    const obj = parsed as Record<string, unknown>;
    if (obj.isMeta === true) continue;
    const message =
      obj.message && typeof obj.message === 'object'
        ? (obj.message as Record<string, unknown>)
        : undefined;
    if (!message) continue;
    if (obj.type === 'user' || message.role === 'user') {
      const text = extractTextContent(message.content).trim();
      if (text && !text.startsWith('# AGENTS.md instructions')) {
        return text;
      }
    }
  }
  return '';
}

/**
 * Discover native Codex / Claude Code session JSONL files whose recorded `cwd`
 * belongs to `/tasks/<taskId>`, inferring role and branchId with minimal I/O.
 */
export async function discoverNativeTaskSessions(
  taskId: string,
  opts?: NativeTaskDiscoveryOptions,
): Promise<DiscoveredNativeTaskSession[]> {
  if (!taskId || /[\\/\0]|\.\./.test(taskId)) {
    return [];
  }

  const codexSessionsDir =
    opts?.codexSessionsDir ??
    path.join(opts?.codexHome ?? process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'), 'sessions');
  const claudeProjectsDir =
    opts?.claudeProjectsDir ??
    path.join(
      opts?.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'),
      'projects',
    );

  const results: DiscoveredNativeTaskSession[] = [];
  const seen = new Set<string>();

  const codexFiles = await collectJsonlFiles(codexSessionsDir);
  for (const filePath of codexFiles) {
    try {
      const head = await readHeadChunk(filePath, DISCOVERY_HEAD_BYTES);
      if (!head.includes(taskId)) {
        continue;
      }

      const inspectChunk = await readHeadChunk(filePath, DISCOVERY_INSPECT_BYTES);
      const firstNewline = inspectChunk.indexOf('\n');
      const firstLine = (firstNewline >= 0 ? inspectChunk.slice(0, firstNewline) : inspectChunk).trim();
      if (!firstLine) continue;

      const parsed = JSON.parse(firstLine) as Record<string, unknown>;
      if (parsed.type !== 'session_meta' || !parsed.payload || typeof parsed.payload !== 'object') {
        continue;
      }
      const payload = parsed.payload as Record<string, unknown>;
      const cwd = typeof payload.cwd === 'string' ? payload.cwd : '';
      const matched = cwd ? matchTaskCwd(cwd, taskId) : null;
      if (!matched) continue;

      const rawSid =
        typeof payload.session_id === 'string'
          ? payload.session_id
          : typeof payload.id === 'string'
            ? payload.id
            : path.basename(filePath, '.jsonl').replace(/^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-/, '');
      if (!isSafeSessionId(rawSid)) continue;

      const key = `codex:${rawSid}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const createdAt =
        typeof payload.timestamp === 'string'
          ? payload.timestamp
          : typeof parsed.timestamp === 'string'
            ? parsed.timestamp
            : new Date().toISOString();
      const updatedAt = await readTailTimestamp(filePath, createdAt);
      const { role, branchId } = await inferRoleFromSubdir(matched.relativeSubdir, async () =>
        extractFirstCodexUserPrompt(inspectChunk),
      );

      results.push({
        provider: 'codex',
        providerSessionId: rawSid,
        role,
        ...(branchId ? { branchId } : {}),
        createdAt,
        updatedAt,
        cwd,
        relativeSubdir: matched.relativeSubdir,
      });
    } catch {
      // skip unreadable or malformed file
    }
  }

  const claudeFiles = await collectJsonlFiles(claudeProjectsDir);
  for (const filePath of claudeFiles) {
    try {
      const head = await readHeadChunk(filePath, DISCOVERY_HEAD_BYTES);
      const lines = head.split(/\r?\n/);
      let cwd = '';
      let sessionId = '';
      let createdAt = '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (!cwd && typeof obj.cwd === 'string') {
          cwd = obj.cwd;
        }
        if (!sessionId && typeof obj.sessionId === 'string') {
          sessionId = obj.sessionId;
        }
        if (!createdAt && typeof obj.timestamp === 'string') {
          createdAt = obj.timestamp;
        }
        if (cwd && sessionId && createdAt) break;
      }

      const matched = cwd ? matchTaskCwd(cwd, taskId) : null;
      if (!matched) continue;

      const rawSid = sessionId || path.basename(filePath, '.jsonl');
      if (!isSafeSessionId(rawSid)) continue;

      const key = `claude:${rawSid}`;
      if (seen.has(key)) continue;
      seen.add(key);

      if (!createdAt) {
        const stat = await fs.stat(filePath);
        createdAt = stat.birthtime.toISOString();
      }
      const updatedAt = await readTailTimestamp(filePath, createdAt);
      const { role, branchId } = await inferRoleFromSubdir(matched.relativeSubdir, async () => {
        const inspectChunk = await readHeadChunk(filePath, DISCOVERY_INSPECT_BYTES);
        return extractFirstClaudeUserPrompt(inspectChunk);
      });

      results.push({
        provider: 'claude',
        providerSessionId: rawSid,
        role,
        ...(branchId ? { branchId } : {}),
        createdAt,
        updatedAt,
        cwd,
        relativeSubdir: matched.relativeSubdir,
      });
    } catch {
      // skip unreadable or malformed file
    }
  }

  results.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return results;
}
