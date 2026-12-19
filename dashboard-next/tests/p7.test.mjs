import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const imp = (rel) => import(pathToFileURL(join(root, rel)).href);

const cron = await imp('src/utils/cronExpression.mjs');
const fmt = await imp('src/views/moho/displayFormat.mjs');
const { routeTable } = await imp('src/router/routeTable.mjs');

const t = (key, params = {}) =>
  key + (Object.keys(params).length ? `:${JSON.stringify(params)}` : '');

test('P7 routes are real pages, not stubs', () => {
  const all = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.name && node.path) all.push(node);
    for (const child of node.children ?? []) walk(child);
  };
  routeTable.forEach(walk);
  const byName = new Map(all.map((r) => [r.name, r]));
  for (const [name, kind] of [
    ['MohoHub', 'mohoHub'],
    ['MohoBots', 'mohoBots'],
    ['MohoModels', 'mohoModels'],
    ['SessionManagement', 'sessionManagement'],
    ['MohoTasks', 'tasks'],
    ['Subagents', 'subagents'],
  ]) {
    assert.equal(byName.get(name)?.component, kind, name);
  }
});

test('cron: daily 9am next run in Asia/Shanghai', () => {
  const from = Date.parse('2026-12-19T00:00:00Z'); // 08:00 CST
  const next = cron.nextCronRunMs('0 9 * * *', 'Asia/Shanghai', from, t);
  assert.equal(new Date(next).toISOString(), '2026-12-19T01:00:00.000Z');
});

test('cron: weekday 0 and 7 are both Sunday', () => {
  const from = Date.parse('2026-12-19T00:00:00Z'); // Saturday
  const a = cron.nextCronRunMs('0 0 * * 0', 'UTC', from, t);
  const b = cron.nextCronRunMs('0 0 * * 7', 'UTC', from, t);
  assert.equal(a, b);
  assert.equal(new Date(a).getUTCDay(), 0);
});

test('cron: dom/dow both restricted means OR', () => {
  // 1st of month OR Monday; from Wed 2026-12-23, next is Mon 2026-12-28,
  // not 2027-02-01 (first Monday that is also the 1st).
  const from = Date.parse('2026-12-23T00:00:00Z');
  const next = cron.nextCronRunMs('0 0 1 * 1', 'UTC', from, t);
  assert.equal(new Date(next).toISOString(), '2026-12-28T00:00:00.000Z');
});

test('cron: invalid field reports fieldIndex and localized key', () => {
  assert.throws(
    () => cron.parseCronExpression('0 25 * * *', t),
    (err) => err.fieldIndex === 1 && /more\.tasks\.cron.err./.test(err.message),
  );
  const bad = cron.validateCronExpression('0 25 * * *', 'UTC', 0, 1, t);
  assert.equal(bad.valid, false);
  assert.equal(bad.fieldIndex, 1);
  assert.throws(() => cron.parseCronExpression('@daily', t));
  assert.throws(() => cron.parseCronExpression('0 9 * JAN *', t));
});

test('cron: invalid timezone is rejected, empty means UTC', () => {
  const bad = cron.validateCronExpression('0 9 * * *', 'Nowhere/Place', 0, 5, t);
  assert.equal(bad.valid, false);
  const ok = cron.validateCronExpression('0 9 * * *', '', Date.parse('2026-12-19T00:00:00Z'), 5, t);
  assert.equal(ok.valid, true);
  assert.equal(ok.timezone, 'UTC');
  assert.equal(ok.nextRuns.length, 5);
});

test('cron: presets all validate and describe via t', () => {
  for (const preset of cron.CRON_PRESETS) {
    const v = cron.validateCronExpression(preset.expression, 'UTC', 0, 1, t);
    assert.equal(v.valid, true, preset.expression);
  }
  assert.match(
    cron.describeCronExpression('0 9 * * 1-5', t),
    /more\.tasks\.cron.desc./,
  );
  assert.match(
    cron.formatCronRunRelative(Date.now() + 90_000, Date.now(), t),
    /more\.tasks\.cron\.relative\.minutes/,
  );
});

test('displayFormat: gateway honesty (fallback / unconfigured)', () => {
  const fb = fmt.normalizeGateway({
    gateway: { connected: false, state: 'disconnected', configured: true, fallback: true, fallbackReason: 'no-token' },
  });
  assert.equal(fb.fallback, true);
  assert.equal(fb.fallbackReason, 'no-token');
  assert.equal(fmt.normalizeGateway(null).connected, false);
  assert.equal(fmt.normalizeGateway({ connected: true }).state, 'connected');
});

test('displayFormat: model dashboard + tones', () => {
  const dash = fmt.normalizeModelDashboard({
    dashboard: {
      generatedAt: 1700000000000,
      totals: { bots: 1, running: 1, models: 3, availableModels: 2 },
      bots: [{ botId: 'b1', running: true, provider: 'p', model: 'm', usage: { calls: 2, input: 10, output: 5 } }],
      events: [{ at: 1700000000000, kind: 'failover', lane: 'chat', model: 'm' }],
    },
  });
  assert.equal(dash.bots.length, 1);
  assert.equal(dash.bots[0].usage.calls, 2);
  assert.equal(dash.totals.availableModels, 2);
  assert.equal(fmt.availabilityTone('available'), 'success');
  assert.equal(fmt.availabilityTone('unavailable'), 'error');
  assert.equal(fmt.circuitTone('open'), 'error');
  assert.equal(fmt.formatLatencyMs(1500), '1500 ms');
  assert.equal(fmt.formatLatencyMs(-1), '—');
  assert.equal(fmt.formatLatencyMs(null), '—');
});

test('displayFormat: guild inventory + plan action kinds', () => {
  const inv = fmt.normalizeGuildInventory({
    digest: 'abc',
    inventory: {
      guildId: '1',
      name: 'G',
      communityEnabled: true,
      channels: [{ id: '2', name: 'general', kind: 'text', position: 0 }],
      roles: [{ id: '3', name: '@everyone', position: 0 }],
    },
  });
  assert.equal(inv.name, 'G');
  assert.equal(inv.digest, 'abc');
  assert.equal(inv.channels.length, 1);
  assert.deepEqual(fmt.guildActionText({ kind: 'create-category', name: 'x' }), {
    kind: 'create-category',
    detail: 'x',
  });
  const plan = fmt.normalizeGuildPlan({
    inventoryDigest: 'abc',
    plan: {
      guildId: '1',
      summary: { rename: 1 },
      preservedChannelIds: ['9'],
      actions: [{ kind: 'rename-channel', channelId: '2', name: 'b' }],
    },
  });
  assert.equal(plan.actions[0].kind, 'rename-channel');
  assert.equal(plan.digest, 'abc');
  assert.equal(plan.preservedCount, 1);
});
