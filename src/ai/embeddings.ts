import type { Logger } from '../core/logger.js';
import { runtimeMetrics } from '../core/runtime-metrics.js';

export interface EmbeddingProvider {
  readonly name: string;
  readonly model: string;
  embed(input: string | string[], options?: { timeoutMs?: number }): Promise<number[][]>;
}

export interface EmbeddingConfig {
  baseUrl: string;
  apiKey?: string;
  model: string;
  timeoutMs?: number;
  /** Test seam; defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

interface EmbeddingResponseItem {
  embedding?: unknown;
  index?: unknown;
}

/**
 * OpenAI-compatible embeddings client (`POST {baseUrl}/embeddings`).
 *
 * Mirrors the rerank client (src/ai/rerank.ts): provider errors and
 * malformed responses propagate so the caller owns the explicit
 * degradation path. A response is only accepted when it carries exactly
 * one finite, same-dimension vector per input — a short, duplicated, or
 * dimension-mismatched payload must never be silently paired with the
 * wrong chunk. The API key is only ever sent as the Authorization header;
 * it never reaches logs or error messages.
 */
export class OpenAIEmbeddingProvider implements EmbeddingProvider {
  readonly name = 'openai-compatible-embedding';
  readonly #config: EmbeddingConfig;
  readonly #logger: Logger;

  constructor(config: EmbeddingConfig, logger: Logger) {
    this.#config = config;
    this.#logger = logger.child({ component: 'embedding', model: config.model });
  }

  get model(): string {
    return this.#config.model;
  }

  async embed(input: string | string[], options: { timeoutMs?: number } = {}): Promise<number[][]> {
    const inputs = Array.isArray(input) ? input : [input];
    if (inputs.length === 0 || inputs.some((text) => typeof text !== 'string' || text.trim() === '')) {
      throw new Error('embedding input must be a non-empty string or list of non-empty strings');
    }
    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? this.#config.timeoutMs ?? 20_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const started = Date.now();
    try {
      const fetchImpl = this.#config.fetchImpl ?? fetch;
      const response = await fetchImpl(`${this.#config.baseUrl.replace(/\/+$/, '')}/embeddings`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.#config.apiKey ? { authorization: `Bearer ${this.#config.apiKey}` } : {}),
        },
        body: JSON.stringify({ model: this.#config.model, input: inputs }),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`embedding request failed: HTTP ${response.status}`);
      }
      const payload = (await response.json()) as { data?: unknown };
      if (!Array.isArray(payload.data)) {
        throw new Error('embedding response is missing data');
      }
      if (payload.data.length !== inputs.length) {
        throw new Error(
          `embedding response has ${payload.data.length} vectors for ${inputs.length} inputs`,
        );
      }
      const seen = new Set<number>();
      const vectors: number[][] = new Array(inputs.length);
      let dimension = 0;
      payload.data.forEach((value, position) => {
        if (!value || typeof value !== 'object') {
          throw new Error(`embedding result ${position} is not an object`);
        }
        const item = value as EmbeddingResponseItem;
        const index = item.index === undefined ? position : item.index;
        if (!Number.isInteger(index) || (index as number) < 0 || (index as number) >= inputs.length) {
          throw new Error(`embedding result ${position} has an invalid index`);
        }
        if (seen.has(index as number)) {
          throw new Error(`embedding response contains duplicate index ${index}`);
        }
        seen.add(index as number);
        const vector = item.embedding;
        if (
          !Array.isArray(vector) ||
          vector.length === 0 ||
          vector.some((v) => typeof v !== 'number' || !Number.isFinite(v))
        ) {
          throw new Error(`embedding result ${position} has an invalid vector`);
        }
        if (dimension === 0) dimension = vector.length;
        else if (vector.length !== dimension) {
          throw new Error(
            `embedding response mixes dimensions ${dimension} and ${vector.length}`,
          );
        }
        vectors[index as number] = vector as number[];
      });
      runtimeMetrics.embedding.record(Date.now() - started, true);
      return vectors;
    } catch (error) {
      runtimeMetrics.embedding.record(Date.now() - started, false);
      this.#logger.debug({ err: error }, 'embedding request failed');
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i]! * b[i]!;
    aa += a[i]! ** 2;
    bb += b[i]! ** 2;
  }
  return aa === 0 || bb === 0 ? 0 : dot / Math.sqrt(aa * bb);
}

export interface SemanticItem<T> {
  id: string;
  text: string;
  value: T;
  vector?: number[];
}

export async function semanticTopK<T>(
  provider: EmbeddingProvider,
  query: string,
  items: SemanticItem<T>[],
  k = 5,
): Promise<Array<SemanticItem<T> & { score: number }>> {
  if (!items.length) return [];
  const queryVector = (await provider.embed(query))[0]!;
  const missing = items.filter((item) => !item.vector);
  if (missing.length) {
    const vectors = await provider.embed(missing.map((item) => item.text));
    if (vectors.length !== missing.length) {
      throw new Error(
        `embedding provider returned ${vectors.length} vectors for ${missing.length} inputs`,
      );
    }
    missing.forEach((item, index) => {
      item.vector = vectors[index];
    });
  }
  return items
    .map((item) => ({ ...item, score: cosineSimilarity(queryVector, item.vector!) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, k);
}
