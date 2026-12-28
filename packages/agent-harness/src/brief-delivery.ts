import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { BriefDeliveryConfig } from '@multiops/contracts';

export type BriefDeliveryMode = BriefDeliveryConfig['mode'];

export interface PrepareBriefDeliveryOptions {
  config?: BriefDeliveryConfig;
  staticBriefMarkdown: string;
  perTurnPrompt: string;
  workingDirectory: string;
  dispatchId: string;
  platform?: NodeJS.Platform;
  windowsInlineLimitBytes?: number;
  avoidInlineNewlines?: boolean;
  tempDir?: string;
}

export interface PreparedBriefDelivery {
  mode: BriefDeliveryMode;
  cliArgs: string[];
  systemPrompt?: string;
  promptText: string;
  acpMeta?: Record<string, unknown>;
  writtenFilePath?: string;
  cleanup(): Promise<void>;
}

const DEFAULT_WINDOWS_INLINE_LIMIT_BYTES = 24 * 1024;
const DEFAULT_MARKER_ID = 'multiops-brief';

function sanitizeToken(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildMarkerBlock(markerId: string, content: string): string {
  const normalized = content.replace(/\r\n/g, '\n').trim();
  return [
    `<!-- MULTIOPS:BRIEF:START:${markerId} -->`,
    normalized,
    `<!-- MULTIOPS:BRIEF:END:${markerId} -->`,
  ].join('\n');
}

interface ActiveWorkspaceBlock {
  markerId: string;
  brief: string;
}

interface WorkspaceFileState {
  existedBefore: boolean;
  originalContent: string;
  activeBlocks: Map<string, ActiveWorkspaceBlock>;
}

const workspaceFileLocks = new Map<string, Promise<void>>();
const workspaceFileStates = new Map<string, WorkspaceFileState>();

function normalizeWorkspaceFilePath(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function withWorkspaceFileLock<T>(
  filePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = normalizeWorkspaceFilePath(filePath);
  const previous = workspaceFileLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  workspaceFileLocks.set(key, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (workspaceFileLocks.get(key) === chained) {
      workspaceFileLocks.delete(key);
    }
  }
}

function buildBlockPattern(markerId: string): RegExp {
  const startMarker = `<!-- MULTIOPS:BRIEF:START:${markerId} -->`;
  const endMarker = `<!-- MULTIOPS:BRIEF:END:${markerId} -->`;
  return new RegExp(
    `\\n?${escapeRegExp(startMarker)}[\\s\\S]*?${escapeRegExp(endMarker)}\\n?`,
    'g',
  );
}

async function writeWorkspaceManagedBlock(
  filePath: string,
  state: WorkspaceFileState,
): Promise<void> {
  const blocks = Array.from(state.activeBlocks.values());
  const latest = blocks[blocks.length - 1];
  if (!latest) {
    return;
  }
  const { markerId, brief } = latest;
  const block = buildMarkerBlock(markerId, brief);
  const startMarker = `<!-- MULTIOPS:BRIEF:START:${markerId} -->`;
  const endMarker = `<!-- MULTIOPS:BRIEF:END:${markerId} -->`;
  const blockPattern = buildBlockPattern(markerId);

  let currentContent = '';
  try {
    currentContent = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      throw err;
    }
  }

  let nextContent: string;
  if (currentContent.includes(startMarker) && currentContent.includes(endMarker)) {
    nextContent = currentContent.replace(blockPattern, (matched) => {
      const leadingNewline = matched.startsWith('\n') ? '\n' : '';
      const trailingNewline = matched.endsWith('\n') ? '\n' : '';
      return `${leadingNewline}${block}${trailingNewline}`;
    });
  } else if (currentContent.trim().length > 0) {
    const separator = currentContent.endsWith('\n\n')
      ? ''
      : currentContent.endsWith('\n')
        ? '\n'
        : '\n\n';
    nextContent = `${currentContent}${separator}${block}\n`;
  } else {
    nextContent = `${block}\n`;
  }

  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, nextContent, 'utf8');
}

async function applyWorkspaceManagedBlock(
  filePath: string,
  markerId: string,
  staticBriefMarkdown: string,
  dispatchId: string,
): Promise<() => Promise<void>> {
  const key = normalizeWorkspaceFilePath(filePath);

  await withWorkspaceFileLock(filePath, async () => {
    let state = workspaceFileStates.get(key);
    if (!state) {
      let existedBefore = false;
      let originalContent = '';
      try {
        originalContent = await fs.readFile(filePath, 'utf8');
        existedBefore = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') {
          throw err;
        }
      }
      state = { existedBefore, originalContent, activeBlocks: new Map() };
      workspaceFileStates.set(key, state);
    }
    state.activeBlocks.delete(dispatchId);
    state.activeBlocks.set(dispatchId, { markerId, brief: staticBriefMarkdown });
    await writeWorkspaceManagedBlock(filePath, state);
  });

  let cleaned = false;
  return async (): Promise<void> => {
    if (cleaned) {
      return;
    }
    cleaned = true;
    await withWorkspaceFileLock(filePath, async () => {
      const state = workspaceFileStates.get(key);
      if (!state) {
        return;
      }
      state.activeBlocks.delete(dispatchId);
      if (state.activeBlocks.size > 0) {
        await writeWorkspaceManagedBlock(filePath, state);
        return;
      }
      workspaceFileStates.delete(key);
      try {
        if (!state.existedBefore) {
          await fs.rm(filePath, { force: true });
          return;
        }
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, state.originalContent, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err;
        }
      }
    });
  };
}

/**
 * Prepare static brief delivery across all 5 strategies while keeping prompt-cache prefixes
 * deterministic and protecting Windows from the 32KB command-line length limit.
 */
export async function prepareBriefDelivery(
  options: PrepareBriefDeliveryOptions,
): Promise<PreparedBriefDelivery> {
  const mode: BriefDeliveryMode = options.config?.mode ?? 'prompt-prefix';
  const brief = options.staticBriefMarkdown;
  const platform = options.platform ?? process.platform;

  if (!brief || brief.trim().length === 0) {
    return {
      mode,
      cliArgs: [],
      promptText: options.perTurnPrompt,
      cleanup: async () => {},
    };
  }

  if (mode === 'inline-flag') {
    const limit = options.windowsInlineLimitBytes ?? DEFAULT_WINDOWS_INLINE_LIMIT_BYTES;
    const byteLen = Buffer.byteLength(brief, 'utf8');
    const hasCmdUnsafeNewlines =
      platform === 'win32' && options.avoidInlineNewlines === true && /[\r\n]/.test(brief);
    if ((platform === 'win32' && byteLen > limit) || hasCmdUnsafeNewlines) {
      // Fall back to workspace managed block so Windows CreateProcess never hits 32KB ENAMETOOLONG
      // or cmd.exe newline truncation when invoking .cmd/.bat shims.
      const filename = options.config?.filename ?? 'AGENTS.md';
      const markerId = options.config?.markerId ?? DEFAULT_MARKER_ID;
      const targetPath = path.resolve(options.workingDirectory, filename);
      const cleanup = await applyWorkspaceManagedBlock(
        targetPath,
        markerId,
        brief,
        options.dispatchId,
      );
      return {
        mode: 'workspace-file',
        cliArgs: [],
        systemPrompt: brief,
        promptText: options.perTurnPrompt,
        writtenFilePath: targetPath,
        cleanup,
      };
    }
    return {
      mode: 'inline-flag',
      cliArgs: [options.config?.flag ?? '--system-prompt', brief],
      systemPrompt: brief,
      promptText: options.perTurnPrompt,
      cleanup: async () => {},
    };
  }

  if (mode === 'temp-file-flag') {
    const baseDir = options.tempDir ?? os.tmpdir();
    const hash = createHash('sha256').update(brief).digest('hex').slice(0, 12);
    const filename = `multiops-brief-${sanitizeToken(options.dispatchId)}-${hash}.md`;
    const tempPath = path.join(baseDir, filename);
    await fs.mkdir(baseDir, { recursive: true });
    await fs.writeFile(tempPath, brief, 'utf8');
    return {
      mode: 'temp-file-flag',
      cliArgs: [options.config?.flag ?? '--system-prompt-file', tempPath],
      systemPrompt: brief,
      promptText: options.perTurnPrompt,
      writtenFilePath: tempPath,
      cleanup: async () => {
        await fs.rm(tempPath, { force: true });
      },
    };
  }

  if (mode === 'workspace-file') {
    const filename = options.config?.filename ?? 'AGENTS.md';
    const markerId = options.config?.markerId ?? DEFAULT_MARKER_ID;
    const targetPath = path.resolve(options.workingDirectory, filename);
    const cleanup = await applyWorkspaceManagedBlock(
      targetPath,
      markerId,
      brief,
      options.dispatchId,
    );
    return {
      mode: 'workspace-file',
      cliArgs: [],
      systemPrompt: brief,
      promptText: options.perTurnPrompt,
      writtenFilePath: targetPath,
      cleanup,
    };
  }

  if (mode === 'acp-meta') {
    return {
      mode: 'acp-meta',
      cliArgs: [],
      systemPrompt: brief,
      promptText: options.perTurnPrompt,
      acpMeta: {
        staticBriefMarkdown: brief,
        systemPrompt: brief,
      },
      cleanup: async () => {},
    };
  }

  // 'prompt-prefix': keep staticBriefMarkdown verbatim at the very start for prompt cache stability
  const normalizedBrief = brief.replace(/\r\n/g, '\n');
  return {
    mode: 'prompt-prefix',
    cliArgs: [],
    promptText: `${normalizedBrief}\n\n${options.perTurnPrompt}`,
    cleanup: async () => {},
  };
}
