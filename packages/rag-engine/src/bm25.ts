import { tokenizeAscendText } from './tokenizer.js';

export interface Bm25Options {
  k1?: number;
  b?: number;
}

export interface Bm25ScoredDoc {
  id: string;
  score: number;
}

interface IndexedDoc {
  length: number;
  termFreqs: Map<string, number>;
}

/**
 * Pure TypeScript BM25 inverted index supporting incremental updates and
 * candidate-subset scoring. Uses Lucene-style positive IDF smoothing so small
 * domain corpora (e.g. 12-100 CANN specs) never yield negative term weights.
 */
export class Bm25Index {
  readonly k1: number;
  readonly b: number;

  private readonly docs = new Map<string, IndexedDoc>();
  private readonly docFreqs = new Map<string, number>();
  private totalLength = 0;

  constructor(options: Bm25Options = {}) {
    this.k1 = options.k1 ?? 1.5;
    this.b = options.b ?? 0.75;
  }

  get size(): number {
    return this.docs.size;
  }

  /**
   * Add or replace a document in the BM25 index.
   */
  addDocument(id: string, textOrTokens: string | readonly string[]): void {
    if (this.docs.has(id)) {
      this.removeDocument(id);
    }

    const tokens =
      typeof textOrTokens === 'string' ? tokenizeAscendText(textOrTokens) : textOrTokens;

    const termFreqs = new Map<string, number>();
    for (const token of tokens) {
      termFreqs.set(token, (termFreqs.get(token) ?? 0) + 1);
    }

    for (const term of termFreqs.keys()) {
      this.docFreqs.set(term, (this.docFreqs.get(term) ?? 0) + 1);
    }

    const docLength = tokens.length;
    this.docs.set(id, { length: docLength, termFreqs });
    this.totalLength += docLength;
  }

  /**
   * Remove a document by id. Returns true if the document existed.
   */
  removeDocument(id: string): boolean {
    const existing = this.docs.get(id);
    if (!existing) {
      return false;
    }

    for (const term of existing.termFreqs.keys()) {
      const nextDf = (this.docFreqs.get(term) ?? 0) - 1;
      if (nextDf <= 0) {
        this.docFreqs.delete(term);
      } else {
        this.docFreqs.set(term, nextDf);
      }
    }

    this.totalLength -= existing.length;
    this.docs.delete(id);
    return true;
  }

  clear(): void {
    this.docs.clear();
    this.docFreqs.clear();
    this.totalLength = 0;
  }

  /**
   * Score indexed documents (or a restricted candidate subset) against a query.
   * Returns only positive-scoring matches sorted descending by score.
   */
  score(
    query: string | readonly string[],
    candidateIds?: Iterable<string>,
  ): Bm25ScoredDoc[] {
    const totalDocs = this.docs.size;
    if (totalDocs === 0) {
      return [];
    }

    const queryTokens = typeof query === 'string' ? tokenizeAscendText(query) : query;
    if (queryTokens.length === 0) {
      return [];
    }

    const avgdl = this.totalLength / totalDocs;
    if (avgdl <= 0) {
      return [];
    }

    // Aggregate query term frequencies so duplicate query tokens add proportional weight.
    const queryTermWeights = new Map<string, number>();
    for (const token of queryTokens) {
      queryTermWeights.set(token, (queryTermWeights.get(token) ?? 0) + 1);
    }

    // Precompute smoothed IDF for each query term present in the index.
    const queryTermsWithIdf: Array<{ term: string; idf: number; weight: number }> = [];
    for (const [term, weight] of queryTermWeights.entries()) {
      const df = this.docFreqs.get(term);
      if (!df) {
        continue;
      }
      const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
      queryTermsWithIdf.push({ term, idf, weight });
    }

    if (queryTermsWithIdf.length === 0) {
      return [];
    }

    const targetIds = candidateIds ?? this.docs.keys();
    const results: Bm25ScoredDoc[] = [];

    for (const id of targetIds) {
      const doc = this.docs.get(id);
      if (!doc || doc.length === 0) {
        continue;
      }

      const normFactor = this.k1 * (1 - this.b + this.b * (doc.length / avgdl));
      let totalScore = 0;

      for (const { term, idf, weight } of queryTermsWithIdf) {
        const tf = doc.termFreqs.get(term);
        if (!tf) {
          continue;
        }
        const tfNorm = (tf * (this.k1 + 1)) / (tf + normFactor);
        totalScore += weight * idf * tfNorm;
      }

      if (totalScore > 0) {
        results.push({ id, score: totalScore });
      }
    }

    results.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      return a.id.localeCompare(b.id);
    });

    return results;
  }
}
