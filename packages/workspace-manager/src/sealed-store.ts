import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  SealedRefSchema,
  type BinaryInspectionResult,
  type ExecutionPlan,
  type SealedRef,
  type SealedSealKind,
} from '@multiops/contracts';

const SO_FILE_NAME = 'libmultiops_op.so';
const PROVENANCE_FILE = 'PROVENANCE.json';
const MANIFEST_FILE = 'manifest.json';
const INDEX_FILE = 'index.json';
const DISASM_FILE = 'aicore.sass.txt';
const INSPECTION_FILE = 'inspection.json';

export interface SealedGenerationManifest {
  schemaVersion: '1.0';
  sealedRef: SealedRef;
  previousManifestSha256?: string;
  sourceFiles: string[];
  hasDisassembly: boolean;
  createdAt: string;
}

export interface SealedGenerationIndexEntry {
  genId: string;
  manifestSha256: string;
  previousManifestSha256?: string;
  createdAt: string;
}

export interface SealedGenerationIndex {
  schemaVersion: '1.0';
  updatedAt: string;
  generations: SealedGenerationIndexEntry[];
}

export interface ReadSealedSourceFilesOptions {
  paths?: readonly string[];
  maxBytesPerFile?: number;
  maxTotalBytes?: number;
}

export interface SealedSourceSnapshot {
  genId: string;
  files: string[];
  contents: Record<string, string>;
  truncated: boolean;
}

const DEFAULT_SEALED_MAX_BYTES_PER_FILE = 256 * 1024;
const DEFAULT_SEALED_MAX_TOTAL_BYTES = 1024 * 1024;

export interface WriteSealedGenerationInput {
  genId: string;
  /** Raw shared-library bytes, or an existing path to copy. */
  soBytes?: Uint8Array;
  soPath?: string;
  sealKind?: SealedSealKind;
  backendId?: string;
  executionPlan?: ExecutionPlan;
  abiVersion: string;
  entryPoint: string;
  socVersion: string;
  npuArch: string;
  cannVersion: string;
  sourceCandidateRef?: string;
  sourceCommitSha?: string;
  frozenManifestSha256?: string;
  referenceLatencyUs?: number;
  disasmStatus?: SealedRef['disasmStatus'];
  inspection?: BinaryInspectionResult;
  disasmText?: string;
  sourceFiles?: Record<string, string>;
  provenance?: Record<string, unknown>;
  createdAt?: string;
}

function sha256Bytes(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function sha256Text(text: string): string {
  return sha256Bytes(Buffer.from(text, 'utf8'));
}

function safeGenId(genId: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(genId)) {
    throw new Error(`Invalid sealed generation id "${genId}"`);
  }
  return genId;
}

async function readJson<T>(filePath: string): Promise<T | undefined> {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function normalizeSealedSourceRelPath(raw: string): string {
  const slashNormalized = raw.replace(/\\/g, '/').trim();
  if (slashNormalized.length === 0) {
    throw new Error('Sealed source path must be a non-empty relative path');
  }
  if (
    slashNormalized.includes('\0') ||
    slashNormalized.startsWith('/') ||
    /^[A-Za-z]:/.test(slashNormalized)
  ) {
    throw new Error(`Invalid sealed source path "${raw}"`);
  }
  const segments: string[] = [];
  for (const segment of slashNormalized.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      throw new Error(`Invalid sealed source path "${raw}": traversal is not allowed`);
    }
    segments.push(segment);
  }
  if (segments.length === 0) {
    throw new Error(`Invalid sealed source path "${raw}"`);
  }
  return segments.join('/');
}

function normalizeByteLimit(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function isPathInsideRoot(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/**
 * Immutable, task-scoped store for black-box reference binaries. The `sealed/` tree
 * is deliberately outside every `branches/<id>` worktree.
 */
export class SealedArtifactStore {
  readonly taskStage2Dir: string;
  readonly sealedRoot: string;

  constructor(taskStage2Dir: string) {
    this.taskStage2Dir = path.resolve(taskStage2Dir);
    this.sealedRoot = path.join(this.taskStage2Dir, 'sealed');
  }

  getSealedRootPath(): string {
    return this.sealedRoot;
  }

  getGenerationDir(genId: string): string {
    return path.join(this.sealedRoot, safeGenId(genId));
  }

  async writeSealedGeneration(input: WriteSealedGenerationInput): Promise<SealedRef> {
    const genId = safeGenId(input.genId);
    const generationDir = this.getGenerationDir(genId);
    try {
      await fs.access(generationDir);
      throw new Error(`Sealed generation "${genId}" already exists`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    const soBytes =
      input.soBytes ??
      (input.soPath ? new Uint8Array(await fs.readFile(input.soPath)) : undefined);
    if (!soBytes || soBytes.byteLength === 0) {
      throw new Error(`Sealed generation "${genId}" requires non-empty .so bytes`);
    }
    const soSha256 = sha256Bytes(soBytes);
    const createdAt = input.createdAt ?? new Date().toISOString();

    const refBinDir = path.join(generationDir, 'ref_bin');
    const srcDir = path.join(generationDir, 'src');
    const disasmDir = path.join(generationDir, 'disasm');
    await Promise.all([
      fs.mkdir(refBinDir, { recursive: true }),
      fs.mkdir(srcDir, { recursive: true }),
      fs.mkdir(disasmDir, { recursive: true }),
    ]);

    const localSoPath = path.join(refBinDir, SO_FILE_NAME);
    await fs.writeFile(localSoPath, soBytes);
    if (process.platform !== 'win32') {
      await fs.chmod(localSoPath, 0o444).catch(() => undefined);
    }

    const sealedRef: SealedRef = SealedRefSchema.parse({
      genId,
      ...(input.sealKind ? { sealKind: input.sealKind } : {}),
      ...(input.backendId ? { backendId: input.backendId } : {}),
      ...(input.executionPlan ? { executionPlan: input.executionPlan } : {}),
      soPath: localSoPath,
      soSha256,
      soBytes: soBytes.byteLength,
      abiVersion: input.abiVersion,
      entryPoint: input.entryPoint,
      socVersion: input.socVersion,
      npuArch: input.npuArch,
      cannVersion: input.cannVersion,
      ...(input.sourceCandidateRef ? { sourceCandidateRef: input.sourceCandidateRef } : {}),
      ...(input.sourceCommitSha ? { sourceCommitSha: input.sourceCommitSha } : {}),
      ...(input.frozenManifestSha256
        ? { frozenManifestSha256: input.frozenManifestSha256 }
        : {}),
      disasmStatus:
        input.disasmStatus ??
        input.inspection?.verdict ??
        (input.disasmText ? 'ASM-OK' : 'ASM-WAIVED'),
      ...(input.referenceLatencyUs !== undefined
        ? { referenceLatencyUs: input.referenceLatencyUs }
        : {}),
      createdAt,
    });

    const sourceFiles = Object.entries(input.sourceFiles ?? {});
    for (const [relPath, content] of sourceFiles) {
      const safeRel = relPath.replaceAll('\\', '/').replace(/^\/+/, '');
      if (safeRel.includes('..')) continue;
      const target = path.join(srcDir, safeRel);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content, 'utf8');
    }

    if (input.inspection) {
      await writeJson(path.join(disasmDir, INSPECTION_FILE), input.inspection);
    }
    if (input.disasmText) {
      await fs.writeFile(path.join(disasmDir, DISASM_FILE), input.disasmText, 'utf8');
      sealedRef.disasmPath = path.join(disasmDir, DISASM_FILE);
    }

    await writeJson(path.join(refBinDir, PROVENANCE_FILE), {
      schemaVersion: '1.0',
      genId,
      soSha256,
      soBytes: soBytes.byteLength,
      ...(input.sealKind ? { sealKind: input.sealKind } : {}),
      ...(input.backendId ? { backendId: input.backendId } : {}),
      abiVersion: input.abiVersion,
      entryPoint: input.entryPoint,
      socVersion: input.socVersion,
      npuArch: input.npuArch,
      cannVersion: input.cannVersion,
      createdAt,
      ...(input.provenance ?? {}),
    });

    const previous = await this.getLatestSealed();
    const previousManifestPath = previous
      ? path.join(this.getGenerationDir(previous.genId), MANIFEST_FILE)
      : undefined;
    const previousRaw = previousManifestPath
      ? await fs.readFile(previousManifestPath, 'utf8').catch(() => undefined)
      : undefined;
    const previousManifestSha256 = previousRaw ? sha256Text(previousRaw) : undefined;

    const manifest: SealedGenerationManifest = {
      schemaVersion: '1.0',
      sealedRef,
      ...(previousManifestSha256 ? { previousManifestSha256 } : {}),
      sourceFiles: sourceFiles.map(([rel]) => rel),
      hasDisassembly: Boolean(input.disasmText),
      createdAt,
    };
    const manifestPath = path.join(generationDir, MANIFEST_FILE);
    await writeJson(manifestPath, manifest);
    const manifestSha256 = sha256Text(`${JSON.stringify(manifest, null, 2)}\n`);

    await this.appendIndexEntry({
      genId,
      manifestSha256,
      ...(previousManifestSha256 ? { previousManifestSha256 } : {}),
      createdAt,
    });

    return { ...sealedRef };
  }

  async loadManifest(genId: string): Promise<SealedGenerationManifest | undefined> {
    return readJson<SealedGenerationManifest>(
      path.join(this.getGenerationDir(genId), MANIFEST_FILE),
    );
  }

  /**
   * Read previously archived source snapshots from `sealed/<genId>/src/`.
   * Relative paths are validated strictly, symlinks or files escaping the source
   * directory are never exposed, and reads are bounded per-file and in total.
   */
  async readSealedSourceFiles(
    genId: string,
    options: ReadSealedSourceFilesOptions = {},
  ): Promise<SealedSourceSnapshot> {
    const safeId = safeGenId(genId);
    const generationDir = this.getGenerationDir(safeId);
    const srcDir = path.join(generationDir, 'src');
    let generationReal: string;
    let srcReal: string;
    try {
      generationReal = await fs.realpath(generationDir);
      srcReal = await fs.realpath(srcDir);
      if (!isPathInsideRoot(generationReal, srcReal)) {
        throw new Error(`Sealed source directory for "${safeId}" escapes its generation directory`);
      }
      const stat = await fs.stat(srcReal);
      if (!stat.isDirectory()) {
        return { genId: safeId, files: [], contents: {}, truncated: false };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { genId: safeId, files: [], contents: {}, truncated: false };
      }
      throw err;
    }

    const requestedPaths = options.paths
      ? new Set(options.paths.map((entry) => normalizeSealedSourceRelPath(entry)))
      : undefined;
    const maxBytesPerFile = normalizeByteLimit(
      options.maxBytesPerFile,
      DEFAULT_SEALED_MAX_BYTES_PER_FILE,
    );
    const maxTotalBytes = normalizeByteLimit(
      options.maxTotalBytes,
      DEFAULT_SEALED_MAX_TOTAL_BYTES,
    );

    const discovered: string[] = [];
    const walk = async (absDir: string, relPrefix: string): Promise<void> => {
      let entries;
      try {
        entries = await fs.readdir(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        const abs = path.join(absDir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          await walk(abs, rel);
          continue;
        }
        if (!entry.isFile()) continue;
        try {
          const real = await fs.realpath(abs);
          if (!isPathInsideRoot(srcReal, real)) continue;
        } catch {
          continue;
        }
        discovered.push(rel);
      }
    };
    await walk(srcReal, '');

    discovered.sort();
    const files = requestedPaths
      ? discovered.filter((rel) => requestedPaths.has(rel))
      : discovered;
    const contents: Record<string, string> = {};
    let totalBytes = 0;
    let truncated = false;
    for (const rel of files) {
      const remaining = maxTotalBytes - totalBytes;
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      const abs = path.join(srcReal, ...rel.split('/'));
      try {
        const real = await fs.realpath(abs);
        if (!isPathInsideRoot(srcReal, real)) {
          truncated = true;
          continue;
        }
        const handle = await fs.open(real, 'r');
        try {
          const stat = await handle.stat();
          if (!stat.isFile()) {
            truncated = true;
            continue;
          }
          const limit = Math.min(maxBytesPerFile, remaining, stat.size);
          const buffer = Buffer.alloc(limit);
          if (limit > 0) {
            await handle.read(buffer, 0, limit, 0);
          }
          if (stat.size > limit) truncated = true;
          contents[rel] = buffer.toString('utf8');
          totalBytes += limit;
        } finally {
          await handle.close().catch(() => undefined);
        }
      } catch {
        truncated = true;
      }
    }
    return { genId: safeId, files, contents, truncated };
  }

  async listGenerations(): Promise<SealedRef[]> {
    const index = await this.readIndex();
    if (index && index.generations.length > 0) {
      const refs: SealedRef[] = [];
      for (const entry of index.generations) {
        const manifest = await this.loadManifest(entry.genId);
        if (manifest) refs.push(manifest.sealedRef);
      }
      return refs;
    }
    let entries: string[] = [];
    try {
      entries = (await fs.readdir(this.sealedRoot, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
    } catch {
      return [];
    }
    const refs: SealedRef[] = [];
    for (const genId of entries) {
      const manifest = await this.loadManifest(genId);
      if (manifest) refs.push(manifest.sealedRef);
    }
    return refs.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async getLatestSealed(): Promise<SealedRef | undefined> {
    const index = await this.readIndex();
    if (index) {
      for (const entry of [...index.generations].reverse()) {
        const manifest = await this.loadManifest(entry.genId);
        if (manifest) return manifest.sealedRef;
      }
    }
    const generations = await this.listGenerations();
    return generations.at(-1);
  }

  async verifySealedIntegrity(
    genId: string,
  ): Promise<{ ok: boolean; expectedSha256: string; actualSha256?: string; reason?: string }> {
    const manifest = await this.loadManifest(genId);
    if (!manifest) {
      return { ok: false, expectedSha256: '', reason: `Missing manifest for ${genId}` };
    }
    const soPath = path.join(this.getGenerationDir(genId), 'ref_bin', SO_FILE_NAME);
    try {
      const bytes = new Uint8Array(await fs.readFile(soPath));
      const actualSha256 = sha256Bytes(bytes);
      const ok = actualSha256 === manifest.sealedRef.soSha256;
      return {
        ok,
        expectedSha256: manifest.sealedRef.soSha256,
        actualSha256,
        ...(!ok ? { reason: 'Sealed .so SHA-256 does not match manifest' } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        expectedSha256: manifest.sealedRef.soSha256,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async readIndex(): Promise<SealedGenerationIndex | undefined> {
    return readJson<SealedGenerationIndex>(path.join(this.sealedRoot, INDEX_FILE));
  }

  private async appendIndexEntry(entry: SealedGenerationIndexEntry): Promise<void> {
    const existing = (await this.readIndex()) ?? {
      schemaVersion: '1.0' as const,
      updatedAt: new Date().toISOString(),
      generations: [],
    };
    existing.generations.push(entry);
    existing.updatedAt = new Date().toISOString();
    await writeJson(path.join(this.sealedRoot, INDEX_FILE), existing);
  }
}
