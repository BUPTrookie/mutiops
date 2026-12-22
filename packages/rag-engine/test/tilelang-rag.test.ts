import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CURATED_CANN_TILELANG_STATIC_SPECS,
  CURATED_SEED_ANTI_PATTERNS,
  LocalHybridRagEngine,
  TILELANG_SEED_ANTI_PATTERNS,
  TILELANG_STATIC_SPECS,
} from '../src/index.js';

const curatedTilelangSpecs = CURATED_CANN_TILELANG_STATIC_SPECS.filter(
  (doc) => doc.metadata?.['kernelLanguage'] === 'tilelang',
);
const curatedTilelangAntiPatterns = CURATED_SEED_ANTI_PATTERNS.filter(
  (doc) => doc.metadata?.['kernelLanguage'] === 'tilelang',
);

const tempDirs: string[] = [];

async function createTempStoreDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-rag-tilelang-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('TileLang built-in RAG seeds and kernel-language filtering', () => {
  it('seeds TileLang static specs and anti-patterns with kernelLanguage metadata', async () => {
    const storeDir = await createTempStoreDir();
    const engine = new LocalHybridRagEngine({ storeDir });
    await engine.initialize({ seedDefaultSpecs: true });

    expect(TILELANG_STATIC_SPECS.length).toBeGreaterThanOrEqual(6);
    expect(TILELANG_SEED_ANTI_PATTERNS.length).toBeGreaterThanOrEqual(6);

    const staticDocs = engine.getCollectionDocuments('cann_static_specs');
    const tilelangDocs = staticDocs.filter((doc) => doc.metadata?.['kernelLanguage'] === 'tilelang');
    expect(tilelangDocs).toHaveLength(TILELANG_STATIC_SPECS.length + curatedTilelangSpecs.length);
    for (const doc of [...TILELANG_STATIC_SPECS, ...curatedTilelangSpecs]) {
      expect(doc.tags).toContain('tilelang');
      expect(doc.metadata?.['kernelLanguage']).toBe('tilelang');
      expect(staticDocs.some((stored) => stored.id === doc.id)).toBe(true);
    }
    for (const keyword of [
      'T.Kernel',
      'T.alloc_shared',
      'T.alloc_fragment',
      'T.copy',
      'T.gemm',
      'T.Pipelined',
    ]) {
      expect(tilelangDocs.some((doc) => doc.content.includes(keyword))).toBe(true);
    }
    expect(tilelangDocs.some((doc) => /32B/.test(doc.content))).toBe(true);
    expect(tilelangDocs.some((doc) => /mask|尾块/i.test(doc.content))).toBe(true);
    expect(tilelangDocs.some((doc) => /FP32/.test(doc.content))).toBe(true);
    expect(tilelangDocs.some((doc) => /torch_npu/.test(doc.content) && /aclnn/.test(doc.content))).toBe(
      true,
    );

    const antiDocs = engine.getCollectionDocuments('anti_patterns');
    const tilelangAnti = antiDocs.filter((doc) => doc.metadata?.['kernelLanguage'] === 'tilelang');
    expect(tilelangAnti).toHaveLength(
      TILELANG_SEED_ANTI_PATTERNS.length + curatedTilelangAntiPatterns.length,
    );
    for (const doc of [...TILELANG_SEED_ANTI_PATTERNS, ...curatedTilelangAntiPatterns]) {
      expect(doc.tags).toContain('tilelang');
      expect(doc.metadata?.['kernelLanguage']).toBe('tilelang');
      expect(antiDocs.some((stored) => stored.id === doc.id)).toBe(true);
    }
    // Existing Ascend C seeds remain available.
    expect(antiDocs.some((doc) => !doc.metadata?.['kernelLanguage'])).toBe(true);
    expect(engine.getStats().collections.cann_static_specs).toBe(82);
    expect(engine.getStats().collections.anti_patterns).toBe(40);
  });

  it('filters static specs and anti-patterns by kernelLanguage and leaves omitted queries unfiltered', async () => {
    const storeDir = await createTempStoreDir();
    const engine = new LocalHybridRagEngine({ storeDir });
    await engine.initialize({ seedDefaultSpecs: true });

    const tilelangSpecs = await engine.queryStaticSpecs({
      queryText: 'T.alloc_shared UB 32B 对齐 T.gemm T.Pipelined',
      kernelLanguage: 'tilelang',
      topK: 5,
    });
    expect(tilelangSpecs.length).toBeGreaterThan(0);
    expect(
      tilelangSpecs.every(
        (hit) => hit.id.startsWith('tilelang-') || hit.id.startsWith('curated-tilelang-'),
      ),
    ).toBe(true);
    expect(tilelangSpecs.map((hit) => hit.id)).toContain('tilelang-alloc-shared-ub-budget');
    expect(tilelangSpecs.every((hit) => hit.matchReasons.includes('filter:kernelLanguage=tilelang'))).toBe(
      true,
    );

    const ascendcSpecs = await engine.queryStaticSpecs({
      queryText: 'T.alloc_shared UB 32B 对齐 T.gemm T.Pipelined',
      kernelLanguage: 'ascendc',
      topK: 5,
    });
    expect(ascendcSpecs.length).toBeGreaterThan(0);
    expect(ascendcSpecs.every((hit) => !hit.id.startsWith('tilelang-'))).toBe(true);
    expect(ascendcSpecs.some((hit) => hit.id === 'cann-spec-ub-32b-align')).toBe(true);

    const unfilteredSpecs = await engine.queryStaticSpecs({
      queryText: 'T.alloc_shared UB 32B 对齐 T.gemm T.Pipelined',
      topK: 20,
    });
    expect(unfilteredSpecs.some((hit) => hit.id.startsWith('tilelang-'))).toBe(true);
    expect(unfilteredSpecs.some((hit) => !hit.id.startsWith('tilelang-'))).toBe(true);

    const tilelangAnti = await engine.queryAntiPatterns({
      queryText: '尾块越界 msSanitizer illegal_write torch_npu FP16 溢出 NaN',
      failureClass: 'memory_violation',
      kernelLanguage: 'tilelang',
      topK: 5,
    });
    expect(tilelangAnti.length).toBeGreaterThan(0);
    expect(
      tilelangAnti.every(
        (hit) => hit.id.startsWith('tilelang-ap-') || hit.id.startsWith('curated-ap-tilelang-'),
      ),
    ).toBe(true);
    expect(tilelangAnti.map((hit) => hit.id)).toContain('tilelang-ap-tail-oob');

    const ascAnti = await engine.queryAntiPatterns({
      queryText: '尾块越界 msSanitizer illegal_write torch_npu FP16 溢出 NaN',
      failureClass: 'memory_violation',
      kernelLanguage: 'ascendc',
      topK: 5,
    });
    expect(ascAnti.every((hit) => !hit.id.startsWith('tilelang-ap-') && !hit.id.startsWith('curated-ap-tilelang-'))).toBe(true);

    const unfilteredAnti = await engine.queryAntiPatterns({
      queryText: '尾块越界 msSanitizer illegal_write 精度 溢出',
      topK: 20,
    });
    expect(unfilteredAnti.some((hit) => hit.id.startsWith('tilelang-ap-'))).toBe(true);
    expect(unfilteredAnti.some((hit) => !hit.id.startsWith('tilelang-ap-'))).toBe(true);
  });

  it('filters refactor experiences by kernelLanguage after write-back and keeps operationId idempotent', async () => {
    const storeDir = await createTempStoreDir();
    const engine = new LocalHybridRagEngine({ storeDir });
    await engine.initialize({ seedDefaultSpecs: true });

    const tileExp = await engine.recordRefactorExperience({
      taskId: 'task-tilelang-1',
      operatorName: 'TileMatmul',
      operatorCategory: 'matmul',
      inputShapeSummary: '[256, 512] FP16',
      initialBottleneck: 'compute_cube',
      refactorAction: 'T.Pipelined 三级流水叠加 FP32 fragment 累加',
      architectureSummary: 'T.Kernel 网格切分 + T.alloc_shared 双缓冲',
      speedupVsBase: 1.6,
      kernelLanguage: 'tilelang',
      tags: ['mesh', 'auto'],
      operationId: 'tilelang-test-exp-1',
    });
    const ascExp = await engine.recordRefactorExperience({
      taskId: 'task-ascendc-1',
      operatorName: 'AscendMatmul',
      operatorCategory: 'matmul',
      inputShapeSummary: '[256, 512] FP16',
      initialBottleneck: 'compute_cube',
      refactorAction: 'L0C baseM/baseN 分块与 Fixpipe 融合',
      architectureSummary: 'Ascend C Cube 流水与 L1 复用',
      speedupVsBase: 1.4,
      tags: ['mesh', 'auto'],
      operationId: 'ascendc-test-exp-1',
    });

    expect(tileExp.metadata?.['kernelLanguage']).toBe('tilelang');
    expect(tileExp.tags).toContain('tilelang');
    expect(ascExp.metadata?.['kernelLanguage']).toBeUndefined();

    const tilelangCases = await engine.queryRefactorCases({
      queryText: 'Pipelined fragment 累加 矩阵乘 分块',
      bottleneckType: 'compute_cube',
      kernelLanguage: 'tilelang',
      includeAntiPatterns: false,
      topK: 5,
    });
    expect(tilelangCases.map((hit) => hit.id)).toEqual([tileExp.id]);

    const ascendcCases = await engine.queryRefactorCases({
      queryText: 'Pipelined fragment 累加 矩阵乘 分块',
      bottleneckType: 'compute_cube',
      kernelLanguage: 'ascendc',
      includeAntiPatterns: false,
      topK: 5,
    });
    expect(ascendcCases.map((hit) => hit.id)).toEqual([ascExp.id]);

    const allCases = await engine.queryRefactorCases({
      queryText: 'Pipelined fragment 累加 矩阵乘 分块',
      bottleneckType: 'compute_cube',
      includeAntiPatterns: false,
      topK: 5,
    });
    expect(allCases.map((hit) => hit.id)).toEqual(
      expect.arrayContaining([tileExp.id, ascExp.id]),
    );

    // Idempotent write-back: replaying the same operationId preserves a single document.
    const replayExp = await engine.recordRefactorExperience({
      taskId: 'task-tilelang-1',
      operatorName: 'TileMatmul',
      operatorCategory: 'matmul',
      inputShapeSummary: '[256, 512] FP16',
      initialBottleneck: 'compute_cube',
      refactorAction: 'T.Pipelined 三级流水叠加 FP32 fragment 累加',
      architectureSummary: 'T.Kernel 网格切分 + T.alloc_shared 双缓冲',
      speedupVsBase: 1.6,
      kernelLanguage: 'tilelang',
      tags: ['mesh', 'auto'],
      operationId: 'tilelang-test-exp-1',
    });
    expect(replayExp.id).toBe(tileExp.id);
    expect(
      engine
        .getCollectionDocuments('refactor_experiences')
        .filter((doc) => doc.operationId === 'tilelang-test-exp-1'),
    ).toHaveLength(1);

    const antiDraft = {
      taskId: 'task-tilelang-1',
      branchId: 'mesh/task-tilelang-1/coder-1',
      operatorName: 'TileMatmul',
      kernelLanguage: 'tilelang',
      failureClass: 'memory_violation' as const,
      symptom: 'TileLang 尾块未做 mask，T.copy 越界写入相邻行',
      attemptedChange: '直接整块 T.copy 并在 T.Parallel 中归约',
      rootCause: '未计算 valid 长度且缺乏边界保护',
      remediation: '使用 T.min 计算有效长度并启用 masked copy',
      tags: ['mesh', 'auto', 'verify_failure'],
      operationId: 'tilelang-test-anti-1',
    };
    const anti1 = await engine.recordAntiPattern(antiDraft);
    const anti2 = await engine.recordAntiPattern(antiDraft);
    expect(anti2.id).toBe(anti1.id);
    expect(anti1.metadata?.['kernelLanguage']).toBe('tilelang');
    expect(anti1.tags).toContain('tilelang');
    expect(
      engine
        .getCollectionDocuments('anti_patterns')
        .filter((doc) => doc.operationId === 'tilelang-test-anti-1'),
    ).toHaveLength(1);

    const writtenHits = await engine.queryAntiPatterns({
      queryText: 'TileLang 尾块 mask T.copy 越界',
      failureClass: 'memory_violation',
      kernelLanguage: 'tilelang',
      topK: 5,
    });
    expect(writtenHits.map((hit) => hit.id)).toContain(anti1.id);
    const ascendcHits = await engine.queryAntiPatterns({
      queryText: 'TileLang 尾块 mask T.copy 越界',
      failureClass: 'memory_violation',
      kernelLanguage: 'ascendc',
      topK: 5,
    });
    expect(ascendcHits.map((hit) => hit.id)).not.toContain(anti1.id);
  });
});
