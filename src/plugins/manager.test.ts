import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventBus } from '../core/event.js';
import { createNullLogger } from '../core/logger.js';
import { createRegistries } from '../core/registries.js';
import {
  AIConfigSchema,
  BotConfigSchema,
  MemoryConfigSchema,
  MediaConfigSchema,
  SessionConfigSchema,
  type ResolvedBotConfig,
} from '../config/schema.js';
import type { MohoMessage, OutboundMessage } from '../core/types.js';
import { PluginManager } from './manager.js';

let dir: string;
const sent: OutboundMessage[] = [];

function makeMessage(content: string): MohoMessage {
  return {
    id: 'm1',
    platform: 'console',
    botId: 'main',
    channel: { id: 'c1', dm: true },
    author: { id: 'u1', username: 'tester', bot: false },
    content,
    mentionsBot: true,
    attachments: [],
    createdAt: Date.now(),
  };
}

async function writePlugin(id: string, source: string, manifest?: Record<string, unknown>): Promise<void> {
  await writePluginAt(dir, id, source, manifest);
}

async function writePluginAt(
  base: string,
  id: string,
  source: string,
  manifest?: Record<string, unknown>,
): Promise<string> {
  const pdir = path.join(base, id);
  await fs.mkdir(pdir, { recursive: true });
  await fs.writeFile(path.join(pdir, 'index.ts'), source, 'utf8');
  if (manifest) {
    await fs.writeFile(path.join(pdir, 'plugin.json'), JSON.stringify(manifest), 'utf8');
  }
  return pdir;
}

/** Logger that records warn/error calls (child returns itself). */
function recordingLogger() {
  const calls: Array<{ level: string; obj: unknown; msg?: string }> = [];
  const logger: Record<string, unknown> = { calls };
  for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal']) {
    logger[level] = (obj: unknown, msg?: string) => void calls.push({ level, obj, msg });
  }
  logger.child = () => logger;
  return logger as never as import('../core/logger.js').Logger & {
    calls: Array<{ level: string; obj: unknown; msg?: string }>;
  };
}

function makeBotConfig(): ResolvedBotConfig {
  const base = BotConfigSchema.parse({ id: 'main' });
  return {
    ...base,
    ai: AIConfigSchema.parse(base.ai),
    session: SessionConfigSchema.parse(base.session),
    memory: MemoryConfigSchema.parse(base.memory),
    media: (()=>{const media=MediaConfigSchema.parse(base.media);return{...media,vision:{...media.vision,apiKey:''},ocr:{...media.ocr,apiKey:''}};})(),
  };
}

function makeManager(overrides: Partial<ConstructorParameters<typeof PluginManager>[0]> = {}) {
  return new PluginManager({
    dir,
    logger: createNullLogger(),
    events: new EventBus(),
    hookTimeoutMs: 200,
    maxErrors: 2,
    allow: [],
    deny: [],
    send: async (out) => void sent.push(out),
    botConfig: makeBotConfig(),
    registries: createRegistries(),
    ...overrides,
  });
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'moho-plugins-'));
  sent.length = 0;
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('PluginManager', () => {
  it('loads a plugin and registers its commands', async () => {
    await writePlugin(
      'hello',
      `export default {
         name: 'hello',
         onLoad(ctx) { ctx.registerCommand({ name: 'hi', execute: () => 'hello there' }); },
       };`,
      { name: 'hello', version: '1.0.0' },
    );
    const pm = makeManager();
    await pm.loadAll();

    expect(pm.list()).toHaveLength(1);
    expect(pm.list()[0]?.state).toBe('loaded');
    expect([...pm.commands().keys()]).toContain('hi');
  });

  it('collects plugin chat tools, notifies on change, and reaps on unload', async () => {
    await writePlugin(
      'toolbox',
      `export default {
         name: 'toolbox',
         onLoad(ctx) {
           ctx.registerChatTool({
             definition: { type: 'function', function: { name: 'my_tool', description: 'd', parameters: { type: 'object', properties: {} } } },
             handler: async () => ({ ok: true }),
           });
         },
       };`,
      { name: 'toolbox', version: '1.0.0' },
    );
    let changes = 0;
    const pm = makeManager({ onChatToolsChanged: () => { changes += 1; } });
    await pm.loadAll();

    expect(pm.chatTools().map((t) => [t.pluginId, t.tool.definition.function.name])).toEqual([
      ['toolbox', 'my_tool'],
    ]);
    expect(changes).toBeGreaterThan(0);

    await pm.unload('toolbox');
    expect(pm.chatTools()).toEqual([]);
  });

  it('rejects duplicate plugin chat tool names at load', async () => {
    await writePlugin(
      'duptools',
      `export default {
         name: 'duptools',
         onLoad(ctx) {
           const tool = {
             definition: { type: 'function', function: { name: 'same_tool', description: 'd', parameters: { type: 'object', properties: {} } } },
             handler: async () => ({}),
           };
           ctx.registerChatTool(tool);
           ctx.registerChatTool(tool);
         },
       };`,
      { name: 'duptools', version: '1.0.0' },
    );
    const pm = makeManager();
    await pm.loadAll();
    expect(pm.chatTools()).toEqual([]);
    expect(pm.list().find((r) => r.id === 'duptools')?.state).not.toBe('loaded');
  });

  it('works without a plugin.json manifest', async () => {
    await writePlugin('bare', `export default { name: 'bare' };`);
    const pm = makeManager();
    await pm.loadAll();
    expect(pm.list()[0]?.manifest.version).toBe('0.0.0');
  });

  it('accepts a factory default export', async () => {
    await writePlugin('factory', `export default () => ({ name: 'factory' });`);
    const pm = makeManager();
    await pm.loadAll();
    expect(pm.list()[0]?.state).toBe('loaded');
  });

  it('survives a plugin that throws during onLoad', async () => {
    await writePlugin('good', `export default { name: 'good' };`);
    await writePlugin('bad', `export default { name: 'bad', onLoad() { throw new Error('load boom'); } };`);
    const pm = makeManager();
    await pm.loadAll();

    const ids = pm.list().map((p) => p.id);
    expect(ids).toContain('good');
    expect(ids).not.toContain('bad');
  });

  it('reaps staged registry entries when onLoad fails', async () => {
    await writePlugin(
      'leaky',
      `export default {
         name: 'leaky',
         onLoad(ctx) {
           ctx.registry.providers.register('leaked-provider', () => ({}));
           throw new Error('after register');
         },
       };`,
    );
    const registries = createRegistries();
    const pm = makeManager({ registries });

    await expect(pm.load('leaky')).resolves.toBe(false);
    expect(registries.providers.has('leaked-provider')).toBe(false);
  });

  it('tags registry ownership with bot and plugin ids',async()=>{await writePlugin('shared',`export default { onLoad(ctx){ctx.registry.providers.register('provider-a',()=>({}),{});}}`);const registries=createRegistries();const first=makeManager({registries,botConfig:{...makeBotConfig(),id:'first'}});expect(await first.load('shared')).toBe(true);expect(registries.providers.list().find(x=>x.name==='provider-a')?.source).toBe('plugin:first:shared');await first.unload('shared');expect(registries.providers.has('provider-a')).toBe(false);});

  it('survives a plugin with a syntax error', async () => {
    await writePlugin('broken', `export default { name: 'broken', ;;; }`);
    await writePlugin('ok', `export default { name: 'ok' };`);
    const pm = makeManager();
    await pm.loadAll();
    expect(pm.list().map((p) => p.id)).toEqual(['ok']);
  });

  it('isolates an onMessage failure and keeps other plugins running', async () => {
    await writePlugin('explode', `export default { name: 'explode', onMessage() { throw new Error('hook boom'); } };`);
    await writePlugin(
      'tag',
      `export default { name: 'tag', onMessage(m) { return { content: m.content + ' [tagged]' }; } };`,
      { name: 'tag', version: '1.0.0', priority: 200 },
    );
    const pm = makeManager();
    await pm.loadAll();

    const result = await pm.runMessageHooks(makeMessage('hi'));
    expect(result.content).toBe('hi [tagged]');
    const explode = pm.list().find((p) => p.id === 'explode');
    expect(explode?.errors).toBe(1);
  });

  it('disables a plugin after maxErrors consecutive failures', async () => {
    await writePlugin('flaky', `export default { name: 'flaky', onMessage() { throw new Error('again'); } };`);
    const pm = makeManager();
    await pm.loadAll();

    await pm.runMessageHooks(makeMessage('1'));
    await pm.runMessageHooks(makeMessage('2'));

    expect(pm.list()[0]?.state).toBe('disabled');
  });

  it('times out a hanging hook instead of blocking forever', async () => {
    await writePlugin(
      'hang',
      `export default { name: 'hang', async onMessage() { await new Promise(() => {}); } };`,
    );
    const pm = makeManager({ hookTimeoutMs: 50 });
    await pm.loadAll();

    const started = Date.now();
    await pm.runMessageHooks(makeMessage('x'));
    expect(Date.now() - started).toBeLessThan(1000);
    expect(pm.list()[0]?.lastError).toContain('timed out');
  });

  it('honours stop: true and short-circuits the chain', async () => {
    await writePlugin(
      'stopper',
      `export default { name: 'stopper', onMessage() { return { stop: true, reply: 'halted' }; } };`,
      { name: 'stopper', version: '1.0.0', priority: 1 },
    );
    await writePlugin(
      'later',
      `export default { name: 'later', onMessage() { return { content: 'should not run' }; } };`,
      { name: 'later', version: '1.0.0', priority: 500 },
    );
    const pm = makeManager();
    await pm.loadAll();

    const result = await pm.runMessageHooks(makeMessage('x'));
    expect(result.stop).toBe(true);
    expect(result.reply).toBe('halted');
    expect(result.content).toBeUndefined();
  });

  // NOTE: vitest's module runner caches by path and ignores our `?v=<ts>` cache
  // buster, so re-importing the SAME file cannot be tested here. Reload is
  // therefore exercised via a changed manifest entry (a different module URL),
  // and true same-file hot reload is verified under the real runtime by
  // scripts/verify-hotreload.ts.
  it('hot reloads a plugin when its entry module changes', async () => {
    await writePlugin('ver', `export default { name: 'ver', onMessage() { return { reply: 'v1' }; } };`, {
      name: 'ver',
      version: '1.0.0',
      main: 'index.ts',
    });
    const pm = makeManager();
    await pm.loadAll();
    expect((await pm.runMessageHooks(makeMessage('x'))).reply).toBe('v1');

    await fs.writeFile(
      path.join(dir, 'ver', 'v2.ts'),
      `export default { name: 'ver', onMessage() { return { reply: 'v2' }; } };`,
      'utf8',
    );
    await fs.writeFile(
      path.join(dir, 'ver', 'plugin.json'),
      JSON.stringify({ name: 'ver', version: '2.0.0', main: 'v2.ts' }),
      'utf8',
    );

    expect(await pm.load('ver')).toBe(true);
    expect((await pm.runMessageHooks(makeMessage('x'))).reply).toBe('v2');
    expect(pm.list()[0]?.manifest.version).toBe('2.0.0');
  });

  it('keeps the old version when a reload fails', async () => {
    await writePlugin('keep', `export default { name: 'keep', onMessage() { return { reply: 'good' }; } };`, {
      name: 'keep',
      version: '1.0.0',
      main: 'index.ts',
    });
    const pm = makeManager();
    await pm.loadAll();

    // Point the manifest at a module that blows up on import.
    await fs.writeFile(path.join(dir, 'keep', 'broken.ts'), `throw new Error('import boom');`, 'utf8');
    await fs.writeFile(
      path.join(dir, 'keep', 'plugin.json'),
      JSON.stringify({ name: 'keep', version: '2.0.0', main: 'broken.ts' }),
      'utf8',
    );

    expect(await pm.load('keep')).toBe(false);
    // The previously loaded instance is still serving traffic.
    expect((await pm.runMessageHooks(makeMessage('x'))).reply).toBe('good');
    expect(pm.list()[0]?.manifest.version).toBe('1.0.0');
  });

  it('keeps the old version when the new entry file is missing', async () => {
    await writePlugin('missing', `export default { name: 'missing', onMessage() { return { reply: 'alive' }; } };`);
    const pm = makeManager();
    await pm.loadAll();

    await fs.writeFile(
      path.join(dir, 'missing', 'plugin.json'),
      JSON.stringify({ name: 'missing', version: '2.0.0', main: 'nope.ts' }),
      'utf8',
    );

    expect(await pm.load('missing')).toBe(false);
    expect((await pm.runMessageHooks(makeMessage('x'))).reply).toBe('alive');
  });

  it('rejects plugin ids that escape the configured plugin directory', async () => {
    const pm = makeManager();

    await expect(pm.load('../outside')).resolves.toBe(false);
    await expect(pm.load('..')).resolves.toBe(false);
    await expect(pm.load('')).resolves.toBe(false);
    expect(pm.list()).toHaveLength(0);
  });

  it('rejects manifest entry files that escape the plugin directory', async () => {
    await writePlugin('escape', `export default { name: 'escape' };`, {
      name: 'escape',
      main: '../outside.ts',
    });
    await fs.writeFile(path.join(dir, 'outside.ts'), `export default { name: 'outside' };`, 'utf8');

    const pm = makeManager();
    await expect(pm.load('escape')).resolves.toBe(false);
    expect(pm.list()).toHaveLength(0);
  });

  it('passes manifest config into a frozen plugin context', async () => {
    await writePlugin(
      'configured',
      `export default {
         name: 'configured',
         onLoad(ctx) {
           ctx.registerCommand({ name: 'setting', execute: () => String(ctx.config.answer) + ':' + Object.isFrozen(ctx.config) });
         },
       };`,
      { name: 'configured', config: { answer: 42 } },
    );

    const pm = makeManager();
    await pm.loadAll();
    const result = await pm.executeCommand('setting', {
      message: makeMessage('!setting'),
      args: [],
      raw: '!setting',
      reply: async () => {},
    });
    expect(result).toBe('42:true');
  });

  it('respects allow and deny lists', async () => {
    await writePlugin('yes', `export default { name: 'yes' };`);
    await writePlugin('no', `export default { name: 'no' };`);

    const denied = makeManager({ deny: ['no'] });
    await denied.loadAll();
    expect(denied.list().map((p) => p.id)).toEqual(['yes']);

    const allowed = makeManager({ allow: ['no'] });
    await allowed.loadAll();
    expect(allowed.list().map((p) => p.id)).toEqual(['no']);
  });

  it('skips a plugin disabled in its manifest', async () => {
    await writePlugin('off', `export default { name: 'off' };`, { name: 'off', version: '1.0.0', enabled: false });
    const pm = makeManager();
    await pm.loadAll();
    expect(pm.list()).toHaveLength(0);
  });

  it('runs onUnload and clears commands on unload', async () => {
    await writePlugin(
      'bye',
      `export default {
         name: 'bye',
         onLoad(ctx) { ctx.registerCommand({ name: 'gone', execute: () => 'x' }); },
         onUnload() { globalThis.__byeRan = true; },
       };`,
    );
    const pm = makeManager();
    await pm.loadAll();
    await pm.unload('bye');

    expect(pm.list()).toHaveLength(0);
    expect(pm.commands().size).toBe(0);
    expect((globalThis as Record<string, unknown>).__byeRan).toBe(true);
  });

  it('contains a throwing command execution', async () => {
    await writePlugin(
      'boom',
      `export default {
         name: 'boom',
         onLoad(ctx) { ctx.registerCommand({ name: 'crash', execute: () => { throw new Error('cmd boom'); } }); },
       };`,
    );
    const pm = makeManager();
    await pm.loadAll();

    const result = await pm.executeCommand('crash', {
      message: makeMessage('!crash'),
      args: [],
      raw: '!crash',
      reply: async () => {},
    });
    expect(result).toBeUndefined();
    expect(pm.list()[0]?.errors).toBe(1);
  });

  it('handles a missing plugins directory gracefully', async () => {
    const pm = makeManager({ dir: path.join(dir, 'does-not-exist') });
    await expect(pm.loadAll()).resolves.toBeUndefined();
    expect(pm.list()).toHaveLength(0);
  });

  it('runs onAfterAI transformations in priority order', async () => {
    await writePlugin('a1', `export default { name: 'a1', onAfterAI({ reply }) { return reply + '-one'; } };`, {
      name: 'a1',
      version: '1.0.0',
      priority: 10,
    });
    await writePlugin('a2', `export default { name: 'a2', onAfterAI({ reply }) { return reply + '-two'; } };`, {
      name: 'a2',
      version: '1.0.0',
      priority: 20,
    });
    const pm = makeManager();
    await pm.loadAll();

    expect(await pm.runAfterAI(makeMessage('x'), 'base')).toBe('base-one-two');
  });

  it('matches declared string and regex triggers for the noise gate', async () => {
    await writePlugin(
      'trig',
      `export default { name: 'trig', triggers: ['占卜', /^\\/占卜(\\s|$)/, /BV[a-zA-Z0-9]{10}/] };`,
      { name: 'trig', version: '1.0.0' },
    );
    await writePlugin('plain', `export default { name: 'plain' };`, {
      name: 'plain',
      version: '1.0.0',
    });
    const pm = makeManager();
    await pm.loadAll();

    expect(pm.isTriggerContent('占卜')).toBe(true);
    expect(pm.isTriggerContent('  占卜  ')).toBe(true);
    expect(pm.isTriggerContent('/占卜 事业')).toBe(true);
    expect(pm.isTriggerContent('看这个 BV1xx411c7mD')).toBe(true);
    expect(pm.isTriggerContent('我在研究占卜理论')).toBe(false);
    expect(pm.isTriggerContent('今天天气不错')).toBe(false);
    expect(pm.isTriggerContent('')).toBe(false);
    expect(pm.isTriggerContent('占卜', ['trig'])).toBe(false);
  });

});

describe('PluginManager installed directory (second scan root)', () => {
  let installedDir: string;
  beforeEach(async () => {
    installedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moho-plugins-installed-'));
  });
  afterEach(async () => {
    await fs.rm(installedDir, { recursive: true, force: true });
  });

  it('loads uploaded plugins from installedDir alongside bundled ones', async () => {
    await writePlugin('bundled-one', `export default { name: 'bundled-one' };`, {
      name: 'bundled-one', version: '1.0.0',
    });
    await writePluginAt(
      installedDir,
      'uploaded-one',
      `export default {
         name: 'uploaded-one',
         onLoad(ctx) { ctx.registerCommand({ name: 'up', execute: () => 'uploaded' }); },
       };`,
      { name: 'uploaded-one', version: '2.0.0', pages: [{ name: 'demo', title: 'Demo' }, 'plain'] },
    );
    const pm = makeManager({ installedDir });
    await pm.loadAll();

    const byId = new Map(pm.list().map((p) => [p.id, p]));
    expect(byId.get('bundled-one')).toMatchObject({ state: 'loaded', source: 'bundled' });
    expect(byId.get('uploaded-one')).toMatchObject({ state: 'loaded', source: 'installed' });
    expect(byId.get('uploaded-one')?.dir).toBe(path.join(installedDir, 'uploaded-one'));
    expect(byId.get('uploaded-one')?.manifest.pages).toEqual([
      { name: 'demo', title: 'Demo' },
      { name: 'plain' },
    ]);
    expect([...pm.commands().keys()]).toContain('up');
  });

  it('bundled id wins over an installed copy, with a warning', async () => {
    await writePlugin('same', `export default { name: 'same', onMessage() { return { reply: 'bundled' }; } };`, {
      name: 'same', version: '1.0.0',
    });
    await writePluginAt(
      installedDir,
      'same',
      `export default { name: 'same', onMessage() { return { reply: 'installed' }; } };`,
      { name: 'same', version: '9.9.9' },
    );
    const logger = recordingLogger();
    const pm = makeManager({ installedDir, logger });
    await pm.loadAll();

    expect(pm.list()).toHaveLength(1);
    expect(pm.list()[0]).toMatchObject({ source: 'bundled' });
    expect(pm.list()[0]?.manifest.version).toBe('1.0.0');
    expect((await pm.runMessageHooks(makeMessage('x'))).reply).toBe('bundled');
    expect(logger.calls.some((c) => c.level === 'warn' && String(c.msg).includes('shadowed'))).toBe(true);

    // Single load/reload resolves the same way.
    expect(await pm.load('same')).toBe(true);
    expect(pm.list()[0]?.manifest.version).toBe('1.0.0');
  });

  it('a denied bundled plugin still shadows its installed copy', async () => {
    await writePlugin('guarded', `export default { name: 'guarded' };`, { name: 'guarded', version: '1.0.0' });
    await writePluginAt(installedDir, 'guarded', `export default { name: 'guarded' };`, {
      name: 'guarded', version: '9.9.9',
    });
    const pm = makeManager({ installedDir, deny: ['guarded'] });
    await pm.loadAll();
    // Neither copy loads: an upload must not resurrect a denied plugin.
    expect(pm.list()).toHaveLength(0);
  });

  it('deny and allow lists apply to installed plugins too', async () => {
    await writePluginAt(installedDir, 'yes-up', `export default { name: 'yes-up' };`);
    await writePluginAt(installedDir, 'no-up', `export default { name: 'no-up' };`);

    const denied = makeManager({ installedDir, deny: ['no-up'] });
    await denied.loadAll();
    expect(denied.list().map((p) => p.id)).toEqual(['yes-up']);

    const allowed = makeManager({ installedDir, allow: ['no-up'] });
    await allowed.loadAll();
    expect(allowed.list().map((p) => p.id)).toEqual(['no-up']);
  });

  it('skips dot-prefixed staging directories in the installed root', async () => {
    await writePluginAt(installedDir, '.staging-demo-abc123', `export default { name: 'staging' };`, {
      name: 'staging', version: '1.0.0',
    });
    await writePluginAt(installedDir, 'real-up', `export default { name: 'real-up' };`);
    const pm = makeManager({ installedDir });
    await pm.loadAll();
    expect(pm.list().map((p) => p.id)).toEqual(['real-up']);
  });

  it('loads installed plugins even when the bundled directory is missing', async () => {
    await writePluginAt(installedDir, 'only-up', `export default { name: 'only-up' };`);
    const pm = makeManager({ dir: path.join(dir, 'does-not-exist'), installedDir });
    await pm.loadAll();
    expect(pm.list().map((p) => p.id)).toEqual(['only-up']);
    expect(pm.list()[0]?.source).toBe('installed');
  });

  it('single load() resolves an installed-only plugin (reload after upload)', async () => {
    await writePluginAt(installedDir, 'fresh-up', `export default { name: 'fresh-up' };`, {
      name: 'fresh-up', version: '1.0.0',
    });
    const pm = makeManager({ installedDir });
    expect(await pm.load('fresh-up')).toBe(true);
    expect(pm.list()[0]).toMatchObject({ id: 'fresh-up', source: 'installed', state: 'loaded' });
  });

  it('compiled runtime rejects a .ts-only entry with an explicit reason', async () => {
    await writePluginAt(installedDir, 'ts-only', `export default { name: 'ts-only' };`, {
      name: 'ts-only', version: '1.0.0', main: 'index.ts',
    });
    const logger = recordingLogger();
    const pm = makeManager({ installedDir, compiled: true, logger });
    expect(await pm.load('ts-only')).toBe(false);
    expect(pm.list()).toHaveLength(0);
    const failure = logger.calls.find((c) => c.level === 'error' && String(c.msg).includes('load failed'));
    expect(JSON.stringify(failure?.obj)).toContain('compiled sibling');
    expect(JSON.stringify(failure?.obj)).toContain('index.js');
  });

  it('compiled runtime loads the .js sibling of a .ts entry', async () => {
    const pdir = await writePluginAt(
      installedDir,
      'with-js',
      `throw new Error('source must not run in compiled mode');`,
      { name: 'with-js', version: '1.0.0', main: 'index.ts' },
    );
    await fs.writeFile(
      path.join(pdir, 'index.js'),
      `export default { name: 'with-js', onMessage() { return { reply: 'compiled' }; } };`,
      'utf8',
    );
    const pm = makeManager({ installedDir, compiled: true });
    expect(await pm.load('with-js')).toBe(true);
    expect((await pm.runMessageHooks(makeMessage('x'))).reply).toBe('compiled');
  });

  it('setDenied drives live disable/enable of an installed plugin', async () => {
    await writePluginAt(installedDir, 'toggle-up', `export default { name: 'toggle-up' };`);
    const pm = makeManager({ installedDir });
    await pm.loadAll();
    expect(pm.list()).toHaveLength(1);

    pm.setDenied('toggle-up', true);
    await pm.unload('toggle-up');
    expect(await pm.load('toggle-up')).toBe(false);
    expect(pm.list()).toHaveLength(0);
    expect(pm.isDenied('toggle-up')).toBe(true);

    pm.setDenied('toggle-up', false);
    expect(await pm.load('toggle-up')).toBe(true);
    expect(pm.list()[0]?.source).toBe('installed');
  });
});

describe('PluginManager HTTP extension routes', () => {
  function httpRequest(overrides: Record<string, unknown> = {}) {
    return {
      method: 'GET' as const,
      path: '/items',
      query: new URLSearchParams(),
      headers: {},
      body: {},
      signal: new AbortController().signal,
      ...overrides,
    };
  }

  it('dispatches exact, param and wildcard routes with method checks', async () => {
    await writePlugin(
      'webby',
      `export default {
         name: 'webby',
         onLoad(ctx) {
           ctx.registerHttpRoute('/items', () => ({ list: true }));
           ctx.registerHttpRoute('/items/{id}', (req) => ({ id: req.params.id, q: req.query.get('q') }),
             { methods: ['GET', 'DELETE'] });
           ctx.registerHttpRoute('/files/*', (req) => ({ rest: req.params['*'] }), { methods: ['POST'] });
           ctx.registerHttpRoute('/echo', (req) => req.body, { methods: ['POST', 'PUT', 'PATCH'] });
         },
       };`,
    );
    const pm = makeManager();
    expect(await pm.load('webby')).toBe(true);
    expect(pm.httpRoutes()).toHaveLength(4);

    expect(await pm.dispatchHttpRoute('webby', httpRequest()))
      .toEqual({ kind: 'handled', response: { list: true } });
    expect(await pm.dispatchHttpRoute('webby', httpRequest({
      path: '/items/42', query: new URLSearchParams('q=hi'),
    }))).toEqual({ kind: 'handled', response: { id: '42', q: 'hi' } });
    expect(await pm.dispatchHttpRoute('webby', httpRequest({
      method: 'POST', path: '/files/a/b.txt', body: { x: 1 },
    }))).toEqual({ kind: 'handled', response: { rest: 'a/b.txt' } });
    expect(await pm.dispatchHttpRoute('webby', httpRequest({
      method: 'PATCH', path: '/echo', body: { n: 2 },
    }))).toEqual({ kind: 'handled', response: { n: 2 } });

    const wrongMethod = await pm.dispatchHttpRoute('webby', httpRequest({ method: 'PUT', path: '/items' }));
    expect(wrongMethod.kind).toBe('method-not-allowed');
    if (wrongMethod.kind === 'method-not-allowed') expect(wrongMethod.allowed).toEqual(['GET']);

    const missing = await pm.dispatchHttpRoute('webby', httpRequest({ path: '/nope' }));
    expect(missing.kind).toBe('route-not-found');
    if (missing.kind === 'route-not-found') expect(missing.available).toContain('GET /items');

    expect(await pm.dispatchHttpRoute('ghost', httpRequest()))
      .toEqual({ kind: 'plugin-not-loaded', pluginId: 'ghost' });

    // Unload reaps routes exactly like commands.
    await pm.unload('webby');
    expect(pm.httpRoutes()).toEqual([]);
    expect((await pm.dispatchHttpRoute('webby', httpRequest())).kind).toBe('plugin-not-loaded');
  });

  it('exact pattern wins over param and wildcard patterns', async () => {
    await writePlugin(
      'prec',
      `export default {
         name: 'prec',
         onLoad(ctx) {
           ctx.registerHttpRoute('/things/*', () => 'wild');
           ctx.registerHttpRoute('/things/{id}', () => 'param');
           ctx.registerHttpRoute('/things/special', () => 'exact');
         },
       };`,
    );
    const pm = makeManager();
    await pm.load('prec');
    expect(await pm.dispatchHttpRoute('prec', httpRequest({ path: '/things/special' })))
      .toEqual({ kind: 'handled', response: 'exact' });
    expect(await pm.dispatchHttpRoute('prec', httpRequest({ path: '/things/9' })))
      .toEqual({ kind: 'handled', response: 'param' });
    expect(await pm.dispatchHttpRoute('prec', httpRequest({ path: '/things/a/b' })))
      .toEqual({ kind: 'handled', response: 'wild' });
  });

  it('invalid or duplicate route registration fails the load explicitly', async () => {
    await writePlugin(
      'dup',
      `export default { name: 'dup', onLoad(ctx) {
         ctx.registerHttpRoute('/a', () => 1);
         ctx.registerHttpRoute('/a', () => 2);
       } };`,
    );
    await writePlugin(
      'badpat',
      `export default { name: 'badpat', onLoad(ctx) {
         ctx.registerHttpRoute('/x/*/y', () => 1);
       } };`,
    );
    const pm = makeManager();
    expect(await pm.load('dup')).toBe(false);
    expect(await pm.load('badpat')).toBe(false);
    expect(pm.httpRoutes()).toEqual([]);
  });

  it('handler errors are isolated, counted, and disable at the threshold', async () => {
    await writePlugin(
      'crashy',
      `export default { name: 'crashy', onLoad(ctx) {
         ctx.registerHttpRoute('/boom', () => { throw new Error('http boom'); });
       } };`,
    );
    const pm = makeManager({ maxErrors: 2 });
    await pm.load('crashy');
    const first = await pm.dispatchHttpRoute('crashy', httpRequest({ path: '/boom' }));
    expect(first).toMatchObject({ kind: 'handler-error', message: 'http boom' });
    const second = await pm.dispatchHttpRoute('crashy', httpRequest({ path: '/boom' }));
    expect(second.kind).toBe('handler-error');
    // Disabled at threshold: further dispatch reports not-loaded.
    expect(pm.list()[0]?.state).toBe('disabled');
    expect((await pm.dispatchHttpRoute('crashy', httpRequest({ path: '/boom' }))).kind)
      .toBe('plugin-not-loaded');
  });

  it('handler timeout aborts only the request, not the plugin lifecycle', async () => {
    await writePlugin(
      'slow',
      `export default { name: 'slow', onLoad(ctx) {
         ctx.registerHttpRoute('/hang', (req) => new Promise((resolve) => {
           req.signal.addEventListener('abort', () => resolve('aborted'), { once: true });
         }));
         ctx.registerHttpRoute('/fast', () => 'ok');
       } };`,
    );
    const pm = makeManager({ httpRouteTimeoutMs: 30 });
    await pm.load('slow');
    const timed = await pm.dispatchHttpRoute('slow', httpRequest({ path: '/hang' }));
    expect(timed).toMatchObject({ kind: 'handler-error', timedOut: true });
    // Plugin still loaded and serving other routes afterwards.
    expect(await pm.dispatchHttpRoute('slow', httpRequest({ path: '/fast' })))
      .toEqual({ kind: 'handled', response: 'ok' });
  });
});
