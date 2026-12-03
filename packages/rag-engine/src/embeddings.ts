import { tokenizeAscendText } from './tokenizer.js';

/**
 * Pluggable embedding provider contract for local or remote vector generation.
 */
export interface EmbeddingProvider {
  readonly id: string;
  readonly dimension: number;
  embed(texts: string[]): Promise<Float32Array[]>;
}

/**
 * L2-normalize a Float32Array in place and return it.
 * Zero vectors remain all zeros.
 */
export function l2Normalize(vec: Float32Array): Float32Array {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i]!;
    sumSq += v * v;
  }
  if (sumSq === 0) {
    return vec;
  }
  const invNorm = 1 / Math.sqrt(sumSq);
  for (let i = 0; i < vec.length; i += 1) {
    vec[i] = vec[i]! * invNorm;
  }
  return vec;
}

/**
 * FNV-1a 32-bit hash for deterministic cross-platform feature hashing.
 */
function fnv1a32(input: string, seedOffset = 0x811c9dc5): number {
  let hash = seedOffset >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function buildCharTrigrams(text: string): Map<string, number> {
  const normalized = text.toLowerCase().replace(/\s+/g, ' ').trim();
  const grams = new Map<string, number>();
  if (normalized.length < 3) {
    if (normalized.length > 0) {
      grams.set(normalized, 1);
    }
    return grams;
  }
  for (let i = 0; i <= normalized.length - 3; i += 1) {
    const gram = normalized.slice(i, i + 3);
    if (gram.trim().length === 0) {
      continue;
    }
    grams.set(gram, (grams.get(gram) ?? 0) + 1);
  }
  return grams;
}

export interface LocalHashEmbeddingOptions {
  dimension?: number;
}

/**
 * Zero-dependency offline embedding provider combining Ascend domain token hashing,
 * character 3-gram hashing, signed Weinberger projection, and L2 normalization.
 * Identical results across Windows, Linux, and openEuler ARM64.
 */
export class LocalHashEmbeddingProvider implements EmbeddingProvider {
  readonly id: string;
  readonly dimension: number;

  constructor(options: LocalHashEmbeddingOptions = {}) {
    const dim = options.dimension ?? 256;
    if (!Number.isInteger(dim) || dim <= 0) {
      throw new Error(`LocalHashEmbeddingProvider requires positive integer dimension, got ${dim}`);
    }
    this.dimension = dim;
    this.id = `local-hash-${dim}`;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.embedSingle(text));
  }

  private embedSingle(text: string): Float32Array {
    const vec = new Float32Array(this.dimension);
    if (!text || text.trim().length === 0) {
      return vec;
    }

    // 1. Domain tokens (high weight)
    const tokens = tokenizeAscendText(text);
    const tokenCounts = new Map<string, number>();
    for (const token of tokens) {
      tokenCounts.set(token, (tokenCounts.get(token) ?? 0) + 1);
    }

    for (const [token, count] of tokenCounts.entries()) {
      const hasDigitOrLong = token.length >= 4 || /[0-9]/.test(token);
      const weight = (hasDigitOrLong ? 2.2 : 1.6) * (1 + Math.log(count));
      this.accumulateFeature(vec, `tok:${token}`, weight);
    }

    // 2. Character 3-grams (medium weight for fuzzy & morphological matching)
    const trigrams = buildCharTrigrams(text);
    for (const [gram, count] of trigrams.entries()) {
      const weight = 0.55 * (1 + Math.log(count));
      this.accumulateFeature(vec, `tri:${gram}`, weight);
    }

    return l2Normalize(vec);
  }

  private accumulateFeature(vec: Float32Array, feature: string, weight: number): void {
    const h1 = fnv1a32(feature, 0x811c9dc5);
    const h2 = fnv1a32(feature, 0x9e3779b9);
    const idx = h1 % this.dimension;
    const sign = (h2 & 1) === 0 ? 1 : -1;
    vec[idx] = vec[idx]! + sign * weight;
  }
}

export interface RemoteEmbeddingCommonOptions {
  baseUrl?: string;
  model?: string;
  dimension?: number;
  timeoutMs?: number;
  fallback?: EmbeddingProvider;
  fetchImpl?: typeof fetch;
}

function buildAbortSignal(timeoutMs: number): AbortSignal {
  return AbortSignal.timeout(timeoutMs);
}

/**
 * Local offline Ollama embedding provider calling `POST /api/embeddings`.
 * Supports an optional fallback provider (e.g. LocalHashEmbeddingProvider) on failure.
 */
export class OllamaEmbeddingProvider implements EmbeddingProvider {
  readonly id: string;
  private resolvedDimension: number;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly fallback?: EmbeddingProvider;
  private readonly fetchImpl: typeof fetch;

  constructor(options: RemoteEmbeddingCommonOptions = {}) {
    this.baseUrl = (options.baseUrl ?? 'http://127.0.0.1:11434').replace(/\/+$/, '');
    this.model = options.model ?? 'bge-small-zh';
    this.resolvedDimension = options.dimension ?? 512;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.fallback = options.fallback;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.id = `ollama:${this.model}`;
  }

  get dimension(): number {
    return this.resolvedDimension;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) {
      return [];
    }

    try {
      const vectors: Float32Array[] = [];
      for (const text of texts) {
        const response = await this.fetchImpl(`${this.baseUrl}/api/embeddings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: this.model, prompt: text }),
          signal: buildAbortSignal(this.timeoutMs),
        });

        if (!response.ok) {
          throw new Error(`Ollama embeddings HTTP ${response.status}: ${response.statusText}`);
        }

        const payload = (await response.json()) as { embedding?: unknown };
        if (!Array.isArray(payload.embedding) || payload.embedding.length === 0) {
          throw new Error('Ollama embeddings response missing non-empty embedding array');
        }

        const vec = new Float32Array(payload.embedding.length);
        for (let i = 0; i < payload.embedding.length; i += 1) {
          vec[i] = Number(payload.embedding[i]);
        }
        this.resolvedDimension = vec.length;
        vectors.push(l2Normalize(vec));
      }
      return vectors;
    } catch (error) {
      if (this.fallback) {
        return this.fallback.embed(texts);
      }
      throw error;
    }
  }
}

export interface OpenAICompatibleEmbeddingOptions extends RemoteEmbeddingCommonOptions {
  apiKey?: string;
}

/**
 * OpenAI-compatible embedding provider calling `POST /v1/embeddings`.
 * Supports an optional fallback provider on failure.
 */
export class OpenAICompatibleEmbeddingProvider implements EmbeddingProvider {
  readonly id: string;
  private resolvedDimension: number;
  private readonly endpointUrl: string;
  private readonly model: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly fallback?: EmbeddingProvider;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAICompatibleEmbeddingOptions = {}) {
    const trimmed = (options.baseUrl ?? 'https://api.openai.com').replace(/\/+$/, '');
    this.endpointUrl = trimmed.endsWith('/v1')
      ? `${trimmed}/embeddings`
      : `${trimmed}/v1/embeddings`;
    this.model = options.model ?? 'text-embedding-3-small';
    this.apiKey = options.apiKey;
    this.resolvedDimension = options.dimension ?? 1536;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.fallback = options.fallback;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.id = `openai:${this.model}`;
  }

  get dimension(): number {
    return this.resolvedDimension;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) {
      return [];
    }

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (this.apiKey) {
        headers['Authorization'] = `Bearer ${this.apiKey}`;
      }

      const response = await this.fetchImpl(this.endpointUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: this.model, input: texts }),
        signal: buildAbortSignal(this.timeoutMs),
      });

      if (!response.ok) {
        throw new Error(
          `OpenAI-compatible embeddings HTTP ${response.status}: ${response.statusText}`,
        );
      }

      const payload = (await response.json()) as {
        data?: Array<{ index?: number; embedding?: unknown }>;
      };

      if (!Array.isArray(payload.data) || payload.data.length !== texts.length) {
        throw new Error('OpenAI-compatible embeddings response data length mismatch');
      }

      const sorted = [...payload.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      const vectors: Float32Array[] = [];
      for (const item of sorted) {
        if (!Array.isArray(item.embedding) || item.embedding.length === 0) {
          throw new Error('OpenAI-compatible embeddings item missing embedding array');
        }
        const vec = new Float32Array(item.embedding.length);
        for (let i = 0; i < item.embedding.length; i += 1) {
          vec[i] = Number(item.embedding[i]);
        }
        this.resolvedDimension = vec.length;
        vectors.push(l2Normalize(vec));
      }
      return vectors;
    } catch (error) {
      if (this.fallback) {
        return this.fallback.embed(texts);
      }
      throw error;
    }
  }
}

export interface CreateEmbeddingProviderFromEnvOptions {
  fallback?: EmbeddingProvider;
  fetchImpl?: typeof fetch;
  dimension?: number;
  timeoutMs?: number;
}

/**
 * Create an EmbeddingProvider from environment variables:
 * - `MULTIOPS_EMBEDDING_PROVIDER`: `'ollama' | 'openai' | 'hash'` (defaults to `'hash'`)
 * - `MULTIOPS_EMBEDDING_URL`: endpoint base URL for `ollama` or `openai`
 * - `MULTIOPS_EMBEDDING_MODEL`: embedding model name
 * - `MULTIOPS_EMBEDDING_API_KEY`: API key for `openai` compatible endpoints
 *
 * Seamlessly falls back to `LocalHashEmbeddingProvider` when unconfigured or when
 * remote calls fail (via the attached `fallback` provider).
 */
export function createEmbeddingProviderFromEnv(
  env: Record<string, string | undefined> = process.env,
  options: CreateEmbeddingProviderFromEnvOptions = {},
): EmbeddingProvider {
  const providerRaw = env['MULTIOPS_EMBEDDING_PROVIDER']?.trim().toLowerCase();
  const baseUrl = env['MULTIOPS_EMBEDDING_URL']?.trim() || undefined;
  const model = env['MULTIOPS_EMBEDDING_MODEL']?.trim() || undefined;
  const apiKey = env['MULTIOPS_EMBEDDING_API_KEY']?.trim() || undefined;

  const hashFallback =
    options.fallback ?? new LocalHashEmbeddingProvider({ dimension: options.dimension });

  if (!providerRaw || providerRaw === 'hash') {
    return hashFallback;
  }

  if (providerRaw === 'ollama') {
    return new OllamaEmbeddingProvider({
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(options.dimension !== undefined ? { dimension: options.dimension } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      fallback: hashFallback,
    });
  }

  if (providerRaw === 'openai') {
    return new OpenAICompatibleEmbeddingProvider({
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(options.dimension !== undefined ? { dimension: options.dimension } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      fallback: hashFallback,
    });
  }

  throw new Error(
    `Unsupported MULTIOPS_EMBEDDING_PROVIDER "${providerRaw}". Expected "ollama", "openai", or "hash".`,
  );
}
