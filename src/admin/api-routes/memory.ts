import type { ApiResult } from '../api-types.js';
import type { AdminApiRouteContext, AdminApiRouteRequest } from '../api-router.js';
import { HttpError } from '../api-errors.js';
import { SemanticMemoryAdapter } from '../../memory/semantic-memory.js';
import { createConfiguredMemoryEmbedding } from '../../memory/semantic-embedding.js';

/**
 * Retained deprecated semantic-index backfill: the one memory
 * governance operation with no `/api/v1/moho/memory/*` equivalent yet.
 * The rest of the legacy memory surface was retired to v1.
 */
export async function handleMemoryRoutes(ctx: AdminApiRouteContext, route: AdminApiRouteRequest): Promise<ApiResult | undefined> {
  const { method, pathname, input } = route;
  if (method === 'POST' && pathname === '/api/memory/semantic/index') {
    const botId = String(input.botId ?? '');
    if (!botId) throw new HttpError(400, 'botId required');
    if (input.userId !== undefined && (typeof input.userId !== 'string' || !input.userId)) throw new HttpError(400, 'userId must be a non-empty string');
    if (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || (input.limit as number) < 1 || (input.limit as number) > 5000)) throw new HttpError(400, 'limit must be an integer between 1 and 5000');
    if (input.embeddingProviderId !== undefined && (typeof input.embeddingProviderId !== 'string' || !input.embeddingProviderId)) throw new HttpError(400, 'embeddingProviderId must be a non-empty string');
    // Backfill/rebuild derived vectors from the configured embedding
    // provider. Failure never fails the request or hides records: the
    // report states keyword-only degradation explicitly.
    const adapter = new SemanticMemoryAdapter({ storage: ctx.deps.opts.storage, logger: ctx.deps.opts.logger, embedding: createConfiguredMemoryEmbedding({ rootDir: ctx.deps.opts.rootDir, dataDir: ctx.deps.dataDir, providerId: input.embeddingProviderId as string | undefined, logger: ctx.deps.opts.logger }) });
    const index = await adapter.indexMissing({ botId, userId: input.userId as string | undefined, limit: input.limit as number | undefined });
    return ctx.ok({ index });
  }
  return undefined;
}
