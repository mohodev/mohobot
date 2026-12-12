import { describe, expect, it, vi } from 'vitest';

// Route metadata must stay literal for the generators; defineRoute is
// identity here so the handler can be invoked directly (same pattern
// as skills.test.ts / misc.test.ts).
vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import { routes } from './legacy.js';

describe('legacy v1 aliases', () => {
  it('registers only the POST providers/enabled alias as unsupported', () => {
    expect(routes).toHaveLength(1);
    expect(routes[0]).toMatchObject({
      method: 'POST',
      path: '/api/v1/providers/enabled',
      action: 'v1.providers.set-enabled.post',
      status: 'unsupported',
      confirmation: true,
    });
  });

  it('fails closed with a 409 pointing at the real PATCH route', async () => {
    const handler = (routes[0] as unknown as { handler: (ctx: unknown) => Promise<unknown> }).handler;
    await expect(handler({})).rejects.toMatchObject({
      status: 409,
      message: 'POST /api/v1/providers/enabled is not supported; use PATCH /api/v1/providers/enabled',
    });
  });
});
