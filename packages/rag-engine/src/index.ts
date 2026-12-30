export { tokenizeAscendText } from './tokenizer.js';
export { Bm25Index, type Bm25Options, type Bm25ScoredDoc } from './bm25.js';
export {
  LocalHashEmbeddingProvider,
  OllamaEmbeddingProvider,
  OpenAICompatibleEmbeddingProvider,
  createEmbeddingProviderFromEnv,
  l2Normalize,
  type CreateEmbeddingProviderFromEnvOptions,
  type EmbeddingProvider,
  type LocalHashEmbeddingOptions,
  type OpenAICompatibleEmbeddingOptions,
  type RemoteEmbeddingCommonOptions,
} from './embeddings.js';
export {
  InMemoryVectorIndex,
  cosineSimilarity,
  writeFileAtomic,
  type VectorCacheEntry,
  type VectorCacheFile,
  type VectorSearchOptions,
  type VectorSearchResult,
} from './vector-index.js';
export { CANN_8_5_STATIC_SPECS } from './seeds/cann-8.5-specs.js';
export {
  ASCEND_EXTENDED_STATIC_SPECS,
  ASCEND_SEED_ANTI_PATTERNS,
} from './seeds/ascend-a5-extended-specs.js';
export {
  TILELANG_SEED_ANTI_PATTERNS,
  TILELANG_STATIC_SPECS,
} from './seeds/tilelang-specs.js';
export { ASCEND_A5_HARDWARE_MECHANISMS } from './seeds/ascend-a5-mechanisms.js';
export { ASCEND_EXTENDED_HARDWARE_MECHANISMS } from './seeds/ascend-hw-mechanisms-extended.js';
export { CURATED_CANN_TILELANG_STATIC_SPECS } from './seeds/curated-cann-tilelang-specs.js';
export {
  CURATED_REFACTOR_EXPERIENCES,
  CURATED_SEED_ANTI_PATTERNS,
} from './seeds/curated-experiences-antipatterns.js';
export {
  buildHardwareMechanismReviewPrompt,
  isCertifyingReview,
  lintHardwareMechanism,
  mechanismMatchesQuery,
  parseHardwareMechanismReviewOutput,
  type HardwareMechanismQuery,
  type LlmMechanismReviewer,
  type MechanismLintResult,
  type MechanismProbeRunner,
} from './hw-kb.js';
export {
  computeTextTokenJaccard,
  evaluateAntiPatternQuality,
  evaluateRefactorExperienceQuality,
  isInfraOrToolNoise,
  type AntiPatternQualityInput,
  type RagQualityGateCode,
  type RagQualityGateVerdict,
  type RefactorExperienceQualityInput,
} from './quality-gate.js';
export {
  LocalHybridRagEngine,
  type AntiPatternDraftInput,
  type InitializeRagOptions,
  type LocalHybridRagEngineOptions,
  type RagAntiPatternQueryInput,
  type RagBottleneckQueryInput,
  type RagEngineStats,
  type RagRefactorCaseHit,
  type RagSnippetHit,
  type RagSpecQueryInput,
  type RefactorExperienceDraftInput,
  type SubmitHardwareMechanismOptions,
} from './rag-engine.js';
