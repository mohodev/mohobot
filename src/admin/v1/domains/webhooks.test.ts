import { createHmac } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../registry.js', () => ({ defineRoute: (route: unknown) => route }));

import {
  buildWebhookDeliveryHeaders,
  routes as webhookRoutes,
  signHubSignature,
  signWebhookPayload,
} from './webhooks.js';
import { WebhooksStore } from './webhooks-store.js';

type Rec = Record<string, any>;

const UUID = '123e4567-e89b-12d3-a456-426614174000';
const UNKNOWN_UUID = '123e4567-e89b-12d3-a456-426614174999';
const SECRET = 'test-webhook-secret-0123456789';
const VERIFY_TOKEN = 'test-verify-token-0123456789';

let dataDir = '';

function finder(method: string, pathName: string): Rec {
  const found = (webhookRoutes as unknown as Rec[]).find((r) => r.method === method && r.path === pathName);
  if (!found) throw new Error(`route not registered: ${method} ${pathName}`);
  return found;
}

async function call(method: string, ctx: Rec): Promise<Rec> {
  return finder(method, '/api/v1/webhooks/platforms/{webhook_uuid}').handler({
    params: { webhook_uuid: UUID },
    query: new URLSearchParams(),
    body: {},
    headers: {},
    deps: {},
    ...ctx,
  });
}

function signedHeaders(body: unknown, opts: { secret?: string; timestamp?: number; eventId?: string } = {}): Rec {
  const timestamp = opts.timestamp ?? Math.floor(Date.now() / 1000);
  return {
    'x-moho-webhook-timestamp': String(timestamp),
    'x-moho-webhook-signature': `sha256=${signWebhookPayload(opts.secret ?? SECRET, timestamp, body)}`,
    ...(opts.eventId ? { 'x-moho-webhook-id': opts.eventId } : {}),
  };
}

function baseDeps(extra: Rec = {}): Rec {
  return {
    dataDir,
    webhookEnv: { TEST_WEBHOOK_SECRET: SECRET, TEST_VERIFY_TOKEN: VERIFY_TOKEN },
    ...extra,
  };
}

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moho-webhooks-'));
  await fs.mkdir(path.join(dataDir, 'config', 'bots'), { recursive: true });
  await fs.writeFile(path.join(dataDir, 'config', 'bots', 'main.yaml'), [
    'id: main',
    'adapter: discord',
    'webhook:',
    `  uuid: ${UUID}`,
    '  secretEnv: TEST_WEBHOOK_SECRET',
    '  verifyTokenEnv: TEST_VERIFY_TOKEN',
    '',
  ].join('\n'));
});

afterEach(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});

describe('v1 webhooks domain', () => {
  it('registers both public routes as real without permission', () => {
    const table = (webhookRoutes as unknown as Rec[]).map(
      (r) => `${r.method} ${r.path} ${r.permission ?? '-'} ${r.risk} ${r.confirmation} ${r.auth} ${r.status}`,
    ).sort();
    expect(table).toEqual([
      'GET /api/v1/webhooks/platforms/{webhook_uuid} - read false public real',
      'POST /api/v1/webhooks/platforms/{webhook_uuid} - reversible false public real',
    ]);
  });

  it('rejects malformed and unknown uuids without accepting', async () => {
    const malformed = await call('POST', { deps: baseDeps(), params: { webhook_uuid: 'not-a-uuid' } });
    expect(malformed.status).toBe(400);
    const body = { type: 'message', content: 'hi' };
    const unknown = await call('POST', {
      deps: baseDeps(), params: { webhook_uuid: UNKNOWN_UUID }, body, headers: signedHeaders(body),
    });
    expect(unknown.status).toBe(404);
    expect(unknown.body.data.accepted).toBe(false);
  });

  it('refuses unsigned traffic when the secret env is not configured', async () => {
    const body = { type: 'message', content: 'hi' };
    const res = await call('POST', {
      deps: baseDeps({ webhookEnv: {} }), body, headers: signedHeaders(body),
    });
    expect(res.status).toBe(503);
    expect(res.body.data.code).toBe('webhook_secret_unconfigured');
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
  });

  it('rejects bad signatures and stale timestamps with 401', async () => {
    const body = { type: 'message', content: 'hi' };
    const badSig = await call('POST', {
      deps: baseDeps(), body, headers: signedHeaders(body, { secret: 'wrong-secret-0123456789abcd' }),
    });
    expect(badSig.status).toBe(401);
    expect(badSig.body.data.code).toBe('signature_mismatch');

    const stale = await call('POST', {
      deps: baseDeps(), body,
      headers: signedHeaders(body, { timestamp: Math.floor(Date.now() / 1000) - 3600 }),
    });
    expect(stale.status).toBe(401);
    expect(stale.body.data.code).toBe('stale_timestamp');

    const missing = await call('POST', { deps: baseDeps(), body, headers: {} });
    expect(missing.status).toBe(401);
  });

  it('delivers a signed message into the bound bot pipeline and logs the event', async () => {
    const seen: Rec[] = [];
    const runner = vi.fn(async (botId: string, message: Rec) => {
      seen.push({ botId, message });
      return { outcome: 'replied', reply: 'pong' };
    });
    const body = {
      type: 'message',
      message: { content: 'ping', author: { id: 'u1', name: 'Alice' }, channel: { id: 'c1' } },
    };
    const res = await call('POST', {
      deps: baseDeps({ webhookRunner: runner }), body, headers: signedHeaders(body, { eventId: 'evt-1' }),
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ accepted: true, duplicate: false, outcome: 'replied', reply: 'pong' });
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(seen[0]!.botId).toBe('main');
    expect(seen[0]!.message).toMatchObject({
      platform: 'webhook',
      botId: 'main',
      content: 'ping',
      mentionsBot: true,
      author: { id: `webhook:${UUID}:u1`, username: 'Alice', bot: false },
      channel: { id: `webhook:${UUID}:c1`, dm: false },
    });
    expect(seen[0]!.message.author.isBotManager).toBeUndefined();

    const store = new WebhooksStore({ dataDir });
    const events = store.recentEvents(UUID);
    store.close();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ eventKey: 'evt-1', eventType: 'message', status: 'accepted' });
    expect(JSON.stringify(events)).not.toContain('ping');
  });

  it('deduplicates replayed event ids without re-entering the pipeline', async () => {
    const runner = vi.fn(async () => ({ outcome: 'replied', reply: 'pong' }));
    const body = { type: 'message', content: 'ping', author_id: 'u1' };
    const headers = signedHeaders(body, { eventId: 'evt-dup' });
    const first = await call('POST', { deps: baseDeps({ webhookRunner: runner }), body, headers });
    expect(first.body.data.accepted).toBe(true);
    const second = await call('POST', { deps: baseDeps({ webhookRunner: runner }), body, headers });
    expect(second.status).toBe(200);
    expect(second.body.data).toMatchObject({ accepted: false, duplicate: true });
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('records non-message events honestly without touching the pipeline', async () => {
    const runner = vi.fn(async () => ({ outcome: 'replied' }));
    const body = { type: 'platform.ping', data: { ok: true } };
    const res = await call('POST', {
      deps: baseDeps({ webhookRunner: runner }), body, headers: signedHeaders(body, { eventId: 'evt-ping' }),
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ accepted: true, recorded: true, pipeline: 'skipped_no_message' });
    expect(runner).not.toHaveBeenCalled();
  });

  it('fails explicitly without a runner and lets the same event retry succeed', async () => {
    const body = { type: 'message', content: 'ping', author_id: 'u1' };
    const headers = signedHeaders(body, { eventId: 'evt-retry' });
    const failed = await call('POST', { deps: baseDeps(), body, headers });
    expect(failed.status).toBe(503);
    expect(failed.body.data.code).toBe('webhook_pipeline_unavailable');

    const runner = vi.fn(async () => ({ outcome: 'replied', reply: 'pong' }));
    const retried = await call('POST', { deps: baseDeps({ webhookRunner: runner }), body, headers });
    expect(retried.status).toBe(200);
    expect(retried.body.data.accepted).toBe(true);
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('rejects oversize payloads with 413', async () => {
    const body = { type: 'message', content: 'x'.repeat(300_000) };
    const res = await call('POST', { deps: baseDeps(), body, headers: signedHeaders(body) });
    expect(res.status).toBe(413);
    expect(res.body.data.code).toBe('payload_too_large');
  });

  it('rate limits the public surface per webhook', async () => {
    const body = { type: 'platform.ping' };
    const deps = baseDeps({ webhookRateLimit: { max: 2, windowMs: 60_000 } });
    const headers = signedHeaders(body);
    await call('POST', { deps, body, headers: { ...headers, 'x-moho-webhook-id': 'rl-1' } });
    await call('POST', { deps, body, headers: { ...headers, 'x-moho-webhook-id': 'rl-2' } });
    const limited = await call('POST', { deps, body, headers: { ...headers, 'x-moho-webhook-id': 'rl-3' } });
    expect(limited.status).toBe(429);
  });

  it('echoes hub.challenge only for a registered webhook with a matching verify token', async () => {
    const query = new URLSearchParams({
      'hub.mode': 'subscribe', 'hub.challenge': 'challenge-value', 'hub.verify_token': VERIFY_TOKEN,
    });
    const okRes = await call('GET', { deps: baseDeps(), query });
    expect(okRes.status).toBe(200);
    expect(okRes.body.data).toMatchObject({ verified: true, challenge: 'challenge-value' });

    const wrong = await call('GET', {
      deps: baseDeps(),
      query: new URLSearchParams({ 'hub.challenge': 'challenge-value', 'hub.verify_token': 'nope-nope-nope-nope' }),
    });
    expect(wrong.status).toBe(401);
    expect(JSON.stringify(wrong.body)).not.toContain('challenge-value');

    const unknown = await call('GET', { deps: baseDeps(), params: { webhook_uuid: UNKNOWN_UUID }, query });
    expect(unknown.status).toBe(404);
    expect(JSON.stringify(unknown.body)).not.toContain('challenge-value');

    const unconfigured = await call('GET', { deps: baseDeps({ webhookEnv: {} }), query });
    expect(unconfigured.status).toBe(503);
    expect(JSON.stringify(unconfigured.body)).not.toContain('challenge-value');
  });
});

describe('standard (GitHub-style) webhook signatures', () => {
  function hubHeader(secret: string, raw: string): string {
    // Independent computation, exactly as GitHub documents it.
    return `sha256=${createHmac('sha256', secret).update(raw, 'utf8').digest('hex')}`;
  }

  it('accepts x-hub-signature-256 over the raw non-canonical body bytes', async () => {
    const runner = vi.fn(async () => ({ outcome: 'replied', reply: 'pong' }));
    // Key order + spacing deliberately non-canonical: only raw-byte
    // verification (as GitHub sends it) can pass this.
    const raw = '{ "content" : "ping", "author_id" : "u1", "type" : "message" }';
    const headers = {
      'x-hub-signature-256': hubHeader(SECRET, raw),
      'x-github-delivery': 'delivery-1',
      'x-github-event': 'message',
    };
    const res = await call('POST', {
      deps: baseDeps({ webhookRunner: runner }),
      body: JSON.parse(raw),
      rawBody: Buffer.from(raw, 'utf8'),
      headers,
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ accepted: true, duplicate: false, outcome: 'replied' });
    expect(runner).toHaveBeenCalledTimes(1);

    // Same delivery id replayed: deduped, pipeline not re-entered.
    const replay = await call('POST', {
      deps: baseDeps({ webhookRunner: runner }),
      body: JSON.parse(raw),
      rawBody: Buffer.from(raw, 'utf8'),
      headers,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.data).toMatchObject({ accepted: false, duplicate: true });
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('rejects a wrong or malformed x-hub-signature-256', async () => {
    const raw = '{"type":"platform.ping"}';
    const wrong = await call('POST', {
      deps: baseDeps(),
      body: JSON.parse(raw),
      rawBody: Buffer.from(raw, 'utf8'),
      headers: { 'x-hub-signature-256': hubHeader('wrong-secret-0123456789abcd', raw) },
    });
    expect(wrong.status).toBe(401);
    expect(wrong.body.data.code).toBe('signature_mismatch');

    for (const malformed of [hubHeader(SECRET, raw).slice('sha256='.length), `sha1=${'a'.repeat(40)}`, 'sha256=xyz']) {
      const res = await call('POST', {
        deps: baseDeps(),
        body: JSON.parse(raw),
        rawBody: Buffer.from(raw, 'utf8'),
        headers: { 'x-hub-signature-256': malformed },
      });
      expect(res.status).toBe(401);
      expect(res.body.data.accepted).toBe(false);
    }
  });

  it('falls back to canonical-json bytes when no raw body is available', async () => {
    const body = { type: 'platform.ping', data: { ok: true } };
    const canonical = '{"data":{"ok":true},"type":"platform.ping"}';
    const res = await call('POST', {
      deps: baseDeps(),
      body,
      headers: { 'x-hub-signature-256': hubHeader(SECRET, canonical), 'x-moho-webhook-id': 'evt-hub-canon' },
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ accepted: true, recorded: true });
  });

  it('still enforces the replay window when a timestamp header is present', async () => {
    const raw = '{"type":"platform.ping"}';
    const res = await call('POST', {
      deps: baseDeps(),
      body: JSON.parse(raw),
      rawBody: Buffer.from(raw, 'utf8'),
      headers: {
        'x-hub-signature-256': hubHeader(SECRET, raw),
        'x-moho-webhook-timestamp': String(Math.floor(Date.now() / 1000) - 3600),
      },
    });
    expect(res.status).toBe(401);
    expect(res.body.data.code).toBe('stale_timestamp');
  });

  it('records the x-github-event type for body shapes without one', async () => {
    const raw = '{"zen":"Keep it logically awesome.","hook_id":42}';
    const res = await call('POST', {
      deps: baseDeps(),
      body: JSON.parse(raw),
      rawBody: Buffer.from(raw, 'utf8'),
      headers: {
        'x-hub-signature-256': hubHeader(SECRET, raw),
        'x-github-delivery': 'delivery-ping',
        'x-github-event': 'ping',
      },
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ accepted: true, recorded: true, event_type: 'ping' });
  });

  it('outbound delivery headers carry both schemes and verify inbound either way', async () => {
    const body = { type: 'message', content: 'hello', author_id: 'u9' };
    const delivery = buildWebhookDeliveryHeaders(SECRET, body, { eventId: 'evt-out-1' });
    expect(delivery.headers['x-hub-signature-256']).toBe(hubHeader(SECRET, delivery.body));
    expect(delivery.headers['x-hub-signature-256']).toBe(signHubSignature(SECRET, delivery.body));
    expect(delivery.headers['x-moho-webhook-signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(delivery.headers['x-moho-webhook-timestamp']).toMatch(/^[0-9]+$/);

    const runner = vi.fn(async () => ({ outcome: 'replied' }));
    const both = await call('POST', {
      deps: baseDeps({ webhookRunner: runner }),
      body: JSON.parse(delivery.body),
      rawBody: Buffer.from(delivery.body, 'utf8'),
      headers: delivery.headers,
    });
    expect(both.status).toBe(200);
    expect(both.body.data.accepted).toBe(true);

    // Standard header alone (Moho pair stripped) still verifies.
    const hubOnly: Rec = { ...delivery.headers, 'x-moho-webhook-id': 'evt-out-2' };
    delete hubOnly['x-moho-webhook-signature'];
    delete hubOnly['x-moho-webhook-timestamp'];
    const hubRes = await call('POST', {
      deps: baseDeps({ webhookRunner: runner }),
      body: JSON.parse(delivery.body),
      rawBody: Buffer.from(delivery.body, 'utf8'),
      headers: hubOnly,
    });
    expect(hubRes.status).toBe(200);
    expect(hubRes.body.data.accepted).toBe(true);

    // Legacy Moho pair alone (standard header stripped) still verifies.
    const mohoOnly: Rec = { ...delivery.headers, 'x-moho-webhook-id': 'evt-out-3' };
    delete mohoOnly['x-hub-signature-256'];
    const mohoRes = await call('POST', {
      deps: baseDeps({ webhookRunner: runner }),
      body: JSON.parse(delivery.body),
      rawBody: Buffer.from(delivery.body, 'utf8'),
      headers: mohoOnly,
    });
    expect(mohoRes.status).toBe(200);
    expect(mohoRes.body.data.accepted).toBe(true);
  });
});
