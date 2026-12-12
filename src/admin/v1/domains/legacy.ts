/**
 * Legacy /api/v1 aliases no domain package has taken over.
 *
 * The original 46 pre-framework shape-fallback branches (astrbot-v1.ts,
 * deleted in the legacy-cleanup package) were replaced one-for-one by
 * the auth/bots/stats/logs/personas/providers domains during
 * integration; only this one non-SDK alias remains. It is retained
 * deliberately as an explicit unsupported route (ratchet entry intact)
 * instead of silently 404ing: the AstrBot SDK only ever calls
 * `PATCH /api/v1/providers/enabled` (dashboard/src/api/v1.ts
 * setEnabled -> setProviderEnabledById), which the providers domain
 * serves for real, so this POST variant has no frontend caller and a
 * true-domain equivalent. Removing the route outright (registry
 * 392 -> 391, ratchet 34 -> 33) additionally requires regenerating
 * the domain barrel, degraded ratchet and docs/openapi.yaml, which
 * the coordinator owns at integration time.
 */
import { HttpError } from '../../api-errors.js';
import { defineRoute, type V1Route } from '../registry.js';

async function legacyProviderEnabledPost(): Promise<never> {
  throw new HttpError(
    409,
    'POST /api/v1/providers/enabled is not supported; use PATCH /api/v1/providers/enabled',
  );
}

export const routes: V1Route[] = [
  defineRoute({ method: 'POST', path: '/api/v1/providers/enabled', action: 'v1.providers.set-enabled.post', permission: 'providers.write', risk: 'impact', confirmation: true, auth: 'session', status: 'unsupported', transport: 'json', handler: legacyProviderEnabledPost }),
];
