import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LocalHybridRagEngine,
  computeTextTokenJaccard,
  evaluateAntiPatternQuality,
  evaluateRefactorExperienceQuality,
  isInfraOrToolNoise,
} from '../src/index.js';

const tempDirs: string[] = [];

async function createTempStoreDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-rag-gate-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

const VALID_ANTI_PATTERN = {
  symptom: 'silu_e2e 精度校验失败：最大绝对误差 3.1e-3 超过 FP16 容差 1e-3',
  attemptedChange: '将 Reciprocal 从近似 1/x 替换为高精度 Newton-Raphson 迭代并保持 FP32 累加',
  rootCause: 'Reciprocal 近似在输入接近 0 时相对误差累积到 3.1e-3，改用 FP32 累加与一次修正迭代后误差降至 2e-5',
};

const VALID_REFACTOR_TEXT = {
  refactorAction: '使用 192KB UB 分块与 TQue 双缓冲流水隐藏 GM 搬运延迟并减少空泡',
  architectureSummary:
    '通过 TQue 双缓冲与 DataCopy 分块将 Vector 计算和 GM 搬运重叠，关键路径消除 MTE2 等待',
};

const VALID_REFACTOR_IMPACT = {
  etaHwAfter: 0.75,
};

function refactorVerdict(overrides: Record<string, unknown>) {
  return evaluateRefactorExperienceQuality({
    ...VALID_REFACTOR_TEXT,
    ...VALID_REFACTOR_IMPACT,
    ...overrides,
  } as Parameters<typeof evaluateRefactorExperienceQuality>[0]);
}

describe('RAG quality gate: anti-pattern', () => {
  it('rejects infrastructure and tool noise', () => {
    expect(
      evaluateAntiPatternQuality({
        symptom: 'build failed with No space left on device',
        attemptedChange: 'increase tileLength to 128 and rerun compile',
        rootCause: 'disk full on the build host while writing object files',
      }),
    ).toMatchObject({ accepted: false, code: 'infra_or_tool_noise' });

    expect(
      evaluateAntiPatternQuality({
        symptom: 'Double-golden driver exited with code 137',
        attemptedChange: 'rerun double golden driver with increased timeout',
        rootCause: 'container memory limit killed the double golden driver process',
      }),
    ).toMatchObject({ accepted: false, code: 'infra_or_tool_noise' });

    expect(
      evaluateAntiPatternQuality({
        symptom: 'SSH timeout while syncing tarball to remote device',
        attemptedChange: 'retry SSH tarball sync with keepalive enabled',
        rootCause: 'network connection timed out before remote execution started',
      }),
    ).toMatchObject({ accepted: false, code: 'infra_or_tool_noise' });

    expect(
      evaluateAntiPatternQuality({
        ...VALID_ANTI_PATTERN,
        failureSource: 'tool',
      }),
    ).toMatchObject({ accepted: false, code: 'infra_or_tool_noise' });

    expect(isInfraOrToolNoise('missing __multiops_json_begin__ marker')).toBe(true);
    expect(isInfraOrToolNoise('Reciprocal 精度误差累积')).toBe(false);
  });

  it('rejects low-information placeholders, short attempts and short root causes', () => {
    expect(
      evaluateAntiPatternQuality({
        ...VALID_ANTI_PATTERN,
        attemptedChange: '未提供假设',
      }),
    ).toMatchObject({ accepted: false, code: 'low_information' });

    expect(
      evaluateAntiPatternQuality({
        ...VALID_ANTI_PATTERN,
        attemptedChange: '提交候选 c-1 至 ascend_verify',
      }),
    ).toMatchObject({ accepted: false, code: 'low_information' });

    expect(
      evaluateAntiPatternQuality({
        ...VALID_ANTI_PATTERN,
        attemptedChange: '改大 tile',
      }),
    ).toMatchObject({ accepted: false, code: 'low_information' });

    expect(
      evaluateAntiPatternQuality({
        ...VALID_ANTI_PATTERN,
        rootCause: '精度不够导致误差',
      }),
    ).toMatchObject({ accepted: false, code: 'low_information' });
  });

  it('rejects rootCause that only repeats symptom without any technical detail', () => {
    expect(
      evaluateAntiPatternQuality({
        symptom: '结果不对并且性能明显变差需要继续排查原因',
        attemptedChange: '将 Reciprocal 替换为高精度 Newton-Raphson 迭代并保持 FP32 累加',
        rootCause: '结果不对，并且性能明显变差，需要继续排查原因',
      }),
    ).toMatchObject({ accepted: false, code: 'low_information' });
  });

  it('accepts high-information measured root causes', () => {
    expect(evaluateAntiPatternQuality(VALID_ANTI_PATTERN)).toEqual({ accepted: true });

    expect(
      evaluateAntiPatternQuality({
        symptom: 'silu_e2e 死路：M1 延迟从 186us 回退到 297us',
        attemptedChange: '手动展开 16 次循环并将中间结果常驻 UB 以减少重复搬运',
        rootCause:
          '展开耗尽 UB 可用空间导致 TQue 双缓冲退化为单缓冲，MTE2 与 Vector 串行且出现 60us 空泡',
        remediation: '维持 BUFFER_NUM=2 并使用 4 倍小分块展开，保留双缓冲重叠',
        failureSource: 'candidate',
      }),
    ).toEqual({ accepted: true });
  });
});

describe('RAG quality gate: refactor experience', () => {
  it('rejects infrastructure noise, templates and short descriptions', () => {
    expect(
      refactorVerdict({
        refactorAction: 'SSH timeout 后重试同步 tarball 并重新编译算子',
      }),
    ).toMatchObject({ accepted: false, code: 'infra_or_tool_noise' });

    expect(
      refactorVerdict({
        refactorAction: '针对 silu_e2e 优化（memory_gm_ub）',
      }),
    ).toMatchObject({ accepted: false, code: 'low_information' });

    expect(
      refactorVerdict({
        refactorAction: '改大 tile',
      }),
    ).toMatchObject({ accepted: false, code: 'low_information' });

    expect(
      refactorVerdict({
        architectureSummary: 'Agent Mesh 自动沉淀候选',
      }),
    ).toMatchObject({ accepted: false, code: 'low_information' });

    expect(
      refactorVerdict({
        architectureSummary: 'TQue 双缓冲 + 分块',
      }),
    ).toMatchObject({ accepted: false, code: 'low_information' });
  });

  it('rejects structurally valid text when no impact threshold is reached', () => {
    expect(
      evaluateRefactorExperienceQuality({
        ...VALID_REFACTOR_TEXT,
        etaHwAfter: 0.65,
        speedupVsVendor: 1.04,
        deviceSpeedupVsBase: 1.05,
        gainOpt: 1.0,
        speedupVsBase: 1.09,
      }),
    ).toMatchObject({ accepted: false, code: 'insufficient_impact' });

    expect(
      evaluateRefactorExperienceQuality({
        ...VALID_REFACTOR_TEXT,
      }),
    ).toMatchObject({ accepted: false, code: 'insufficient_impact' });
  });

  it('accepts when any hard impact threshold is reached', () => {
    const cases = [
      { etaHwAfter: 0.7 },
      { speedupVsVendor: 1.05 },
      { deviceSpeedupVsBase: 1.1 },
      { gainOpt: 1.1 },
      { speedupVsBase: 1.1 },
    ];
    for (const impact of cases) {
      expect(
        refactorVerdict({
          etaHwAfter: undefined,
          speedupVsVendor: undefined,
          deviceSpeedupVsBase: undefined,
          gainOpt: undefined,
          speedupVsBase: undefined,
          ...impact,
        }),
      ).toEqual({ accepted: true });
    }
  });
});

describe('RAG semantic dedup and deleteDocument', () => {
  const refactorDraft = {
    taskId: 'dedup-refactor-a',
    operatorName: 'SwiGLU',
    operatorCategory: 'activation',
    inputShapeSummary: '[4096, 11008] FP16',
    initialBottleneck: 'memory_gm_ub' as const,
    refactorAction: VALID_REFACTOR_TEXT.refactorAction,
    architectureSummary: VALID_REFACTOR_TEXT.architectureSummary,
    kernelLanguage: 'ascendc',
    targetSoc: 'Ascend 950DT',
    cannVersion: '9.3.0',
    tags: ['SwiGLU'],
  };

  const antiPatternDraft = {
    taskId: 'dedup-ap-a',
    branchId: 'branch-a',
    operatorName: 'LayerNormA',
    operatorCategory: 'normalization',
    bottleneckType: 'compute_vector' as const,
    kernelLanguage: 'ascendc',
    targetSoc: 'Ascend 910B',
    cannVersion: '8.5.0',
    symptom: VALID_ANTI_PATTERN.symptom,
    attemptedChange: VALID_ANTI_PATTERN.attemptedChange,
    rootCause: VALID_ANTI_PATTERN.rootCause,
    tags: ['LayerNormA'],
  };

  it('reuses existing id and updates in place for near-duplicate refactor entries', async () => {
    const storeDir = await createTempStoreDir();
    const engine = new LocalHybridRagEngine({ storeDir });
    await engine.initialize({ seedDefaultSpecs: false });

    const first = await engine.recordRefactorExperience(refactorDraft);
    const second = await engine.recordRefactorExperience({
      ...refactorDraft,
      taskId: 'dedup-refactor-b',
      refactorAction: `${refactorDraft.refactorAction}。`,
      tags: ['SwiGLU', 'dedup-update'],
    });

    expect(second.id).toBe(first.id);
    const stored = engine
      .getCollectionDocuments('refactor_experiences')
      .filter((doc) => doc.operatorName === 'SwiGLU');
    expect(stored).toHaveLength(1);
    expect(stored[0]?.metadata?.taskId).toBe('dedup-refactor-b');
    expect(stored[0]?.tags).toContain('dedup-update');

    const differentCategory = await engine.recordRefactorExperience({
      ...refactorDraft,
      taskId: 'dedup-refactor-c',
      operatorCategory: 'reduction',
    });
    expect(differentCategory.id).not.toBe(first.id);

    const differentLanguage = await engine.recordRefactorExperience({
      ...refactorDraft,
      taskId: 'dedup-refactor-d',
      kernelLanguage: 'tilelang',
    });
    expect(differentLanguage.id).not.toBe(first.id);
    await engine.waitForVectorIdle();
  });

  it('reuses existing id and updates in place for near-duplicate anti-patterns', async () => {
    const storeDir = await createTempStoreDir();
    const engine = new LocalHybridRagEngine({ storeDir });
    await engine.initialize({ seedDefaultSpecs: false });

    const first = await engine.recordAntiPattern(antiPatternDraft);
    const second = await engine.recordAntiPattern({
      ...antiPatternDraft,
      taskId: 'dedup-ap-b',
      branchId: 'branch-b',
      rootCause: `${antiPatternDraft.rootCause}。`,
      tags: ['LayerNormA', 'dedup-update'],
    });

    expect(second.id).toBe(first.id);
    const stored = engine
      .getCollectionDocuments('anti_patterns')
      .filter((doc) => doc.operatorName === 'LayerNormA');
    expect(stored).toHaveLength(1);
    expect(stored[0]?.metadata?.taskId).toBe('dedup-ap-b');
    expect(stored[0]?.tags).toContain('dedup-update');

    const differentLanguage = await engine.recordAntiPattern({
      ...antiPatternDraft,
      taskId: 'dedup-ap-c',
      branchId: 'branch-c',
      kernelLanguage: 'tilelang',
    });
    expect(differentLanguage.id).not.toBe(first.id);
    await engine.waitForVectorIdle();
  });

  it('never merges a non-seed draft into a built-in seed document', async () => {
    const storeDir = await createTempStoreDir();
    const engine = new LocalHybridRagEngine({ storeDir });
    await engine.initialize({ seedDefaultSpecs: true });

    const seedDoc = engine
      .getCollectionDocuments('anti_patterns')
      .find((doc) => doc.id === 'ascend-ap-datacopypad-mainpath-half-bw')!;
    const lines = seedDoc.content.split(/\r?\n/);
    const field = (label: string) =>
      lines.find((line) => line.startsWith(`${label}:`))!.slice(label.length + 1).trim();
    const recorded = await engine.recordAntiPattern({
      taskId: 'dedup-seed-guard',
      branchId: 'branch-seed',
      operatorName: 'UnalignedCopy',
      symptom: field('症状'),
      attemptedChange: field('尝试改动'),
      rootCause: field('根因分析'),
      cannVersion: seedDoc.cannVersion ?? '8.5-9.3',
      tags: [],
    });

    expect(recorded.id).not.toBe(seedDoc.id);
    expect(recorded.id.startsWith('seed-')).toBe(false);
    expect(recorded.id.startsWith('ascend-ap-')).toBe(false);
    await engine.waitForVectorIdle();
  });

  it('deletes a document from JSONL, BM25 and vector indexes and persists across reloads', async () => {
    const storeDir = await createTempStoreDir();
    const engine = new LocalHybridRagEngine({ storeDir });
    await engine.initialize({ seedDefaultSpecs: false });

    const refactor = await engine.recordRefactorExperience(refactorDraft);
    const antiPattern = await engine.recordAntiPattern(antiPatternDraft);
    await engine.waitForVectorIdle();

    expect(await engine.deleteDocument('refactor_experiences', refactor.id)).toBe(true);
    expect(await engine.deleteDocument('refactor_experiences', refactor.id)).toBe(false);
    expect(await engine.deleteDocument('anti_patterns', 'missing-id')).toBe(false);
    expect(await engine.deleteDocument('anti_patterns', antiPattern.id)).toBe(true);

    expect(
      engine.getCollectionDocuments('refactor_experiences').some((doc) => doc.id === refactor.id),
    ).toBe(false);
    expect(
      engine.getCollectionDocuments('anti_patterns').some((doc) => doc.id === antiPattern.id),
    ).toBe(false);
    const hits = await engine.queryRefactorCases({
      queryText: refactorDraft.refactorAction,
      topK: 5,
    });
    expect(hits.map((hit) => hit.id)).not.toContain(refactor.id);

    const rawJsonl = await fs.readFile(
      path.join(storeDir, 'refactor_experiences.jsonl'),
      'utf8',
    );
    expect(rawJsonl).not.toContain(refactor.id);

    const reloaded = new LocalHybridRagEngine({ storeDir });
    await reloaded.initialize({ seedDefaultSpecs: false });
    expect(reloaded.getStats().collections.refactor_experiences).toBe(0);
    expect(reloaded.getStats().collections.anti_patterns).toBe(0);
    const queriesAfterReload = await reloaded.queryAntiPatterns({
      queryText: antiPatternDraft.symptom,
      topK: 5,
    });
    expect(queriesAfterReload).toEqual([]);
  });

  it('computes token Jaccard for English identifiers, numbers and Chinese bigrams', () => {
    expect(
      computeTextTokenJaccard(
        '使用 TQue 双缓冲隐藏 MTE2 搬运延迟',
        '使用 TQue 双缓冲隐藏 MTE2 搬运延迟',
      ),
    ).toBe(1);
    expect(
      computeTextTokenJaccard(
        '使用 TQue 双缓冲隐藏 MTE2 搬运延迟',
        'Cube 矩阵乘 L0C 分形调度',
      ),
    ).toBeLessThan(0.2);
    expect(computeTextTokenJaccard('', 'anything')).toBe(0);
  });
});
