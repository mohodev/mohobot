import { describe, expect, it, vi } from 'vitest';

vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import { routes as webhookRoutes } from './webhooks.js';

type Rec = Record<string, any>;

function finder(routes: unknown) {
  return (method: string, pathName: string): Rec => {
    const found = (routes as Rec[]).find((r) => r.method === method && r.path === pathName);
    if (!found) throw new Error(`route not registered: ${method} ${pathName}`);
    return found;
  };
}

async function call(routes: unknown, method: string, pathName: string, ctx: Rec): Promise<Rec> {
  return finder(routes)(method, pathName).handler({
    params: {}, query: new URLSearchParams(), body: {}, ...ctx,
  });
}

describe('v1 webhooks domain', () => {
  it('registers both public routes as degraded without permission', () => {
    const table = (webhookRoutes as unknown as Rec[]).map(
      (r) => `${r.method} ${r.path} ${r.permission ?? '-'} ${r.risk} ${r.confirmation} ${r.auth} ${r.status}`,
    ).sort();
    expect(table).toEqual([
      'GET /api/v1/webhooks/platforms/{webhook_uuid} - read false public degraded',
      'POST /api/v1/webhooks/platforms/{webhook_uuid} - reversible false public degraded',
    ]);
  });

  it('verify never echoes a challenge and receive never accepts', async () => {
    const uuid = '123e4567-e89b-12d3-a456-426614174000';
    const verify = await call(webhookRoutes, 'GET', '/api/v1/webhooks/platforms/{webhook_uuid}', {
      deps: {}, params: { webhook_uuid: uuid },
      query: new URLSearchParams({ 'hub.challenge': 'challenge-value' }),
    });
    expect(verify.status).toBe(404);
    expect(JSON.stringify(verify.body)).not.toContain('challenge-value');
    expect(verify.body.data).toMatchObject({ degraded: true, accepted: false });

    const receive = await call(webhookRoutes, 'POST', '/api/v1/webhooks/platforms/{webhook_uuid}', {
      deps: {}, params: { webhook_uuid: uuid }, body: { event: 'message' },
    });
    expect(receive.status).toBe(404);
    expect(receive.body.data.accepted).toBe(false);

    const malformed = await call(webhookRoutes, 'POST', '/api/v1/webhooks/platforms/{webhook_uuid}', {
      deps: {}, params: { webhook_uuid: 'not-a-uuid' }, body: {},
    });
    expect(malformed.status).toBe(400);
  });
});
