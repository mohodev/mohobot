/**
 * AstrBot `/api/v1/chat/views*` + `/api/v1/chat/workbench/views*` 域
 * （degraded-sweep 包；chat/views 处置由 plugin-views 包复核）。
 *
 * 前端真调用情况（dashboard/src）：
 * - WorkbenchLauncher.vue GET workbench/views，data 直接当
 *   WorkbenchView[]（plugin_name/display_name/name/title/description）。
 * - PluginViewFrame.vue（chat_workbench_with_launcher）GET
 *   workbench/views/{plugin}/{view}，取 data.plugin 与
 *   data.page.content_path 作为 iframe src。
 * - PluginViewCard.vue GET chat/views/{view_id}（view_id = 消息 part 的
 *   id）取卡片快照 {html,data,revision,context,target,base_url,
 *   view_metadata}，把 html 塞进 sandbox="allow-scripts"（无
 *   allow-same-origin，opaque origin）的 srcdoc iframe，注入
 *   page-bridge-sdk.js 与 <base href=base_url>；chatViews.ts
 *   POST chat/views/{id}/actions（可 SSE）并在回执丢失时 GET
 *   .../actions/{interaction_id} 查结果。bridge SDK
 *   （dashboard/public/plugin_page_bridge.js）的 view.action() 发
 *   {action_id, interaction_id, expected_revision, data}，等回执
 *   {snapshot:{data,revision}, error}。
 *
 * 插件侧声明形状（摸底结论）：
 * - manifest（src/plugins/types.ts PluginManifest）只有静态页声明
 *   `pages?: Array<{name, title?}>`，发现靠目录扫描
 *   pages/<view>/index.html 或 views/<view>/index.html
 *   （plugin-install 域 listPluginViews，bundled + installed 真扫描）。
 * - PluginContext 没有 view 注册/emit/action 回调面：插件不能在聊天里
 *   发 view 卡片（chat pipeline 也没有 type:'view' part 的生产者；
 *   EmbedCard 是 Discord embed，不是 view），没有 view 实例/
 *   snapshot/revision 存储，也没有 view-action handler 注册表
 *   （与 plugins/extensions 的 HTTP route registry 缺失同源）。
 *
 * 处置：
 * - workbench 两条做真（degraded-sweep 已落地）：静态页发现 + 同一
 *   view-token 签发，列表无页面时真实空数组。
 * - GET chat/views/{view_id} 做真，但只对真实存在的声明：view_id 采用
 *   前端已有的页面地址形状 `page:{plugin_id}:{view_name}`
 *   （useChatWorkbench 的 page tab id 同款）。命中已声明静态页时返回
 *   真快照：html 是 index.html 原文（大小上限 + realpath 包含检查），
 *   data 为真实空对象（静态页无服务端状态），revision 由 html 内容
 *   哈希派生（内容变才变），base_url 指向既有 token 作用域资产路由
 *   （CSP sandbox + nosniff），activated 明示插件是否已加载（未加载
 *   仍可读静态页，与 workbench 一致，不执行任何插件代码）。非 page
 *   地址的 id 是不存在的 view 实例（无实例存储）→ 404
 *   VIEW_NOT_FOUND；插件不存在 → 404 PLUGIN_NOT_FOUND；插件无此
 *   view（含真实空集）→ 404 + available 列表。绝不编造 html/快照。
 * - POST chat/views/{view_id}/actions 与 GET .../actions/{id} 做真
 *   （view-actions 包）：执行子系统在 src/plugins/view-actions.ts——
 *   PluginContext.views.register 注册 handler（manifest pages 对齐
 *   校验、随插件启停/卸载清理），views.create 铸造实例（SQLite KV
 *   持久化 + 内存缓存），onMessage 返回 views 经 pipeline/chat-runs
 *   发 type:'view' part。POST 先形状校验（422/413），再解析实例
 *   （未知 404），expected_revision 不符给 409 REVISION_CONFLICT +
 *   当前 snapshot，handler 超时/异常隔离成 error 回执（revision
 *   不推进），成功推进 revision 并落回执；同一 interaction_id
 *   重放回执不重复执行。GET outcome 读回执，无回执 404。handler
 *   只拿到 principal 的 id/role，权限/confirmation 门在路由层。
 *   page: 地址在 handler 存在时按需物化为单例实例（初始 revision
 *   = html 内容 revision，之后 GET 快照返回实例 data/revision）；
 *   无 handler（插件未加载/未注册）给 409
 *   CHAT_VIEW_ACTION_UNAVAILABLE 明示，不假造回执。
 *
 * Envelope：handler 自带 AstrBot envelope，框架不二次包裹；
 * workbench 列表 data 是裸数组（前端直接用）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import {
  MAX_VIEW_ACTION_DATA_BYTES,
  cloneViewData,
  sharedViewActions,
  ViewDataError,
  type ViewActionPrincipal,
  type ViewActionService,
  type ViewReceipt,
} from '../../../plugins/view-actions.js';
import {
  bundledDirsOf,
  installRootOf,
  issueViewToken,
  listPluginViews,
  listSubdirs,
  resolvePluginDir,
  type PluginInstallDeps,
} from './plugin-install.js';

type Result = { status: number; body: unknown; headers?: Record<string, string> };
type Rec = Record<string, unknown>;

function ok(data: unknown, status = 200, headers?: Record<string, string>): Result {
  return { status, body: { status: 'ok', data }, ...(headers ? { headers } : {}) };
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

/**
 * View-action service for this request: injected override (tests) or the
 * process-wide shared service PluginManager registers handlers into.
 * Durable storage attaches lazily from deps so instances/receipts
 * survive restarts even if no bot wired it first.
 */
function viewActionsOf(ctx: V1Context): ViewActionService {
  const deps = depsOf(ctx);
  const injected = (deps['viewActions'] ?? rec(deps['opts'])['viewActions']) as
    | ViewActionService
    | undefined;
  const service = injected ?? sharedViewActions;
  const storage = deps['storage'] as Parameters<ViewActionService['attachStorage']>[0];
  if (storage) service.attachStorage(storage);
  return service;
}

/** Principal as the handler may see it: id/role only, never credentials. */
function principalOf(ctx: V1Context): ViewActionPrincipal | undefined {
  const principal = (ctx as { principal?: { id?: unknown; role?: unknown } }).principal;
  if (!principal || typeof principal.id !== 'string' || !principal.id) return undefined;
  return {
    id: principal.id,
    ...(typeof principal.role === 'string' ? { role: principal.role } : {}),
  };
}

const VIEW_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Inline html cap for chat-view snapshots (assets stay on the token route). */
const MAX_VIEW_HTML_BYTES = 4 * 1024 * 1024;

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
      // dashboard iframe loads it without a bearer token.
      content_path: `/api/v1/plugins/${encodeURIComponent(pluginName)}/views/${encodeURIComponent(viewName)}/_t/${token}/index.html`,
    },
  });
}

// ---------------------------------------------------------------------------
// Chat view cards: real snapshots for declared static pages addressed as
// `page:{plugin_id}:{view_name}` and for minted view instances; actions
// execute against the plugin handler registry (plugins/view-actions.ts).
// ---------------------------------------------------------------------------

interface ResolvedChatView {
  pluginName: string;
  viewName: string;
  title: string;
  /** Absolute directory holding the view index.html. */
  dir: string;
  manifest: Rec;
  activated: boolean;
}

/**
 * Parse a chat view_id. Only the page address shape the dashboard already
 * uses for page tabs (`page:{plugin}:{view}`, useChatWorkbench) names a
 * real declared view; anything else would be a view *instance* id, and
 * MohoBot has no instance store that could have minted one.
 */
function parseChatViewId(
  viewId: string,
): { pluginName: string; viewName: string } | 'malformed' | undefined {
  if (!viewId.startsWith('page:')) return undefined;
  const parts = viewId.slice('page:'.length).split(':');
  if (parts.length !== 2) return 'malformed';
  const [pluginName, viewName] = parts as [string, string];
  if (!VIEW_NAME_RE.test(pluginName) || pluginName !== path.basename(pluginName)) {
    return 'malformed';
  }
  if (!VIEW_NAME_RE.test(viewName)) return 'malformed';
  return { pluginName, viewName };
}

async function resolveChatView(
  deps: PluginInstallDeps & Rec,
  viewId: string,
): Promise<{ view: ResolvedChatView } | { error: Result }> {
  const parsed = parseChatViewId(viewId);
  if (parsed === undefined) {
    // Instance ids are resolved against the view-instance store by the
    // callers before reaching here; anything else names nothing real.
    return {
      error: err(404, `chat view not found: ${viewId}`, {
        code: 'VIEW_NOT_FOUND',
        view_id: viewId,
      }),
    };
  }
  if (parsed === 'malformed') {
    return {
      error: err(400, `invalid view_id: ${viewId} (expected page:{plugin_id}:{view_name})`, {
        code: 'INVALID_VIEW_ID',
        view_id: viewId,
      }),
    };
  }
  const { pluginName, viewName } = parsed;
  const pluginDir = await resolvePluginDir(deps, pluginName);
  if (!pluginDir) {
    return {
      error: err(404, `plugin not found: ${pluginName}`, {
        code: 'PLUGIN_NOT_FOUND',
        view_id: viewId,
        plugin_name: pluginName,
      }),
    };
  }
  const views = await listPluginViews(pluginDir);
  const view = views.find((candidate) => candidate.name === viewName);
  if (!view) {
    return {
      error: err(404, `plugin '${pluginName}' has no view '${viewName}'`, {
        code: 'VIEW_NOT_FOUND',
        view_id: viewId,
        plugin_name: pluginName,
        view_name: viewName,
        // Real (possibly empty) set of declared views, never invented.
        available: views.map((candidate) => candidate.name),
      }),
    };
  }
  return {
    view: {
      pluginName,
      viewName,
      title: view.title,
      dir: view.dir,
      manifest: await readManifest(pluginDir),
      activated: activatedPluginIds(deps).has(pluginName),
    },
  };
}

/**
 * Read the view entry html with the same containment discipline as the
 * token asset route: regular non-symlink file, realpath inside the view
 * directory, size cap. Revision is content-derived, so it changes exactly
 * when the shipped html changes.
 */
async function readChatViewHtml(
  view: ResolvedChatView,
): Promise<{ html: string; revision: number } | { error: Result }> {
  const entry = path.join(view.dir, 'index.html');
  let stat;
  try {
    stat = await fs.lstat(entry);
  } catch {
    return { error: err(404, 'plugin view entry not found', { code: 'VIEW_NOT_FOUND' }) };
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return { error: err(404, 'plugin view entry not found', { code: 'VIEW_NOT_FOUND' }) };
  }
  if (stat.size > MAX_VIEW_HTML_BYTES) {
    return {
      error: err(413, 'plugin view html is too large for a chat-view snapshot', {
        code: 'VIEW_TOO_LARGE',
        size: stat.size,
        limit: MAX_VIEW_HTML_BYTES,
      }),
    };
  }
  let realDir: string;
  let realEntry: string;
  try {
    [realDir, realEntry] = await Promise.all([fs.realpath(view.dir), fs.realpath(entry)]);
  } catch {
    return { error: err(404, 'plugin view entry not found', { code: 'VIEW_NOT_FOUND' }) };
  }
  if (realEntry !== realDir && !realEntry.startsWith(`${realDir}${path.sep}`)) {
    return { error: err(400, 'view entry escapes the plugin view directory', { code: 'INVALID_VIEW_ID' }) };
  }
  const html = await fs.readFile(realEntry, 'utf8');
  const revision = parseInt(
    crypto.createHash('sha256').update(html).digest('hex').slice(0, 8),
    16,
  ) >>> 0;
  return { html, revision };
}

async function getChatView(ctx: V1Context): Promise<Result> {
  const viewId = str(paramsOf(ctx)['view_id']);
  if (!viewId) return err(400, 'view_id required', { code: 'INVALID_VIEW_ID' });
  const deps = depsOf(ctx);
  const service = viewActionsOf(ctx);
  // Instance ids resolve against the instance store; the static page
  // (html/title/base_url) still comes from the plugin's declared view.
  const instance = await service.getInstance(viewId);
  const pageId = instance
    ? `page:${instance.pluginId}:${instance.viewName}`
    : viewId;
  const resolved = await resolveChatView(deps, pageId);
  if ('error' in resolved) {
    if (!instance && !viewId.startsWith('page:')) {
      return err(404, `chat view not found: ${viewId}`, {
        code: 'VIEW_NOT_FOUND',
        view_id: viewId,
      });
    }
    return resolved.error;
  }
  const { view } = resolved;
  const entry = await readChatViewHtml(view);
  if ('error' in entry) return entry.error;
  const token = issueViewToken(deps, view.pluginName, view.viewName);
  const description = str(view.manifest['description']);
  const i18n = rec(view.manifest['i18n']);
  return ok({
    id: viewId,
    plugin_name: view.pluginName,
    name: view.viewName,
    title: view.title,
    // Explicit live state: a not-loaded plugin page is still readable
    // static content; no plugin code runs to produce this snapshot.
    activated: view.activated,
    html: entry.html,
    // Instance state when the card was minted/materialized; a plain
    // static page has no server-side state, so {} + the content-derived
    // revision is its true snapshot.
    data: instance ? instance.data : {},
    revision: instance ? instance.revision : entry.revision,
    target: 'chat_message',
    // Relative assets resolve under the token-scoped asset route, which
    // serves them with CSP sandbox + nosniff; the card iframe itself is
    // sandboxed without allow-same-origin by PluginViewCard.
    base_url: `/api/v1/plugins/${encodeURIComponent(view.pluginName)}/views/${encodeURIComponent(view.viewName)}/_t/${token}/`,
    context: {
      plugin_name: view.pluginName,
      pageName: view.viewName,
      pageTitle: view.title,
      target: 'chat_message',
      activated: view.activated,
      ...(instance?.creator ? { creator: instance.creator } : {}),
      ...(instance?.sessionId ? { session_id: instance.sessionId } : {}),
    },
    view_metadata: {
      name: view.viewName,
      title: view.title,
      description,
      ...(Object.keys(i18n).length > 0 ? { i18n } : {}),
    },
  }, 200, {
    'x-content-type-options': 'nosniff',
    // Plugin-supplied html rides inside this JSON; direct navigation to
    // the snapshot URL must not become script execution in this origin.
    'content-security-policy': 'sandbox allow-scripts',
    'cache-control': 'private, no-store',
  });
}

/**
 * Action-route error: AstrBot envelope plus additive top-level
 * code/error/snapshot, which is what PluginViewCard's failure path and
 * the bridge view.action() rejection actually consume.
 */
function actionErr(
  status: number,
  code: string,
  message: string,
  data: Rec,
  snapshot?: { data: Rec; revision: number },
): Result {
  return {
    status,
    body: {
      status: 'error',
      message,
      code,
      error: { code, message },
      ...(snapshot ? { snapshot } : {}),
      data: { code, ...data },
    },
  };
}

/** Re-shape a page-resolution error for the action routes. */
function resolveActionError(error: Result): Result {
  const body = rec(error.body);
  const data = rec(body['data']);
  const code = str(data['code']) || 'VIEW_NOT_FOUND';
  return actionErr(error.status, code, str(body['message']), data);
}

/**
 * Receipt body: AstrBot envelope plus the top-level receipt fields
 * ({snapshot, error, interaction_id}) the bridge SDK / PluginViewCard
 * consume directly from the POST response and the outcome read.
 */
function receiptResult(receipt: ViewReceipt): Result {
  const data = {
    view_id: receipt.viewId,
    interaction_id: receipt.interactionId,
    action_id: receipt.actionId,
    snapshot: receipt.snapshot,
    error: receipt.error,
  };
  return {
    status: 200,
    body: { status: 'ok', data, ...data },
  };
}

async function runChatViewAction(ctx: V1Context): Promise<Result> {
  const viewId = str(paramsOf(ctx)['view_id']);
  if (!viewId) return err(400, 'view_id required', { code: 'INVALID_VIEW_ID' });
  const body = bodyOf(ctx);
  // Shape first (frontend maps 422 to INVALID_INPUT), then resolution,
  // then execution. Permission + confirmation already ran in the route
  // layer; the handler never sees an admin context.
  const actionId = str(body['action_id']);
  const interactionId = str(body['interaction_id']);
  const expectedRevision = body['expected_revision'];
  if (!actionId || actionId.length > 128
    || !interactionId || interactionId.length > 128
    || typeof expectedRevision !== 'number'
    || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
    return actionErr(
      422,
      'INVALID_INPUT',
      'action_id, interaction_id and integer expected_revision are required',
      { view_id: viewId },
    );
  }
  let actionData: Rec;
  try {
    actionData = cloneViewData(
      body['data'] === undefined ? {} : body['data'],
      MAX_VIEW_ACTION_DATA_BYTES,
      'action data',
    );
  } catch (error) {
    if (error instanceof ViewDataError) {
      const tooLarge = error.message.includes('exceeds');
      return actionErr(
        tooLarge ? 413 : 422,
        tooLarge ? 'DATA_TOO_LARGE' : 'INVALID_INPUT',
        error.message,
        { view_id: viewId, interaction_id: interactionId },
      );
    }
    throw error;
  }

  const deps = depsOf(ctx);
  const service = viewActionsOf(ctx);

  // Replay before resolution: a recorded interaction returns its receipt
  // even if the plugin has since unloaded.
  const recorded = await service.getReceipt(viewId, interactionId);
  if (recorded) return receiptResult(recorded);

  let instance = await service.getInstance(viewId);
  if (!instance) {
    if (!viewId.startsWith('page:')) {
      return actionErr(404, 'VIEW_NOT_FOUND', `chat view not found: ${viewId}`, {
        view_id: viewId, interaction_id: interactionId,
      });
    }
    const resolved = await resolveChatView(deps, viewId);
    if ('error' in resolved) return resolveActionError(resolved.error);
    const { view } = resolved;
    const entry = await readChatViewHtml(view);
    if ('error' in entry) return resolveActionError(entry.error);
    if (!service.hasHandler(view.pluginName, view.viewName)) {
      return actionErr(
        409,
        'CHAT_VIEW_ACTION_UNAVAILABLE',
        `plugin '${view.pluginName}' has no registered action handler for view `
        + `'${view.viewName}' (plugin not loaded, or it never called ctx.views.register)`,
        { view_id: viewId, interaction_id: interactionId },
        { data: {}, revision: entry.revision },
      );
    }
    // Materialize the page-addressed singleton instance; its initial
    // revision is the html content revision clients already hold.
    instance = await service.createInstance({
      id: viewId,
      pluginId: view.pluginName,
      viewName: view.viewName,
      data: {},
      revision: entry.revision,
      creator: principalOf(ctx)?.id,
    });
  }

  const outcome = await service.executeAction({
    viewId: instance.id,
    actionId,
    interactionId,
    expectedRevision,
    data: actionData,
    principal: principalOf(ctx),
  });
  switch (outcome.kind) {
    case 'ok':
    case 'handler_error':
      // Handler failure/timeout is an application-level error receipt
      // (200 + error + unchanged snapshot), which is the shape the
      // bridge view.action() promise resolves with.
      return receiptResult(outcome.receipt);
    case 'conflict':
      return actionErr(
        409,
        'REVISION_CONFLICT',
        'chat view changed since it was loaded; reload the snapshot before acting',
        { view_id: viewId, interaction_id: interactionId },
        outcome.snapshot,
      );
    case 'no_handler':
      return actionErr(
        409,
        'CHAT_VIEW_ACTION_UNAVAILABLE',
        `plugin '${outcome.instance.pluginId}' has no registered action handler for view `
        + `'${outcome.instance.viewName}' (plugin not loaded, or it never called ctx.views.register)`,
        { view_id: viewId, interaction_id: interactionId },
        { data: outcome.instance.data, revision: outcome.instance.revision },
      );
    case 'not_found':
      return actionErr(404, 'VIEW_NOT_FOUND', `chat view not found: ${viewId}`, {
        view_id: viewId, interaction_id: interactionId,
      });
  }
}

async function getChatViewAction(ctx: V1Context): Promise<Result> {
  const viewId = str(paramsOf(ctx)['view_id']);
  const interactionId = str(paramsOf(ctx)['interaction_id']);
  if (!viewId || !interactionId) {
    return err(400, 'view_id and interaction_id are required', { code: 'INVALID_VIEW_ID' });
  }
  const service = viewActionsOf(ctx);
  const receipt = await service.getReceipt(viewId, interactionId);
  if (receipt) return receiptResult(receipt);
  // No receipt: distinguish an unknown view (404 VIEW_NOT_FOUND) from a
  // known view whose interaction was never accepted/recorded.
  const instance = await service.getInstance(viewId);
  if (!instance) {
    if (!viewId.startsWith('page:')) {
      return actionErr(404, 'VIEW_NOT_FOUND', `chat view not found: ${viewId}`, {
        view_id: viewId, interaction_id: interactionId,
      });
    }
    const resolved = await resolveChatView(depsOf(ctx), viewId);
    if ('error' in resolved) return resolveActionError(resolved.error);
  }
  return actionErr(
    404,
    'ACTION_OUTCOME_NOT_FOUND',
    `no recorded outcome for interaction ${interactionId} on view ${viewId} `
    + '(the action was never accepted, or its receipt has expired)',
    { view_id: viewId, interaction_id: interactionId },
  );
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
    method: 'GET', path: '/api/v1/chat/views/{view_id}', action: 'v1.chat.get-chat-view-api-v1-chat-views-view-id-get', permission: 'chat.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json',
    handler: (ctx: V1Context) => getChatView(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/chat/views/{view_id}/actions', action: 'v1.chat.run-chat-view-action-api-v1-chat-views-view-id-actions-post', permission: 'chat.write', risk: 'impact', confirmation: true, auth: 'session', status: 'real', transport: 'json',
    handler: (ctx: V1Context) => runChatViewAction(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/chat/views/{view_id}/actions/{interaction_id}', action: 'v1.chat.get-chat-view-action-api-v1-chat-views-view-id-actions-interaction-id-get', permission: 'chat.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json',
    handler: (ctx: V1Context) => getChatViewAction(ctx),
  }),
];
