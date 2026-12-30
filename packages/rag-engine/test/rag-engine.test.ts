import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ASCEND_A2_VERIFIED_ANTI_PATTERNS,
  ASCEND_A2_VERIFIED_EXPERIENCES,
  ASCEND_A2_VERIFIED_STATIC_SPECS,
  ASCEND_EXTENDED_STATIC_SPECS,
  ASCEND_SEED_ANTI_PATTERNS,
  Bm25Index,
  CURATED_CANN_TILELANG_STATIC_SPECS,
  CURATED_REFACTOR_EXPERIENCES,
  CURATED_SEED_ANTI_PATTERNS,
  InMemoryVectorIndex,
  LocalHashEmbeddingProvider,
  LocalHybridRagEngine,
  OllamaEmbeddingProvider,
  OpenAICompatibleEmbeddingProvider,
  cosineSimilarity,
  createEmbeddingProviderFromEnv,
  tokenizeAscendText,
} from '../src/index.js';

const tempDirs: string[] = [];

async function createTempStoreDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-rag-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe('tokenizeAscendText', () => {
  it('splits CamelCase and snake_case while keeping compound & technical tokens', () => {
    const tokens = tokenizeAscendText(
      'HostTiling UB_ALIGN_32B FP16 BF16 MTE2 L0C TQue msSanitizer',
    );

    expect(tokens).toEqual(
      expect.arrayContaining([
        'hosttiling',
        'host',
        'tiling',
        'ub',
        'align',
        '32b',
        'fp16',
        'bf16',
        'mte2',
        'mte',
        'l0c',
        'tque',
        'mssanitizer',
        'ms',
        'sanitizer',
      ]),
    );
  });

  it('generates Chinese unigrams and bigrams while filtering basic stopwords', () => {
    const tokens = tokenizeAscendText('在算子的非整除尾块对齐中 is the UB');

    expect(tokens).toContain('非');
    expect(tokens).toContain('整');
    expect(tokens).toContain('尾');
    expect(tokens).toContain('块');
    expect(tokens).toContain('尾块');
    expect(tokens).toContain('对齐');
    expect(tokens).toContain('ub');
    expect(tokens).not.toContain('的');
    expect(tokens).not.toContain('在');
    expect(tokens).not.toContain('is');
    expect(tokens).not.toContain('the');
  });
});

describe('Bm25Index & Embeddings & VectorIndex', () => {
  it('scores relevant documents higher and supports candidate subset filtering', () => {
    const bm25 = new Bm25Index({ k1: 1.5, b: 0.75 });
    bm25.addDocument('d1', 'Ascend C HostTiling 尾块非整除处理与 DataCopyPad');
    bm25.addDocument('d2', 'Cube Matmul L0A L0B L0C 矩阵乘');
    bm25.addDocument('d3', 'UB 32B 对齐约束与 AllocTensor');

    const allHits = bm25.score('HostTiling 尾块');
    expect(allHits[0]?.id).toBe('d1');

    const subsetHits = bm25.score('HostTiling 尾块', ['d2', 'd3']);
    expect(subsetHits).toEqual([]);

    // Replacing existing document updates frequencies cleanly
    bm25.addDocument('d2', 'HostTiling 尾块替换测试');
    const updatedHits = bm25.score('HostTiling 尾块', ['d2']);
    expect(updatedHits).toHaveLength(1);
    expect(updatedHits[0]?.id).toBe('d2');
  });

  it('computes L2-normalized local hash embeddings with semantic affinity', async () => {
    const provider = new LocalHashEmbeddingProvider({ dimension: 256 });
    const [vQuery, vAligned, vUnrelated] = await provider.embed([
      'DaVinci UB 32B 对齐 DataCopy',
      'Global Memory 到 Unified Buffer 搬运需要 32B 对齐和 DataCopyPad',
      'Cube Matmul L0A L0B L0C 16x16 分形矩阵乘',
    ]);

    expect(vQuery).toBeInstanceOf(Float32Array);
    expect(vQuery!.length).toBe(256);

    const norm = Math.sqrt(vQuery!.reduce((acc, x) => acc + x * x, 0));
    expect(norm).toBeCloseTo(1, 4);

    const simAligned = cosineSimilarity(vQuery!, vAligned!);
    const simUnrelated = cosineSimilarity(vQuery!, vUnrelated!);
    expect(simAligned).toBeGreaterThan(simUnrelated);
  });

  it('supports OllamaEmbeddingProvider and OpenAICompatibleEmbeddingProvider with fallback', async () => {
    const fallback = new LocalHashEmbeddingProvider({ dimension: 256 });

    // Ollama success path
    const ollamaOk = new OllamaEmbeddingProvider({
      baseUrl: 'http://127.0.0.1:11434',
      model: 'bge-small-zh',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ embedding: [3, 4, 0, 0] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    });
    const [ollamaVec] = await ollamaOk.embed(['UB 32B 对齐']);
    expect(ollamaOk.dimension).toBe(4);
    expect(ollamaVec![0]).toBeCloseTo(0.6, 5);
    expect(ollamaVec![1]).toBeCloseTo(0.8, 5);

    // Ollama failure path -> fallback
    const ollamaFail = new OllamaEmbeddingProvider({
      fallback,
      fetchImpl: (async () => {
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
    });
    const [fallbackVec] = await ollamaFail.embed(['UB 32B 对齐']);
    expect(fallbackVec!.length).toBe(256);

    // OpenAI-compatible success path
    const openaiOk = new OpenAICompatibleEmbeddingProvider({
      baseUrl: 'https://example.local/v1',
      model: 'text-embedding-3-small',
      apiKey: 'sk-test',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            data: [
              { index: 1, embedding: [0, 1] },
              { index: 0, embedding: [1, 0] },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch,
    });
    const [vec0, vec1] = await openaiOk.embed(['first', 'second']);
    expect(vec0![0]).toBeCloseTo(1, 5);
    expect(vec1![1]).toBeCloseTo(1, 5);
  });

  it('creates embedding providers from environment variables with hash fallback', async () => {
    const defaultProv = createEmbeddingProviderFromEnv({});
    expect(defaultProv).toBeInstanceOf(LocalHashEmbeddingProvider);
    expect(defaultProv.id).toBe('local-hash-256');

    const explicitHash = createEmbeddingProviderFromEnv({
      MULTIOPS_EMBEDDING_PROVIDER: 'hash',
    });
    expect(explicitHash).toBeInstanceOf(LocalHashEmbeddingProvider);

    const ollamaProv = createEmbeddingProviderFromEnv(
      {
        MULTIOPS_EMBEDDING_PROVIDER: 'ollama',
        MULTIOPS_EMBEDDING_URL: 'http://127.0.0.1:11434',
        MULTIOPS_EMBEDDING_MODEL: 'nomic-embed-text',
      },
      {
        fetchImpl: (async () => {
          throw new Error('offline');
        }) as typeof fetch,
      },
    );
    expect(ollamaProv).toBeInstanceOf(OllamaEmbeddingProvider);
    expect(ollamaProv.id).toBe('ollama:nomic-embed-text');
    const [ollamaFallbackVec] = await ollamaProv.embed(['Ascend 950DT NDDMA']);
    expect(ollamaFallbackVec!.length).toBe(256);

    let seenAuthHeader: string | undefined;
    let seenUrl: string | undefined;
    const openaiProv = createEmbeddingProviderFromEnv(
      {
        MULTIOPS_EMBEDDING_PROVIDER: 'openai',
        MULTIOPS_EMBEDDING_URL: 'https://embed.example.local/v1',
        MULTIOPS_EMBEDDING_MODEL: 'text-embedding-3-large',
        MULTIOPS_EMBEDDING_API_KEY: 'sk-env-secret',
      },
      {
        fetchImpl: (async (url, init) => {
          seenUrl = String(url);
          seenAuthHeader = (init?.headers as Record<string, string>)?.['Authorization'];
          return new Response(
            JSON.stringify({ data: [{ index: 0, embedding: [0, 3, 4] }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }) as typeof fetch,
      },
    );
    expect(openaiProv).toBeInstanceOf(OpenAICompatibleEmbeddingProvider);
    expect(openaiProv.id).toBe('openai:text-embedding-3-large');
    const [openaiVec] = await openaiProv.embed(['dav-3510']);
    expect(seenUrl).toBe('https://embed.example.local/v1/embeddings');
    expect(seenAuthHeader).toBe('Bearer sk-env-secret');
    expect(openaiVec![1]).toBeCloseTo(0.6, 5);
    expect(openaiVec![2]).toBeCloseTo(0.8, 5);

    expect(() =>
      createEmbeddingProviderFromEnv({ MULTIOPS_EMBEDDING_PROVIDER: 'unknown' }),
    ).toThrow(/Unsupported MULTIOPS_EMBEDDING_PROVIDER/);
  });

  it('persists and reloads InMemoryVectorIndex atomically', async () => {
    const dir = await createTempStoreDir();
    const vectorsPath = path.join(dir, 'vectors.json');
    const index = new InMemoryVectorIndex();
    index.upsert('doc-a', new Float32Array([1, 0, 0]), 'hash-a');
    index.upsert('doc-b', new Float32Array([0, 1, 0]), 'hash-b');

    await index.saveToFile(vectorsPath, { providerId: 'test-prov', dimension: 3 });

    const reloaded = new InMemoryVectorIndex();
    const meta = await reloaded.loadFromFile(vectorsPath);
    expect(meta).toEqual({ providerId: 'test-prov', dimension: 3 });
    expect(reloaded.size).toBe(2);
    expect(reloaded.getContentHash('doc-a')).toBe('hash-a');
    expect(reloaded.search(new Float32Array([1, 0, 0]))[0]?.id).toBe('doc-a');
  });
});

describe('LocalHybridRagEngine', () => {
  it('seeds static specs, anti-patterns and curated refactor experiences idempotently and retrieves Top-1 / Top-3 matches', async () => {
    const storeDir = await createTempStoreDir();
    const engine = new LocalHybridRagEngine({ storeDir });
    await engine.initialize({ seedDefaultSpecs: true });

    expect(ASCEND_EXTENDED_STATIC_SPECS).toHaveLength(10);
    expect(CURATED_CANN_TILELANG_STATIC_SPECS).toHaveLength(24);
    expect(ASCEND_SEED_ANTI_PATTERNS).toHaveLength(2);
    expect(CURATED_SEED_ANTI_PATTERNS).toHaveLength(11);
    expect(CURATED_REFACTOR_EXPERIENCES).toHaveLength(8);
    expect(ASCEND_A2_VERIFIED_STATIC_SPECS).toHaveLength(6);
    expect(ASCEND_A2_VERIFIED_ANTI_PATTERNS).toHaveLength(1);
    expect(ASCEND_A2_VERIFIED_EXPERIENCES).toHaveLength(2);

    const expectedStaticSpecs = 40;
    const expectedAntiPatterns = 14;
    const expectedRefactorExperiences = 10;

    const stats = engine.getStats();
    expect(stats.collections.cann_static_specs).toBe(expectedStaticSpecs);
    expect(stats.collections.anti_patterns).toBe(expectedAntiPatterns);
    expect(stats.collections.refactor_experiences).toBe(expectedRefactorExperiences);
    expect(stats.vectorCount).toBe(
      expectedStaticSpecs + expectedAntiPatterns + expectedRefactorExperiences,
    );

    // Re-initializing idempotently preserves exact counts without duplicating
    await engine.initialize({ seedDefaultSpecs: true });
    expect(engine.getStats().collections.cann_static_specs).toBe(expectedStaticSpecs);
    expect(engine.getStats().collections.anti_patterns).toBe(expectedAntiPatterns);
    expect(engine.getStats().collections.refactor_experiences).toBe(expectedRefactorExperiences);

    const ubHits = await engine.queryStaticSpecs({
      queryText: 'UB 32B 对齐 DataCopy DataCopyPad',
      topK: 3,
    });
    expect(ubHits.length).toBeGreaterThan(0);
    expect(ubHits.slice(0, 3).map((h) => h.id)).toContain('ascend-ub-datacopy-fastpath-vs-pad');
    expect(ubHits[0]?.score).toBeGreaterThan(0);
    expect(ubHits[0]?.matchReasons.length).toBeGreaterThan(0);

    const tilingHits = await engine.queryStaticSpecs({
      queryText: '非整除 尾块 HostTiling TilingData',
      topK: 3,
    });
    expect(tilingHits.map((h) => h.id)).toContain('curated-ascendc-tilingdata-abi');

    const mteHits = await engine.queryStaticSpecs({
      queryText: 'DataCopy MTE2 搬运 带宽 饱和 chunk',
      topK: 3,
    });
    expect(mteHits.slice(0, 3).map((h) => h.id)).toContain('ascend-a2-datacopy-chunk-saturation');

    const doubleBufHits = await engine.queryStaticSpecs({
      queryText: 'TQue 双缓冲 CopyIn Compute CopyOut BUFFER_NUM',
      topK: 3,
    });
    expect(doubleBufHits.map((h) => h.id)).toContain('curated-ascendc-tensor-queue-lifecycle');

    const sanitizerHits = await engine.queryStaticSpecs({
      queryText: 'msSanitizer debug 调试 内存越界',
      topK: 3,
    });
    expect(sanitizerHits.map((h) => h.id)).toContain('curated-tilelang-debug-diagnostics');

    const a5Hits = await engine.queryStaticSpecs({
      queryText: 'Ascend 950DT dav-3510 SIMT 216KB NDDMA',
      topK: 5,
    });
    expect(a5Hits.map((h) => h.id)).toEqual(
      expect.arrayContaining(['ascend-a5-simt-simd-hybrid-ub']),
    );
  });

  it('applies metadata filtering for dtype, operatorCategory, and bottleneckType', async () => {
    const storeDir = await createTempStoreDir();
    const engine = new LocalHybridRagEngine({ storeDir });
    await engine.initialize({ seedDefaultSpecs: true });

    // The A2 counter-mask spec supports FP16/BF16/FP32 but not INT8.
    const int8Hits = await engine.queryStaticSpecs({
      queryText: 'SetMaskCount SetVectorMask COUNTER 尾块 15000 half',
      dtypes: ['INT8'],
      topK: 12,
    });
    expect(int8Hits.map((h) => h.id)).not.toContain('ascend-a2-counter-vector-mask-tail');

    const fp16Hits = await engine.queryStaticSpecs({
      queryText: 'SetMaskCount SetVectorMask COUNTER 尾块 15000 half',
      dtypes: ['FP16'],
      topK: 12,
    });
    expect(fp16Hits.map((h) => h.id)).toContain('ascend-a2-counter-vector-mask-tail');

    // The A2 counter-mask spec has operatorCategory: 'general', so matmul excludes it.
    const matmulHits = await engine.queryStaticSpecs({
      queryText: 'SetMaskCount SetVectorMask COUNTER 尾块 15000 half',
      operatorCategory: 'matmul',
      topK: 12,
    });
    expect(matmulHits.map((h) => h.id)).not.toContain('ascend-a2-counter-vector-mask-tail');

    const generalHits = await engine.queryStaticSpecs({
      queryText: 'SetMaskCount SetVectorMask COUNTER 尾块 15000 half',
      operatorCategory: 'general',
      topK: 3,
    });
    expect(generalHits[0]?.id).toBe('ascend-a2-counter-vector-mask-tail');
  });

  it('persists refactor experiences & anti-patterns to JSONL and reloads from disk', async () => {
    const storeDir = await createTempStoreDir();
    const engine1 = new LocalHybridRagEngine({ storeDir });
    await engine1.initialize({ seedDefaultSpecs: true });

    const expDoc = await engine1.recordRefactorExperience({
      taskId: 'task-layernorm-01',
      operatorName: 'LayerNormV2',
      operatorCategory: 'normalization',
      inputShapeSummary: '[32, 4096] FP16',
      initialBottleneck: 'memory_gm_ub',
      refactorAction: '合并两遍扫描为单遍 Welford UB 驻留并开启 TQue BUFFER_NUM=2 双缓冲',
      architectureSummary: 'HostTiling 按行分核，UB 内 FP32 累加均值方差',
      etaHwBefore: 0.24,
      etaHwAfter: 0.68,
      gainOpt: 2.35,
      speedupVsBase: 1.85,
      tags: ['LayerNorm', 'UB_驻留', '双缓冲'],
    });

    await engine1.recordRefactorExperience({
      taskId: 'task-matmul-01',
      operatorName: 'MatmulBias',
      operatorCategory: 'matmul',
      inputShapeSummary: '[1024, 1024] FP16',
      initialBottleneck: 'compute_cube',
      refactorAction: '调整 L0C baseM/baseN 分块并通过 Fixpipe 融合 BiasAdd',
      architectureSummary: 'L1 复用 A1/B1 块',
      etaHwBefore: 0.42,
      etaHwAfter: 0.78,
      gainOpt: 1.72,
      tags: ['Matmul', 'Fixpipe'],
    });

    const apDoc = await engine1.recordAntiPattern({
      taskId: 'task-layernorm-01',
      branchId: 'arch-1',
      operatorCategory: 'normalization',
      bottleneckType: 'memory_gm_ub',
      symptom: '盲目增大 tileLength 导致 UB 溢出编译失败',
      attemptedChange: '将单次 CopyIn tileLength 从 2048 提升到 16384 且保留双缓冲',
      rootCause: 'BUFFER_NUM=2 下 VECIN + VECOUT + TBuf 总容量超过 192KB UB 上限',
      tags: ['UB溢出', 'tileLength'],
    });

    expect(expDoc.collection).toBe('refactor_experiences');
    expect(apDoc.collection).toBe('anti_patterns');
    await engine1.waitForVectorIdle();

    // Recreate a fresh engine instance from disk without calling record* again
    const engine2 = new LocalHybridRagEngine({ storeDir });
    await engine2.initialize({ seedDefaultSpecs: true });

    const reloadedStats = engine2.getStats();
    expect(reloadedStats.collections.cann_static_specs).toBe(40);
    expect(reloadedStats.collections.refactor_experiences).toBe(10 + 2);
    expect(reloadedStats.collections.anti_patterns).toBe(14 + 1);

    // Query refactor cases filtered by bottleneckType with includeAntiPatterns: true
    const cases = await engine2.queryRefactorCases({
      queryText: 'UB 驻留 双缓冲 GM-UB 搬运瓶颈',
      bottleneckType: 'memory_gm_ub',
      includeAntiPatterns: true,
      topK: 20,
    });
    const recordedCase = cases.find((hit) => hit.id === expDoc.id);
    expect(recordedCase).toBeDefined();
    expect(recordedCase?.gainOpt).toBeCloseTo(2.35, 3);
    expect(recordedCase?.etaHwBefore).toBeCloseTo(0.24, 3);
    expect(recordedCase?.etaHwAfter).toBeCloseTo(0.68, 3);
    expect(recordedCase?.antiPatterns?.length).toBeGreaterThan(0);
    expect(recordedCase?.antiPatterns?.map((a) => a.id)).toContain(apDoc.id);

    // Query refactor cases with includeAntiPatterns: false suppresses attached anti-patterns
    const casesNoAp = await engine2.queryRefactorCases({
      queryText: 'UB 驻留 双缓冲 GM-UB 搬运瓶颈',
      bottleneckType: 'memory_gm_ub',
      includeAntiPatterns: false,
      topK: 20,
    });
    expect(casesNoAp.every((hit) => hit.antiPatterns === undefined)).toBe(true);

    // Query anti-patterns
    const antiPatterns = await engine2.queryAntiPatterns({
      queryText: 'tileLength UB 溢出 192KB',
      bottleneckType: 'memory_gm_ub',
      topK: 3,
    });
    expect(antiPatterns.length).toBeGreaterThanOrEqual(1);
    expect(antiPatterns.map((a) => a.id)).toContain(apDoc.id);

    // Respect includeAntiPatterns: false
    const suppressed = await engine2.queryAntiPatterns({
      queryText: 'tileLength UB 溢出',
      includeAntiPatterns: false,
      topK: 3,
    });
    expect(suppressed).toEqual([]);
    await engine2.waitForVectorIdle();
  });

  it('aggregates anti-patterns when refactor_experiences has no match and supports hardwareValidity weighting', async () => {
    const storeDir = await createTempStoreDir();
    const engine = new LocalHybridRagEngine({ storeDir });
    await engine.initialize({ seedDefaultSpecs: true });

    // 1. No refactor experiences match this bottleneck class -> queryRefactorCases still surfaces antiPatterns
    const coldCases = await engine.queryRefactorCases({
      queryText: 'Cube 分形 矩阵乘 Fixpipe L0C',
      bottleneckType: 'compute_cube',
      includeAntiPatterns: true,
      topK: 3,
    });
    expect(coldCases).toHaveLength(1);
    expect(coldCases[0]?.antiPatterns?.length).toBeGreaterThan(0);

    // 2. Record two refactor experiences on different SoC/CANN generations and test hardwareValidity down-weighting
    const exp910b = await engine.recordRefactorExperience({
      taskId: 'task-910b',
      operatorName: 'RmsNorm',
      operatorCategory: 'normalization',
      inputShapeSummary: '[32, 4096] FP16',
      initialBottleneck: 'memory_gm_ub',
      refactorAction: '使用 192KB UB 分块与 DataCopy 双缓冲优化 RmsNorm',
      architectureSummary: 'dav-c220 910B vector pipeline',
      targetSoc: 'Ascend 910B',
      cannVersion: '8.5.0',
      tags: ['RmsNorm', '910B'],
    });
    const exp950dt = await engine.recordRefactorExperience({
      taskId: 'task-950dt',
      operatorName: 'RmsNorm',
      operatorCategory: 'normalization',
      inputShapeSummary: '[32, 4096] FP16',
      initialBottleneck: 'memory_gm_ub',
      refactorAction: '使用 248KB UB 分块与 DataCopy 双缓冲优化 RmsNorm',
      architectureSummary: 'dav-3510 950DT vector pipeline',
      targetSoc: 'Ascend 950DT',
      cannVersion: '9.3.0',
      tags: ['RmsNorm', '950DT'],
    });

    const hitsFor950 = await engine.queryRefactorCases({
      queryText: '使用 UB 分块与 DataCopy 双缓冲优化 RmsNorm',
      operatorCategory: 'normalization',
      bottleneckType: 'memory_gm_ub',
      targetSoc: 'Ascend950DT',
      cannVersion: '9.3.0',
      topK: 5,
    });
    expect(hitsFor950).toHaveLength(2);
    expect(hitsFor950[0]?.id).toBe(exp950dt.id);
    expect(hitsFor950[0]?.hardwareValidity).toMatchObject({
      targetSoc: 'Ascend 950DT',
      cannVersion: '9.3.0',
      socMatched: true,
      cannMatched: true,
      validityScore: 1.0,
      matchState: 'exact',
    });
    const legacyHit = hitsFor950.find((h) => h.id === exp910b.id)!;
    expect(legacyHit.hardwareValidity?.socMatched).toBe(false);
    expect(legacyHit.hardwareValidity?.cannMatched).toBe(false);
    expect(legacyHit.hardwareValidity?.validityScore).toBe(0.45);
    expect(hitsFor950[0]!.score!).toBeGreaterThan(legacyHit.score!);

    // 3. Record structured anti-patterns and verify queryAntiPatterns filtering/weighting by operatorName, failureClass, bottleneck, targetSoc, cannVersion
    const ap950 = await engine.recordAntiPattern({
      taskId: 'task-950dt',
      branchId: 'b-1',
      operatorName: 'FlashAttention',
      operatorCategory: 'attention',
      bottleneckType: 'memory_gm_ub',
      failureClass: 'memory_violation',
      targetSoc: 'Ascend 950DT',
      cannVersion: '9.3.0',
      remediation: 'Restrict SIMT UB budget to 216KB and use DataCopyPad for unaligned tail.',
      symptom: 'FlashAttention SIMT UB stack overflow triggering msSanitizer illegal_write',
      attemptedChange: 'Allocated 248KB UB under SIMT mode',
      rootCause: 'SIMT mode reserves thread stack reducing usable UB from 248KB to 216KB',
      tags: ['FlashAttention', 'SIMT'],
    });
    const ap910 = await engine.recordAntiPattern({
      taskId: 'task-910b',
      branchId: 'b-2',
      operatorName: 'FlashAttention',
      operatorCategory: 'attention',
      bottleneckType: 'memory_gm_ub',
      failureClass: 'memory_violation',
      targetSoc: 'Ascend 910B',
      cannVersion: '8.5.0',
      remediation: 'Restrict 910B UB budget to 192KB.',
      symptom: 'FlashAttention UB overflow triggering msSanitizer illegal_write on 910B',
      attemptedChange: 'Allocated 240KB UB on 910B',
      rootCause: '910B physical UB is 192KB',
      tags: ['FlashAttention', '910B'],
    });

    const apHits = await engine.queryAntiPatterns({
      operatorName: 'FlashAttention',
      failureClass: 'memory_violation',
      bottleneck: 'memory_gm_ub',
      targetSoc: 'Ascend950DT',
      cannVersion: '9.3.0',
      topK: 20,
    });
    expect(apHits.length).toBeGreaterThan(0);
    expect(apHits[0]?.id).toBe(ap950.id);
    expect(apHits[0]?.failureClass).toBe('memory_violation');
    expect(apHits[0]?.hardwareValidity?.validityScore).toBe(1.0);
    const ap910Hit = apHits.find((h) => h.id === ap910.id)!;
    expect(ap910Hit.hardwareValidity?.socMatched).toBe(false);
    expect(ap910Hit.hardwareValidity?.validityScore).toBe(0.45);
  });

  it('returns empty arrays for all queries when enabled is false (ablation switch)', async () => {
    const storeDir = await createTempStoreDir();
    const engine = new LocalHybridRagEngine({ storeDir, enabled: false });
    await engine.initialize({ seedDefaultSpecs: true });

    await engine.recordRefactorExperience({
      taskId: 'task-ablation',
      operatorName: 'SwiGLU',
      operatorCategory: 'activation',
      inputShapeSummary: '[16, 2048] FP16',
      initialBottleneck: 'pipeline_bubble',
      refactorAction: '启用双缓冲平衡 CopyIn/Compute 粒度',
      architectureSummary: 'Vector 流水线融合',
      tags: ['SwiGLU'],
    });
    await engine.recordAntiPattern({
      taskId: 'task-ablation',
      branchId: 'arch-0',
      operatorCategory: 'activation',
      bottleneckType: 'pipeline_bubble',
      symptom: '过度调用 PipeBarrier<PIPE_ALL>',
      attemptedChange: '每条 Vector 指令后插入 PIPE_ALL',
      rootCause: '全局屏障打断 MTE2/MTE3 异步重叠',
      tags: ['PipeBarrier'],
    });

    expect(
      await engine.queryStaticSpecs({ queryText: 'UB 32B 对齐', topK: 5 }),
    ).toEqual([]);
    expect(
      await engine.queryRefactorCases({ queryText: '双缓冲 SwiGLU', topK: 5 }),
    ).toEqual([]);
    expect(
      await engine.queryAntiPatterns({ queryText: 'PipeBarrier', topK: 5 }),
    ).toEqual([]);

    // Re-enable dynamically and verify results return
    engine.setEnabled(true);
    expect(
      (await engine.queryStaticSpecs({ queryText: 'UB 32B 对齐', topK: 3 })).length,
    ).toBeGreaterThan(0);
    const enabledRefactorHits = await engine.queryRefactorCases({
      queryText: '双缓冲 SwiGLU',
      topK: 3,
    });
    expect(enabledRefactorHits.length).toBeGreaterThanOrEqual(1);
    expect(enabledRefactorHits.some((hit) => hit.title.includes('SwiGLU'))).toBe(true);
    expect(
      (await engine.queryAntiPatterns({ queryText: 'PipeBarrier', topK: 3 })).length,
    ).toBeGreaterThanOrEqual(1);

    // Disable again via setEnabled(false)
    engine.setEnabled(false);
    expect(
      await engine.queryStaticSpecs({ queryText: 'UB 32B 对齐', topK: 3 }),
    ).toEqual([]);
  });

  it('retrieves over 500 synthetic documents in under 50ms', async () => {
    const storeDir = await createTempStoreDir();
    const engine = new LocalHybridRagEngine({ storeDir });
    await engine.initialize({ seedDefaultSpecs: true });

    // Bulk-insert 500 synthetic specs into the index via JSONL + initialize to test query latency
    const syntheticLines: string[] = [];
    for (let i = 0; i < 500; i += 1) {
      syntheticLines.push(
        JSON.stringify({
          id: `synth-spec-${i}`,
          collection: 'cann_static_specs',
          title: `Synthetic Ascend C Kernel Rule #${i} HostTiling UB_ALIGN_32B`,
          content: `算子规则 ${i}: 使用 TQue 双缓冲和 DataCopyPad 处理 FP16 尾块对齐与 MTE2 搬运优化 variant_${i % 17}`,
          operatorCategory: i % 2 === 0 ? 'elementwise' : 'reduction',
          dtypes: ['FP16', 'FP32'],
          bottleneckType: i % 3 === 0 ? 'memory_gm_ub' : 'compute_vector',
          tags: ['HostTiling', 'TQue', `tag_${i % 25}`],
          source: 'synthetic-benchmark',
          createdAt: '2026-01-01T00:00:00.000Z',
        }),
      );
    }

    await fs.writeFile(
      path.join(storeDir, 'cann_static_specs.jsonl'),
      `${syntheticLines.join('\n')}\n`,
      'utf8',
    );
    await engine.initialize({ seedDefaultSpecs: false });
    expect(engine.getStats().collections.cann_static_specs).toBe(500);

    // Warm up once, then measure query execution
    await engine.queryStaticSpecs({
      queryText: 'HostTiling TQue 双缓冲 variant_5 尾块对齐',
      topK: 5,
    });

    const startNs = process.hrtime.bigint();
    const hits = await engine.queryStaticSpecs({
      queryText: 'HostTiling TQue 双缓冲 variant_5 尾块对齐',
      operatorCategory: 'elementwise',
      dtypes: ['FP16'],
      topK: 5,
    });
    const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;

    expect(hits).toHaveLength(5);
    expect(elapsedMs).toBeLessThan(50);
  });
});

describe('G4 retrieval exclusion and hardware states', () => {
  async function recordDoc(
    engine: LocalHybridRagEngine,
    doc: Record<string, unknown>,
  ): Promise<void> {
    await engine.upsertDocument({
      collection: 'anti_patterns',
      title: 'doc',
      content: 'content',
      tags: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      ...doc,
    } as never);
  }

  it('excludes only the requesting task Stage 3 rejections before topK', async () => {
    const engine = new LocalHybridRagEngine({ storeDir: await createTempStoreDir() });
    await engine.initialize({ seedDefaultSpecs: true });
    for (let i = 0; i < 25; i += 1) {
      await recordDoc(engine, {
        id: `ap-a-${i}`,
        taskId: 'task-A',
        title: `FlashAttention UB overflow task A ${i}`,
        content: 'FlashAttention UB overflow tail block memory_gm_ub',
        tags: ['stage3_rejection', 'FlashAttention', 'memory_gm_ub'],
        failureClass: 'memory_violation',
        bottleneckType: 'memory_gm_ub',
      });
    }
    await recordDoc(engine, {
      id: 'ap-b-1',
      taskId: 'task-B',
      title: 'FlashAttention UB overflow task B',
      content: 'FlashAttention UB overflow tail block memory_gm_ub',
      tags: ['stage3_rejection', 'FlashAttention', 'memory_gm_ub'],
      failureClass: 'memory_violation',
      bottleneckType: 'memory_gm_ub',
    });

    const hits = await engine.queryAntiPatterns({
      operatorName: 'FlashAttention',
      bottleneck: 'memory_gm_ub',
      failureClass: 'memory_violation',
      topK: 5,
      excludeStage3RejectionForTaskId: 'task-A',
    });
    expect(hits.some((hit) => hit.id.startsWith('ap-a-'))).toBe(false);
    expect(hits.some((hit) => hit.id === 'ap-b-1')).toBe(true);

    const otherTaskHits = await engine.queryAntiPatterns({
      operatorName: 'FlashAttention',
      bottleneck: 'memory_gm_ub',
      failureClass: 'memory_violation',
      topK: 5,
      excludeStage3RejectionForTaskId: 'task-B',
    });
    expect(otherTaskHits.some((hit) => hit.id.startsWith('ap-a-'))).toBe(true);
    await engine.waitForVectorIdle();
  });

  it('distinguishes exact, family, unknown and mismatch and only hard-filters verified platform scopes', async () => {
    const engine = new LocalHybridRagEngine({ storeDir: await createTempStoreDir() });
    await engine.initialize({ seedDefaultSpecs: false });
    const cases: Array<[string, Record<string, unknown>]> = [
      ['exact', { targetSoc: 'dav-3510', cannVersion: '9.3.0' }],
      ['family', { targetSoc: 'Ascend950PR', cannVersion: '9.3.0' }],
      ['unknown', {}],
      ['mismatch', { targetSoc: 'Ascend910B', cannVersion: '8.5.0' }],
    ];
    for (const [id, fields] of cases) {
      await recordDoc(engine, {
        id: `hw-${id}`,
        collection: 'refactor_experiences',
        title: `Hardware ${id} FlashAttention`,
        content: 'FlashAttention memory_gm_ub refactor',
        operatorCategory: 'attention',
        bottleneckType: 'memory_gm_ub',
        refactorAction: `Tune UB tiling ${id}`,
        ...fields,
      });
    }
    await recordDoc(engine, {
      id: 'hw-filtered',
      collection: 'refactor_experiences',
      refactorAction: 'Filtered UB tiling',
      title: 'Hardware filtered FlashAttention',
      content: 'FlashAttention memory_gm_ub refactor',
      operatorCategory: 'attention',
      bottleneckType: 'memory_gm_ub',
      targetSoc: 'Ascend910B',
      cannVersion: '8.5.0',
      platformSpecific: true,
      validity: 'verified',
    });

    const hits = await engine.queryRefactorCases({
      queryText: 'FlashAttention memory_gm_ub',
      operatorCategory: 'attention',
      bottleneckType: 'memory_gm_ub',
      targetSoc: 'Ascend950DT',
      cannVersion: '9.3.0',
      topK: 10,
    });
    const stateById = new Map(hits.map((hit) => [hit.id, hit.hardwareValidity?.matchState]));
    expect(stateById.get('hw-exact')).toBe('exact');
    expect(stateById.get('hw-family')).toBe('family');
    expect(stateById.get('hw-unknown')).toBe('unknown');
    expect(stateById.get('hw-mismatch')).toBe('mismatch');
    expect(stateById.has('hw-filtered')).toBe(false);
    await engine.waitForVectorIdle();
  });
});

describe('G4 stable operation ids', () => {
  it('hashes the full operation id so long shared prefixes do not collide', async () => {
    const engine = new LocalHybridRagEngine({ storeDir: await createTempStoreDir() });
    await engine.initialize({ seedDefaultSpecs: false });
    const prefix = 'task-with-a-very-long-identifier-that-exceeds-the-old-32-char-limit';
    const first = await engine.recordAntiPattern({
      taskId: prefix,
      branchId: 'arch-0',
      operationId: `${prefix}:attempt-1:candidate-alpha`,
      symptom: 'first symptom',
      attemptedChange: 'first change',
      rootCause: 'first cause',
      tags: [],
    });
    const second = await engine.recordAntiPattern({
      taskId: prefix,
      branchId: 'arch-0',
      operationId: `${prefix}:attempt-2:candidate-beta`,
      symptom: 'second symptom',
      attemptedChange: 'second change',
      rootCause: 'second cause',
      tags: [],
    });
    expect(first.id).not.toBe(second.id);
    expect(engine.getCollectionDocuments('anti_patterns').filter((d) => d.taskId === prefix)).toHaveLength(2);

    const replay = await engine.recordAntiPattern({
      taskId: prefix,
      branchId: 'arch-0',
      operationId: `${prefix}:attempt-1:candidate-alpha`,
      symptom: 'first symptom updated',
      attemptedChange: 'first change',
      rootCause: 'first cause',
      tags: [],
    });
    expect(replay.id).toBe(first.id);
    expect(engine.getCollectionDocuments('anti_patterns').filter((d) => d.operationId === `${prefix}:attempt-1:candidate-alpha`)).toHaveLength(1);
    await engine.waitForVectorIdle();
  });
});

describe('G4 JSONL-first publication', () => {
  it('does not publish a document whose JSONL atomic write fails', async () => {
    const storeDir = await createTempStoreDir();
    const engine = new LocalHybridRagEngine({ storeDir });
    await engine.initialize({ seedDefaultSpecs: true });
    const beforeCount = engine.getCollectionDocuments('anti_patterns').length;
    // Make the target JSONL path unwritable by replacing it with a directory.
    const jsonlPath = path.join(storeDir, 'anti_patterns.jsonl');
    await fs.rm(jsonlPath, { force: true });
    await fs.mkdir(jsonlPath);

    await expect(
      engine.upsertDocument({
        id: 'ap-unpersisted',
        collection: 'anti_patterns',
        title: 'Ghost anti pattern',
        content: 'ghost content EPERM_PROBE',
        tags: ['ghost'],
        createdAt: '2026-01-01T00:00:00.000Z',
      } as never),
    ).rejects.toBeTruthy();

    const hits = await engine.queryAntiPatterns({ queryText: 'EPERM_PROBE ghost', topK: 10 });
    expect(hits.some((hit) => hit.id === 'ap-unpersisted')).toBe(false);
    expect(engine.getCollectionDocuments('anti_patterns').length).toBe(beforeCount);
    await engine.waitForVectorIdle();
  });
});
