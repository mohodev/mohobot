/**
 * AstrBot `/api/v1/chat/views*` + `/api/v1/chat/workbench/views*` 域
 * （degraded-sweep 包）。
 *
 * 前端真调用情况（dashboard/src）：
 * - WorkbenchLauncher.vue GET workbench/views，data 直接当
 *   WorkbenchView[]（plugin_name/display_name/name/title/description）。
 * - PluginViewFrame.vue（chat_workbench_with_launcher）GET
 *   workbench/views/{plugin}/{view}，取 data.plugin 与
 *   data.page.content_path 作为 iframe src。
 * - PluginViewCard.vue GET chat/views/{view_id} 取卡片快照
 *   {html,data,revision,context,target,base_url}；chatViews.ts
 *   POST chat/views/{id}/actions（可 SSE）并在回执丢失时 GET
 *   .../actions/{interaction_id} 查结果。
 *
 * 处置：
 * - workbench 两条做真：复用 plugin-install 域的静态页发现
 *   （插件目录 pages/<view>/index.html 或 views/<view>/…）与同一
 *   view-token 签发（content_path 指向既有
 *   /api/v1/plugins/{id}/views/{view}/_t/{token}/index.html 资产
 *   路由，token 密钥同源才能验签）。列表枚举 bundled + installed
 *   插件目录里真实存在的页面，无页面时真实空数组。
 * - chat/views 卡片三条保持 degraded：MohoBot 没有插件 view 子系统
 *   （插件不能在聊天里发 view 卡片、没有快照/revision 存储、没有
 *   view action 执行管线）。卡点在插件运行时：PluginContext 无
 *   view 注册/渲染/action 回调面。响应给结构化 409（写）/404 形状
 *   的明确错误，绝不编造 html/快照/回执；前端 PluginViewCard 会走
 *   既有 unavailable 兜底，streamViewAction 会抛明确错误。
 *
 * Envelope：handler 自带 AstrBot envelope，框架不二次包裹；
 * workbench 列表 data 是裸数组（前端直接用）。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import {
  bundledDirsOf,
  installRootOf,
  issueViewToken,
  listPluginViews,
  listSubdirs,
  resolvePluginDir,
  type PluginInstallDeps,
} from './plugin-install.js';

type Result = { status: number; body: unknown };
type Rec = Record<string, unknown>;

function ok(data: unknown, status = 200): Result {
  return { status, body: { status: 'ok', data } };
}
function err(status: number, message: string, data: unknown = {}): Result {
  return { status, body: { status: 'error', message, data } };
}
function rec(value: unknown): Rec {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : {};
}
function paramsOf(ctx: V1Context): Rec {
  return rec((ctx as { params?: unknown }).params);
}
function bodyOf(ctx: V1Context): Rec {
  return rec((ctx as { body?: unknown }).body);
}
function depsOf(ctx: V1Context): PluginInstallDeps & Rec {
  return rec((ctx as { deps?: unknown }).deps) as PluginInstallDeps & Rec;
}
function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

const VIEW_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

interface WorkbenchEntry {
  plugin_name: string;
  display_name: string;
  name: string;
  title: string;
  description: string;
  i18n?: Rec;
  activated: boolean;
}

async function readManifest(pluginDir: string): Promise<Rec> {
  try {
    const parsed: unknown = JSON.parse(
      await fs.readFile(path.join(pluginDir, 'plugin.json'), 'utf8'),
    );
    return rec(parsed);
  } catch {
    return {};
  }
}

/** Plugin ids with a real directory, bundled first, then installed. */
async function discoverPluginIds(deps: PluginInstallDeps): Promise<string[]> {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const dir of [...bundledDirsOf(deps), installRootOf(deps)]) {
    for (const name of await listSubdirs(dir)) {
      if (seen.has(name) || name.startsWith('.')) continue;
      seen.add(name);
      ids.push(name);
    }
  }
  return ids.sort((a, b) => a.localeCompare(b));
}

function activatedPluginIds(deps: Rec): Set<string> {
  // Live state comes from bot snapshots; absence means "not activated",
  // which is reported honestly instead of hiding the static page.
  const opts = rec(deps['opts']);
  const fn = (deps['snapshots'] ?? opts['snapshots']) as (() => unknown[]) | undefined;
  const out = new Set<string>();
  try {
    for (const row of typeof fn === 'function' ? fn() ?? [] : []) {
      const bot = rec(row);
      if (bot['running'] !== true) continue;
      const plugins = Array.isArray(bot['plugins']) ? bot['plugins'] : [];
      for (const plugin of plugins) {
        const entry = rec(plugin);
        if (entry['state'] === 'loaded' && typeof entry['id'] === 'string') {
          out.add(entry['id']);
        }
      }
    }
  } catch {
    // Snapshot failure must not break the catalog read.
  }
  return out;
}

async function workbenchEntries(deps: PluginInstallDeps & Rec): Promise<WorkbenchEntry[]> {
  const activated = activatedPluginIds(deps);
  const entries: WorkbenchEntry[] = [];
  for (const pluginName of await discoverPluginIds(deps)) {
    const pluginDir = await resolvePluginDir(deps, pluginName);
    if (!pluginDir) continue;
    const views = await listPluginViews(pluginDir);
    if (views.length === 0) continue;
    const manifest = await readManifest(pluginDir);
    const displayName = str(manifest['display_name']) || pluginName;
    const description = str(manifest['description']);
    const i18n = rec(manifest['i18n']);
    for (const view of views) {
      entries.push({
        plugin_name: pluginName,
        display_name: displayName,
        name: view.name,
        title: view.title,
        description,
        ...(Object.keys(i18n).length > 0 ? { i18n } : {}),
        activated: activated.has(pluginName),
      });
    }
  }
  return entries;
}

async function listWorkbenchViews(ctx: V1Context): Promise<Result> {
  return ok(await workbenchEntries(depsOf(ctx)));
}

async function getWorkbenchView(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const pluginName = str(paramsOf(ctx)['plugin_name']);
  const viewName = str(paramsOf(ctx)['view_name']);
  if (!pluginName || pluginName !== path.basename(pluginName) || !VIEW_NAME_RE.test(pluginName)) {
    return err(400, `invalid plugin_name: ${pluginName}`);
  }
  if (!viewName || !VIEW_NAME_RE.test(viewName)) {
    return err(400, `invalid view_name: ${viewName}`);
  }
  const pluginDir = await resolvePluginDir(deps, pluginName);
  if (!pluginDir) return err(404, 'plugin not found');
  const views = await listPluginViews(pluginDir);
  const view = views.find((candidate) => candidate.name === viewName);
  if (!view) {
    return err(404, `plugin '${pluginName}' has no workbench view '${viewName}'`, {
      available: views.map((candidate) => candidate.name),
    });
  }
  const manifest = await readManifest(pluginDir);
  const token = issueViewToken(deps, pluginName, viewName);
  return ok({
    plugin: {
      name: pluginName,
      plugin_name: pluginName,
      display_name: str(manifest['display_name']) || pluginName,
      description: str(manifest['description']),
      version: str(manifest['version']) || '0.0.0',
      activated: activatedPluginIds(deps).has(pluginName),
    },
    page: {
      name: view.name,
      title: view.title,
      plugin_name: pluginName,
      // Same token-scoped asset route plugin-install serves; the
      // dashboard iframe loads it without a bearer header.
      content_path: `/api/v1/plugins/${encodeURIComponent(pluginName)}/views/${encodeURIComponent(viewName)}/_t/${token}/index.html`,
    },
  });
}

// ---------------------------------------------------------------------------
// Chat view cards: degraded (no plugin view subsystem in MohoBot).
// ---------------------------------------------------------------------------

const CHAT_VIEW_NOTE = 'MohoBot has no plugin chat-view subsystem: plugins cannot '
  + 'emit view cards, and there is no snapshot/revision store or view-action '
  + 'pipeline. Static plugin pages are available via the workbench views.';

function degradedChatView(extra: Rec): Result {
  return err(409, `degraded: ${CHAT_VIEW_NOTE}`, {
    degraded: true,
    code: 'CHAT_VIEW_UNAVAILABLE',
    ...extra,
  });
}

async function getChatView(ctx: V1Context): Promise<Result> {
  const viewId = str(paramsOf(ctx)['view_id']);
  if (!viewId) return err(400, 'view_id required');
  return degradedChatView({ view_id: viewId });
}

async function runChatViewAction(ctx: V1Context): Promise<Result> {
  const viewId = str(paramsOf(ctx)['view_id']);
  if (!viewId) return err(400, 'view_id required');
  const body = bodyOf(ctx);
  // Shape first (frontend maps 422 to INVALID_INPUT), then the honest
  // degraded refusal: no plugin code is executed, no receipt is faked.
  if (!str(body['action_id']) || !str(body['interaction_id'])
    || typeof body['expected_revision'] !== 'number') {
    return err(422, 'action_id, interaction_id and numeric expected_revision are required', {
      degraded: true,
      code: 'INVALID_INPUT',
    });
  }
  return degradedChatView({
    view_id: viewId,
    interaction_id: str(body['interaction_id']),
    error: { code: 'CHAT_VIEW_UNAVAILABLE', message: CHAT_VIEW_NOTE },
  });
}

async function getChatViewAction(ctx: V1Context): Promise<Result> {
  const viewId = str(paramsOf(ctx)['view_id']);
  const interactionId = str(paramsOf(ctx)['interaction_id']);
  if (!viewId || !interactionId) return err(400, 'view_id and interaction_id are required');
  // No action was ever accepted, so there is no outcome to read back.
  return degradedChatView({ view_id: viewId, interaction_id: interactionId });
}

export const routes: V1Route[] = [
  defineRoute({
    method: 'GET', path: '/api/v1/chat/workbench/views', action: 'v1.chat.list-workbench-views', permission: 'chat.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json',
    handler: (ctx: V1Context) => listWorkbenchViews(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/chat/workbench/views/{plugin_name}/{view_name}', action: 'v1.chat.get-workbench-view', permission: 'chat.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json',
    handler: (ctx: V1Context) => getWorkbenchView(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/chat/views/{view_id}', action: 'v1.chat.get-chat-view-api-v1-chat-views-view-id-get', permission: 'chat.read', risk: 'read', confirmation: false, auth: 'session', status: 'degraded', transport: 'json',
    handler: (ctx: V1Context) => getChatView(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/chat/views/{view_id}/actions', action: 'v1.chat.run-chat-view-action-api-v1-chat-views-view-id-actions-post', permission: 'chat.write', risk: 'impact', confirmation: true, auth: 'session', status: 'degraded', transport: 'json',
    handler: (ctx: V1Context) => runChatViewAction(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/chat/views/{view_id}/actions/{interaction_id}', action: 'v1.chat.get-chat-view-action-api-v1-chat-views-view-id-actions-interaction-id-get', permission: 'chat.read', risk: 'read', confirmation: false, auth: 'session', status: 'degraded', transport: 'json',
    handler: (ctx: V1Context) => getChatViewAction(ctx),
  }),
];
