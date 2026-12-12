/**
 * Legacy /api/v1 aliases no domain package has taken over.
 *
 * The original 46 pre-framework routes were replaced one-for-one by the
 * auth/bots/stats/logs/personas/providers domains during integration.
 * The last holdout, the non-SDK `POST /api/v1/providers/enabled` alias,
 * moved into the providers domain as a real route sharing the PATCH
 * enable/disable handler (misc-degraded package), so this domain now
 * registers nothing. The empty export stays until the coordinator
 * regenerates the barrel without it.
 */
import type { V1Route } from '../registry.js';

export const routes: V1Route[] = [];
