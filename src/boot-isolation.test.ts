/**
 * Boot isolation: one bot that throws on start must not kill the process
 * or the admin console.
 *
 * Regression target: boot used to start bots before the admin server
 * listened and then throw a readiness error when any bot was not running,
 * so a single bad bot config became a pm2 restart loop with no dashboard
 * available to fix it from.
 *
 * This boots the real Runtime against a temp APP_ROOT/DATA_DIR with one
 * healthy bot (console gateway + mock model) and one bot whose AI
 * provider does not exist, then drives the real admin HTTP API:
 * boot resolves, the console answers, the bad bot reports
 * state=crashed with its error, restart honestly retries (and fails
 * while the cause persists), and once the cause is fixed the same
 * restart entry brings the bot up.
 */
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const MASTER = 'boot-isolation-master-token';
const BAD_PROVIDER = 'no-such-provider-boot-test';

let savedEnv: Record<string, string | undefined> = {};
let roots: string[] = [];
let shutdownRuntime: (() => Promise<void>) | undefined;

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

afterEach(async () => {
  await shutdownRuntime?.().catch(() => undefined);
  shutdownRuntime = undefined;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv = {};
  vi.resetModules();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('boot isolation', () => {
  it('a bot that throws on start degrades to crashed; admin stays up and restart retries', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'moho-boot-root-'));
    const data = await fs.mkdtemp(path.join(os.tmpdir(), 'moho-boot-data-'));
    roots.push(root, data);
    const port = await freePort();

    await fs.mkdir(path.join(data, 'config', 'bots'), { recursive: true });
    await fs.writeFile(path.join(data, 'config', 'global.yaml'), [
      'logLevel: error',
      'admin:',
      '  host: 127.0.0.1',
      `  port: ${port}`,
      `  token: ${MASTER}`,
      'storage:',
      '  driver: sqlite',
      '  path: ./data/mohobot.db',
      'supervisor:',
      '  autoRestart: false',
      'hotReload:',
      '  enabled: false',
      'plugins:',
      '  enabled: false',
      '',
    ].join('\n'));
    await fs.writeFile(path.join(data, 'config', 'bots', 'good.yaml'), [
      'id: good',
      'name: Good Bot',
      'enabled: true',
      'adapter: console',
      'ai:',
      '  provider: openai-compatible',
      '  model: mock',
      'memory:',
      '  enabled: false',
      '',
    ].join('\n'));
    await fs.writeFile(path.join(data, 'config', 'bots', 'bad.yaml'), [
      'id: bad',
      'name: Bad Bot',
      'enabled: true',
      'adapter: console',
      'ai:',
      `  provider: ${BAD_PROVIDER}`,
      '  model: whatever',
      'memory:',
      '  enabled: false',
      '',
    ].join('\n'));

    // Isolate from the host environment: loader env overrides must not
    // rewrite the fixture config, and ROOT/DATA_DIR anchor at the temps.
    for (const key of Object.keys(process.env)) {
      if (/^(MOHO_|AI_|DISCORD_|MARITIME_)/.test(key)) {
        savedEnv[key] = process.env[key];
        delete process.env[key];
      }
    }
    savedEnv['MOHO_ROOT'] = process.env['MOHO_ROOT'];
    savedEnv['MOHO_DATA_DIR'] = process.env['MOHO_DATA_DIR'];
    process.env['MOHO_ROOT'] = root;
    process.env['MOHO_DATA_DIR'] = data;

    vi.resetModules();
    const { Runtime } = await import('./index.js');
    const exits: number[] = [];
    const runtime = new Runtime({ exit: (code) => { exits.push(code); } });
    shutdownRuntime = () => runtime.shutdown(0);

    // The core regression: boot resolves instead of throwing readiness.
    await runtime.boot();
    expect(exits).toEqual([]);

    const base = `http://127.0.0.1:${port}`;
    const bootstrap = await fetch(`${base}/api/auth/bootstrap/session`, {
      method: 'POST',
      headers: { 'x-admin-token': MASTER },
    });
    expect(bootstrap.status).toBe(201);
    const token = ((await bootstrap.json()) as Record<string, any>).token as string;

    async function req(method: string, pathname: string, body?: unknown, confirmation?: string) {
      const headers: Record<string, string> = { authorization: `Bearer ${token}` };
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (confirmation) headers['x-admin-confirmation'] = confirmation;
      const res = await fetch(`${base}${pathname}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, any> };
    }
    async function restartBad() {
      const pathName = '/api/v1/bots/bad/restart';
      const issued = await req('POST', '/api/confirmations', { method: 'POST', path: pathName, body: {} });
      expect(issued.status).toBe(201);
      return req('POST', pathName, {}, issued.data.confirmation.nonce as string);
    }
    async function botsById() {
      const res = await req('GET', '/api/v1/bots');
      expect(res.status).toBe(200);
      return new Map<string, Record<string, any>>(
        (res.data.data.bots as Array<Record<string, any>>).map((bot) => [bot.id as string, bot]),
      );
    }

    // Console is up, healthy bot running, bad bot truthfully crashed.
    let bots = await botsById();
    expect(bots.get('good')).toMatchObject({ running: true, state: 'running', last_error: null });
    expect(bots.get('bad')).toMatchObject({ running: false, enabled: true, state: 'crashed' });
    expect(bots.get('bad')?.last_error).toContain(BAD_PROVIDER);

    // Restart retries for real and fails honestly while the cause persists;
    // the console keeps answering afterwards.
    const failedRetry = await restartBad();
    expect(failedRetry.status).toBe(502);
    bots = await botsById();
    expect(bots.get('bad')).toMatchObject({ running: false, state: 'crashed' });
    expect(bots.get('bad')?.restarts).toBeGreaterThanOrEqual(1);
    expect(bots.get('good')).toMatchObject({ running: true, state: 'running' });

    // Fix the cause (register the missing provider, as a config fix +
    // restart would) and the same restart entry brings the bot up.
    const { registries } = await import('./core/registries.js');
    const { MockProvider } = await import('./ai/mock.js');
    registries.providers.register(BAD_PROVIDER, () => new MockProvider({ model: 'whatever' }), {
      source: 'boot-isolation-test',
    });
    const fixedRetry = await restartBad();
    expect(fixedRetry.status).toBe(200);
    bots = await botsById();
    expect(bots.get('bad')).toMatchObject({ running: true, state: 'running' });

    await runtime.shutdown(0);
    shutdownRuntime = undefined;
    expect(exits).toEqual([0]);
  }, 30_000);
});
