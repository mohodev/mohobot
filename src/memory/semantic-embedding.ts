/**
 * Configured-embedding source for semantic memory.
 *
 * Mirrors the knowledge/rerank consumption pattern: nothing resolves
 * until the semantic adapter actually remembers/recalls/indexes, the
 * provider comes from `<DATA_DIR>/config.json` (explicit
 * `embeddingProviderId` memory option wins, then
 * `provider_settings.default_embedding_provider_id`, then the first
 * enabled `embedding` entry — see ai/configured-providers.ts), and
 * secrets resolve from env placeholders inside that resolver and never
 * leave it.
 *
 * Resolution (including failure) is cached briefly so provider changes
 * hot-apply without a bot restart and a missing provider does not cost
 * a config read on every chat turn. A failed resolution throws into the
 * adapter, which degrades to keyword recall explicitly.
 */
import { resolveEmbeddingProvider } from '../knowledge/embedding.js';
import type { Logger } from '../core/logger.js';
import type { MemoryEmbeddingSource, ResolvedMemoryEmbedding } from './semantic-memory.js';

export interface ConfiguredMemoryEmbeddingOptions {
  rootDir: string;
  dataDir?: string;
  env?: Record<string, string | undefined>;
  /** Memory-option `embeddingProviderId`; wins over the capability default. */
  providerId?: string | null;
  /** Test seam; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  logger: Logger;
  /** Resolution cache lifetime. Default 30s, matching knowledge/rerank. */
  cacheMs?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

export function createConfiguredMemoryEmbedding(
  options: ConfiguredMemoryEmbeddingOptions,
): MemoryEmbeddingSource {
  const cacheMs = Math.max(0, options.cacheMs ?? 30_000);
  const now = options.now ?? Date.now;
  let cache: { at: number; resolved?: ResolvedMemoryEmbedding; error?: string } | undefined;
  return {
    async resolve(): Promise<ResolvedMemoryEmbedding> {
      if (!cache || now() - cache.at > cacheMs) {
        try {
          const resolved = await resolveEmbeddingProvider({
            rootDir: options.rootDir,
            dataDir: options.dataDir,
            env: options.env,
            providerId: options.providerId,
            fetchImpl: options.fetchImpl,
            logger: options.logger,
          });
          cache = { at: now(), resolved };
        } catch (error) {
          cache = {
            at: now(),
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }
      if (!cache.resolved) {
        throw new Error(cache.error ?? 'no embedding provider configured');
      }
      return cache.resolved;
    },
  };
}
