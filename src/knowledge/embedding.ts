/**
 * Real consumption of configured `embedding` providers by knowledge bases.
 *
 * Opt-in, twice over, mirroring the rerank path: nothing here runs unless
 * a caller asks, and a provider is only used when an enabled `embedding`
 * entry resolves from `<DATA_DIR>/config.json` (explicit
 * `embedding_provider_id` on the base wins, then
 * `provider_settings.default_embedding_provider_id`, then the first
 * enabled entry — see ai/configured-providers.ts). Secrets resolve from
 * env placeholders inside that resolver and never leave it.
 *
 * Two operations:
 *  - {@link indexKnowledgeBase}: embed missing/stale chunks (fingerprint
 *    or text-hash mismatch) in bounded batches and persist them to the
 *    vector store. Model/provider changes therefore rebuild instead of
 *    mixing vector spaces.
 *  - {@link searchKnowledgeHybrid}: keyword hits from the store fused
 *    with cosine-similarity hits via reciprocal-rank fusion. When no
 *    provider resolves, the call fails, or no usable vectors exist, the
 *    result is keyword-only with `mode: 'keyword'` and an explicit
 *    `degradedReason` — vector search is never pretended.
 *
 * Guards: at most {@link MAX_INDEX_CHUNKS} chunks indexed per call and
 * {@link MAX_VECTOR_SCAN} vectors scanned per search, batches of
 * {@link EMBED_BATCH_SIZE}, provider timeout from the provider config.
 */
import { createHash } from 'node:crypto';

import {
  loadConfiguredProviders,
  resolveCapabilityEndpoint,
} from '../ai/configured-providers.js';
import { cosineSimilarity, OpenAIEmbeddingProvider, type EmbeddingProvider } from '../ai/embeddings.js';
import type { Logger } from '../core/logger.js';
import type { KnowledgeBaseStore } from './store.js';
import { KnowledgeVectorStore, MAX_VECTOR_SCAN, type ChunkVector } from './vector-store.js';

export const EMBED_BATCH_SIZE = 32;
export const MAX_INDEX_CHUNKS = 5_000;
/** Cosine floor for a vector-only hit to count as relevant. */
export const MIN_VECTOR_SCORE = 0.2;
const RRF_K = 60;

export interface ResolvedEmbeddingProvider {
  provider: EmbeddingProvider;
  providerId: string;
  model: string;
}

/**
 * Resolve the embedding provider for a base from config.json. Throws
 * ProviderSelectionError naming the blocker (no enabled entry, disabled,
 * unset key env, ...) — callers turn that into explicit degradation.
 */
export async function resolveEmbeddingProvider(options: {
  rootDir: string;
  dataDir?: string;
  env?: Record<string, string | undefined>;
  /** Base-level `embedding_provider_id`; wins over the capability default. */
  providerId?: string | null;
  fetchImpl?: typeof fetch;
  logger: Logger;
}): Promise<ResolvedEmbeddingProvider> {
  const store = await loadConfiguredProviders({
    rootDir: options.rootDir,
    dataDir: options.dataDir,
    env: options.env,
  });
  const endpoint = resolveCapabilityEndpoint(
    store,
    'embedding',
    options.providerId ?? undefined,
  );
  return {
    providerId: endpoint.providerId,
    model: endpoint.model,
    provider: new OpenAIEmbeddingProvider(
      {
        baseUrl: endpoint.apiBase,
        apiKey: endpoint.apiKey,
        model: endpoint.model,
        timeoutMs: endpoint.timeoutMs,
        fetchImpl: options.fetchImpl,
      },
      options.logger,
    ),
  };
}

function textHash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

interface ChunkRow {
  chunkId: string;
  documentId: string;
  index: number;
  text: string;
}

async function listAllChunks(
  store: KnowledgeBaseStore,
  baseId: string,
  cap: number,
): Promise<{ chunks: ChunkRow[]; truncated: boolean }> {
  const chunks: ChunkRow[] = [];
  let offset = 0;
  for (;;) {
    const page = await store.listChunks(baseId, { offset, limit: 200 });
    chunks.push(...page.items);
    offset += page.items.length;
    if (offset >= page.total || page.items.length === 0) {
      return { chunks, truncated: false };
    }
    if (chunks.length >= cap) return { chunks: chunks.slice(0, cap), truncated: true };
  }
}

export interface IndexReport {
  providerId: string;
  model: string;
  dimension: number | null;
  totalChunks: number;
  /** Chunks embedded (or re-embedded) by this call. */
  indexed: number;
  /** Chunks already carrying a fresh vector under this fingerprint. */
  skipped: number;
  /** Stale rows pruned because their chunk no longer exists. */
  pruned: number;
  /** True when the base has more chunks than the per-call cap. */
  truncated: boolean;
}

/**
 * Embed every missing/stale chunk of a base and persist the vectors.
 * Throws on provider failure (nothing is half-claimed: batches already
 * persisted stay valid under the same fingerprint, the rest simply
 * remain unindexed and a later call resumes).
 */
export async function indexKnowledgeBase(options: {
  store: KnowledgeBaseStore;
  vectors: KnowledgeVectorStore;
  resolved: ResolvedEmbeddingProvider;
  baseId: string;
  maxChunks?: number;
  batchSize?: number;
}): Promise<IndexReport> {
  const { store, vectors, resolved, baseId } = options;
  const cap = Math.max(1, Math.min(MAX_INDEX_CHUNKS, options.maxChunks ?? MAX_INDEX_CHUNKS));
  const batchSize = Math.max(1, Math.min(128, options.batchSize ?? EMBED_BATCH_SIZE));
  const { chunks, truncated } = await listAllChunks(store, baseId, cap);
  const existing = new Map(
    vectors.listAllForBase(baseId).map((row) => [row.chunkId, row]),
  );
  const stale: Array<ChunkRow & { hash: string }> = [];
  let skipped = 0;
  let dimension: number | null = null;
  for (const chunk of chunks) {
    const hash = textHash(chunk.text);
    const row = existing.get(chunk.chunkId);
    if (
      row &&
      row.providerId === resolved.providerId &&
      row.model === resolved.model &&
      row.textHash === hash &&
      row.vector.length === row.dimension &&
      row.dimension > 0
    ) {
      skipped += 1;
      dimension ??= row.dimension;
    } else {
      stale.push({ ...chunk, hash });
    }
  }
  let indexed = 0;
  for (let at = 0; at < stale.length; at += batchSize) {
    const batch = stale.slice(at, at + batchSize);
    const embedded = await resolved.provider.embed(batch.map((chunk) => chunk.text));
    if (embedded.length !== batch.length) {
      throw new Error(
        `embedding provider returned ${embedded.length} vectors for ${batch.length} chunks`,
      );
    }
    const now = Date.now();
    const rows: ChunkVector[] = batch.map((chunk, i) => {
      const vector = embedded[i]!;
      if (dimension === null) dimension = vector.length;
      else if (vector.length !== dimension) {
        throw new Error(
          `embedding dimension changed mid-index (${dimension} -> ${vector.length}); refusing to mix vector spaces`,
        );
      }
      return {
        baseId,
        documentId: chunk.documentId,
        chunkId: chunk.chunkId,
        chunkIndex: chunk.index,
        textHash: chunk.hash,
        providerId: resolved.providerId,
        model: resolved.model,
        dimension: vector.length,
        vector,
        updatedAt: now,
      };
    });
    vectors.upsert(rows);
    indexed += rows.length;
  }
  // Prune only on a complete listing; a truncated listing cannot prove a
  // chunk is gone.
  const pruned = truncated
    ? 0
    : vectors.pruneMissing(baseId, new Set(chunks.map((chunk) => chunk.chunkId)));
  return {
    providerId: resolved.providerId,
    model: resolved.model,
    dimension,
    totalChunks: chunks.length,
    indexed,
    skipped,
    pruned,
    truncated,
  };
}

export interface HybridHit {
  documentId: string;
  chunkId: string;
  index: number;
  text: string;
  /** Keyword term-frequency score (0 for vector-only hits). */
  score: number;
  /** Cosine similarity when the vector path contributed, else null. */
  vectorScore: number | null;
  /** Reciprocal-rank fusion score used for ordering. */
  fusedScore: number;
}

export interface HybridSearchResult {
  hits: HybridHit[];
  total: number;
  mode: 'hybrid' | 'keyword';
  /** Present iff mode is keyword because vectors could not be used. */
  degradedReason?: string;
  providerId?: string;
  model?: string;
  dimension?: number;
  /** Vectors actually compared against the query. */
  vectorsScanned?: number;
  /** Indexing performed by this call (lazy backfill), when enabled. */
  indexReport?: IndexReport;
}

/**
 * Keyword + vector hybrid search over one base.
 *
 * `resolved` is the already-resolved provider (or the resolution error):
 * pass `{ error }` when resolution failed so the degradation reason is
 * reported verbatim. With `backfill: true` missing/stale chunks are
 * indexed first (bounded); the chat path passes false so a turn never
 * pays indexing latency — it only uses vectors already persisted.
 */
export async function searchKnowledgeHybrid(options: {
  store: KnowledgeBaseStore;
  vectors: KnowledgeVectorStore;
  resolved: ResolvedEmbeddingProvider | { error: string };
  baseId: string;
  query: string;
  limit: number;
  backfill?: boolean;
  minVectorScore?: number;
}): Promise<HybridSearchResult> {
  const { store, vectors, baseId, query } = options;
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit) || 5));
  const pool = Math.min(200, Math.max(limit, limit * 3));
  const keywordPage = await store.search({ baseId, query, offset: 0, limit: pool });
  if (!query.trim()) {
    return {
      hits: [],
      total: 0,
      mode: 'keyword',
      degradedReason: 'empty query; no embedding call made',
    };
  }
  const keywordHits = keywordPage.items;
  const keywordOnly = (degradedReason: string): HybridSearchResult => ({
    hits: keywordHits.slice(0, limit).map((hit, rank) => ({
      ...hit,
      vectorScore: null,
      fusedScore: 1 / (RRF_K + rank + 1),
    })),
    total: keywordPage.total,
    mode: 'keyword',
    degradedReason,
  });

  if ('error' in options.resolved) return keywordOnly(options.resolved.error);
  const resolved = options.resolved;

  let indexReport: IndexReport | undefined;
  try {
    if (options.backfill) {
      indexReport = await indexKnowledgeBase({ store, vectors, resolved, baseId });
    }
    const { rows, truncated } = vectors.listForBase(baseId, {
      providerId: resolved.providerId,
      model: resolved.model,
    });
    if (rows.length === 0) {
      return {
        ...keywordOnly(
          `no chunk vectors stored for embedding provider "${resolved.providerId}" model "${resolved.model}" yet; upload/retrieve with indexing enabled to build them`,
        ),
        providerId: resolved.providerId,
        model: resolved.model,
        vectorsScanned: 0,
        ...(indexReport ? { indexReport } : {}),
      };
    }
    const queryVector = (await resolved.provider.embed(query))[0];
    if (!queryVector || queryVector.length === 0) {
      throw new Error('embedding provider returned no query vector');
    }
    const dimension = rows[0]!.dimension;
    if (queryVector.length !== dimension) {
      return {
        ...keywordOnly(
          `stored vectors are dimension ${dimension} but model "${resolved.model}" now returns dimension ${queryVector.length}; re-index required, refusing to compare across dimensions`,
        ),
        providerId: resolved.providerId,
        model: resolved.model,
        dimension,
        vectorsScanned: 0,
        ...(indexReport ? { indexReport } : {}),
      };
    }
    const minScore = options.minVectorScore ?? MIN_VECTOR_SCORE;
    const vectorRanked = rows
      .filter((row) => row.dimension === dimension)
      .map((row) => ({ row, score: cosineSimilarity(queryVector, row.vector) }))
      .filter((entry) => entry.score >= minScore)
      .sort((a, b) => b.score - a.score || a.row.chunkId.localeCompare(b.row.chunkId))
      .slice(0, pool);
    if (vectorRanked.length === 0) {
      return {
        ...keywordOnly(
          `no stored vector reached cosine >= ${minScore} for this query (${rows.length} scanned${truncated ? ', scan truncated' : ''})`,
        ),
        providerId: resolved.providerId,
        model: resolved.model,
        dimension,
        vectorsScanned: rows.length,
        ...(indexReport ? { indexReport } : {}),
      };
    }
    // Chunk text for vector-only hits, fetched per document so a large
    // base is not enumerated whole on the chat path.
    const keywordIds = new Set(keywordHits.map((hit) => hit.chunkId));
    const missingDocs = [
      ...new Set(
        vectorRanked
          .filter(({ row }) => !keywordIds.has(row.chunkId))
          .map(({ row }) => row.documentId),
      ),
    ];
    const textByChunk = new Map<string, ChunkRow>();
    for (const documentId of missingDocs) {
      let offset = 0;
      for (;;) {
        const page = await store.listChunks(baseId, { documentId, offset, limit: 200 });
        for (const chunk of page.items) textByChunk.set(chunk.chunkId, chunk);
        offset += page.items.length;
        if (offset >= page.total || page.items.length === 0) break;
      }
    }
    const fused = new Map<string, HybridHit>();
    keywordHits.forEach((hit, rank) => {
      fused.set(hit.chunkId, {
        ...hit,
        vectorScore: null,
        fusedScore: 1 / (RRF_K + rank + 1),
      });
    });
    vectorRanked.forEach(({ row, score }, rank) => {
      const contribution = 1 / (RRF_K + rank + 1);
      const existingHit = fused.get(row.chunkId);
      if (existingHit) {
        existingHit.vectorScore = score;
        existingHit.fusedScore += contribution;
        return;
      }
      const chunk = textByChunk.get(row.chunkId);
      if (!chunk) return; // vector for a deleted chunk; pruned on next index
      fused.set(row.chunkId, {
        documentId: row.documentId,
        chunkId: row.chunkId,
        index: row.chunkIndex,
        text: chunk.text,
        score: 0,
        vectorScore: score,
        fusedScore: contribution,
      });
    });
    const hits = [...fused.values()]
      .sort(
        (a, b) =>
          b.fusedScore - a.fusedScore ||
          b.score - a.score ||
          a.documentId.localeCompare(b.documentId) ||
          a.index - b.index,
      )
      .slice(0, limit);
    return {
      hits,
      total: fused.size,
      mode: 'hybrid',
      providerId: resolved.providerId,
      model: resolved.model,
      dimension,
      vectorsScanned: rows.length,
      ...(indexReport ? { indexReport } : {}),
    };
  } catch (error) {
    return {
      ...keywordOnly(
        `embedding search failed, keyword results only: ${error instanceof Error ? error.message : String(error)}`,
      ),
      providerId: resolved.providerId,
      model: resolved.model,
      ...(indexReport ? { indexReport } : {}),
    };
  }
}
