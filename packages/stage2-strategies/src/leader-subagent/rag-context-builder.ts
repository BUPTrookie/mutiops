import type {
  AntiPatternDraft,
  PrimaryBottleneck,
  RagKnowledgeSnippet,
  RagRefactorCase,
} from '@multiops/contracts';
import type { Stage2HostContext } from '@multiops/stage2-spi';
import type { LeaderSubagentConfig } from './config.js';

/**
 * Query static CANN specifications at strategy startup when RAG is enabled.
 * Performs zero RAG calls when `config.enableRag === false` or `ctx.rag.enabled === false`.
 */
export async function queryInitialStaticSpecs(
  ctx: Stage2HostContext,
  config: LeaderSubagentConfig,
  topK = 5,
): Promise<RagKnowledgeSnippet[]> {
  if (!config.enableRag || !ctx.rag.enabled) {
    return [];
  }

  const snippets = await ctx.rag.queryStaticSpecs({
    queryText: `${ctx.frozenContract.operatorName} ${ctx.frozenContract.mathSpec} Ascend C tiling UB alignment`,
    operatorCategory: ctx.frozenContract.operatorCategory,
    dtypes: ctx.frozenContract.inputs.map((i) => i.dtype),
    topK,
  });

  await ctx.state.emitEvent({
    kind: 'rag.hit',
    queryKind: 'static_specs',
    hitCount: snippets.length,
    snippetIds: snippets.map((s) => s.id),
  });

  return snippets;
}

/**
 * Query historical cross-task refactor cases and anti-patterns driven by msprof bottlenecks
 * before outer-loop branch planning. Performs zero RAG calls when RAG is disabled.
 */
export async function queryOuterLoopRefactorCases(
  ctx: Stage2HostContext,
  config: LeaderSubagentConfig,
  bottleneckType?: PrimaryBottleneck,
  topK = 5,
): Promise<RagRefactorCase[]> {
  if (!config.enableRag || !ctx.rag.enabled) {
    return [];
  }

  const cases = await ctx.rag.queryRefactorCases({
    queryText: `${ctx.frozenContract.operatorName} ${bottleneckType ?? 'balanced'} outer loop architecture refactor`,
    operatorCategory: ctx.frozenContract.operatorCategory,
    dominantUnit: ctx.frozenContract.theoreticalCost.dominantUnit,
    bottleneckType,
    topK,
    includeAntiPatterns: true,
  });

  await ctx.state.emitEvent({
    kind: 'rag.hit',
    queryKind: 'refactor_cases',
    hitCount: cases.length,
    snippetIds: cases.map((c) => c.id),
  });

  return cases;
}

/**
 * Convert retrieved RagRefactorCase entries into compact RagKnowledgeSnippet items
 * suitable for embedding inside a TaskBrief payload.
 */
export function refactorCasesToSnippets(
  cases: readonly RagRefactorCase[],
): RagKnowledgeSnippet[] {
  return cases.map((c) => ({
    id: c.id,
    collection: 'refactor_experiences',
    title: `${c.title} [${c.bottleneckType}]`,
    content: `Action: ${c.refactorAction}. Details: ${c.content}`,
    score: c.score,
    tags: [c.operatorCategory, c.bottleneckType],
  }));
}

/**
 * Persist an anti-pattern into local RAG when enabled; no-op when RAG is disabled.
 */
export async function recordKernelAntiPattern(
  ctx: Stage2HostContext,
  config: LeaderSubagentConfig,
  draft: AntiPatternDraft,
): Promise<void> {
  if (!config.enableRag || !ctx.rag.enabled) {
    return;
  }
  await ctx.rag.recordAntiPattern(draft);
}
