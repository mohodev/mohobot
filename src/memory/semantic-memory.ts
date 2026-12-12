import { createHash } from 'node:crypto';

import type { Logger } from '../core/logger.js';
import type { ChatMessage } from '../core/types.js';
import type { MemoryAdapter, Storage, StoredRecord } from '../storage/types.js';

export type MemoryScope = 'private' | 'relationship' | 'shared';

export interface EmbeddingProvider {
  readonly name: string;
  readonly model: string;
  /** Configured provider entry id, when known; part of the vector fingerprint. */
  readonly providerId?: string;
  embed(input: string | string[], options?: { timeoutMs?: number }): Promise<number[][]>;
}

/** A provider resolved from configuration, with its fingerprint identity. */
export interface ResolvedMemoryEmbedding {
  provider: EmbeddingProvider;
  providerId: string;
  model: string;
}

/**
 * Embedding input to the adapter: either a ready provider (tests, plugins)
 * or a lazy source that resolves the configured provider on first use
 * (see semantic-embedding.ts). Resolution failure is an explicit
 * degradation, never a silent keyword pretence.
 */
export type MemoryEmbeddingSource =
  | EmbeddingProvider
  | { resolve(): Promise<ResolvedMemoryEmbedding> };

export interface RerankProvider {
  readonly name: string;
  rerank(input: { query: string; documents: string[]; topK: number }): Promise<Array<{ index: number; score: number }>>;
}

export interface SemanticMemoryRecord {
  id: string;
  botId: string;
  channelId: string;
  userId: string;
  scope: MemoryScope;
  text: string;
  user: ChatMessage;
  assistant: ChatMessage;
  createdAt: number;
  /**
   * Optional derived index. `text` and messages remain the source of truth.
   * The vector is only comparable under the fingerprint it was produced
   * with — provider id + model + dimension — and only while
   * `embeddingTextHash` still matches `text`; anything else is stale and
   * rebuilt by indexing, never mixed into a similarity computation.
   */
  vector?: number[];
  embeddingModel?: string;
  embeddingProviderId?: string;
  embeddingDimension?: number;
  embeddingTextHash?: string;
  tombstone?: { at: number; reason?: string; reviewer?: string };
}

export interface SemanticMemoryOptions {
  storage: Storage;
  logger: Logger;
  embedding?: MemoryEmbeddingSource;
  reranker?: RerankProvider;
  recallLimit?: number;
  candidateLimit?: number;
  embeddingBatchSize?: number;
  /** Per-call embedding timeout guard; the provider may enforce its own too. */
  embeddingTimeoutMs?: number;
  /** Cosine floor for a vector hit to contribute to fusion. Default 0.2. */
  minVectorScore?: number;
  scopeForExchange?: (input: Parameters<MemoryAdapter['remember']>[0]) => MemoryScope;
  allowedScopes?: (input: Parameters<MemoryAdapter['recall']>[0]) => readonly MemoryScope[];
  /** Maps a channel to an authorization domain such as `dm:<id>` or `guild:<id>`. */
  channelDomain?: (channelId: string) => string;
  /** Injectable monotonic clock for deterministic tests and clustered nodes. */
  now?: () => number;
}

/** Outcome of the most recent recall, so degradation is never silent. */
export interface MemoryRecallReport {
  mode: 'hybrid' | 'keyword';
  /** Present iff mode is keyword because vectors could not be used. */
  degradedReason?: string;
  providerId?: string;
  model?: string;
  dimension?: number;
  /** Candidate records considered (after scope/domain filtering). */
  candidates: number;
  /** Stored vectors actually compared against the query. */
  vectorsScanned: number;
}

export interface MemoryIndexReport {
  mode: 'indexed' | 'keyword-only';
  /** Present iff indexing could not (fully) run; records stay keyword-only. */
  degradedReason?: string;
  providerId?: string;
  model?: string;
  dimension: number | null;
  /** Non-tombstoned records examined (bounded by the per-call cap). */
  scanned: number;
  /** Records embedded (or re-embedded) by this call. */
  indexed: number;
  /** Records already carrying a fresh vector under this fingerprint. */
  skipped: number;
  /** True when more records exist than the per-call cap examined. */
  truncated: boolean;
}

/** Hard cap on records examined per indexMissing call. */
export const MAX_MEMORY_INDEX_RECORDS = 5_000;
/** Hard cap on recall candidates (and therefore vectors scanned). */
export const MAX_MEMORY_CANDIDATES = 1_000;
const RRF_K = 60;
const DEFAULT_EMBEDDING_TIMEOUT_MS = 20_000;
const DEFAULT_MIN_VECTOR_SCORE = 0.2;

const PREFIX = 'semantic-memory:';
const ALL_SCOPES: readonly MemoryScope[] = ['private', 'relationship', 'shared'];

function words(value: string): Set<string> {
  return new Set(value.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

function keywordScore(query: string, text: string): number {
  const queryWords = words(query);
  if (queryWords.size === 0) return 0;
  const textWords = words(text);
  let matches = 0;
  for (const word of queryWords) if (textWords.has(word)) matches += 1;
  return matches / queryWords.size;
}

function cosine(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let index = 0; index < a.length; index += 1) {
    dot += a[index]! * b[index]!;
    aa += a[index]! ** 2;
    bb += b[index]! ** 2;
  }
  return aa === 0 || bb === 0 ? 0 : dot / Math.sqrt(aa * bb);
}

function chunks<T>(items: T[], size: number): T[][] {
  const output: T[][] = [];
  for (let index = 0; index < items.length; index += size) output.push(items.slice(index, index + size));
  return output;
}

function textHash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Storage-backed memory with optional semantic indexes.
 *
 * Records are persisted before any embedding request. Vectors are disposable
 * derived data: an unavailable provider never loses or hides the source text.
 *
 * Indexing happens at write time (remember) and on explicit admin request
 * (indexMissing) — never on the chat recall path, which only compares
 * vectors already persisted and fuses them with keyword ranks via RRF.
 * When no provider resolves, the call fails, dimensions disagree, or no
 * usable vectors exist, recall is keyword-only and says so in the log and
 * in {@link SemanticMemoryAdapter.recallReport}; vector search is never
 * pretended.
 */
export class SemanticMemoryAdapter implements MemoryAdapter {
  readonly name = 'semantic';
  readonly #storage: Storage;
  readonly #logger: Logger;
  readonly #embedding?: MemoryEmbeddingSource;
  readonly #reranker?: RerankProvider;
  readonly #recallLimit: number;
  readonly #candidateLimit: number;
  readonly #embeddingBatchSize: number;
  readonly #embeddingTimeoutMs: number;
  readonly #minVectorScore: number;
  readonly #scopeForExchange: NonNullable<SemanticMemoryOptions['scopeForExchange']>;
  readonly #allowedScopes: NonNullable<SemanticMemoryOptions['allowedScopes']>;
  readonly #crossChannelScopeAuthorized: boolean;
  readonly #channelDomain: NonNullable<SemanticMemoryOptions['channelDomain']>;
  readonly #now: () => number;
  #lastRecallReport?: MemoryRecallReport;

  constructor(options: SemanticMemoryOptions) {
    this.#storage = options.storage;
    this.#logger = options.logger.child({ component: 'semantic-memory' });
    this.#embedding = options.embedding;
    this.#reranker = options.reranker;
    this.#recallLimit = Math.max(1, options.recallLimit ?? 5);
    this.#candidateLimit = Math.min(
      MAX_MEMORY_CANDIDATES,
      Math.max(this.#recallLimit, options.candidateLimit ?? 30),
    );
    this.#embeddingBatchSize = Math.max(1, Math.min(128, options.embeddingBatchSize ?? 16));
    this.#embeddingTimeoutMs = Math.max(1, options.embeddingTimeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS);
    this.#minVectorScore = options.minVectorScore ?? DEFAULT_MIN_VECTOR_SCORE;
    this.#scopeForExchange = options.scopeForExchange ?? (() => 'private');
    this.#allowedScopes = options.allowedScopes ?? (() => ALL_SCOPES);
    this.#crossChannelScopeAuthorized = options.allowedScopes !== undefined;
    this.#channelDomain = options.channelDomain ?? ((channelId) => `channel:${channelId}`);
    this.#now = options.now ?? Date.now;
  }

  /** Report of the most recent recall (mode + explicit degradation). */
  recallReport(): MemoryRecallReport | undefined {
    return this.#lastRecallReport;
  }

  async remember(input: Parameters<MemoryAdapter['remember']>[0]): Promise<void> {
    const createdAt = this.#now();
    const id = `${createdAt}-${Math.random().toString(36).slice(2, 10)}`;
    const record: SemanticMemoryRecord = {
      id,
      botId: input.botId,
      channelId: input.channelId,
      userId: input.userId,
      scope: this.#scopeForExchange(input),
      text: `User: ${input.user.content}\nAssistant: ${input.assistant.content}`,
      user: input.user,
      assistant: input.assistant,
      createdAt,
    };
    const key = this.#key(record);

    if (input.user.sourceMessageId !== undefined) {
      const deleted = await this.#storage.query<SemanticMemoryRecord>({ prefix: `${PREFIX}${input.botId}:`, limit: 5000 });
      if (deleted.some(({ value }) => value.user?.sourceMessageId === input.user.sourceMessageId && value.user?.sourcePlatform === input.user.sourcePlatform && value.tombstone)) return;
    }

    // Source text is durable before optional indexing starts.
    await this.#storage.save(key, record);
    if (!this.#embedding) return;

    try {
      const resolved = await this.#resolveEmbedding();
      const [vector] = await this.#embed(resolved, [record.text]);
      if (!vector?.length) throw new Error('embedding provider returned no vector');
      const latest = await this.#storage.get<SemanticMemoryRecord>(key);
      if (latest && !latest.tombstone && latest.text === record.text) {
        await this.#storage.save(key, { ...latest, ...this.#fingerprint(resolved, record.text, vector) });
      }
    } catch (error) {
      this.#logger.warn({ err: error, key }, 'memory saved without embedding; keyword recall only for this record');
    }
  }

  /**
   * Backfill/rebuild vectors for one bot's records (admin surface; the
   * chat path never calls this). Bounded scan and batches; stale means
   * missing vector or provider/model/text-hash fingerprint mismatch.
   * Provider problems return an explicit keyword-only report instead of
   * throwing, so the admin response can state the degradation verbatim.
   */
  async indexMissing(options: {
    botId: string;
    userId?: string;
    limit?: number;
  }): Promise<MemoryIndexReport> {
    const cap = Math.max(1, Math.min(MAX_MEMORY_INDEX_RECORDS, options.limit ?? MAX_MEMORY_INDEX_RECORDS));
    const base: MemoryIndexReport = {
      mode: 'keyword-only', dimension: null, scanned: 0, indexed: 0, skipped: 0, truncated: false,
    };
    if (!this.#embedding) {
      return { ...base, degradedReason: 'no embedding provider configured for semantic memory; records remain keyword-only' };
    }
    let resolved: ResolvedMemoryEmbedding;
    try {
      resolved = await this.#resolveEmbedding();
    } catch (error) {
      const degradedReason = `embedding provider unavailable, nothing indexed: ${errorMessage(error)}`;
      this.#logger.warn({ err: error, botId: options.botId }, 'semantic memory indexing degraded to keyword-only');
      return { ...base, degradedReason };
    }
    const report: MemoryIndexReport = {
      ...base, mode: 'indexed', providerId: resolved.providerId, model: resolved.model,
    };
    try {
      const prefix = options.userId
        ? `${PREFIX}${options.botId}:${options.userId}:`
        : `${PREFIX}${options.botId}:`;
      const rows = await this.#storage.query<SemanticMemoryRecord>({ prefix, limit: cap + 1 });
      report.truncated = rows.length > cap;
      const stale: Array<StoredRecord<SemanticMemoryRecord> & { hash: string }> = [];
      for (const row of rows.slice(0, cap)) {
        if (row.value.tombstone) continue;
        report.scanned += 1;
        const hash = textHash(row.value.text);
        if (this.#isFresh(row.value, resolved, hash)) {
          report.skipped += 1;
          report.dimension ??= row.value.embeddingDimension!;
        } else {
          stale.push({ ...row, hash });
        }
      }
      for (const batch of chunks(stale, this.#embeddingBatchSize)) {
        const vectors = await this.#embed(resolved, batch.map(({ value }) => value.text));
        if (vectors.length !== batch.length) {
          throw new Error(`embedding provider returned ${vectors.length} vectors for ${batch.length} records`);
        }
        for (let index = 0; index < batch.length; index += 1) {
          const vector = vectors[index]!;
          if (!vector.length) throw new Error('embedding provider returned an empty vector');
          if (report.dimension === null) report.dimension = vector.length;
          else if (vector.length !== report.dimension) {
            throw new Error(
              `embedding dimension changed mid-index (${report.dimension} -> ${vector.length}); refusing to mix vector spaces`,
            );
          }
        }
        for (let index = 0; index < batch.length; index += 1) {
          const stored = batch[index]!;
          // Re-read before writing so a concurrent delete/edit is never
          // resurrected or stamped with a vector for different text.
          const latest = await this.#storage.get<SemanticMemoryRecord>(stored.key);
          if (!latest || latest.tombstone || textHash(latest.text) !== stored.hash) continue;
          await this.#storage.save(stored.key, {
            ...latest,
            ...this.#fingerprint(resolved, latest.text, vectors[index]!),
          });
          report.indexed += 1;
        }
      }
      return report;
    } catch (error) {
      const degradedReason = `embedding indexing failed after ${report.indexed} record(s), the rest remain keyword-only: ${errorMessage(error)}`;
      this.#logger.warn({ err: error, botId: options.botId, indexed: report.indexed }, 'semantic memory indexing degraded');
      return { ...report, mode: 'keyword-only', degradedReason };
    }
  }

  async recall(input: Parameters<MemoryAdapter['recall']>[0]): Promise<ChatMessage[]> {
    const allowed = new Set(this.#allowedScopes(input));
    const records = await this.#storage.query<SemanticMemoryRecord>({
      prefix: `${PREFIX}${input.botId}:`,
      limit: this.#candidateLimit * 4,
    });
    const targetDomain = this.#channelDomain(input.channelId);
    const visible = records
      .filter(({ value }) => {
        if (value.tombstone || value.userId !== input.userId || !allowed.has(value.scope)) return false;
        if (value.channelId === input.channelId) return true;
        if (value.scope !== 'shared' || !this.#crossChannelScopeAuthorized) return false;
        return this.#channelDomain(value.channelId) === targetDomain;
      })
      .sort((a, b) => b.value.createdAt - a.value.createdAt)
      .slice(0, this.#candidateLimit);

    if (visible.length === 0) {
      this.#lastRecallReport = { mode: 'keyword', candidates: 0, vectorsScanned: 0 };
      return [];
    }
    const ranked = await this.#rank(input.query, visible);
    return ranked.slice(0, this.#recallLimit).map(({ value }) => ({
      role: 'system',
      content: `[Recalled ${value.scope} memory]\n${value.text}`,
      createdAt: value.createdAt,
    }));
  }

  async #rank(query: string, records: StoredRecord<SemanticMemoryRecord>[]): Promise<StoredRecord<SemanticMemoryRecord>[]> {
    const keywordRanked = this.#keywordCandidates(query, records);
    let candidates: StoredRecord<SemanticMemoryRecord>[] = keywordRanked;

    if (!this.#embedding) {
      this.#lastRecallReport = {
        mode: 'keyword',
        degradedReason: 'no embedding provider configured for semantic memory; keyword recall only',
        candidates: records.length,
        vectorsScanned: 0,
      };
    } else {
      candidates = await this.#hybridCandidates(query, records, keywordRanked);
    }

    if (!this.#reranker || candidates.length < 2) return candidates;
    try {
      const order = await this.#reranker.rerank({
        query,
        documents: candidates.map(({ value }) => value.text),
        topK: this.#recallLimit,
      });
      const valid = order.filter(({ index }) => Number.isInteger(index) && index >= 0 && index < candidates.length);
      return valid.length > 0 ? valid.map(({ index }) => candidates[index]!) : candidates;
    } catch (error) {
      this.#logger.warn({ err: error }, 'memory rerank failed; keeping fused order');
      return candidates;
    }
  }

  /**
   * Keyword + vector reciprocal-rank fusion over already-persisted
   * vectors. Never embeds record text and never writes: missing/stale
   * vectors are an indexing concern (remember / indexMissing), so a chat
   * turn pays at most one query embedding.
   */
  async #hybridCandidates(
    query: string,
    records: StoredRecord<SemanticMemoryRecord>[],
    keywordRanked: Array<StoredRecord<SemanticMemoryRecord> & { keywordScore: number }>,
  ): Promise<StoredRecord<SemanticMemoryRecord>[]> {
    const degrade = (
      degradedReason: string,
      extra: Partial<MemoryRecallReport> = {},
    ): StoredRecord<SemanticMemoryRecord>[] => {
      this.#lastRecallReport = {
        mode: 'keyword', degradedReason, candidates: records.length, vectorsScanned: 0, ...extra,
      };
      this.#logger.warn({ degradedReason }, 'semantic memory recall degraded to keyword-only');
      return keywordRanked;
    };

    let resolved: ResolvedMemoryEmbedding;
    try {
      resolved = await this.#resolveEmbedding();
    } catch (error) {
      return degrade(`embedding provider unavailable, keyword recall only: ${errorMessage(error)}`);
    }
    const identity = { providerId: resolved.providerId, model: resolved.model };

    // Only vectors produced under the current fingerprint for the current
    // text may be compared; everything else is stale, not "close enough".
    const usable: Array<StoredRecord<SemanticMemoryRecord>> = [];
    let dimensionMismatched = 0;
    for (const record of records) {
      const value = record.value;
      if (!value.vector?.length) continue;
      if (value.embeddingProviderId !== resolved.providerId || value.embeddingModel !== resolved.model) continue;
      if (value.embeddingTextHash !== textHash(value.text)) continue;
      if (value.embeddingDimension !== value.vector.length) {
        dimensionMismatched += 1;
        continue;
      }
      usable.push(record);
    }
    if (usable.length === 0) {
      return degrade(
        dimensionMismatched > 0
          ? `stored vectors for embedding provider "${resolved.providerId}" model "${resolved.model}" carry inconsistent dimensions; re-index required, keyword recall only`
          : `no memory vectors stored for embedding provider "${resolved.providerId}" model "${resolved.model}" yet; index via write/admin to build them, keyword recall only`,
        identity,
      );
    }

    let queryVector: number[] | undefined;
    try {
      [queryVector] = await this.#embed(resolved, [query]);
    } catch (error) {
      return degrade(`embedding query failed, keyword recall only: ${errorMessage(error)}`, identity);
    }
    if (!queryVector?.length) {
      return degrade('embedding provider returned no query vector; keyword recall only', identity);
    }
    const dimension = usable[0]!.value.embeddingDimension!;
    if (queryVector.length !== dimension) {
      return degrade(
        `stored vectors are dimension ${dimension} but model "${resolved.model}" now returns dimension ${queryVector.length}; re-index required, refusing to compare across dimensions`,
        { ...identity, dimension },
      );
    }
    const comparable = usable.filter(({ value }) => value.embeddingDimension === dimension);
    const vectorRanked = comparable
      .map((record) => ({ record, score: cosine(queryVector!, record.value.vector!) }))
      .filter((entry) => entry.score >= this.#minVectorScore)
      .sort((a, b) => b.score - a.score || b.record.value.createdAt - a.record.value.createdAt);
    if (vectorRanked.length === 0) {
      return degrade(
        `no stored vector reached cosine >= ${this.#minVectorScore} for this query (${comparable.length} scanned); keyword recall only`,
        { ...identity, dimension, vectorsScanned: comparable.length },
      );
    }

    const fused = new Map<string, { record: StoredRecord<SemanticMemoryRecord>; score: number }>();
    let keywordRank = 0;
    for (const entry of keywordRanked) {
      if (entry.keywordScore <= 0) continue;
      fused.set(entry.key, { record: entry, score: 1 / (RRF_K + keywordRank + 1) });
      keywordRank += 1;
    }
    vectorRanked.forEach(({ record }, rank) => {
      const contribution = 1 / (RRF_K + rank + 1);
      const existing = fused.get(record.key);
      if (existing) existing.score += contribution;
      else fused.set(record.key, { record, score: contribution });
    });
    const fusedRanked = [...fused.values()]
      .sort((a, b) => b.score - a.score || b.record.value.createdAt - a.record.value.createdAt)
      .map(({ record }) => record);
    // Records neither path ranked keep the historical recency fallback so
    // recall still fills its limit exactly as the keyword-only path did.
    const seen = new Set(fusedRanked.map(({ key }) => key));
    const rest = keywordRanked.filter(({ key }) => !seen.has(key));
    this.#lastRecallReport = {
      mode: 'hybrid',
      ...identity,
      dimension,
      candidates: records.length,
      vectorsScanned: comparable.length,
    };
    return [...fusedRanked, ...rest];
  }

  #keywordCandidates(
    query: string,
    records: StoredRecord<SemanticMemoryRecord>[],
  ): Array<StoredRecord<SemanticMemoryRecord> & { keywordScore: number }> {
    return records
      .map((record) => ({ ...record, keywordScore: keywordScore(query, record.value.text) }))
      .sort((a, b) => b.keywordScore - a.keywordScore || b.value.createdAt - a.value.createdAt);
  }

  #isFresh(value: SemanticMemoryRecord, resolved: ResolvedMemoryEmbedding, hash: string): boolean {
    return Boolean(
      value.vector?.length &&
      value.embeddingProviderId === resolved.providerId &&
      value.embeddingModel === resolved.model &&
      value.embeddingTextHash === hash &&
      value.embeddingDimension === value.vector.length &&
      value.embeddingDimension > 0,
    );
  }

  #fingerprint(
    resolved: ResolvedMemoryEmbedding,
    text: string,
    vector: number[],
  ): Pick<SemanticMemoryRecord, 'vector' | 'embeddingModel' | 'embeddingProviderId' | 'embeddingDimension' | 'embeddingTextHash'> {
    return {
      vector,
      embeddingModel: resolved.model,
      embeddingProviderId: resolved.providerId,
      embeddingDimension: vector.length,
      embeddingTextHash: textHash(text),
    };
  }

  async #resolveEmbedding(): Promise<ResolvedMemoryEmbedding> {
    const source = this.#embedding!;
    if ('resolve' in source) return source.resolve();
    return {
      provider: source,
      providerId: source.providerId ?? source.name,
      model: source.model,
    };
  }

  /** Embed with a timeout guard even for providers without their own. */
  async #embed(resolved: ResolvedMemoryEmbedding, inputs: string[]): Promise<number[][]> {
    const timeoutMs = this.#embeddingTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        resolved.provider.embed(inputs, { timeoutMs }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error(`embedding request timed out after ${timeoutMs}ms`)),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  #key(record: SemanticMemoryRecord): string {
    return `${PREFIX}${record.botId}:${record.userId}:${record.createdAt}:${record.id}`;
  }
}
