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
} from './rag-engine.js';
