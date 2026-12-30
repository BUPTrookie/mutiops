import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  AntiPatternDraftSchema,
  HardwareMechanismDraftSchema,
  HardwareMechanismEntrySchema,
  RagBottleneckQuerySchema,
  RagCollectionNameSchema,
  RagDocumentSchema,
  RagSpecQuerySchema,
  RefactorExperienceDraftSchema,
  deriveEffectLabel,
  type AntiPatternDraft,
  type Dtype,
  type FailureClass,
  type HardwareMechanismDraft,
  type HardwareMechanismEntry,
  type HardwareMechanismReview,
  type HardwareValidity,
  type PrimaryBottleneck,
  type RagBottleneckQuery,
  type RagCollection,
  type RagCollectionName,
  type RagDocument,
  type RagKnowledgeSnippet,
  type RagRefactorCase,
  type RagSpecQuery,
  type RefactorExperienceDraft,
} from '@multiops/contracts';
import type { z } from 'zod';
import { Bm25Index, type Bm25Options } from './bm25.js';
import { LocalHashEmbeddingProvider, type EmbeddingProvider } from './embeddings.js';
import {
  ASCEND_EXTENDED_STATIC_SPECS,
  ASCEND_SEED_ANTI_PATTERNS,
} from './seeds/ascend-a5-extended-specs.js';
import {
  ASCEND_A2_VERIFIED_ANTI_PATTERNS,
  ASCEND_A2_VERIFIED_EXPERIENCES,
  ASCEND_A2_VERIFIED_HW_MECHANISMS,
  ASCEND_A2_VERIFIED_STATIC_SPECS,
} from './seeds/ascend-a2-verified-practices.js';
import { ASCEND_EXTENDED_HARDWARE_MECHANISMS } from './seeds/ascend-hw-mechanisms-extended.js';
import { CURATED_CANN_TILELANG_STATIC_SPECS } from './seeds/curated-cann-tilelang-specs.js';
import {
  CURATED_REFACTOR_EXPERIENCES,
  CURATED_SEED_ANTI_PATTERNS,
} from './seeds/curated-experiences-antipatterns.js';
import {
  buildHardwareMechanismReviewPrompt,
  isCertifyingReview,
  lintHardwareMechanism,
  mechanismMatchesQuery,
  parseHardwareMechanismReviewOutput,
  type HardwareMechanismQuery,
  type LlmMechanismReviewer,
  type MechanismProbeRunner,
} from './hw-kb.js';
import { InMemoryVectorIndex, writeFileAtomic } from './vector-index.js';
import { computeTextTokenJaccard } from './quality-gate.js';

export type RagSpecQueryInput = z.input<typeof RagSpecQuerySchema>;
export type RagBottleneckQueryInput = z.input<typeof RagBottleneckQuerySchema>;
export type RefactorExperienceDraftInput = z.input<typeof RefactorExperienceDraftSchema>;
export type AntiPatternDraftInput = z.input<typeof AntiPatternDraftSchema> & {
  operatorName?: string;
};

export interface RagAntiPatternQueryInput {
  queryText?: string;
  operatorName?: string;
  operatorCategory?: string;
  dominantUnit?: 'cube' | 'vector';
  bottleneckType?: PrimaryBottleneck;
  bottleneck?: PrimaryBottleneck;
  failureClass?: FailureClass;
  targetSoc?: string;
  cannVersion?: string;
  kernelLanguage?: string;
  topK?: number;
  includeAntiPatterns?: boolean;
  /** Internal task-scoped recall filter: exclude this task's own Stage 3 rejections. */
  excludeStage3RejectionForTaskId?: string;
}

export interface RagSnippetHit extends RagKnowledgeSnippet {
  matchReasons: string[];
  bm25Score?: number;
  vectorScore?: number;
  bm25Rank?: number;
  vectorRank?: number;
}

export interface RagRefactorCaseHit extends RagRefactorCase {
  matchReasons: string[];
  bm25Score?: number;
  vectorScore?: number;
  bm25Rank?: number;
  vectorRank?: number;
}

export interface LocalHybridRagEngineOptions {
  storeDir: string;
  embeddingProvider?: EmbeddingProvider;
  enabled?: boolean;
  rrfK?: number;
  bm25Options?: Bm25Options;
  llmMechanismReviewer?: LlmMechanismReviewer;
  mechanismProbeRunner?: MechanismProbeRunner;
  /** Aliases accepted by host adapters. */
  llmReviewer?: LlmMechanismReviewer;
  probeRunner?: MechanismProbeRunner;
}

export interface SubmitHardwareMechanismOptions {
  probeRunner?: MechanismProbeRunner;
  llmReviewer?: LlmMechanismReviewer;
  now?: () => string;
}

export interface InitializeRagOptions {
  seedDefaultSpecs?: boolean;
}

export interface RagEngineStats {
  enabled: boolean;
  providerId: string;
  dimension: number;
  vectorCount: number;
  collections: Record<RagCollectionName, number>;
  providerStatus?: 'ok' | 'degraded' | 'unknown';
  pendingVectorCount?: number;
}

const COLLECTION_FILES: Record<RagCollectionName, string> = {
  cann_static_specs: 'cann_static_specs.jsonl',
  refactor_experiences: 'refactor_experiences.jsonl',
  anti_patterns: 'anti_patterns.jsonl',
  hw_mechanisms: 'hw_mechanisms.jsonl',
};

const ALL_COLLECTIONS: readonly RagCollectionName[] = RagCollectionNameSchema.options.filter(
  (name) => name !== 'hw_mechanisms',
);

const SEED_ANTI_PATTERN_IDS = new Set<string>(
  [
    ...ASCEND_SEED_ANTI_PATTERNS,
    ...CURATED_SEED_ANTI_PATTERNS,
    ...ASCEND_A2_VERIFIED_ANTI_PATTERNS,
  ].map((doc) => doc.id),
);
const SEED_REFACTOR_EXPERIENCE_IDS = new Set<string>(
  [...CURATED_REFACTOR_EXPERIENCES, ...ASCEND_A2_VERIFIED_EXPERIENCES].map((doc) => doc.id),
);
const SEED_STATIC_SPEC_IDS = new Set<string>(
  [
    ...ASCEND_EXTENDED_STATIC_SPECS,
    ...CURATED_CANN_TILELANG_STATIC_SPECS,
    ...ASCEND_A2_VERIFIED_STATIC_SPECS,
  ].map((doc) => doc.id),
);

function isBuiltinSeedDocument(doc: RagDocument): boolean {
  if (doc.id.startsWith('seed-') || doc.id.startsWith('curated-')) {
    return true;
  }
  if (doc.collection === 'anti_patterns') {
    return SEED_ANTI_PATTERN_IDS.has(doc.id);
  }
  if (doc.collection === 'refactor_experiences') {
    return SEED_REFACTOR_EXPERIENCE_IDS.has(doc.id);
  }
  if (doc.collection === 'cann_static_specs') {
    return SEED_STATIC_SPEC_IDS.has(doc.id);
  }
  return false;
}

const SEMANTIC_DEDUP_JACCARD_THRESHOLD = 0.78;

interface FilterCriteria {
  operatorCategory?: string;
  dtypes?: readonly Dtype[];
  dominantUnit?: 'cube' | 'vector';
  bottleneckType?: PrimaryBottleneck;
  failureClass?: FailureClass;
  kernelLanguage?: string;
}

const FAILURE_CLASS_EXPANSIONS: Record<FailureClass, string> = {
  compile_error: 'UB overflow compile bisheng TilingData',
  near_miss_accuracy: 'FP16 BF16 ErrorBalance RMSE precision Cast 尾块',
  systematic_accuracy: 'FP16 BF16 FP32 归约 NaN Inf ErrorBalance 尾块掩码',
  memory_violation: 'msSanitizer illegal_read illegal_write out_of_bounds misaligned_access 32B对齐',
  perf_regression: 'msprof MTE2 带宽 PipeBarrier PIPE_ALL scalarRatio 流水气泡',
  timeout: 'deadlock Hang FreeTensor SetFlag WaitFlag AllocEventID',
  audit_rejected: 'aclnn torch_npu 高层算子 绕过核实现',
};

function getDocTargetSoc(doc: RagDocument): string | undefined {
  if (typeof doc.targetSoc === 'string' && doc.targetSoc.trim().length > 0) {
    return doc.targetSoc.trim();
  }
  const meta = doc.metadata?.['targetSoc'];
  return typeof meta === 'string' && meta.trim().length > 0 ? meta.trim() : undefined;
}

function getDocCannVersion(doc: RagDocument): string | undefined {
  if (typeof doc.cannVersion === 'string' && doc.cannVersion.trim().length > 0) {
    return doc.cannVersion.trim();
  }
  const meta = doc.metadata?.['cannVersion'];
  return typeof meta === 'string' && meta.trim().length > 0 ? meta.trim() : undefined;
}

function getDocFailureClass(doc: RagDocument): FailureClass | undefined {
  if (doc.failureClass !== undefined) {
    return doc.failureClass;
  }
  const meta = doc.metadata?.['failureClass'];
  return typeof meta === 'string' ? (meta as FailureClass) : undefined;
}

function normalizeKernelLanguage(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

function getDocKernelLanguage(doc: RagDocument): string | undefined {
  const meta = doc.metadata?.['kernelLanguage'];
  if (typeof meta === 'string' && meta.trim().length > 0) {
    return normalizeKernelLanguage(meta);
  }
  for (const tag of doc.tags) {
    const normalized = normalizeKernelLanguage(tag);
    if (normalized === 'tilelang' || normalized === 'ascendc') {
      return normalized;
    }
  }
  return undefined;
}

function resolveDocKernelLanguage(doc: RagDocument): string {
  // Legacy seeded CANN/Ascend C documents predate explicit kernelLanguage metadata.
  return getDocKernelLanguage(doc) ?? 'ascendc';
}

function stripFieldLabelsForSimilarity(text: string): string {
  return text.replace(
    /^(?:算子|初始瓶颈|重构动作|架构摘要|性能收益|症状|尝试改动|根因分析|修复建议)\s*[:：]\s*/gm,
    '',
  );
}

function extractSocFamilies(raw: string): Set<string> {
  const lower = raw.toLowerCase();
  const compact = lower.replace(/[^a-z0-9]/g, '');
  const families = new Set<string>();

  if (compact.includes('910b') || compact.includes('davc220')) {
    families.add('910b');
  }
  if (compact.includes('910c') || compact.includes('910pro')) {
    families.add('910c');
  }
  if (compact.includes('950dt') || compact.includes('dav3510')) {
    families.add('950dt');
    families.add('950');
  }
  if (compact.includes('950pr')) {
    families.add('950pr');
    families.add('950');
  }
  if (compact.includes('950') && !families.has('950dt') && !families.has('950pr')) {
    families.add('950');
  }
  if (compact.includes('310p')) {
    families.add('310p');
  }
  if (compact.includes('310b')) {
    families.add('310b');
  }

  if (families.size === 0 && compact.length > 0) {
    families.add(compact);
  }
  return families;
}

function matchesTargetSoc(docSoc: string, querySoc: string): boolean {
  const docCompact = docSoc.toLowerCase().replace(/[^a-z0-9]/g, '');
  const queryCompact = querySoc.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (docCompact.length > 0 && queryCompact.length > 0) {
    if (docCompact.includes(queryCompact) || queryCompact.includes(docCompact)) {
      return true;
    }
  }
  const docFamilies = extractSocFamilies(docSoc);
  const queryFamilies = extractSocFamilies(querySoc);
  for (const fam of queryFamilies) {
    if (docFamilies.has(fam)) {
      return true;
    }
    if ((fam === '950dt' || fam === '950pr') && docFamilies.has('950')) {
      return true;
    }
  }
  return false;
}

function parseMinorVersionNumber(raw: string): number | undefined {
  const match = raw.match(/(\d+)\.(\d+)/);
  if (!match) {
    return undefined;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) {
    return undefined;
  }
  return major * 100 + minor;
}

function matchesCannVersion(docCann: string, queryCann: string): boolean {
  const qNum = parseMinorVersionNumber(queryCann);
  if (qNum === undefined) {
    return docCann.toLowerCase().includes(queryCann.toLowerCase());
  }

  const rangeMatch = docCann.match(/(\d+\.\d+)\s*[-–~]\s*(\d+\.\d+)/);
  if (rangeMatch) {
    const low = parseMinorVersionNumber(rangeMatch[1]!);
    const high = parseMinorVersionNumber(rangeMatch[2]!);
    if (low !== undefined && high !== undefined) {
      return qNum >= low && qNum <= high;
    }
  }

  const plusMatch = docCann.match(/(\d+\.\d+)\s*\+/);
  if (plusMatch) {
    const minVer = parseMinorVersionNumber(plusMatch[1]!);
    if (minVer !== undefined) {
      return qNum >= minVer;
    }
  }

  const dNum = parseMinorVersionNumber(docCann);
  if (dNum !== undefined) {
    return dNum === qNum;
  }
  return docCann.toLowerCase().includes(queryCann.toLowerCase());
}

type HardwareRelation = 'exact' | 'family' | 'unknown' | 'mismatch';

const HARDWARE_WEIGHTS: Record<HardwareRelation, number> = {
  exact: 1.0,
  family: 0.85,
  unknown: 0.7,
  mismatch: 0.45,
};

const RELATION_SEVERITY: Record<HardwareRelation, number> = {
  exact: 0,
  family: 1,
  unknown: 2,
  mismatch: 3,
};

function compareSocRelation(docSoc?: string, querySoc?: string): HardwareRelation {
  if (docSoc === undefined || querySoc === undefined) {
    return 'unknown';
  }
  const docFamilies = extractSocFamilies(docSoc);
  const queryFamilies = extractSocFamilies(querySoc);
  const docCompact = docSoc.toLowerCase().replace(/[^a-z0-9]/g, '');
  const queryCompact = querySoc.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (docCompact === queryCompact) {
    return 'exact';
  }
  if (
    docFamilies.size === queryFamilies.size &&
    [...docFamilies].every((fam) => queryFamilies.has(fam))
  ) {
    return 'exact';
  }
  if ([...docFamilies].some((fam) => queryFamilies.has(fam))) {
    return 'family';
  }
  return 'mismatch';
}

function compareCannRelation(docCann?: string, queryCann?: string): HardwareRelation {
  if (docCann === undefined || queryCann === undefined) {
    return 'unknown';
  }
  const docParts = docCann.match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  const queryParts = queryCann.match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!docParts || !queryParts) {
    return docCann.trim().toLowerCase() === queryCann.trim().toLowerCase()
      ? 'exact'
      : 'unknown';
  }
  if (docParts[1] !== queryParts[1]) {
    return 'mismatch';
  }
  if (docParts[2] !== queryParts[2]) {
    return 'family';
  }
  if (docParts[3] !== undefined && queryParts[3] !== undefined && docParts[3] !== queryParts[3]) {
    return 'family';
  }
  return 'exact';
}

function combineRelations(relations: readonly HardwareRelation[]): HardwareRelation {
  return relations.reduce((worst, rel) =>
    RELATION_SEVERITY[rel] > RELATION_SEVERITY[worst] ? rel : worst,
  'exact');
}

function auxActualSoc(
  docValue: string | undefined,
  queryValue: string | undefined,
  relation: HardwareRelation,
): boolean | undefined {
  if (queryValue === undefined || docValue === undefined) {
    return undefined;
  }
  return relation !== 'mismatch';
}

function relationForDoc(doc: RagDocument, queryTargetSoc?: string, queryCannVersion?: string): HardwareRelation {
  const docTargetSoc = getDocTargetSoc(doc);
  const docCannVersion = getDocCannVersion(doc);
  const relations: HardwareRelation[] = [];
  if (queryTargetSoc !== undefined && docTargetSoc !== undefined) {
    relations.push(compareSocRelation(docTargetSoc, queryTargetSoc));
  } else if (queryTargetSoc !== undefined || docTargetSoc !== undefined) {
    relations.push('unknown');
  }
  if (queryCannVersion !== undefined && docCannVersion !== undefined) {
    relations.push(compareCannRelation(docCannVersion, queryCannVersion));
  } else if (queryCannVersion !== undefined || docCannVersion !== undefined) {
    relations.push('unknown');
  }
  return relations.length === 0 ? 'unknown' : combineRelations(relations);
}

function docTaskId(doc: RagDocument): string | undefined {
  if (typeof doc.taskId === 'string' && doc.taskId.trim().length > 0) {
    return doc.taskId.trim();
  }
  const meta = doc.metadata?.['taskId'];
  return typeof meta === 'string' && meta.trim().length > 0 ? meta.trim() : undefined;
}

function evaluateHardwareValidity(
  doc: RagDocument,
  queryTargetSoc?: string,
  queryCannVersion?: string,
): HardwareValidity | undefined {
  const docTargetSoc = getDocTargetSoc(doc);
  const docCannVersion = getDocCannVersion(doc);

  if (
    queryTargetSoc === undefined &&
    queryCannVersion === undefined &&
    docTargetSoc === undefined &&
    docCannVersion === undefined
  ) {
    return undefined;
  }

  const matchState = relationForDoc(doc, queryTargetSoc, queryCannVersion);
  const socRelation = compareSocRelation(docTargetSoc, queryTargetSoc);
  const cannRelation = compareCannRelation(docCannVersion, queryCannVersion);
  const socMatched =
    auxActualSoc(docTargetSoc, queryTargetSoc, socRelation);
  const cannMatched =
    auxActualSoc(docCannVersion, queryCannVersion, cannRelation);
  const validityScore = HARDWARE_WEIGHTS[matchState];

  return {
    ...(docTargetSoc !== undefined
      ? { targetSoc: docTargetSoc }
      : queryTargetSoc !== undefined
        ? { targetSoc: queryTargetSoc }
        : {}),
    ...(docCannVersion !== undefined
      ? { cannVersion: docCannVersion }
      : queryCannVersion !== undefined
        ? { cannVersion: queryCannVersion }
        : {}),
    ...(socMatched !== undefined ? { socMatched } : {}),
    ...(cannMatched !== undefined ? { cannMatched } : {}),
    validityScore,
    matchState,
    matchReason: `soc=${socRelation},cann=${cannRelation}`,
  };
}

function buildDocumentIndexText(doc: RagDocument): string {
  const metaOp =
    typeof doc.metadata?.['operatorName'] === 'string' ? doc.metadata['operatorName'] : '';
  const parts = [
    doc.title,
    doc.content,
    doc.tags.join(' '),
    doc.operatorCategory ?? '',
    doc.bottleneckType ?? '',
    doc.failureClass ?? '',
    doc.targetSoc ?? '',
    doc.cannVersion ?? '',
    doc.remediation ?? '',
    metaOp,
    doc.dtypes?.join(' ') ?? '',
  ];
  return parts.filter((part) => part.length > 0).join('\n');
}

function computeContentHash(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 24);
}

function vectorKey(collection: RagCollectionName, id: string): string {
  return `${collection}::${id}`;
}

function matchesMetadataFilter(doc: RagDocument, criteria: FilterCriteria): boolean {
  if (criteria.operatorCategory !== undefined && doc.operatorCategory !== undefined) {
    if (doc.operatorCategory.toLowerCase() !== criteria.operatorCategory.toLowerCase()) {
      return false;
    }
  }

  if (criteria.dtypes !== undefined && criteria.dtypes.length > 0) {
    if (doc.dtypes !== undefined && doc.dtypes.length > 0) {
      const requested = new Set(criteria.dtypes);
      const hasOverlap = doc.dtypes.some((dt) => requested.has(dt));
      if (!hasOverlap) {
        return false;
      }
    }
  }

  if (criteria.bottleneckType !== undefined) {
    if (doc.bottleneckType !== criteria.bottleneckType) {
      return false;
    }
  }

  if (criteria.failureClass !== undefined) {
    const docFailure = getDocFailureClass(doc);
    if (docFailure !== undefined && docFailure !== criteria.failureClass) {
      return false;
    }
  }

  if (criteria.dominantUnit !== undefined) {
    const metaUnit = doc.metadata?.['dominantUnit'];
    if (
      (metaUnit === 'cube' || metaUnit === 'vector') &&
      metaUnit !== criteria.dominantUnit
    ) {
      return false;
    }
    if (criteria.dominantUnit === 'cube' && doc.bottleneckType === 'compute_vector') {
      return false;
    }
    if (criteria.dominantUnit === 'vector' && doc.bottleneckType === 'compute_cube') {
      return false;
    }
  }

  if (criteria.kernelLanguage !== undefined) {
    const wanted = normalizeKernelLanguage(criteria.kernelLanguage);
    if (resolveDocKernelLanguage(doc) !== wanted) {
      return false;
    }
  }

  return true;
}

function buildFilterReasons(criteria: FilterCriteria): string[] {
  const reasons: string[] = [];
  if (criteria.operatorCategory !== undefined) {
    reasons.push(`filter:operatorCategory=${criteria.operatorCategory}`);
  }
  if (criteria.dtypes !== undefined && criteria.dtypes.length > 0) {
    reasons.push(`filter:dtypes=${criteria.dtypes.join(',')}`);
  }
  if (criteria.bottleneckType !== undefined) {
    reasons.push(`filter:bottleneckType=${criteria.bottleneckType}`);
  }
  if (criteria.failureClass !== undefined) {
    reasons.push(`filter:failureClass=${criteria.failureClass}`);
  }
  if (criteria.dominantUnit !== undefined) {
    reasons.push(`filter:dominantUnit=${criteria.dominantUnit}`);
  }
  if (criteria.kernelLanguage !== undefined) {
    reasons.push(`filter:kernelLanguage=${criteria.kernelLanguage}`);
  }
  return reasons;
}

/**
 * Pure TypeScript local lightweight hybrid RAG engine combining:
 * - Atomic JSONL collections (`cann_static_specs`, `refactor_experiences`, `anti_patterns`)
 * - Pure-TS BM25 lexical retrieval with Ascend C / CANN tokenization
 * - In-memory Float32 exact cosine similarity backed by `vectors.json`
 * - Reciprocal Rank Fusion (RRF) with metadata pre-filtering
 * - Explicit `enabled` ablation switch
 */
export class LocalHybridRagEngine {
  readonly storeDir: string;
  readonly embeddingProvider: EmbeddingProvider;
  readonly rrfK: number;

  private _enabled: boolean;
  private initialized = false;
  private writeQueue: Promise<void> = Promise.resolve();
  private vectorQueue: Promise<void> = Promise.resolve();
  private pendingVectorCount = 0;
  private providerStatus: 'ok' | 'degraded' | 'unknown' = 'unknown';

  private readonly collections = new Map<RagCollectionName, Map<string, RagDocument>>();
  private readonly bm25Indexes = new Map<RagCollectionName, Bm25Index>();
  private readonly vectorIndex = new InMemoryVectorIndex();
  private readonly hardwareMechanisms = new Map<string, HardwareMechanismEntry>();
  private readonly llmMechanismReviewer?: LlmMechanismReviewer;
  private readonly mechanismProbeRunner?: MechanismProbeRunner;

  constructor(options: LocalHybridRagEngineOptions) {
    this.storeDir = options.storeDir;
    this.embeddingProvider = options.embeddingProvider ?? new LocalHashEmbeddingProvider();
    this._enabled = options.enabled ?? true;
    this.rrfK = options.rrfK ?? 60;
    this.llmMechanismReviewer =
      options.llmMechanismReviewer ?? options.llmReviewer;
    this.mechanismProbeRunner =
      options.mechanismProbeRunner ?? options.probeRunner;

    if (!Number.isFinite(this.rrfK) || this.rrfK <= 0) {
      throw new Error(`LocalHybridRagEngine requires positive rrfK, got ${this.rrfK}`);
    }

    for (const name of ALL_COLLECTIONS) {
      this.collections.set(name, new Map());
      this.bm25Indexes.set(name, new Bm25Index(options.bm25Options));
    }
  }

  get enabled(): boolean {
    return this._enabled;
  }

  setEnabled(enabled: boolean): void {
    this._enabled = enabled;
  }

  private get vectorsFilePath(): string {
    return path.join(this.storeDir, 'vectors.json');
  }

  private collectionFilePath(collection: RagCollectionName): string {
    return path.join(this.storeDir, COLLECTION_FILES[collection]);
  }

  private withWriteLock<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(task, task);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Initialize the local RAG store: load JSONL collections, optionally seed default
   * CANN 8.5+ static specs, load `vectors.json`, and incrementally backfill any
   * missing or stale embeddings.
   */
  async initialize(options: InitializeRagOptions = {}): Promise<void> {
    const seedDefaultSpecs = options.seedDefaultSpecs ?? true;

    await this.withWriteLock(async () => {
      await fs.mkdir(this.storeDir, { recursive: true });

      for (const collection of ALL_COLLECTIONS) {
        const docsMap = this.collections.get(collection)!;
        const bm25 = this.bm25Indexes.get(collection)!;
        docsMap.clear();
        bm25.clear();

        const loadedDocs = await this.readCollectionJsonl(collection);
        for (const doc of loadedDocs) {
          docsMap.set(doc.id, doc);
          bm25.addDocument(doc.id, buildDocumentIndexText(doc));
        }
      }

      if (seedDefaultSpecs) {
        const staticMap = this.collections.get('cann_static_specs')!;
        const staticBm25 = this.bm25Indexes.get('cann_static_specs')!;
        let seededAny = false;

        for (const seed of [
          ...ASCEND_EXTENDED_STATIC_SPECS,
          ...CURATED_CANN_TILELANG_STATIC_SPECS,
          ...ASCEND_A2_VERIFIED_STATIC_SPECS,
        ]) {
          if (!staticMap.has(seed.id)) {
            const parsed = RagDocumentSchema.parse(seed);
            staticMap.set(parsed.id, parsed);
            staticBm25.addDocument(parsed.id, buildDocumentIndexText(parsed));
            seededAny = true;
          }
        }

        if (seededAny) {
          await this.persistCollectionJsonl('cann_static_specs');
        }

        const antiMap = this.collections.get('anti_patterns')!;
        const antiBm25 = this.bm25Indexes.get('anti_patterns')!;
        let antiSeededAny = false;

        for (const seed of [
          ...ASCEND_SEED_ANTI_PATTERNS,
          ...CURATED_SEED_ANTI_PATTERNS,
          ...ASCEND_A2_VERIFIED_ANTI_PATTERNS,
        ]) {
          if (!antiMap.has(seed.id)) {
            const parsed = RagDocumentSchema.parse(seed);
            antiMap.set(parsed.id, parsed);
            antiBm25.addDocument(parsed.id, buildDocumentIndexText(parsed));
            antiSeededAny = true;
          }
        }

        if (antiSeededAny) {
          await this.persistCollectionJsonl('anti_patterns');
        }

        const expMap = this.collections.get('refactor_experiences')!;
        const expBm25 = this.bm25Indexes.get('refactor_experiences')!;
        let expSeededAny = false;

        for (const seed of [
          ...CURATED_REFACTOR_EXPERIENCES,
          ...ASCEND_A2_VERIFIED_EXPERIENCES,
        ]) {
          if (!expMap.has(seed.id)) {
            const parsed = RagDocumentSchema.parse(seed);
            expMap.set(parsed.id, parsed);
            expBm25.addDocument(parsed.id, buildDocumentIndexText(parsed));
            expSeededAny = true;
          }
        }

        if (expSeededAny) {
          await this.persistCollectionJsonl('refactor_experiences');
        }
      }

      await this.loadHardwareMechanismsUnlocked(seedDefaultSpecs);
      await this.syncVectorsWithDisk();
      this.initialized = true;
    });
  }

  private async ensureInitialized(): Promise<void> {
    if (!this.initialized) {
      await this.initialize({ seedDefaultSpecs: false });
    }
  }

  private get hwMechanismsFilePath(): string {
    return path.join(this.storeDir, COLLECTION_FILES.hw_mechanisms);
  }

  private async loadHardwareMechanismsUnlocked(seed: boolean): Promise<void> {
    this.hardwareMechanisms.clear();
    let raw = '';
    try {
      raw = await fs.readFile(this.hwMechanismsFilePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const entry = HardwareMechanismEntrySchema.parse(JSON.parse(line));
        this.hardwareMechanisms.set(entry.id, entry);
      } catch {
        // Corrupt KB rows are ignored; lint/review can republish them.
      }
    }
    let seeded = false;
    if (seed) {
      for (const entry of [
        ...ASCEND_EXTENDED_HARDWARE_MECHANISMS,
        ...ASCEND_A2_VERIFIED_HW_MECHANISMS,
      ]) {
        if (!this.hardwareMechanisms.has(entry.id)) {
          this.hardwareMechanisms.set(entry.id, HardwareMechanismEntrySchema.parse(entry));
          seeded = true;
        }
      }
    }
    if (seeded) {
      await this.persistHardwareMechanismsUnlocked();
    }
  }

  private async persistHardwareMechanismsUnlocked(): Promise<void> {
    const lines = [...this.hardwareMechanisms.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map((entry) => JSON.stringify(entry));
    await writeFileAtomic(
      this.hwMechanismsFilePath,
      lines.length > 0 ? `${lines.join('\n')}\n` : '',
    );
  }

  async submitHardwareMechanism(
    draftInput: HardwareMechanismDraft,
    opts: SubmitHardwareMechanismOptions = {},
  ): Promise<HardwareMechanismEntry> {
    await this.ensureInitialized();
    const draft = HardwareMechanismDraftSchema.parse(draftInput);
    const now = opts.now ?? (() => new Date().toISOString());
    const timestamp = now();
    const lint = lintHardwareMechanism(draft);
    const id =
      draft.id ??
      `hw_${sanitizeIdPart(draft.arch)}_${sanitizeIdPart(draft.title)}_${crypto
        .createHash('sha256')
        .update(JSON.stringify(draft))
        .digest('hex')
        .slice(0, 10)}`;
    const entry: HardwareMechanismEntry = HardwareMechanismEntrySchema.parse({
      ...draft,
      id,
      status: 'candidate',
      lintWarnings: lint.violations,
      createdAt: this.hardwareMechanisms.get(id)?.createdAt ?? timestamp,
      updatedAt: timestamp,
    });

    if (!lint.passed) {
      entry.status = 'quarantined';
      return this.persistMechanism(entry);
    }

    const probeRunner = opts.probeRunner ?? this.mechanismProbeRunner;
    let probeResult = entry.probeResult;
    if (probeRunner) {
      try {
        probeResult = await probeRunner(entry);
      } catch (err) {
        entry.status = 'quarantined';
        entry.lintWarnings = [
          ...entry.lintWarnings,
          `probe runner failed: ${err instanceof Error ? err.message : String(err)}`,
        ];
        return this.persistMechanism(entry);
      }
    }
    if (probeResult) entry.probeResult = probeResult;
    if (probeResult && probeResult.passed !== true) {
      entry.status = 'quarantined';
      return this.persistMechanism(entry);
    }
    if (!probeResult) {
      entry.status = 'candidate';
      return this.persistMechanism(entry);
    }

    const reviewer = opts.llmReviewer ?? this.llmMechanismReviewer;
    if (!reviewer) {
      entry.status = 'candidate';
      return this.persistMechanism(entry);
    }
    let review: HardwareMechanismReview;
    try {
      review = await reviewer(entry);
    } catch (err) {
      review = {
        reviewer: 'llm',
        verdict: 'quarantined',
        operatorAgnostic: false,
        zeroSourceLeak: false,
        evidenceSufficient: false,
        reason: `reviewer failed: ${err instanceof Error ? err.message : String(err)}`,
        reviewedAt: timestamp,
      };
    }
    entry.review = review;
    entry.status = isCertifyingReview(review) ? 'certified' : 'quarantined';
    return this.persistMechanism(entry);
  }

  private async persistMechanism(entry: HardwareMechanismEntry): Promise<HardwareMechanismEntry> {
    return this.withWriteLock(async () => {
      this.hardwareMechanisms.set(entry.id, entry);
      await this.persistHardwareMechanismsUnlocked();
      return entry;
    });
  }

  async queryMechanisms(
    query: HardwareMechanismQuery = {},
  ): Promise<HardwareMechanismEntry[]> {
    await this.ensureInitialized();
    const eligible = [...this.hardwareMechanisms.values()].filter(
      (entry) => entry.status !== 'quarantined' && mechanismMatchesQuery(entry, query),
    );
    const symptom = query.symptom?.toLowerCase();
    eligible.sort((a, b) => {
      const statusRank = (entry: HardwareMechanismEntry): number =>
        entry.status === 'certified' ? 0 : 1;
      const statusDiff = statusRank(a) - statusRank(b);
      if (statusDiff !== 0) return statusDiff;
      const score = (entry: HardwareMechanismEntry): number => {
        if (!symptom) return 0;
        const text = [
          entry.title,
          entry.mechanism,
          ...entry.triggerSymptoms,
          ...entry.tags,
        ]
          .join(' ')
          .toLowerCase();
        return text.includes(symptom) ? 1 : 0;
      };
      return score(b) - score(a);
    });
    return eligible.slice(0, query.topK ?? 5);
  }

  listHardwareMechanisms(filter: {
    status?: HardwareMechanismEntry['status'];
  } = {}): HardwareMechanismEntry[] {
    const entries = [...this.hardwareMechanisms.values()].filter(
      (entry) => filter.status === undefined || entry.status === filter.status,
    );
    return entries.sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    );
  }

  async overrideHardwareMechanismStatus(
    id: string,
    status: 'certified' | 'quarantined',
    reason: string,
    reviewer: 'llm' | 'human' = 'human',
  ): Promise<HardwareMechanismEntry> {
    await this.ensureInitialized();
    const existing = this.hardwareMechanisms.get(id);
    if (!existing) {
      throw new Error(`Hardware mechanism "${id}" not found`);
    }
    const reviewedAt = new Date().toISOString();
    const updated: HardwareMechanismEntry = HardwareMechanismEntrySchema.parse({
      ...existing,
      status,
      review: {
        reviewer,
        verdict: status,
        operatorAgnostic: status === 'certified',
        zeroSourceLeak: status === 'certified',
        evidenceSufficient: status === 'certified',
        reason,
        reviewedAt,
      },
      updatedAt: reviewedAt,
    });
    return this.persistMechanism(updated);
  }

  private async readCollectionJsonl(collection: RagCollectionName): Promise<RagDocument[]> {
    const filePath = this.collectionFilePath(collection);
    let raw: string;
    try {
      raw = await fs.readFile(filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw err;
    }

    const docs: RagDocument[] = [];
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i]!.trim();
      if (trimmed.length === 0) {
        continue;
      }
      const parsedJson = JSON.parse(trimmed) as unknown;
      const doc = RagDocumentSchema.parse(parsedJson);
      if (doc.collection !== collection) {
        throw new Error(
          `Collection mismatch in ${filePath}:${i + 1}: expected ${collection}, got ${doc.collection}`,
        );
      }
      docs.push(doc);
    }
    return docs;
  }

  private async persistCollectionJsonl(collection: RagCollectionName): Promise<void> {
    await this.persistCollectionSnapshot(
      collection,
      this.collections.get(collection)!.values(),
    );
  }

  private async persistCollectionSnapshot(
    collection: RagCollectionName,
    docs: Iterable<RagDocument>,
  ): Promise<void> {
    const lines: string[] = [];
    for (const doc of docs) {
      lines.push(JSON.stringify(doc));
    }
    const content = lines.length > 0 ? `${lines.join('\n')}\n` : '';
    await writeFileAtomic(this.collectionFilePath(collection), content);
  }

  private async syncVectorsWithDisk(): Promise<void> {
    this.vectorIndex.clear();

    const cacheMeta = await this.vectorIndex.loadFromFile(this.vectorsFilePath).catch(() => undefined);
    const cacheMatchesProvider =
      cacheMeta !== undefined &&
      cacheMeta.providerId === this.embeddingProvider.id &&
      cacheMeta.dimension === this.embeddingProvider.dimension;

    let vectorsDirty = false;
    if (!cacheMatchesProvider) {
      this.vectorIndex.clear();
      vectorsDirty = cacheMeta !== undefined;
    }

    const validKeys = new Set<string>();
    const pending: Array<{ key: string; text: string; hash: string }> = [];

    for (const collection of ALL_COLLECTIONS) {
      const docsMap = this.collections.get(collection)!;
      for (const doc of docsMap.values()) {
        const key = vectorKey(collection, doc.id);
        validKeys.add(key);
        const text = buildDocumentIndexText(doc);
        const hash = computeContentHash(text);

        if (
          !this.vectorIndex.has(key) ||
          this.vectorIndex.getContentHash(key) !== hash
        ) {
          if (this.vectorIndex.has(key)) {
            // Never let a stale vector for older document content participate in ranking.
            this.vectorIndex.remove(key);
            vectorsDirty = true;
          }
          pending.push({ key, text, hash });
        }
      }
    }

    // Prune orphan vectors no longer backed by any JSONL record.
    for (const existingKey of Array.from(this.vectorIndex.keys())) {
      if (!validKeys.has(existingKey)) {
        this.vectorIndex.remove(existingKey);
        vectorsDirty = true;
      }
    }

    if (pending.length > 0) {
      try {
        const vectors = await this.embeddingProvider.embed(pending.map((item) => item.text));
        if (vectors.length !== pending.length) {
          throw new Error(
            `Embedding provider returned ${vectors.length} vectors for ${pending.length} texts`,
          );
        }
        for (let i = 0; i < pending.length; i += 1) {
          const item = pending[i]!;
          const vec = vectors[i]!;
          this.vectorIndex.upsert(item.key, vec, item.hash);
        }
        vectorsDirty = true;
        this.providerStatus = 'ok';
      } catch {
        // Vectors are a rebuildable cache; BM25 remains fully usable.
        this.providerStatus = 'degraded';
        this.pendingVectorCount = pending.length;
      }
    }

    if (vectorsDirty || (validKeys.size > 0 && cacheMeta === undefined)) {
      await this.vectorIndex.saveToFile(this.vectorsFilePath, {
        providerId: this.embeddingProvider.id,
        dimension: this.embeddingProvider.dimension,
      });
    }
  }

  /**
   * Query static CANN 8.5+ / Ascend C specification snippets using metadata pre-filtering + RRF.
   */
  async queryStaticSpecs(query: RagSpecQuery | RagSpecQueryInput): Promise<RagSnippetHit[]> {
    if (!this._enabled) {
      return [];
    }
    await this.ensureInitialized();

    const parsed = RagSpecQuerySchema.parse(query);
    const criteria: FilterCriteria = {
      operatorCategory: parsed.operatorCategory,
      dtypes: parsed.dtypes,
      ...(parsed.kernelLanguage !== undefined
        ? { kernelLanguage: parsed.kernelLanguage }
        : {}),
    };

    const hits = await this.hybridSearch(
      'cann_static_specs',
      parsed.queryText,
      parsed.topK,
      criteria,
      {
        ...(parsed.targetSoc !== undefined ? { targetSoc: parsed.targetSoc } : {}),
        ...(parsed.cannVersion !== undefined ? { cannVersion: parsed.cannVersion } : {}),
      },
    );
    return hits.map((hit) => this.toSnippetHit(hit));
  }

  /**
   * Query historical cross-task refactoring experiences driven by msprof bottleneck patterns.
   * When `includeAntiPatterns !== false`, also queries `anti_patterns` synchronously and
   * attaches matching anti-patterns (with hardware validity checks).
   */
  async queryRefactorCases(
    query: RagBottleneckQuery | RagBottleneckQueryInput,
  ): Promise<RagRefactorCaseHit[]> {
    if (!this._enabled) {
      return [];
    }
    await this.ensureInitialized();

    const parsed = RagBottleneckQuerySchema.parse(query);
    const criteria: FilterCriteria = {
      operatorCategory: parsed.operatorCategory,
      dominantUnit: parsed.dominantUnit,
      bottleneckType: parsed.bottleneckType,
      ...(parsed.kernelLanguage !== undefined
        ? { kernelLanguage: parsed.kernelLanguage }
        : {}),
    };

    const overFetchK = Math.max(parsed.topK * 3, 20);
    const rawHits = await this.hybridSearch(
      'refactor_experiences',
      parsed.queryText,
      overFetchK,
      criteria,
      {
        ...(parsed.targetSoc !== undefined ? { targetSoc: parsed.targetSoc } : {}),
        ...(parsed.cannVersion !== undefined ? { cannVersion: parsed.cannVersion } : {}),
      },
    );

    const rerankedHits = rawHits
      .map((hit) => {
        const hardwareValidity = evaluateHardwareValidity(
          hit.doc,
          parsed.targetSoc,
          parsed.cannVersion,
        );
        const weight = hardwareValidity?.validityScore ?? 1.0;
        const matchReasons = [...hit.matchReasons];
        if (hardwareValidity) {
          matchReasons.push(
            `hw:validity=${hardwareValidity.validityScore.toFixed(2)}(soc=${String(hardwareValidity.socMatched)},cann=${String(hardwareValidity.cannMatched)})`,
          );
        }
        return {
          ...hit,
          score: hit.score * weight,
          matchReasons,
          hardwareValidity,
        };
      })
      .sort((a, b) => {
        if (b.score !== a.score) {
          return b.score - a.score;
        }
        const aTie = (a.bm25Score ?? 0) + (a.vectorScore ?? 0);
        const bTie = (b.bm25Score ?? 0) + (b.vectorScore ?? 0);
        if (bTie !== aTie) {
          return bTie - aTie;
        }
        return a.doc.id.localeCompare(b.doc.id);
      })
      .slice(0, parsed.topK);

    const antiPatternHits = parsed.includeAntiPatterns
      ? await this.queryAntiPatterns({
          queryText: parsed.queryText,
          operatorCategory: parsed.operatorCategory,
          dominantUnit: parsed.dominantUnit,
          bottleneckType: parsed.bottleneckType,
          targetSoc: parsed.targetSoc,
          cannVersion: parsed.cannVersion,
          ...(parsed.kernelLanguage !== undefined
            ? { kernelLanguage: parsed.kernelLanguage }
            : {}),
          topK: parsed.topK,
          includeAntiPatterns: true,
        })
      : [];

    if (rerankedHits.length === 0) {
      if (parsed.includeAntiPatterns && antiPatternHits.length > 0) {
        return [
          {
            id: 'anti-patterns-aggregated',
            title: `[反模式聚合] 命中 ${antiPatternHits.length} 条已知工程反模式`,
            operatorCategory: parsed.operatorCategory ?? 'general',
            bottleneckType: parsed.bottleneckType ?? 'balanced',
            refactorAction: `规避以下反模式：${antiPatternHits.map((a) => a.title).join('；')}`,
            score: antiPatternHits[0]?.score ?? 0,
            content: antiPatternHits.map((a) => `${a.title}\n${a.content}`).join('\n\n'),
            ...(parsed.targetSoc !== undefined ? { targetSoc: parsed.targetSoc } : {}),
            ...(parsed.cannVersion !== undefined ? { cannVersion: parsed.cannVersion } : {}),
            ...(antiPatternHits[0]?.hardwareValidity !== undefined
              ? { hardwareValidity: antiPatternHits[0].hardwareValidity }
              : {}),
            antiPatterns: antiPatternHits,
            matchReasons: ['anti_patterns_aggregated'],
          },
        ];
      }
      return [];
    }

    return rerankedHits.map(
      ({ doc, score, matchReasons, bm25Score, vectorScore, bm25Rank, vectorRank, hardwareValidity }) => {
        const meta = doc.metadata ?? {};
        const refactorAction =
          typeof meta['refactorAction'] === 'string' && meta['refactorAction'].length > 0
            ? meta['refactorAction']
            : doc.content;
        const docTargetSoc = getDocTargetSoc(doc);
        const docCannVersion = getDocCannVersion(doc);

        return {
          id: doc.id,
          title: doc.title,
          operatorCategory: doc.operatorCategory ?? 'general',
          bottleneckType: doc.bottleneckType ?? 'balanced',
          refactorAction,
          ...(typeof meta['etaHwBefore'] === 'number' ? { etaHwBefore: meta['etaHwBefore'] } : {}),
          ...(typeof meta['etaHwAfter'] === 'number' ? { etaHwAfter: meta['etaHwAfter'] } : {}),
          ...(typeof meta['gainOpt'] === 'number' ? { gainOpt: meta['gainOpt'] } : {}),
          score,
          content: doc.content,
          ...(docTargetSoc !== undefined ? { targetSoc: docTargetSoc } : {}),
          ...(docCannVersion !== undefined ? { cannVersion: docCannVersion } : {}),
          ...(hardwareValidity !== undefined ? { hardwareValidity } : {}),
          ...(doc.originStage !== undefined ? { originStage: doc.originStage } : {}),
          ...(doc.taskId !== undefined ? { taskId: doc.taskId } : {}),
          ...(doc.operatorName !== undefined ? { operatorName: doc.operatorName } : {}),
          ...(doc.attempt !== undefined ? { attempt: doc.attempt } : {}),
          ...(doc.candidateRef !== undefined ? { candidateRef: doc.candidateRef } : {}),
          ...(doc.lineageId !== undefined ? { lineageId: doc.lineageId } : {}),
          ...(doc.supersedesId !== undefined ? { supersedesId: doc.supersedesId } : {}),
          ...(doc.effectLabel !== undefined ? { effectLabel: doc.effectLabel } : {}),
          ...(doc.confidence !== undefined ? { confidence: doc.confidence } : {}),
          ...(doc.validity !== undefined ? { validity: doc.validity } : {}),
          ...(doc.platformSpecific !== undefined ? { platformSpecific: doc.platformSpecific } : {}),
          ...(doc.operationId !== undefined ? { operationId: doc.operationId } : {}),
          ...(parsed.includeAntiPatterns ? { antiPatterns: antiPatternHits } : {}),
          matchReasons,
          bm25Score,
          vectorScore,
          bm25Rank,
          vectorRank,
        };
      },
    );
  }

  /**
   * Query recorded Stage 2 / Stage 3 failure and negative-optimization anti-patterns.
   * Supports filtering and weighted ranking by `operatorName`, `failureClass`,
   * `bottleneck`/`bottleneckType`, `targetSoc`, `cannVersion`, and `topK`.
   */
  async queryAntiPatterns(
    query: RagBottleneckQuery | RagBottleneckQueryInput | RagAntiPatternQueryInput,
  ): Promise<RagSnippetHit[]> {
    if (!this._enabled) {
      return [];
    }
    await this.ensureInitialized();

    const raw = query as RagAntiPatternQueryInput;
    if (raw.includeAntiPatterns === false) {
      return [];
    }

    const bottleneckType = raw.bottleneckType ?? raw.bottleneck;
    const failureClass = raw.failureClass;
    const operatorName = raw.operatorName?.trim() || undefined;
    const queryParts = [
      raw.queryText?.trim(),
      operatorName,
      raw.operatorCategory?.trim(),
      bottleneckType,
      failureClass ? `${failureClass} ${FAILURE_CLASS_EXPANSIONS[failureClass]}` : undefined,
      raw.targetSoc?.trim(),
      raw.cannVersion?.trim(),
      raw.kernelLanguage?.trim(),
    ].filter((part): part is string => typeof part === 'string' && part.length > 0);

    const parsed = RagBottleneckQuerySchema.parse({
      queryText: queryParts.length > 0 ? queryParts.join(' ') : 'anti_patterns',
      operatorCategory: raw.operatorCategory,
      dominantUnit: raw.dominantUnit,
      bottleneckType,
      topK: raw.topK ?? 5,
      includeAntiPatterns: true,
      targetSoc: raw.targetSoc,
      cannVersion: raw.cannVersion,
      kernelLanguage: raw.kernelLanguage,
    });

    const criteria: FilterCriteria = {
      operatorCategory: parsed.operatorCategory,
      dominantUnit: parsed.dominantUnit,
      bottleneckType: parsed.bottleneckType,
      failureClass,
      ...(parsed.kernelLanguage !== undefined
        ? { kernelLanguage: parsed.kernelLanguage }
        : {}),
    };

    const overFetchK = Math.max(parsed.topK * 3, 20);
    const rawHits = await this.hybridSearch(
      'anti_patterns',
      parsed.queryText,
      overFetchK,
      criteria,
      {
        ...(parsed.targetSoc !== undefined ? { targetSoc: parsed.targetSoc } : {}),
        ...(parsed.cannVersion !== undefined ? { cannVersion: parsed.cannVersion } : {}),
        ...(raw.excludeStage3RejectionForTaskId !== undefined
          ? { excludeStage3RejectionForTaskId: raw.excludeStage3RejectionForTaskId }
          : {}),
      },
    );

    const reranked = rawHits
      .map((hit) => {
        const hardwareValidity = evaluateHardwareValidity(
          hit.doc,
          parsed.targetSoc,
          parsed.cannVersion,
        );
        let adjustedScore = hit.score * (hardwareValidity?.validityScore ?? 1.0);
        const matchReasons = [...hit.matchReasons];

        if (hardwareValidity) {
          matchReasons.push(
            `hw:validity=${hardwareValidity.validityScore.toFixed(2)}(soc=${String(hardwareValidity.socMatched)},cann=${String(hardwareValidity.cannMatched)})`,
          );
        }

        if (failureClass !== undefined && getDocFailureClass(hit.doc) === failureClass) {
          adjustedScore *= 1.35;
          matchReasons.push(`boost:failureClass=${failureClass}`);
        }

        if (operatorName !== undefined) {
          const opLower = operatorName.toLowerCase();
          const metaOp =
            typeof hit.doc.metadata?.['operatorName'] === 'string'
              ? hit.doc.metadata['operatorName'].toLowerCase()
              : '';
          const matchedOp =
            metaOp === opLower ||
            hit.doc.title.toLowerCase().includes(opLower) ||
            hit.doc.content.toLowerCase().includes(opLower) ||
            hit.doc.tags.some((t) => t.toLowerCase() === opLower);
          if (matchedOp) {
            adjustedScore *= 1.25;
            matchReasons.push(`boost:operatorName=${operatorName}`);
          }
        }

        return {
          ...hit,
          score: adjustedScore,
          matchReasons,
          hardwareValidity,
        };
      })
      .sort((a, b) => {
        if (b.score !== a.score) {
          return b.score - a.score;
        }
        const aTie = (a.bm25Score ?? 0) + (a.vectorScore ?? 0);
        const bTie = (b.bm25Score ?? 0) + (b.vectorScore ?? 0);
        if (bTie !== aTie) {
          return bTie - aTie;
        }
        return a.doc.id.localeCompare(b.doc.id);
      })
      .slice(0, parsed.topK);

    return reranked.map((hit) => this.toSnippetHit(hit, hit.hardwareValidity));
  }

  /**
   * Persist a validated refactoring experience atomically to `refactor_experiences.jsonl`
   * and refresh in-memory BM25 + vector cache immediately.
   */
  async recordRefactorExperience(
    draftInput: RefactorExperienceDraft | RefactorExperienceDraftInput,
  ): Promise<RagDocument> {
    const draft = RefactorExperienceDraftSchema.parse(draftInput);
    const effect = deriveEffectLabel({
      ...(draft.gainOpt !== undefined ? { gainOpt: draft.gainOpt } : {}),
      ...(draft.speedupVsBase !== undefined ? { speedupVsBase: draft.speedupVsBase } : {}),
    });
    const metricParts: string[] = [];
    if (draft.etaHwBefore !== undefined && draft.etaHwAfter !== undefined) {
      metricParts.push(
        `eta_hw: ${draft.etaHwBefore.toFixed(3)} -> ${draft.etaHwAfter.toFixed(3)}`,
      );
    }
    if (draft.gainOpt !== undefined) {
      metricParts.push(`Gain_opt=${draft.gainOpt.toFixed(2)}x`);
    }
    if (draft.speedupVsBase !== undefined) {
      metricParts.push(`Speedup=${draft.speedupVsBase.toFixed(2)}x`);
    }

    const contentLines = [
      `算子: ${draft.operatorName} (类别: ${draft.operatorCategory}, 输入规模: ${draft.inputShapeSummary})`,
      `初始瓶颈: ${draft.initialBottleneck}`,
      `重构动作: ${draft.refactorAction}`,
      `架构摘要: ${draft.architectureSummary}`,
      ...(metricParts.length > 0 ? [`性能收益: ${metricParts.join(', ')}`] : []),
    ];

    const existingById = [...this.collections.get('refactor_experiences')!.values()].find(
      (doc) => draft.operationId !== undefined && doc.operationId === draft.operationId,
    );
    let semanticMatch: RagDocument | undefined;
    if (existingById === undefined) {
      const draftLang =
        draft.kernelLanguage !== undefined
          ? normalizeKernelLanguage(draft.kernelLanguage)
          : undefined;
      const draftText = contentLines.join('\n');
      const draftSoc = (draft.targetSoc ?? '').trim().toLowerCase();
      const draftCann = (draft.cannVersion ?? '').trim().toLowerCase();
      let bestScore = 0;
      for (const existing of this.collections.get('refactor_experiences')!.values()) {
        if (isBuiltinSeedDocument(existing)) continue;
        if ((existing.operatorCategory ?? '') !== draft.operatorCategory) continue;
        if (getDocKernelLanguage(existing) !== draftLang) continue;
        if ((existing.targetSoc ?? '').trim().toLowerCase() !== draftSoc) continue;
        if ((getDocCannVersion(existing) ?? '').trim().toLowerCase() !== draftCann) continue;
        const score = computeTextTokenJaccard(
          stripFieldLabelsForSimilarity(draftText),
          stripFieldLabelsForSimilarity(existing.content),
        );
        if (score >= SEMANTIC_DEDUP_JACCARD_THRESHOLD && score > bestScore) {
          bestScore = score;
          semanticMatch = existing;
        }
      }
    }
    const id =
      existingById?.id ??
      semanticMatch?.id ??
      (draft.operationId !== undefined
        ? `exp_${crypto
            .createHash('sha256')
            .update(`refactor_experiences|${draft.operationId}`)
            .digest('hex')}`
        : `exp_${sanitizeIdPart(draft.taskId)}_${crypto.randomBytes(4).toString('hex')}`);

    const doc = RagDocumentSchema.parse({
      id,
      collection: 'refactor_experiences',
      title: `[${draft.operatorCategory}/${draft.initialBottleneck}] ${draft.operatorName}: ${draft.refactorAction}`,
      content: contentLines.join('\n'),
      operatorCategory: draft.operatorCategory,
      bottleneckType: draft.initialBottleneck,
      ...(draft.targetSoc !== undefined ? { targetSoc: draft.targetSoc } : {}),
      ...(draft.cannVersion !== undefined ? { cannVersion: draft.cannVersion } : {}),
      tags: Array.from(
        new Set([
          ...draft.tags,
          draft.operatorName,
          draft.operatorCategory,
          draft.initialBottleneck,
          ...(draft.kernelLanguage !== undefined ? [draft.kernelLanguage] : []),
        ]),
      ),
      source: `stage3_delivery:${draft.taskId}`,
      originStage: draft.originStage ?? 'stage2',
      taskId: draft.taskId,
      operatorName: draft.operatorName,
      ...(draft.attempt !== undefined ? { attempt: draft.attempt } : {}),
      ...(draft.candidateRef !== undefined ? { candidateRef: draft.candidateRef } : {}),
      ...(draft.lineageId !== undefined ? { lineageId: draft.lineageId } : {}),
      ...(draft.supersedesId !== undefined ? { supersedesId: draft.supersedesId } : {}),
      ...(effect.effectLabel !== undefined ? { effectLabel: effect.effectLabel } : {}),
      ...(effect.confidence !== undefined ? { confidence: effect.confidence } : {}),
      validity: draft.validity ?? 'unknown',
      ...(draft.platformSpecific !== undefined
        ? { platformSpecific: draft.platformSpecific }
        : {}),
      ...(draft.operationId !== undefined ? { operationId: draft.operationId } : {}),
      createdAt: new Date().toISOString(),
      metadata: {
        ...(effect.metric !== undefined
          ? { effectMetric: effect.metric, effectRatio: effect.ratio }
          : {}),
        taskId: draft.taskId,
        operatorName: draft.operatorName,
        inputShapeSummary: draft.inputShapeSummary,
        refactorAction: draft.refactorAction,
        architectureSummary: draft.architectureSummary,
        ...(draft.targetSoc !== undefined ? { targetSoc: draft.targetSoc } : {}),
        ...(draft.cannVersion !== undefined ? { cannVersion: draft.cannVersion } : {}),
        ...(draft.kernelLanguage !== undefined
          ? { kernelLanguage: draft.kernelLanguage }
          : {}),
        ...(draft.etaHwBefore !== undefined ? { etaHwBefore: draft.etaHwBefore } : {}),
        ...(draft.etaHwAfter !== undefined ? { etaHwAfter: draft.etaHwAfter } : {}),
        ...(draft.gainOpt !== undefined ? { gainOpt: draft.gainOpt } : {}),
        ...(draft.speedupVsBase !== undefined ? { speedupVsBase: draft.speedupVsBase } : {}),
      },
    });

    await this.upsertDocument(doc);
    return doc;
  }

  /**
   * Persist a negative-optimization or failure anti-pattern atomically to `anti_patterns.jsonl`
   * and refresh in-memory BM25 + vector cache immediately.
   */
  async recordAntiPattern(
    draftInput: AntiPatternDraft | AntiPatternDraftInput,
  ): Promise<RagDocument> {
    const operatorNameRaw =
      typeof (draftInput as { operatorName?: unknown }).operatorName === 'string'
        ? (draftInput as { operatorName: string }).operatorName.trim()
        : undefined;
    const draft = AntiPatternDraftSchema.parse(draftInput);
    const contentLines = [
      `症状: ${draft.symptom}`,
      `尝试改动: ${draft.attemptedChange}`,
      `根因分析: ${draft.rootCause}`,
      ...(draft.remediation !== undefined ? [`修复建议: ${draft.remediation}`] : []),
    ];
    const existingById = [...this.collections.get('anti_patterns')!.values()].find(
      (doc) => draft.operationId !== undefined && doc.operationId === draft.operationId,
    );
    let semanticMatch: RagDocument | undefined;
    if (existingById === undefined) {
      const draftLang =
        draft.kernelLanguage !== undefined
          ? normalizeKernelLanguage(draft.kernelLanguage)
          : undefined;
      const draftText = contentLines.join('\n');
      const draftSoc = (draft.targetSoc ?? '').trim().toLowerCase();
      const draftCann = (draft.cannVersion ?? '').trim().toLowerCase();
      let bestScore = 0;
      for (const existing of this.collections.get('anti_patterns')!.values()) {
        if (isBuiltinSeedDocument(existing)) continue;
        if ((existing.operatorCategory ?? '') !== (draft.operatorCategory ?? '')) continue;
        if (getDocKernelLanguage(existing) !== draftLang) continue;
        if ((existing.targetSoc ?? '').trim().toLowerCase() !== draftSoc) continue;
        if ((getDocCannVersion(existing) ?? '').trim().toLowerCase() !== draftCann) continue;
        const score = computeTextTokenJaccard(
          stripFieldLabelsForSimilarity(draftText),
          stripFieldLabelsForSimilarity(existing.content),
        );
        if (score >= SEMANTIC_DEDUP_JACCARD_THRESHOLD && score > bestScore) {
          bestScore = score;
          semanticMatch = existing;
        }
      }
    }
    const id =
      existingById?.id ??
      semanticMatch?.id ??
      (draft.operationId !== undefined
        ? `ap_${crypto
            .createHash('sha256')
            .update(`anti_patterns|${draft.operationId}`)
            .digest('hex')}`
        : `ap_${sanitizeIdPart(draft.taskId)}_${sanitizeIdPart(draft.branchId)}_${crypto.randomBytes(4).toString('hex')}`);

    const doc = RagDocumentSchema.parse({
      id,
      collection: 'anti_patterns',
      title: `[反模式${draft.bottleneckType ? `/${draft.bottleneckType}` : ''}] ${draft.symptom}`,
      content: contentLines.join('\n'),
      operatorCategory: draft.operatorCategory,
      bottleneckType: draft.bottleneckType,
      ...(draft.failureClass !== undefined ? { failureClass: draft.failureClass } : {}),
      ...(draft.targetSoc !== undefined ? { targetSoc: draft.targetSoc } : {}),
      ...(draft.cannVersion !== undefined ? { cannVersion: draft.cannVersion } : {}),
      ...(draft.remediation !== undefined ? { remediation: draft.remediation } : {}),
      tags: Array.from(
        new Set([
          ...draft.tags,
          ...(operatorNameRaw ? [operatorNameRaw] : []),
          ...(draft.operatorCategory ? [draft.operatorCategory] : []),
          ...(draft.bottleneckType ? [draft.bottleneckType] : []),
          ...(draft.failureClass ? [draft.failureClass] : []),
          ...(draft.kernelLanguage !== undefined ? [draft.kernelLanguage] : []),
        ]),
      ),
      source: `${draft.originStage ?? 'stage2'}_anti_pattern:${draft.taskId}:${draft.branchId}`,
      originStage: draft.originStage ?? 'stage2',
      taskId: draft.taskId,
      ...(draft.operatorName !== undefined ? { operatorName: draft.operatorName } : {}),
      ...(draft.attempt !== undefined ? { attempt: draft.attempt } : {}),
      ...(draft.candidateRef !== undefined ? { candidateRef: draft.candidateRef } : {}),
      ...(draft.lineageId !== undefined ? { lineageId: draft.lineageId } : {}),
      ...(draft.supersedesId !== undefined ? { supersedesId: draft.supersedesId } : {}),
      validity: draft.validity ?? 'unknown',
      ...(draft.platformSpecific !== undefined
        ? { platformSpecific: draft.platformSpecific }
        : {}),
      ...(draft.operationId !== undefined ? { operationId: draft.operationId } : {}),
      createdAt: new Date().toISOString(),
      metadata: {
        taskId: draft.taskId,
        branchId: draft.branchId,
        symptom: draft.symptom,
        attemptedChange: draft.attemptedChange,
        rootCause: draft.rootCause,
        ...(operatorNameRaw ? { operatorName: operatorNameRaw } : {}),
        ...(draft.failureClass !== undefined ? { failureClass: draft.failureClass } : {}),
        ...(draft.targetSoc !== undefined ? { targetSoc: draft.targetSoc } : {}),
        ...(draft.cannVersion !== undefined ? { cannVersion: draft.cannVersion } : {}),
        ...(draft.kernelLanguage !== undefined
          ? { kernelLanguage: draft.kernelLanguage }
          : {}),
        ...(draft.remediation !== undefined ? { remediation: draft.remediation } : {}),
      },
    });

    await this.upsertDocument(doc);
    return doc;
  }

  /**
   * Insert or update an arbitrary validated RagDocument in its target collection.
   */
  async upsertDocument(docInput: RagDocument): Promise<RagDocument> {
    await this.ensureInitialized();
    const doc = RagDocumentSchema.parse(docInput);

    await this.withWriteLock(async () => {
      const docsMap = this.collections.get(doc.collection)!;
      const bm25 = this.bm25Indexes.get(doc.collection)!;
      // Build the JSONL snapshot without touching live state; concurrent readers keep
      // seeing the old version until the atomic file write has committed.
      const snapshot = new Map(docsMap);
      snapshot.set(doc.id, doc);
      await this.persistCollectionSnapshot(doc.collection, snapshot.values());

      docsMap.set(doc.id, doc);
      bm25.addDocument(doc.id, buildDocumentIndexText(doc));
      // Invalidate the old-content vector before its async replacement so stale
      // embeddings never rank for the updated document.
      this.vectorIndex.remove(vectorKey(doc.collection, doc.id));
    });
    this.queueVectorRefresh(doc);
    return doc;
  }

  /**
   * Delete a single record from a collection and synchronously refresh JSONL,
   * BM25, and vector cache indexes. Returns true only when the record existed.
   */
  async deleteDocument(collection: RagCollection, id: string): Promise<boolean> {
    await this.ensureInitialized();
    if (collection === 'hw_mechanisms') {
      let removed = false;
      await this.withWriteLock(async () => {
        removed = this.hardwareMechanisms.delete(id);
        if (removed) {
          await this.persistHardwareMechanismsUnlocked();
        }
      });
      return removed;
    }
    let removed = false;
    await this.withWriteLock(async () => {
      const docsMap = this.collections.get(collection);
      const bm25 = this.bm25Indexes.get(collection);
      if (!docsMap || !bm25 || !docsMap.has(id)) {
        return;
      }
      const snapshot = new Map(docsMap);
      snapshot.delete(id);
      await this.persistCollectionSnapshot(collection, snapshot.values());
      docsMap.delete(id);
      bm25.removeDocument(id);
      this.vectorIndex.remove(vectorKey(collection, id));
      removed = true;
    });
    if (removed) {
      await this.vectorIndex.saveToFile(this.vectorsFilePath, {
        providerId: this.embeddingProvider.id,
        dimension: this.embeddingProvider.dimension,
      });
    }
    return removed;
  }

  private queueVectorRefresh(doc: RagDocument): void {
    this.pendingVectorCount += 1;
    const collection = doc.collection;
    const indexText = buildDocumentIndexText(doc);
    const hash = computeContentHash(indexText);
    this.vectorQueue = this.vectorQueue
      .then(async () => {
        const [vector] = await this.embeddingProvider.embed([indexText]);
        if (!vector) {
          throw new Error('Embedding provider returned no vector for document');
        }
        const current = this.collections.get(collection)?.get(doc.id);
        if (current === undefined || computeContentHash(buildDocumentIndexText(current)) !== hash) {
          return; // Document changed after this task was queued.
        }
        this.vectorIndex.upsert(vectorKey(collection, doc.id), vector, hash);
        await this.vectorIndex.saveToFile(this.vectorsFilePath, {
          providerId: this.embeddingProvider.id,
          dimension: this.embeddingProvider.dimension,
        });
        this.providerStatus = 'ok';
      })
      .catch(() => {
        this.providerStatus = 'degraded';
      })
      .finally(() => {
        this.pendingVectorCount = Math.max(0, this.pendingVectorCount - 1);
      });
  }

  /** Await the local vector refresh queue (tests, shutdown, or explicit maintenance). */
  async waitForVectorIdle(): Promise<void> {
    await this.vectorQueue;
  }

  getCollectionDocuments(collection: RagCollectionName): readonly RagDocument[] {
    if (collection === 'hw_mechanisms') {
      return [];
    }
    return Array.from(this.collections.get(collection)!.values());
  }

  getStats(): RagEngineStats {
    return {
      enabled: this._enabled,
      providerId: this.embeddingProvider.id,
      dimension: this.embeddingProvider.dimension,
      vectorCount: this.vectorIndex.size,
      providerStatus: this.providerStatus,
      pendingVectorCount: this.pendingVectorCount,
      collections: {
        cann_static_specs: this.collections.get('cann_static_specs')!.size,
        refactor_experiences: this.collections.get('refactor_experiences')!.size,
        anti_patterns: this.collections.get('anti_patterns')!.size,
        hw_mechanisms: this.hardwareMechanisms.size,
      },
    };
  }

  private async hybridSearch(
    collection: RagCollectionName,
    queryText: string,
    topK: number,
    criteria: FilterCriteria,
    hardware?: {
      targetSoc?: string;
      cannVersion?: string;
      excludeStage3RejectionForTaskId?: string;
    },
  ): Promise<
    Array<{
      doc: RagDocument;
      score: number;
      matchReasons: string[];
      bm25Score?: number;
      vectorScore?: number;
      bm25Rank?: number;
      vectorRank?: number;
    }>
  > {
    const docsMap = this.collections.get(collection)!;
    if (docsMap.size === 0) {
      return [];
    }

    const candidates: RagDocument[] = [];
    const candidateIds: string[] = [];
    const candidateVectorKeys: string[] = [];

    for (const doc of docsMap.values()) {
      if (!matchesMetadataFilter(doc, criteria)) {
        continue;
      }
      if (
        hardware?.excludeStage3RejectionForTaskId !== undefined &&
        collection === 'anti_patterns' &&
        doc.tags.includes('stage3_rejection') &&
        docTaskId(doc) === hardware.excludeStage3RejectionForTaskId
      ) {
        continue;
      }
      if (
        doc.platformSpecific === true &&
        doc.validity === 'verified' &&
        hardware !== undefined &&
        (hardware.targetSoc !== undefined || hardware.cannVersion !== undefined) &&
        relationForDoc(doc, hardware.targetSoc, hardware.cannVersion) === 'mismatch'
      ) {
        continue;
      }
      candidates.push(doc);
      candidateIds.push(doc.id);
      candidateVectorKeys.push(vectorKey(collection, doc.id));
    }

    if (candidates.length === 0) {
      return [];
    }

    // 1. Lexical BM25 ranking
    const bm25 = this.bm25Indexes.get(collection)!;
    const bm25Results = bm25.score(queryText, candidateIds);
    const bm25ById = new Map<string, { rank: number; score: number }>();
    for (let i = 0; i < bm25Results.length; i += 1) {
      const item = bm25Results[i]!;
      bm25ById.set(item.id, { rank: i + 1, score: item.score });
    }

    // 2. Semantic / dense vector cosine ranking
    let queryVec: Float32Array | undefined;
    try {
      [queryVec] = await this.embeddingProvider.embed([queryText]);
      if (queryVec !== undefined) {
        this.providerStatus = 'ok';
      }
    } catch {
      this.providerStatus = 'degraded';
      queryVec = undefined;
    }
    const vectorResults = queryVec
      ? this.vectorIndex.search(queryVec, { candidateIds: candidateVectorKeys, minScore: 0 })
      : [];
    const prefix = `${collection}::`;
    const vectorById = new Map<string, { rank: number; score: number }>();
    for (let i = 0; i < vectorResults.length; i += 1) {
      const item = vectorResults[i]!;
      const docId = item.id.startsWith(prefix) ? item.id.slice(prefix.length) : item.id;
      vectorById.set(docId, { rank: i + 1, score: item.score });
    }

    // 3. Reciprocal Rank Fusion: 1 / (k + rank)
    const filterReasons = buildFilterReasons(criteria);
    const fused: Array<{
      doc: RagDocument;
      score: number;
      matchReasons: string[];
      bm25Score?: number;
      vectorScore?: number;
      bm25Rank?: number;
      vectorRank?: number;
    }> = [];

    for (const doc of candidates) {
      const bm25Hit = bm25ById.get(doc.id);
      const vectorHit = vectorById.get(doc.id);
      if (!bm25Hit && !vectorHit) {
        continue;
      }

      let rrfScore = 0;
      const matchReasons: string[] = [...filterReasons];

      if (bm25Hit) {
        rrfScore += 1 / (this.rrfK + bm25Hit.rank);
        matchReasons.push(`bm25:rank=${bm25Hit.rank}(score=${bm25Hit.score.toFixed(3)})`);
      }
      if (vectorHit) {
        rrfScore += 1 / (this.rrfK + vectorHit.rank);
        matchReasons.push(`vector:rank=${vectorHit.rank}(cos=${vectorHit.score.toFixed(3)})`);
      }

      fused.push({
        doc,
        score: rrfScore,
        matchReasons,
        bm25Score: bm25Hit?.score,
        vectorScore: vectorHit?.score,
        bm25Rank: bm25Hit?.rank,
        vectorRank: vectorHit?.rank,
      });
    }

    fused.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      const aTie = (a.bm25Score ?? 0) + (a.vectorScore ?? 0);
      const bTie = (b.bm25Score ?? 0) + (b.vectorScore ?? 0);
      if (bTie !== aTie) {
        return bTie - aTie;
      }
      return a.doc.id.localeCompare(b.doc.id);
    });

    return fused.slice(0, topK);
  }

  private toSnippetHit(
    hit: {
      doc: RagDocument;
      score: number;
      matchReasons: string[];
      bm25Score?: number;
      vectorScore?: number;
      bm25Rank?: number;
      vectorRank?: number;
    },
    hardwareValidity?: HardwareValidity,
  ): RagSnippetHit {
    const failureClass = getDocFailureClass(hit.doc);
    const targetSoc = getDocTargetSoc(hit.doc);
    const cannVersion = getDocCannVersion(hit.doc);

    return {
      id: hit.doc.id,
      collection: hit.doc.collection,
      title: hit.doc.title,
      content: hit.doc.content,
      score: hit.score,
      tags: hit.doc.tags,
      source: hit.doc.source,
      ...(hardwareValidity !== undefined ? { hardwareValidity } : {}),
      ...(failureClass !== undefined ? { failureClass } : {}),
      ...(targetSoc !== undefined ? { targetSoc } : {}),
      ...(cannVersion !== undefined ? { cannVersion } : {}),
      ...(hit.doc.originStage !== undefined ? { originStage: hit.doc.originStage } : {}),
      ...(hit.doc.taskId !== undefined ? { taskId: hit.doc.taskId } : {}),
      ...(hit.doc.operatorName !== undefined ? { operatorName: hit.doc.operatorName } : {}),
      ...(hit.doc.attempt !== undefined ? { attempt: hit.doc.attempt } : {}),
      ...(hit.doc.candidateRef !== undefined ? { candidateRef: hit.doc.candidateRef } : {}),
      ...(hit.doc.lineageId !== undefined ? { lineageId: hit.doc.lineageId } : {}),
      ...(hit.doc.supersedesId !== undefined ? { supersedesId: hit.doc.supersedesId } : {}),
      ...(hit.doc.effectLabel !== undefined ? { effectLabel: hit.doc.effectLabel } : {}),
      ...(hit.doc.confidence !== undefined ? { confidence: hit.doc.confidence } : {}),
      ...(hit.doc.validity !== undefined ? { validity: hit.doc.validity } : {}),
      ...(hit.doc.platformSpecific !== undefined
        ? { platformSpecific: hit.doc.platformSpecific }
        : {}),
      ...(hit.doc.operationId !== undefined ? { operationId: hit.doc.operationId } : {}),
      matchReasons: hit.matchReasons,
      bm25Score: hit.bm25Score,
      vectorScore: hit.vectorScore,
      bm25Rank: hit.bm25Rank,
      vectorRank: hit.vectorRank,
    };
  }
}

function sanitizeIdPart(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, 32) : 'item';
}
