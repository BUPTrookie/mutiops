import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ZodType, ZodTypeDef } from 'zod';

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80, 120, 160] as const;

const fileWriteQueues = new Map<string, Promise<void>>();

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === 'object' && err !== null && 'code' in err;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Serialize async operations targeting the same file path within the current process.
 */
async function withFileWriteLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(filePath);
  const previous = fileWriteQueues.get(key) ?? Promise.resolve();

  let releaseCurrent!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });

  const chained = previous.then(() => current);
  fileWriteQueues.set(key, chained);

  await previous;
  try {
    return await fn();
  } finally {
    releaseCurrent();
    if (fileWriteQueues.get(key) === chained) {
      fileWriteQueues.delete(key);
    }
  }
}

async function renameWithRetry(srcPath: string, destPath: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      await fs.rename(srcPath, destPath);
      return;
    } catch (err) {
      lastError = err;
      const shouldRetry =
        attempt < RENAME_RETRY_DELAYS_MS.length &&
        isErrnoException(err) &&
        err.code !== undefined &&
        RETRYABLE_RENAME_CODES.has(err.code);

      if (!shouldRetry) {
        throw err;
      }

      const delayMs = RENAME_RETRY_DELAYS_MS[attempt]!;
      await sleep(delayMs);
    }
  }
  throw lastError;
}

async function syncParentDirectoryBestEffort(dirPath: string): Promise<void> {
  if (process.platform === 'win32') {
    return;
  }
  let dirHandle: fs.FileHandle | undefined;
  try {
    dirHandle = await fs.open(dirPath, 'r');
    await dirHandle.sync();
  } catch (err) {
    if (
      isErrnoException(err) &&
      (err.code === 'EISDIR' || err.code === 'EPERM' || err.code === 'EINVAL')
    ) {
      return;
    }
    throw err;
  } finally {
    await dirHandle?.close().catch(() => undefined);
  }
}

/**
 * Atomically write a file using same-directory temp file -> fsync -> rename.
 */
export async function writeFileAtomic(
  filePath: string,
  content: string | Uint8Array,
): Promise<void> {
  const resolvedPath = path.resolve(filePath);
  const dirPath = path.dirname(resolvedPath);
  await fs.mkdir(dirPath, { recursive: true });

  const baseName = path.basename(resolvedPath);
  const tmpPath = path.join(dirPath, `.${baseName}.${process.pid}.${crypto.randomUUID()}.tmp`);

  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(tmpPath, 'wx');
    if (typeof content === 'string') {
      await handle.writeFile(content, 'utf8');
    } else {
      await handle.writeFile(content);
    }
    await handle.sync();
    await handle.close();
    handle = undefined;

    await renameWithRetry(tmpPath, resolvedPath);
    await syncParentDirectoryBestEffort(dirPath);
  } catch (err) {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Atomically serialize and write a JSON document with trailing newline.
 */
export async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  await writeFileAtomic(filePath, serialized);
}

/**
 * Read a JSON file and optionally validate it with a Zod schema.
 */
export async function readJsonFile<T = unknown>(
  filePath: string,
  schema?: ZodType<T, ZodTypeDef, unknown>,
): Promise<T> {
  const raw = await fs.readFile(filePath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new SyntaxError(`Invalid JSON in "${filePath}": ${message}`);
  }

  if (schema !== undefined) {
    return schema.parse(parsed);
  }
  return parsed as T;
}

/**
 * Append a single JSON record as an fsynced line to a JSONL file.
 */
export async function appendJsonlLine(filePath: string, record: unknown): Promise<void> {
  const resolvedPath = path.resolve(filePath);
  const dirPath = path.dirname(resolvedPath);
  const line = `${JSON.stringify(record)}\n`;

  await withFileWriteLock(resolvedPath, async () => {
    await fs.mkdir(dirPath, { recursive: true });
    let handle: fs.FileHandle | undefined;
    try {
      handle = await fs.open(resolvedPath, 'a');
      await handle.writeFile(line, 'utf8');
      await handle.sync();
    } finally {
      await handle?.close();
    }
  });
}

export interface ReadJsonlOptions {
  /** Return only records whose numeric `seq` field is strictly greater than `afterSeq`. */
  afterSeq?: number;
  /** Return an empty array if the JSONL file does not exist. */
  allowMissing?: boolean;
}

/**
 * Read all records from a JSONL file, optionally validating each line and filtering by `seq > afterSeq`.
 */
export async function readJsonlFile<T = unknown>(
  filePath: string,
  schema?: ZodType<T, ZodTypeDef, unknown>,
  opts?: ReadJsonlOptions,
): Promise<T[]> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if (opts?.allowMissing === true && isErrnoException(err) && err.code === 'ENOENT') {
      return [];
    }
    throw err;
  }

  const results: T[] = [];
  const lines = raw.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed.length === 0) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new SyntaxError(`Invalid JSONL at "${filePath}" line ${i + 1}: ${message}`);
    }

    const validated = schema !== undefined ? schema.parse(parsed) : (parsed as T);

    if (opts?.afterSeq !== undefined) {
      if (
        typeof validated === 'object' &&
        validated !== null &&
        'seq' in validated &&
        typeof (validated as { seq: unknown }).seq === 'number'
      ) {
        if ((validated as { seq: number }).seq <= opts.afterSeq) {
          continue;
        }
      } else {
        continue;
      }
    }

    results.push(validated);
  }

  return results;
}
