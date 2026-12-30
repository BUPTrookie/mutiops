import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HardwareMechanismEntrySchema, RagDocumentSchema } from '@multiops/contracts';
import {
  ASCEND_A2_VERIFIED_ANTI_PATTERNS,
  ASCEND_A2_VERIFIED_EXPERIENCES,
  ASCEND_A2_VERIFIED_HW_MECHANISMS,
  ASCEND_A2_VERIFIED_STATIC_SPECS,
  ASCEND_EXTENDED_HARDWARE_MECHANISMS,
  ASCEND_EXTENDED_STATIC_SPECS,
  ASCEND_SEED_ANTI_PATTERNS,
  CURATED_CANN_TILELANG_STATIC_SPECS,
  CURATED_REFACTOR_EXPERIENCES,
  CURATED_SEED_ANTI_PATTERNS,
  LocalHybridRagEngine,
  lintHardwareMechanism,
} from '../src/index.js';

const tempDirs: string[] = [];

async function createTempStoreDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'multiops-curated-kb-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

const FORBIDDEN_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: 'windows-abs-path', regex: /[A-Za-z]:\\/ },
  { name: 'windows-slash-path', regex: /[A-Za-z]:\// },
  { name: 'unix-home', regex: /\/home\// },
  { name: 'unix-mnt', regex: /\/mnt\// },
  { name: 'unix-root', regex: /\/root\// },
  { name: 'url', regex: /https?:\/\//i },
  { name: 'internal-domain', regex: /(?:huawei|hisilicon|gitcode|intranet|corp)\.(?:com|cn|net|io)/i },
  { name: 'private-ip', regex: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/ },
  { name: 'employee-id', regex: /\b[lL]\d{8}\b/ },
  { name: 'token', regex: /\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{10,}|Bearer\s+[A-Za-z0-9._-]{8,})\b/ },
];

function assertRedacted(text: string, label: string): void {
  for (const { name, regex } of FORBIDDEN_PATTERNS) {
    expect(regex.test(text), `${label} must not contain ${name}`).toBe(false);
  }
}

function flattenStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) flattenStrings(item, out);
  } else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) flattenStrings(item, out);
  }
  return out;
}

function seedText(value: unknown): string {
  return flattenStrings(value).join('\n');
}

describe('curated knowledge seeds integrity', () => {
  it('validates schemas, uniqueness, hardware lint, chip tagging and redaction', () => {
    expect(ASCEND_EXTENDED_HARDWARE_MECHANISMS).toHaveLength(18);
    expect(ASCEND_A2_VERIFIED_HW_MECHANISMS).toHaveLength(3);
    expect(CURATED_CANN_TILELANG_STATIC_SPECS).toHaveLength(24);
    expect(CURATED_SEED_ANTI_PATTERNS).toHaveLength(11);
    expect(CURATED_REFACTOR_EXPERIENCES).toHaveLength(8);
    expect(ASCEND_A2_VERIFIED_STATIC_SPECS).toHaveLength(6);
    expect(ASCEND_A2_VERIFIED_ANTI_PATTERNS).toHaveLength(1);
    expect(ASCEND_A2_VERIFIED_EXPERIENCES).toHaveLength(2);

    const allDocs = [
      ...ASCEND_EXTENDED_STATIC_SPECS,
      ...CURATED_CANN_TILELANG_STATIC_SPECS,
      ...ASCEND_SEED_ANTI_PATTERNS,
      ...CURATED_SEED_ANTI_PATTERNS,
      ...CURATED_REFACTOR_EXPERIENCES,
      ...ASCEND_A2_VERIFIED_STATIC_SPECS,
      ...ASCEND_A2_VERIFIED_ANTI_PATTERNS,
      ...ASCEND_A2_VERIFIED_EXPERIENCES,
    ];
    const allMechanisms = [
      ...ASCEND_EXTENDED_HARDWARE_MECHANISMS,
      ...ASCEND_A2_VERIFIED_HW_MECHANISMS,
    ];

    const seenIds = new Set<string>();
    for (const raw of allDocs) {
      const parsed = RagDocumentSchema.safeParse(raw);
      expect(parsed.success, `schema failed for ${String((raw as { id?: unknown }).id)}`).toBe(true);
      expect(seenIds.has(parsed.data.id), `duplicate doc id ${parsed.data.id}`).toBe(false);
      seenIds.add(parsed.data.id);
    }
    for (const raw of allMechanisms) {
      const parsed = HardwareMechanismEntrySchema.safeParse(raw);
      expect(parsed.success, `schema failed for ${String((raw as { id?: unknown }).id)}`).toBe(true);
      expect(seenIds.has(parsed.data.id), `duplicate mechanism id ${parsed.data.id}`).toBe(false);
      seenIds.add(parsed.data.id);
    }

    // Curated static specs are split between Ascend C and TileLang.
    const ascendcSpecs = CURATED_CANN_TILELANG_STATIC_SPECS.filter(
      (doc) => doc.metadata?.['kernelLanguage'] === 'ascendc',
    );
    const tilelangSpecs = CURATED_CANN_TILELANG_STATIC_SPECS.filter(
      (doc) => doc.metadata?.['kernelLanguage'] === 'tilelang',
    );
    expect(ascendcSpecs.length).toBe(11);
    expect(tilelangSpecs.length).toBe(13);
    for (const doc of CURATED_CANN_TILELANG_STATIC_SPECS) {
      expect(doc.collection).toBe('cann_static_specs');
      expect(doc.metadata?.['kernelLanguage']).toBeTypeOf('string');
      assertRedacted(seedText(doc), `static spec ${doc.id}`);
    }
    for (const doc of CURATED_SEED_ANTI_PATTERNS) {
      expect(doc.collection).toBe('anti_patterns');
      expect(doc.metadata?.['kernelLanguage']).toBeTypeOf('string');
      expect(doc.failureClass).toBeTypeOf('string');
      assertRedacted(seedText(doc), `anti-pattern ${doc.id}`);
    }
    for (const doc of CURATED_REFACTOR_EXPERIENCES) {
      expect(doc.collection).toBe('refactor_experiences');
      expect(doc.metadata?.['kernelLanguage']).toBeTypeOf('string');
      expect(typeof doc.metadata?.['refactorAction']).toBe('string');
      assertRedacted(seedText(doc), `refactor experience ${doc.id}`);
    }

    // Hardware mechanism lint + chip metadata coverage.
    const arches = new Set<string>();
    const socs = new Set<string>();
    for (const entry of ASCEND_EXTENDED_HARDWARE_MECHANISMS) {
      const parsed = HardwareMechanismEntrySchema.parse(entry);
      expect(parsed.status).toBe('certified');
      expect(parsed.provenance).toEqual({ derivedFrom: 'human', author: 'multiops-curated-kb' });
      expect(lintHardwareMechanism(parsed)).toEqual({ passed: true, violations: [] });
      expect(parsed.minimalExample.split(/\r?\n/).length).toBeLessThanOrEqual(80);
      arches.add(parsed.arch);
      socs.add(parsed.soc);
      assertRedacted(seedText(parsed), `hardware mechanism ${parsed.id}`);
    }
    expect(arches).toEqual(new Set(['dav-c220', 'dav-3510']));
    expect(socs).toEqual(new Set(['Ascend910B', 'Ascend910C', 'Ascend950DT']));
    // Silicon-verified Atlas A2 seeds carry explicit measured evidence metadata.
    for (const doc of [
      ...ASCEND_A2_VERIFIED_STATIC_SPECS,
      ...ASCEND_A2_VERIFIED_ANTI_PATTERNS,
      ...ASCEND_A2_VERIFIED_EXPERIENCES,
    ]) {
      expect(doc.metadata?.['verifiedOnSilicon']).toBe(true);
      expect(doc.metadata?.['verifiedSoc']).toBe('Ascend910B3');
      expect(doc.metadata?.['verifiedCannVersion']).toBe('9.2.0');
      expect(doc.metadata?.['measuredEvidence']).toBeTypeOf('string');
      expect(doc.metadata?.['measuredEvidence']).not.toBe('');
      assertRedacted(seedText(doc), `A2 verified doc ${doc.id}`);
    }
    for (const entry of ASCEND_A2_VERIFIED_HW_MECHANISMS) {
      const parsed = HardwareMechanismEntrySchema.parse(entry);
      expect(parsed.status).toBe('certified');
      expect(parsed.soc).toBe('Ascend910B3');
      expect(parsed.arch).toBe('dav-c220');
      expect(parsed.cannVersion).toBe('9.2.0');
      expect(parsed.provenance).toEqual({ derivedFrom: 'human', author: 'multiops-curated-kb' });
      expect(parsed.probeResult?.passed).toBe(true);
      expect(parsed.probeResult?.device).toBe('Ascend910B3');
      expect(lintHardwareMechanism(parsed)).toEqual({ passed: true, violations: [] });
      expect(parsed.minimalExample.split(/\r?\n/).length).toBeLessThanOrEqual(80);
      assertRedacted(seedText(parsed), `A2 hardware mechanism ${parsed.id}`);
    }
  });

  it('seeds all curated collections and hardware mechanisms idempotently', async () => {
    const storeDir = await createTempStoreDir();
    const engine = new LocalHybridRagEngine({ storeDir });
    await engine.initialize({ seedDefaultSpecs: true });
    const first = engine.getStats();
    expect(first.collections.cann_static_specs).toBe(40);
    expect(first.collections.anti_patterns).toBe(14);
    expect(first.collections.refactor_experiences).toBe(10);
    expect(first.collections.hw_mechanisms).toBe(21);
    expect(engine.listHardwareMechanisms({ status: 'certified' })).toHaveLength(21);

    await engine.initialize({ seedDefaultSpecs: true });
    const second = engine.getStats();
    expect(second.collections).toEqual(first.collections);
    expect(second.vectorCount).toBe(first.vectorCount);

    // Reloading from disk preserves the seeded curated knowledge.
    const reloaded = new LocalHybridRagEngine({ storeDir });
    await reloaded.initialize({ seedDefaultSpecs: true });
    expect(reloaded.getStats().collections).toEqual(first.collections);
    expect(reloaded.listHardwareMechanisms({ status: 'certified' })).toHaveLength(21);
  });
});

describe('curated knowledge retrieval quality', () => {
  it('recalls Ascend C sync deadlock, Cube fractal and L2 swizzle knowledge in Top-3', async () => {
    const engine = new LocalHybridRagEngine({ storeDir: await createTempStoreDir() });
    await engine.initialize({ seedDefaultSpecs: true });

    const syncHits = await engine.queryStaticSpecs({
      queryText: 'SetFlag WaitFlag 死锁 EventID 未配对 CrossCore flagId',
      topK: 3,
    });
    expect(syncHits.map((hit) => hit.id)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/curated-ascendc-(crosscore-sync-api|sync-audit-checklist|tensor-queue-lifecycle)/),
      ]),
    );

    const cubeHits = await engine.queryStaticSpecs({
      queryText: 'Cube 16x16 分形 NZ L0C FP32 Fixpipe',
      topK: 3,
    });
    expect(cubeHits.map((hit) => hit.id)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /curated-(ascendc-(fixpipe-1c2v|arch-generations-compile)|tilelang-gemm-v0-fractal)/,
        ),
      ]),
    );

    const fixpipeHits = await engine.queryStaticSpecs({
      queryText: 'Fixpipe 1C2V 双 AIV subBlockId dualDstCtl 随路量化',
      topK: 3,
    });
    expect(fixpipeHits.map((hit) => hit.id)).toContain('curated-ascendc-fixpipe-1c2v');

    const l2Hits = await engine.queryRefactorCases({
      queryText: 'L2 Cache Swizzle 亲和分核 局部性 复用',
      bottleneckType: 'memory_gm_ub',
      includeAntiPatterns: false,
      topK: 3,
    });
    expect(l2Hits.map((hit) => hit.id)).toContain('curated-exp-l2-swizzle-persistent');

    const l2StaticHits = await engine.queryStaticSpecs({
      queryText: 'L2 Cache Swizzle 局部性 Persistent 任务映射',
      kernelLanguage: 'tilelang',
      topK: 3,
    });
    expect(l2StaticHits.map((hit) => hit.id)).toContain('curated-tilelang-perf-optimization');
  });

  it('recalls TileLang cross-core sync, UB budget and multi-stage pipeline in Top-3', async () => {
    const engine = new LocalHybridRagEngine({ storeDir: await createTempStoreDir() });
    await engine.initialize({ seedDefaultSpecs: true });

    const crossHits = await engine.queryStaticSpecs({
      queryText: 'TileLang 跨核同步 set_cross_flag wait_cross_flag workspace MTE3 FIX',
      kernelLanguage: 'tilelang',
      topK: 3,
    });
    expect(crossHits.map((hit) => hit.id)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/curated-tilelang-(sync-primitives|cv-fusion-workspace)/),
      ]),
    );

    const ubHits = await engine.queryStaticSpecs({
      queryText: 'TileLang UB 容量 alloc_shared num_stages UB溢出 预算',
      kernelLanguage: 'tilelang',
      topK: 3,
    });
    expect(ubHits.map((hit) => hit.id)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/curated-tilelang-(ub-budget-alignment|memory-allocation-scopes)/),
      ]),
    );

    const pipelineHits = await engine.queryStaticSpecs({
      queryText: 'TileLang T.Pipelined num_stages 多级流水 双缓冲 T.Persistent',
      kernelLanguage: 'tilelang',
      topK: 3,
    });
    expect(pipelineHits.map((hit) => hit.id)).toContain('curated-tilelang-pipelined-persistent');

    const antiHits = await engine.queryAntiPatterns({
      queryText: 'TileLang 跨核同步 缺失 set_cross_flag 挂死',
      failureClass: 'timeout',
      kernelLanguage: 'tilelang',
      topK: 3,
    });
    expect(antiHits.map((hit) => hit.id)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/curated-ap-tilelang-(crosscore-sync|sync-token-leak)/),
      ]),
    );
  });

  it('recalls curated refactor experiences by bottleneck pattern in Top-3', async () => {
    const engine = new LocalHybridRagEngine({ storeDir: await createTempStoreDir() });
    await engine.initialize({ seedDefaultSpecs: true });

    const fixpipeHits = await engine.queryRefactorCases({
      queryText: 'Fixpipe Epilogue 融合 消除 GM 写回往返 融合',
      bottleneckType: 'memory_gm_ub',
      includeAntiPatterns: false,
      topK: 3,
    });
    expect(fixpipeHits.map((hit) => hit.id)).toContain('curated-exp-fixpipe-epilogue-fusion');

    const pipelineHits = await engine.queryRefactorCases({
      queryText: 'T.Pipelined 多级流水 buffer versions 重叠 MTE2 计算',
      bottleneckType: 'pipeline_bubble',
      includeAntiPatterns: false,
      topK: 3,
    });
    expect(pipelineHits.map((hit) => hit.id)).toContain('curated-exp-tilelang-multistage-pipeline');

    const a2ReduceHits = await engine.queryRefactorCases({
      queryText: '256 元素 FP32 归约 BlockReduceSum WholeReduceSum',
      bottleneckType: 'compute_vector',
      includeAntiPatterns: false,
      topK: 3,
    });
    expect(a2ReduceHits.map((hit) => hit.id)).toContain('ascend-a2-exp-block-whole-reduce');

    const cvSyncHits = await engine.queryRefactorCases({
      queryText: 'CV 融合 threads=2 消除 workspace vid 跨核同步',
      bottleneckType: 'sync_overhead',
      includeAntiPatterns: false,
      topK: 3,
    });
    expect(cvSyncHits.map((hit) => hit.id)).toContain('curated-exp-tilelang-cv-threads2');
  });

  it('recalls hardware mechanisms by chip and symptom', async () => {
    const engine = new LocalHybridRagEngine({ storeDir: await createTempStoreDir() });
    await engine.initialize({ seedDefaultSpecs: true });

    const simt950 = await engine.queryMechanisms({
      soc: 'Ascend950DT',
      symptom: 'simt',
      topK: 3,
    });
    expect(simt950.map((entry) => entry.id)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^hw-simt-/)]),
    );

    const bankConflict910b = await engine.queryMechanisms({
      soc: 'Ascend910B',
      symptom: 'bank conflict',
      topK: 3,
    });
    expect(bankConflict910b.map((entry) => entry.id)).toContain('hw-ub-bank-conflict');

    const dav2201 = await engine.queryMechanisms({
      soc: 'Ascend910C',
      symptom: 'dav-2201',
      topK: 3,
    });
    expect(dav2201.map((entry) => entry.id)).toContain('hw-910c-dav2201-runtime-params');

    const fixpipe950 = await engine.queryMechanisms({
      soc: 'Ascend950DT',
      symptom: 'fixpipe',
      topK: 3,
    });
    expect(fixpipe950.map((entry) => entry.id)).toContain('hw-l0c-fp32-fixpipe');

    const deadlockMechanism = await engine.queryMechanisms({
      arch: 'dav-c220',
      symptom: 'deadlock',
      topK: 3,
    });
    expect(deadlockMechanism.map((entry) => entry.id)).toContain('hw-event-deadlock-rootcauses');

    const a2ReduceMechanism = await engine.queryMechanisms({
      soc: 'Ascend910B3',
      symptom: 'vector',
      topK: 3,
    });
    expect(a2ReduceMechanism.map((entry) => entry.id)).toContain('hw-a2-vector-reduce-tree');
  });
});
