import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export interface VectorSearchOptions {
  candidateIds?: Iterable<string>;
  topK?: number;
  minScore?: number;
}

export interface VectorSearchResult {
  id: string;
  score: number;
}

export interface VectorCacheEntry {
  contentHash?: string;
  vector: number[];
}

export interface VectorCacheFile {
  schemaVersion: '1.0';
  providerId: string;
  dimension: number;
  entries: Record<string, VectorCacheEntry>;
}

interface StoredVectorRecord {
  vector: Float32Array;
  contentHash?: string;
}

/**
 * Compute exact cosine similarity between two Float32Array vectors.
 * Returns 0 if either vector has zero norm.
 */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) {
    throw new Error(`Vector dimension mismatch: ${a.length} vs ${b.length}`);
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) {
    return 0;
  }
  const sim = dot / denom;
  // Guard against minor IEEE-754 rounding slightly above 1 or below -1.
  if (sim > 1) return 1;
  if (sim < -1) return -1;
  return sim;
}

/**
 * Write a UTF-8 file atomically using temp file -> fsync -> rename.
 */
export async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tempPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  await fs.writeFile(tempPath, content, 'utf8');
  const handle = await fs.open(tempPath, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(tempPath, filePath);
}

/**
 * Pure TypeScript in-memory exact brute-force cosine similarity index
 * backed by atomic `vectors.json` persistence.
 */
export class InMemoryVectorIndex {
  private readonly records = new Map<string, StoredVectorRecord>();

  get size(): number {
    return this.records.size;
  }

  has(id: string): boolean {
    return this.records.has(id);
  }

  get(id: string): Float32Array | undefined {
    return this.records.get(id)?.vector;
  }

  getContentHash(id: string): string | undefined {
    return this.records.get(id)?.contentHash;
  }

  upsert(id: string, vector: Float32Array, contentHash?: string): void {
    this.records.set(id, { vector, contentHash });
  }

  remove(id: string): boolean {
    return this.records.delete(id);
  }

  clear(): void {
    this.records.clear();
  }

  keys(): IterableIterator<string> {
    return this.records.keys();
  }

  /**
   * Perform exact cosine similarity search over all vectors or a candidate subset.
   */
  search(queryVector: Float32Array, options: VectorSearchOptions = {}): VectorSearchResult[] {
    if (this.records.size === 0) {
      return [];
    }

    const minScore = options.minScore ?? 0;
    const targetIds = options.candidateIds ?? this.records.keys();
    const results: VectorSearchResult[] = [];

    for (const id of targetIds) {
      const record = this.records.get(id);
      if (!record || record.vector.length !== queryVector.length) {
        continue;
      }
      const score = cosineSimilarity(queryVector, record.vector);
      if (score > minScore) {
        results.push({ id, score });
      }
    }

    results.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      return a.id.localeCompare(b.id);
    });

    if (options.topK !== undefined && options.topK > 0 && results.length > options.topK) {
      return results.slice(0, options.topK);
    }

    return results;
  }

  /**
   * Persist current vectors to `vectors.json` atomically.
   */
  async saveToFile(
    filePath: string,
    meta: { providerId: string; dimension: number },
  ): Promise<void> {
    const entries: Record<string, VectorCacheEntry> = {};
    for (const [id, record] of this.records.entries()) {
      entries[id] = {
        ...(record.contentHash !== undefined ? { contentHash: record.contentHash } : {}),
        vector: Array.from(record.vector),
      };
    }

    const payload: VectorCacheFile = {
      schemaVersion: '1.0',
      providerId: meta.providerId,
      dimension: meta.dimension,
      entries,
    };

    await writeFileAtomic(filePath, `${JSON.stringify(payload)}\n`);
  }

  /**
   * Load vectors from `vectors.json` if it exists and is valid.
   * Returns cache metadata or undefined if missing/corrupt.
   */
  async loadFromFile(
    filePath: string,
  ): Promise<{ providerId: string; dimension: number } | undefined> {
    let raw: string;
    try {
      raw = await fs.readFile(filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw err;
    }

    const parsed = JSON.parse(raw) as Partial<VectorCacheFile>;
    if (
      parsed.schemaVersion !== '1.0' ||
      typeof parsed.providerId !== 'string' ||
      typeof parsed.dimension !== 'number' ||
      !parsed.entries ||
      typeof parsed.entries !== 'object'
    ) {
      return undefined;
    }

    this.records.clear();
    for (const [id, entry] of Object.entries(parsed.entries)) {
      if (!entry || !Array.isArray(entry.vector) || entry.vector.length !== parsed.dimension) {
        continue;
      }
      this.records.set(id, {
        vector: Float32Array.from(entry.vector),
        contentHash: typeof entry.contentHash === 'string' ? entry.contentHash : undefined,
      });
    }

    return {
      providerId: parsed.providerId,
      dimension: parsed.dimension,
    };
  }
}
