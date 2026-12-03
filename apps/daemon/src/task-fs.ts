import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from '@multiops/workspace-manager';

export const DEFAULT_READ_MAX_BYTES = 512 * 1024;
export const BINARY_PROBE_BYTES = 8 * 1024;
export const DEFAULT_SEARCH_LIMIT = 100;

export const SEARCH_SKIP_DIRS = new Set([
  '.git',
  'repo.git',
  'build',
  'build_san',
  'prof_out',
  'node_modules',
]);

const META_ROOT_FILES = new Set([
  'task.json',
  'events.jsonl',
  'checkpoint.json',
  'outbox.jsonl',
  'sessions.json',
]);

export type TaskFileCategory = 'frozen' | 'stage2' | 'delivery' | 'meta' | 'other';
export type TaskSearchScope = 'all' | 'frozen' | 'stage2' | 'delivery';
export type TaskFileLanguage =
  | 'cpp'
  | 'python'
  | 'json'
  | 'cmake'
  | 'markdown'
  | 'shell'
  | 'text';
export type Stage2DiffStatus = 'M' | 'A' | 'D' | 'R';

export class PathContainmentError extends Error {
  readonly relPath: string;

  constructor(message: string, relPath = '') {
    super(message);
    this.name = 'PathContainmentError';
    this.relPath = relPath;
  }
}

export class ReadOnlyTaskPathError extends Error {
  readonly relPath: string;

  constructor(message: string, relPath = '') {
    super(message);
    this.name = 'ReadOnlyTaskPathError';
    this.relPath = relPath;
  }
}

export class TaskFsGitError extends Error {
  readonly command: string;
  readonly stderr: string;

  constructor(message: string, command = '', stderr = '') {
    super(message);
    this.name = 'TaskFsGitError';
    this.command = command;
    this.stderr = stderr;
  }
}

export class TaskFsInvalidTargetError extends Error {
  readonly relPath: string;

  constructor(message: string, relPath = '') {
    super(message);
    this.name = 'TaskFsInvalidTargetError';
    this.relPath = relPath;
  }
}

export interface TaskDirEntry {
  name: string;
  relPath: string;
  kind: 'dir' | 'file';
  sizeBytes?: number;
  mtimeMs?: number;
  readOnly: boolean;
  category: TaskFileCategory;
}

export interface ListTaskDirResult {
  relPath: string;
  entries: TaskDirEntry[];
}

export interface SearchTaskFilesOptions {
  query: string;
  scope?: TaskSearchScope;
  limit?: number;
}

export interface SearchTaskFileEntry {
  relPath: string;
  name: string;
  sizeBytes: number;
  readOnly: boolean;
  category: TaskFileCategory;
}

export interface SearchTaskFilesResult {
  query: string;
  scope: TaskSearchScope;
  files: SearchTaskFileEntry[];
  truncated: boolean;
}

export interface ReadTaskFileResult {
  relPath: string;
  content: string;
  isBinary: boolean;
  truncated: boolean;
  totalBytes: number;
  lineCount: number;
  readOnly: boolean;
  language: TaskFileLanguage;
}

export interface WriteTaskFileResult {
  relPath: string;
  sizeBytes: number;
  lineCount: number;
}

export interface GetStage2FileDiffOptions {
  branchId?: string;
  baseRef?: string;
  targetRef?: string;
  filePath?: string;
}

export interface Stage2DiffFileEntry {
  path: string;
  oldPath?: string;
  status: Stage2DiffStatus;
  insertions: number;
  deletions: number;
  isBinary: boolean;
}

export interface Stage2SingleFileDiff {
  path: string;
  patch: string;
  originalContent: string;
  modifiedContent: string;
  isBinary: boolean;
  truncated: boolean;
}

export interface GetStage2FileDiffResult {
  mode: 'refs' | 'worktree';
  branchId?: string;
  baseRef: string;
  targetRef?: string;
  files: Stage2DiffFileEntry[];
  fileDiff?: Stage2SingleFileDiff;
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === 'object' && err !== null && 'code' in err;
}

function isPathWithinRoot(realRoot: string, candidatePath: string): boolean {
  const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const normCand = process.platform === 'win32' ? candidatePath.toLowerCase() : candidatePath;
  const rel = path.relative(normRoot, normCand);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

/**
 * Validate and normalize a user-supplied relative path (rejecting null bytes, absolute paths,
 * drive prefixes, and `..` traversal segments).
 */
function normalizeRelativeSegments(relPath: string): string[] {
  if (relPath.includes('\0')) {
    throw new PathContainmentError('Path must not contain null bytes', relPath);
  }
  if (
    relPath.startsWith('/') ||
    relPath.startsWith('\\') ||
    /^[a-zA-Z]:/.test(relPath) ||
    path.isAbsolute(relPath)
  ) {
    throw new PathContainmentError(`Absolute paths are not allowed: "${relPath}"`, relPath);
  }

  const rawSegments = relPath.split(/[\\/]+/);
  const cleanSegments: string[] = [];
  for (const seg of rawSegments) {
    if (seg === '' || seg === '.') {
      continue;
    }
    if (seg === '..') {
      throw new PathContainmentError(`Path traversal ("..") is not allowed: "${relPath}"`, relPath);
    }
    cleanSegments.push(seg);
  }
  return cleanSegments;
}

async function resolveContainedDetailed(
  taskDir: string,
  relPath: string,
): Promise<{ absPath: string; normRelPath: string; realTaskDir: string }> {
  if (taskDir.includes('\0')) {
    throw new PathContainmentError('Task directory must not contain null bytes', relPath);
  }

  const segments = normalizeRelativeSegments(relPath);
  const normRelPath = segments.join('/');
  const realTaskDir = await fs.realpath(path.resolve(taskDir));
  const candidatePath =
    segments.length === 0 ? realTaskDir : path.resolve(realTaskDir, ...segments);

  if (!isPathWithinRoot(realTaskDir, candidatePath)) {
    throw new PathContainmentError(
      `Resolved path escapes task directory: "${relPath}"`,
      relPath,
    );
  }

  // Verify realpath containment for the target (if it exists) or nearest existing ancestor,
  // including checking symlink targets for dangling symlinks.
  let cursor = candidatePath;
  while (true) {
    let stat;
    try {
      stat = await fs.lstat(cursor);
    } catch (err) {
      if (isErrnoException(err) && err.code === 'ENOENT') {
        if (cursor === realTaskDir) {
          break;
        }
        const parent = path.dirname(cursor);
        if (parent === cursor || !isPathWithinRoot(realTaskDir, parent)) {
          throw new PathContainmentError(
            `Path escapes task directory boundary: "${relPath}"`,
            relPath,
          );
        }
        cursor = parent;
        continue;
      }
      throw err;
    }

    if (stat.isSymbolicLink()) {
      try {
        const realCursor = await fs.realpath(cursor);
        if (!isPathWithinRoot(realTaskDir, realCursor)) {
          throw new PathContainmentError(
            `Symlink target escapes task directory: "${relPath}"`,
            relPath,
          );
        }
        if (cursor === candidatePath) {
          return { absPath: realCursor, normRelPath, realTaskDir };
        }
      } catch (err) {
        if (err instanceof PathContainmentError) {
          throw err;
        }
        if (isErrnoException(err) && err.code === 'ENOENT') {
          const linkTarget = await fs.readlink(cursor);
          const resolvedLink = path.resolve(path.dirname(cursor), linkTarget);
          if (!isPathWithinRoot(realTaskDir, resolvedLink)) {
            throw new PathContainmentError(
              `Symlink target escapes task directory: "${relPath}"`,
              relPath,
            );
          }
        } else {
          throw err;
        }
      }
      break;
    }

    const realCursor = await fs.realpath(cursor);
    if (!isPathWithinRoot(realTaskDir, realCursor)) {
      throw new PathContainmentError(
        `Resolved path escapes task directory: "${relPath}"`,
        relPath,
      );
    }
    if (cursor === candidatePath) {
      return { absPath: realCursor, normRelPath, realTaskDir };
    }
    break;
  }

  return { absPath: candidatePath, normRelPath, realTaskDir };
}

/**
 * Strictly resolve `relPath` inside `taskDir`, rejecting null bytes, absolute paths,
 * `..` traversal, and any symlinks escaping `taskDir`.
 */
export async function resolveContainedTaskPath(
  taskDir: string,
  relPath: string,
): Promise<string> {
  const { absPath } = await resolveContainedDetailed(taskDir, relPath);
  return absPath;
}

function isWritableStage2BranchFilePath(normRelPath: string): boolean {
  const parts = normRelPath.split('/');
  // Must be stage2/branches/<branchId>/<subpath...>
  if (parts.length < 4) {
    return false;
  }
  if (parts[0] !== 'stage2' || parts[1] !== 'branches') {
    return false;
  }
  const branchId = parts[2];
  if (!branchId || branchId === '.' || branchId === '..') {
    return false;
  }
  // Protect Git worktree metadata file/dir inside branch root
  if (parts[3] === '.git') {
    return false;
  }
  return true;
}

function classifyTaskEntry(
  normRelPath: string,
  kind: 'dir' | 'file',
): { category: TaskFileCategory; readOnly: boolean } {
  if (!normRelPath) {
    return { category: 'other', readOnly: true };
  }
  const parts = normRelPath.split('/');
  const top = parts[0]!;

  if (top === 'frozen') {
    return { category: 'frozen', readOnly: true };
  }
  if (top === 'delivery') {
    return { category: 'delivery', readOnly: true };
  }
  if (top === 'stage2') {
    if (kind === 'file') {
      return {
        category: 'stage2',
        readOnly: !isWritableStage2BranchFilePath(normRelPath),
      };
    }
    // Directories inside stage2/branches/<branchId>(/...) are editable workspaces
    const isEditableBranchDir =
      parts.length >= 3 &&
      parts[1] === 'branches' &&
      parts[2] !== '.git' &&
      parts[3] !== '.git';
    return {
      category: 'stage2',
      readOnly: !isEditableBranchDir,
    };
  }
  if (parts.length === 1 && META_ROOT_FILES.has(top)) {
    return { category: 'meta', readOnly: true };
  }
  return { category: 'other', readOnly: true };
}

function inferLanguage(relPath: string): TaskFileLanguage {
  const base = path.posix.basename(relPath).toLowerCase();
  if (base === 'cmakelists.txt' || base.endsWith('.cmake')) {
    return 'cmake';
  }
  const ext = path.posix.extname(base);
  switch (ext) {
    case '.cpp':
    case '.cc':
    case '.cxx':
    case '.c':
    case '.h':
    case '.hpp':
    case '.hh':
    case '.cu':
    case '.cuh':
      return 'cpp';
    case '.py':
    case '.pyi':
      return 'python';
    case '.json':
    case '.jsonl':
      return 'json';
    case '.md':
    case '.markdown':
      return 'markdown';
    case '.sh':
    case '.bash':
    case '.zsh':
      return 'shell';
    default:
      return 'text';
  }
}

function countLines(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  return text.split(/\r?\n/).length;
}

/**
 * Single-level lazy directory listing under `taskDir` with directories sorted first
 * and entries ordered lexicographically by name.
 */
export async function listTaskDir(
  taskDir: string,
  relPath = '',
): Promise<ListTaskDirResult> {
  const { absPath, normRelPath, realTaskDir } = await resolveContainedDetailed(taskDir, relPath);
  const dirStat = await fs.stat(absPath);
  if (!dirStat.isDirectory()) {
    throw new TaskFsInvalidTargetError(`Target path is not a directory: "${relPath}"`, relPath);
  }

  const dirents = await fs.readdir(absPath, { withFileTypes: true });
  const entries: TaskDirEntry[] = [];

  for (const dirent of dirents) {
    const childAbs = path.join(absPath, dirent.name);
    const childRel = normRelPath ? `${normRelPath}/${dirent.name}` : dirent.name;

    let kind: 'dir' | 'file' | undefined;
    let stat;

    if (dirent.isSymbolicLink()) {
      try {
        const realTarget = await fs.realpath(childAbs);
        if (!isPathWithinRoot(realTaskDir, realTarget)) {
          // Never expose symlinks pointing outside the task directory
          continue;
        }
        stat = await fs.stat(realTarget);
        kind = stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : undefined;
      } catch {
        continue;
      }
    } else if (dirent.isDirectory()) {
      kind = 'dir';
      stat = await fs.stat(childAbs).catch(() => undefined);
    } else if (dirent.isFile()) {
      kind = 'file';
      stat = await fs.stat(childAbs).catch(() => undefined);
    }

    if (!kind) {
      continue;
    }

    const { category, readOnly } = classifyTaskEntry(childRel, kind);
    entries.push({
      name: dirent.name,
      relPath: childRel,
      kind,
      ...(kind === 'file' && stat ? { sizeBytes: stat.size } : {}),
      ...(stat ? { mtimeMs: stat.mtimeMs } : {}),
      readOnly,
      category,
    });
  }

  entries.sort((a, b) => {
    if (a.kind !== b.kind) {
      return a.kind === 'dir' ? -1 : 1;
    }
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });

  return { relPath: normRelPath, entries };
}

/**
 * Recursively search files inside `taskDir` (skipping VCS/build/vendor directories),
 * filtered by `scope` and case-insensitive substring match against filename or relative path.
 */
export async function searchTaskFiles(
  taskDir: string,
  options: SearchTaskFilesOptions,
): Promise<SearchTaskFilesResult> {
  const scope: TaskSearchScope = options.scope ?? 'all';
  const limit = Math.max(1, options.limit ?? DEFAULT_SEARCH_LIMIT);
  const query = options.query;
  const needle = query.trim().toLowerCase();

  const realTaskDir = await fs.realpath(path.resolve(taskDir));
  const startRel = scope === 'all' ? '' : scope;
  const startAbs = startRel ? path.join(realTaskDir, startRel) : realTaskDir;

  try {
    const startStat = await fs.lstat(startAbs);
    if (startStat.isSymbolicLink()) {
      const realStart = await fs.realpath(startAbs);
      if (!isPathWithinRoot(realTaskDir, realStart)) {
        throw new PathContainmentError(`Search scope symlink escapes taskDir: "${scope}"`, scope);
      }
    }
    if (!startStat.isDirectory()) {
      return { query, scope, files: [], truncated: false };
    }
  } catch (err) {
    if (isErrnoException(err) && err.code === 'ENOENT') {
      return { query, scope, files: [], truncated: false };
    }
    throw err;
  }

  const collected: SearchTaskFileEntry[] = [];
  let truncated = false;

  const walk = async (dirAbs: string, dirRel: string): Promise<void> => {
    if (truncated) {
      return;
    }
    const dirents = await fs.readdir(dirAbs, { withFileTypes: true });
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const dirent of dirents) {
      if (truncated) {
        return;
      }
      if (dirent.isSymbolicLink()) {
        continue;
      }
      const childAbs = path.join(dirAbs, dirent.name);
      const childRel = dirRel ? `${dirRel}/${dirent.name}` : dirent.name;

      if (dirent.isDirectory()) {
        if (SEARCH_SKIP_DIRS.has(dirent.name)) {
          continue;
        }
        await walk(childAbs, childRel);
      } else if (dirent.isFile()) {
        const matches =
          needle.length === 0 ||
          dirent.name.toLowerCase().includes(needle) ||
          childRel.toLowerCase().includes(needle);
        if (!matches) {
          continue;
        }
        if (collected.length >= limit) {
          truncated = true;
          return;
        }
        const stat = await fs.stat(childAbs);
        const { category, readOnly } = classifyTaskEntry(childRel, 'file');
        collected.push({
          relPath: childRel,
          name: dirent.name,
          sizeBytes: stat.size,
          readOnly,
          category,
        });
      }
    }
  };

  await walk(startAbs, startRel);
  return { query, scope, files: collected, truncated };
}

/**
 * Safely read a file inside `taskDir`, probing the first 8KB for null bytes to reject
 * binary files and truncating text files beyond `maxBytes`.
 */
export async function readTaskFile(
  taskDir: string,
  relPath: string,
  maxBytes = DEFAULT_READ_MAX_BYTES,
): Promise<ReadTaskFileResult> {
  const { absPath, normRelPath } = await resolveContainedDetailed(taskDir, relPath);
  const stat = await fs.stat(absPath);
  if (!stat.isFile()) {
    throw new TaskFsInvalidTargetError(`Target path is not a regular file: "${relPath}"`, relPath);
  }

  const totalBytes = stat.size;
  const { readOnly } = classifyTaskEntry(normRelPath, 'file');
  const language = inferLanguage(normRelPath);

  if (totalBytes === 0) {
    return {
      relPath: normRelPath,
      content: '',
      isBinary: false,
      truncated: false,
      totalBytes: 0,
      lineCount: 0,
      readOnly,
      language,
    };
  }

  const probeLen = Math.min(BINARY_PROBE_BYTES, totalBytes);
  const targetReadLen = Math.min(maxBytes, totalBytes);
  const handle = await fs.open(absPath, 'r');
  try {
    const probeBuf = Buffer.allocUnsafe(probeLen);
    let probeRead = 0;
    while (probeRead < probeLen) {
      const { bytesRead } = await handle.read(probeBuf, probeRead, probeLen - probeRead, probeRead);
      if (bytesRead === 0) break;
      probeRead += bytesRead;
    }

    if (probeBuf.subarray(0, probeRead).includes(0)) {
      return {
        relPath: normRelPath,
        content: '',
        isBinary: true,
        truncated: false,
        totalBytes,
        lineCount: 0,
        readOnly,
        language,
      };
    }

    let contentBuf: Buffer;
    if (targetReadLen <= probeRead) {
      contentBuf = probeBuf.subarray(0, targetReadLen);
    } else {
      contentBuf = Buffer.allocUnsafe(targetReadLen);
      probeBuf.subarray(0, probeRead).copy(contentBuf, 0);
      let offset = probeRead;
      while (offset < targetReadLen) {
        const { bytesRead } = await handle.read(
          contentBuf,
          offset,
          targetReadLen - offset,
          offset,
        );
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset < targetReadLen) {
        contentBuf = contentBuf.subarray(0, offset);
      }
    }

    const content = contentBuf.toString('utf8');
    return {
      relPath: normRelPath,
      content,
      isBinary: false,
      truncated: totalBytes > maxBytes,
      totalBytes,
      lineCount: countLines(content),
      readOnly,
      language,
    };
  } finally {
    await handle.close();
  }
}

/**
 * Atomically write a file inside `taskDir`, strictly enforcing that only source files
 * under `stage2/branches/<branchId>/...` (excluding `.git`) are writable.
 */
export async function writeTaskFile(
  taskDir: string,
  relPath: string,
  content: string,
): Promise<WriteTaskFileResult> {
  const { absPath, normRelPath } = await resolveContainedDetailed(taskDir, relPath);
  if (!isWritableStage2BranchFilePath(normRelPath)) {
    throw new ReadOnlyTaskPathError(
      `Refusing write to read-only task path "${normRelPath}": only files under stage2/branches/<branchId>/... are writable`,
      normRelPath,
    );
  }

  await writeFileAtomic(absPath, content);
  return {
    relPath: normRelPath,
    sizeBytes: Buffer.byteLength(content, 'utf8'),
    lineCount: countLines(content),
  };
}

function assertSafeGitRefArg(ref: string, label: string): void {
  if (!ref || ref.includes('\0') || ref.startsWith('-')) {
    throw new TaskFsGitError(`Invalid git ${label}: "${ref}"`);
  }
}

function runGitBuffer(
  args: readonly string[],
  opts?: { cwd?: string; allowExitCodes?: readonly number[] },
): Promise<{ stdout: Buffer; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [...args],
      {
        cwd: opts?.cwd,
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
        encoding: 'buffer',
      },
      (err, stdout, stderr) => {
        const outBuf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? '');
        const errText = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? '');
        if (err !== null) {
          const code = typeof (err as { code?: unknown }).code === 'number'
            ? (err as { code: number }).code
            : 1;
          if (opts?.allowExitCodes?.includes(code)) {
            resolve({ stdout: outBuf, stderr: errText, exitCode: code });
            return;
          }
          const cmd = `git ${args.join(' ')}`;
          const detail = errText.trim() || err.message;
          reject(new TaskFsGitError(`${cmd} failed: ${detail}`, cmd, errText));
          return;
        }
        resolve({ stdout: outBuf, stderr: errText, exitCode: 0 });
      },
    );
  });
}

function normalizeGitStatus(raw: string): Stage2DiffStatus {
  const code = raw[0];
  if (code === 'A' || code === 'C') return 'A';
  if (code === 'D') return 'D';
  if (code === 'R') return 'R';
  return 'M';
}

function parseNameStatusZ(
  buf: Buffer,
): Map<string, { status: Stage2DiffStatus; oldPath?: string }> {
  const text = buf.toString('utf8');
  const tokens = text.split('\0');
  if (tokens.length > 0 && tokens[tokens.length - 1] === '') {
    tokens.pop();
  }

  const map = new Map<string, { status: Stage2DiffStatus; oldPath?: string }>();
  let i = 0;
  while (i < tokens.length) {
    const rawStatus = tokens[i++]!;
    const status = normalizeGitStatus(rawStatus);
    if (rawStatus.startsWith('R') || rawStatus.startsWith('C')) {
      const oldPath = tokens[i++] ?? '';
      const newPath = tokens[i++] ?? '';
      if (newPath) {
        map.set(newPath, {
          status,
          ...(status === 'R' && oldPath ? { oldPath } : {}),
        });
      }
    } else {
      const filePath = tokens[i++] ?? '';
      if (filePath) {
        map.set(filePath, { status });
      }
    }
  }
  return map;
}

function parseNumstatZ(
  buf: Buffer,
): Map<string, { insertions: number; deletions: number; isBinary: boolean; oldPath?: string }> {
  const text = buf.toString('utf8');
  const tokens = text.split('\0');
  if (tokens.length > 0 && tokens[tokens.length - 1] === '') {
    tokens.pop();
  }

  const map = new Map<
    string,
    { insertions: number; deletions: number; isBinary: boolean; oldPath?: string }
  >();
  let i = 0;
  while (i < tokens.length) {
    const entry = tokens[i++]!;
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(entry);
    if (!match) {
      continue;
    }
    const insRaw = match[1]!;
    const delRaw = match[2]!;
    const rest = match[3]!;
    const isBinary = insRaw === '-' || delRaw === '-';
    const insertions = isBinary ? 0 : Number.parseInt(insRaw, 10);
    const deletions = isBinary ? 0 : Number.parseInt(delRaw, 10);

    if (rest === '') {
      const oldPath = tokens[i++] ?? '';
      const newPath = tokens[i++] ?? '';
      if (newPath) {
        map.set(newPath, {
          insertions,
          deletions,
          isBinary,
          ...(oldPath ? { oldPath } : {}),
        });
      }
    } else {
      map.set(rest, { insertions, deletions, isBinary });
    }
  }
  return map;
}

function parseUntrackedStatusZ(buf: Buffer): string[] {
  const text = buf.toString('utf8');
  const tokens = text.split('\0');
  if (tokens.length > 0 && tokens[tokens.length - 1] === '') {
    tokens.pop();
  }
  const untracked: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    const item = tokens[i++]!;
    if (item.length < 4) {
      continue;
    }
    const code = item.slice(0, 2);
    const filePath = item.slice(3);
    if (code.startsWith('R') || code.startsWith('C')) {
      i += 1; // skip extra rename source token
      continue;
    }
    if (code === '??' && filePath) {
      const firstSeg = filePath.split('/')[0] ?? '';
      if (!SEARCH_SKIP_DIRS.has(firstSeg)) {
        untracked.push(filePath);
      }
    }
  }
  return untracked;
}

async function readBlobFromGitRef(
  gitPrefixArgs: readonly string[],
  ref: string,
  relFilePath: string,
  cwd?: string,
): Promise<Buffer | undefined> {
  const { stdout, exitCode } = await runGitBuffer(
    [...gitPrefixArgs, 'show', `${ref}:${relFilePath}`],
    { cwd, allowExitCodes: [128] },
  );
  if (exitCode !== 0) {
    return undefined;
  }
  return stdout;
}

function decodeContentWithLimit(buf: Buffer): {
  content: string;
  isBinary: boolean;
  truncated: boolean;
} {
  if (buf.subarray(0, BINARY_PROBE_BYTES).includes(0)) {
    return { content: '', isBinary: true, truncated: false };
  }
  const truncated = buf.length > DEFAULT_READ_MAX_BYTES;
  const slice = truncated ? buf.subarray(0, DEFAULT_READ_MAX_BYTES) : buf;
  return {
    content: slice.toString('utf8'),
    isBinary: false,
    truncated,
  };
}

function buildAddedFileUnifiedPatch(filePath: string, content: string, isBinary: boolean): string {
  if (isBinary) {
    return `diff --git a/${filePath} b/${filePath}\nnew file mode 100644\nBinary files /dev/null and b/${filePath} differ\n`;
  }
  const lines = content.length === 0 ? [] : content.split(/\r?\n/);
  if (lines.length === 0) {
    return `diff --git a/${filePath} b/${filePath}\nnew file mode 100644\n--- /dev/null\n+++ b/${filePath}\n`;
  }
  const body = lines.map((line) => `+${line}`).join('\n');
  return `diff --git a/${filePath} b/${filePath}\nnew file mode 100644\n--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,${lines.length} @@\n${body}\n`;
}

/**
 * Inspect Stage 2 diffs either between two candidate/commit refs (`baseRef` + `targetRef`)
 * or for a branch worktree (`branchId` + optional `baseRef`, defaulting to `HEAD`, including
 * uncommitted/untracked local edits). Optionally returns single-file original/modified contents
 * and patch capped at 512KB per side.
 */
export async function getStage2FileDiff(
  taskDir: string,
  options: GetStage2FileDiffOptions,
): Promise<GetStage2FileDiffResult> {
  const realTaskDir = await fs.realpath(path.resolve(taskDir));
  const repoDir = path.join(realTaskDir, 'stage2', 'repo.git');

  let normalizedFilePath: string | undefined;
  if (options.filePath !== undefined) {
    const segs = normalizeRelativeSegments(options.filePath);
    if (segs.length === 0) {
      throw new PathContainmentError('filePath must not be empty', options.filePath);
    }
    normalizedFilePath = segs.join('/');
  }

  const isDualRefMode = Boolean(options.baseRef && options.targetRef);
  if (!isDualRefMode && !options.branchId) {
    throw new TaskFsGitError(
      'Either branchId (worktree mode) or both baseRef and targetRef (refs mode) must be provided',
    );
  }

  if (isDualRefMode) {
    const baseRef = options.baseRef!;
    const targetRef = options.targetRef!;
    assertSafeGitRefArg(baseRef, 'baseRef');
    assertSafeGitRefArg(targetRef, 'targetRef');

    const gitPrefix = ['-c', 'core.quotepath=false', '--git-dir', repoDir];
    await Promise.all([
      runGitBuffer([...gitPrefix, 'rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`]),
      runGitBuffer([
        ...gitPrefix,
        'rev-parse',
        '--verify',
        '--end-of-options',
        `${targetRef}^{commit}`,
      ]),
    ]);

    const [numstatRes, nameStatusRes] = await Promise.all([
      runGitBuffer([...gitPrefix, 'diff', '--numstat', '-z', baseRef, targetRef]),
      runGitBuffer([...gitPrefix, 'diff', '--name-status', '-z', baseRef, targetRef]),
    ]);

    const numstatMap = parseNumstatZ(numstatRes.stdout);
    const nameStatusMap = parseNameStatusZ(nameStatusRes.stdout);

    const allPaths = new Set([...nameStatusMap.keys(), ...numstatMap.keys()]);
    const files: Stage2DiffFileEntry[] = [...allPaths]
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((filePath) => {
        const ns = nameStatusMap.get(filePath);
        const num = numstatMap.get(filePath);
        const oldPath = ns?.oldPath ?? num?.oldPath;
        return {
          path: filePath,
          ...(oldPath ? { oldPath } : {}),
          status: ns?.status ?? 'M',
          insertions: num?.insertions ?? 0,
          deletions: num?.deletions ?? 0,
          isBinary: num?.isBinary ?? false,
        };
      });

    let fileDiff: Stage2SingleFileDiff | undefined;
    if (normalizedFilePath) {
      const matchedEntry = files.find((f) => f.path === normalizedFilePath);
      const origPath = matchedEntry?.oldPath ?? normalizedFilePath;

      const [patchRes, origBuf, modBuf] = await Promise.all([
        runGitBuffer([...gitPrefix, 'diff', baseRef, targetRef, '--', normalizedFilePath]),
        matchedEntry?.status === 'A'
          ? Promise.resolve(undefined)
          : readBlobFromGitRef(gitPrefix, baseRef, origPath),
        matchedEntry?.status === 'D'
          ? Promise.resolve(undefined)
          : readBlobFromGitRef(gitPrefix, targetRef, normalizedFilePath),
      ]);

      const origDecoded = decodeContentWithLimit(origBuf ?? Buffer.alloc(0));
      const modDecoded = decodeContentWithLimit(modBuf ?? Buffer.alloc(0));
      const isBinary = Boolean(matchedEntry?.isBinary || origDecoded.isBinary || modDecoded.isBinary);

      fileDiff = {
        path: normalizedFilePath,
        patch: patchRes.stdout.toString('utf8'),
        originalContent: isBinary ? '' : origDecoded.content,
        modifiedContent: isBinary ? '' : modDecoded.content,
        isBinary,
        truncated: isBinary ? false : origDecoded.truncated || modDecoded.truncated,
      };
    }

    return {
      mode: 'refs',
      ...(options.branchId ? { branchId: options.branchId } : {}),
      baseRef,
      targetRef,
      files,
      ...(fileDiff ? { fileDiff } : {}),
    };
  }

  // Worktree mode: compare stage2/branches/<branchId> against baseRef ?? HEAD (including dirty/untracked)
  const branchId = options.branchId!;
  if (branchId.includes('/') || branchId.includes('\\') || branchId === '..' || branchId === '.') {
    throw new PathContainmentError(`Invalid branchId: "${branchId}"`, branchId);
  }
  const worktreeDir = await resolveContainedTaskPath(realTaskDir, `stage2/branches/${branchId}`);
  const worktreeStat = await fs.stat(worktreeDir);
  if (!worktreeStat.isDirectory()) {
    throw new TaskFsInvalidTargetError(`Branch worktree is not a directory: "${branchId}"`, branchId);
  }

  const baseRef = options.baseRef ?? 'HEAD';
  assertSafeGitRefArg(baseRef, 'baseRef');

  // Loader-owned skill mounts are workspace-local knowledge copies, never candidate source.
  const loaderMountPaths: string[] = [];
  try {
    const record = JSON.parse(
      (await fs.readFile(path.join(worktreeDir, '.multiops-stage-skills.json'), 'utf8')).replace(
        /^﻿/,
        '',
      ),
    ) as { skills?: Array<{ targetRelPath?: unknown }> };
    for (const entry of record.skills ?? []) {
      if (typeof entry.targetRelPath === 'string' && entry.targetRelPath.length > 0) {
        loaderMountPaths.push(entry.targetRelPath.replaceAll('\\', '/').replace(/\/+$/, ''));
      }
    }
  } catch {
    // No mount record: ordinary diff behavior.
  }
  const isLoaderPath = (relPath: string): boolean => {
    const normalized = relPath.replaceAll('\\', '/');
    return (
      normalized === '.multiops-stage-skills.json' ||
      loaderMountPaths.some(
        (mount) => normalized === mount || normalized.startsWith(`${mount}/`),
      )
    );
  };

  const gitPrefix = ['-c', 'core.quotepath=false'];
  await runGitBuffer(
    [...gitPrefix, 'rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`],
    { cwd: worktreeDir },
  );

  const [numstatRes, nameStatusRes, untrackedRes] = await Promise.all([
    runGitBuffer([...gitPrefix, 'diff', '--numstat', '-z', baseRef], { cwd: worktreeDir }),
    runGitBuffer([...gitPrefix, 'diff', '--name-status', '-z', baseRef], { cwd: worktreeDir }),
    runGitBuffer([...gitPrefix, 'status', '--porcelain=v1', '-z', '-uall'], { cwd: worktreeDir }),
  ]);

  const numstatMap = parseNumstatZ(numstatRes.stdout);
  const nameStatusMap = parseNameStatusZ(nameStatusRes.stdout);
  const untrackedPaths = parseUntrackedStatusZ(untrackedRes.stdout);

  const filesMap = new Map<string, Stage2DiffFileEntry>();
  for (const filePath of new Set([...nameStatusMap.keys(), ...numstatMap.keys()])) {
    if (isLoaderPath(filePath)) {
      continue;
    }
    const ns = nameStatusMap.get(filePath);
    const num = numstatMap.get(filePath);
    const oldPath = ns?.oldPath ?? num?.oldPath;
    filesMap.set(filePath, {
      path: filePath,
      ...(oldPath ? { oldPath } : {}),
      status: ns?.status ?? 'M',
      insertions: num?.insertions ?? 0,
      deletions: num?.deletions ?? 0,
      isBinary: num?.isBinary ?? false,
    });
  }

  for (const untrackedPath of untrackedPaths) {
    if (filesMap.has(untrackedPath) || isLoaderPath(untrackedPath)) {
      continue;
    }
    const readRes = await readTaskFile(worktreeDir, untrackedPath).catch(() => undefined);
    filesMap.set(untrackedPath, {
      path: untrackedPath,
      status: 'A',
      insertions: readRes && !readRes.isBinary ? readRes.lineCount : 0,
      deletions: 0,
      isBinary: readRes?.isBinary ?? false,
    });
  }

  const files = [...filesMap.values()].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );

  let fileDiff: Stage2SingleFileDiff | undefined;
  if (normalizedFilePath && !isLoaderPath(normalizedFilePath)) {
    const matchedEntry = filesMap.get(normalizedFilePath);
    const origPath = matchedEntry?.oldPath ?? normalizedFilePath;
    const isUntracked = untrackedPaths.includes(normalizedFilePath);

    const [patchRes, origBuf, modAbsPath] = await Promise.all([
      isUntracked
        ? Promise.resolve(undefined)
        : runGitBuffer([...gitPrefix, 'diff', baseRef, '--', normalizedFilePath], {
            cwd: worktreeDir,
          }),
      matchedEntry?.status === 'A'
        ? Promise.resolve(undefined)
        : readBlobFromGitRef(gitPrefix, baseRef, origPath, worktreeDir),
      resolveContainedTaskPath(worktreeDir, normalizedFilePath),
    ]);

    let modBuf: Buffer | undefined;
    try {
      const modStat = await fs.stat(modAbsPath);
      if (modStat.isFile()) {
        const readLen = Math.min(modStat.size, DEFAULT_READ_MAX_BYTES + 1);
        const fh = await fs.open(modAbsPath, 'r');
        try {
          const buf = Buffer.allocUnsafe(readLen);
          let offset = 0;
          while (offset < readLen) {
            const { bytesRead } = await fh.read(buf, offset, readLen - offset, offset);
            if (bytesRead === 0) break;
            offset += bytesRead;
          }
          modBuf = buf.subarray(0, offset);
        } finally {
          await fh.close();
        }
      }
    } catch (err) {
      if (!isErrnoException(err) || err.code !== 'ENOENT') {
        throw err;
      }
    }

    const origDecoded = decodeContentWithLimit(origBuf ?? Buffer.alloc(0));
    const modDecoded = decodeContentWithLimit(modBuf ?? Buffer.alloc(0));
    const isBinary = Boolean(matchedEntry?.isBinary || origDecoded.isBinary || modDecoded.isBinary);

    const patch = isUntracked
      ? buildAddedFileUnifiedPatch(normalizedFilePath, modDecoded.content, isBinary)
      : patchRes?.stdout.toString('utf8') ?? '';

    fileDiff = {
      path: normalizedFilePath,
      patch,
      originalContent: isBinary ? '' : origDecoded.content,
      modifiedContent: isBinary ? '' : modDecoded.content,
      isBinary,
      truncated: isBinary ? false : origDecoded.truncated || modDecoded.truncated,
    };
  }

  return {
    mode: 'worktree',
    branchId,
    baseRef,
    files,
    ...(fileDiff ? { fileDiff } : {}),
  };
}
