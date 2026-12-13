/**
 * AstrBot `/api/v1/webhooks/platforms/{webhook_uuid}` 域（真实现）。
 *
 * MohoBot 没有 AstrBot 式平台适配器注册流（bots 域只支持 discord 网关），
 * 因此 webhook 注册表以 bot 配置文件为准：某个 bot 的 YAML 里声明
 *
 *   webhook:
 *     uuid: <uuid>            # 平台侧配置的回调 URL 尾段
 *     secretEnv: MY_WEBHOOK_SECRET      # HMAC 密钥所在环境变量名
 *     verifyTokenEnv: MY_VERIFY_TOKEN   # 可选，GET hub 验证 token 的环境变量名
 *     enabled: true
 *
 * 密钥永不落盘、永不回显、永不进日志：配置里只有 env 占位名，校验时从
 * 进程环境解析。uuid 未注册 / bot 停用 / secret 未配置一律明确拒绝，
 * 绝不裸开未鉴权写入口（这两条是 auth:'public'，鉴权完全靠签名）。
 *
 * 签名方案（入站，两种格式任一通过即可，详见 docs/WEBHOOKS.md）：
 * 1. 标准格式（GitHub 式）：头 `x-hub-signature-256: sha256=<hex>`，
 *    hex = HMAC-SHA256(secret, 原始请求 body 字节)。v1 transport 把原始
 *    字节透传为 ctx.rawBody，故真 GitHub 投递可直接验；无原始字节时
 *    （进程内调用）退化为对 canonical-json 字节验。GitHub 自身不带
 *    时间戳头，防重放靠去重：`x-github-delivery`（或下述 id 头）作
 *    事件键，缺失时用签名本身作键，同一投递重放被去重表拦截。
 * 2. Moho 格式（既有发送方兼容）：头 `x-moho-webhook-timestamp`
 *    （Unix 秒）+ `x-moho-webhook-signature: sha256=<hex>`，hex =
 *    HMAC-SHA256(secret, `<timestamp>.<canonical-json(body)>`)，
 *    canonical-json 为键排序的紧凑 JSON（见 canonicalJson /
 *    signWebhookPayload 导出）。
 * - 时间戳头只要出现就必验：与服务器时间差 > 300s 一律拒绝（两种
 *   格式都一样，防重放窗口）；Moho 格式无时间戳头不通过，标准格式
 *   可无（GitHub 即如此），但带了过期时间戳照样拒绝。
 * - 头 `x-moho-webhook-id`（可选）/ `x-github-delivery`: 事件去重键。
 * 校验一律 timingSafeEqual（先哈希再常时比较，长度不泄漏）。
 *
 * 事件处置：签名通过后事件先落 SQLite 事件日志（webhooks-store，只存
 * 元数据+payload 哈希，不存原文），再把消息形状的事件送进该 bot 的正式
 * pipeline（deps.webhookRunner，宿主在 src/index.ts 接 runChatPipeline，
 * 与网关 DM 同一条授权/插件/记忆链；合成作者永不是 bot manager，管理
 * 命令面关闭）。无消息文本的事件只记录并明示 recorded，不假装进管线；
 * pipeline 不可用（bot 未运行/未接线）明确 503 且事件标记 failed，
 * 平台重试同一事件 id 可重新投递。重复投递返回 duplicate 明示。
 *
 * GET verify：仅当注册表里有 verifyTokenEnv 且 hub.verify_token 匹配
 * （常时比较）时才回显 hub.challenge；未知 uuid / 无 token 配置绝不回显。
 *
 * 出站：AstrBot /api/v1 表面没有订阅管理路由，本仓也没有出站投递
 * 子系统（不是 degraded 路由，是不存在的表面）。将来接投递、或外部
 * 发送方要同时兼容两种接收方时，用 buildWebhookDeliveryHeaders 导出：
 * 一次产出标准头 + Moho 头 + 应原样发送的 body 字节。
 *
 * Envelope：handler 自带 AstrBot envelope，框架不二次包裹。
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import type { MohoMessage } from '../../../core/types.js';
import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import { resolveBotsConfigStore } from './bots-store.js';
import { WebhooksStore } from './webhooks-store.js';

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
function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;
export const WEBHOOK_TIMESTAMP_WINDOW_SECONDS = 300;
export const WEBHOOK_MAX_PAYLOAD_BYTES = 256_000;
const MAX_TEXT_CHARS = 20_000;
const MIN_SECRET_LENGTH = 16;
const DEFAULT_RATE_LIMIT = { max: 120, windowMs: 60_000 };

/** One registered platform webhook, resolved from bot config. Secrets stay env names. */
export interface WebhookRegistration {
  uuid: string;
  botId: string;
  enabled: boolean;
  secretEnv?: string;
  verifyTokenEnv?: string;
}

/** Host-injected formal-pipeline entry for one bot (src/index.ts wiring). */
export type WebhookRunner = (
  botId: string,
  message: MohoMessage,
) => Promise<{ outcome: string; reason?: string; reply?: string }>;

interface WebhookDeps {
  dataDir?: string;
  rootDir?: string;
  botsConfigDir?: string;
  botsStore?: unknown;
  botsConfigStore?: unknown;
  webhookRunner?: WebhookRunner;
  /** Test/operator override for the config-derived registry. */
  webhookRegistry?: WebhookRegistration[] | (() => Promise<WebhookRegistration[]> | WebhookRegistration[]);
  /** Environment used to resolve secretEnv placeholders (tests inject). */
  webhookEnv?: Record<string, string | undefined>;
  webhookRateLimit?: { max: number; windowMs: number };
  webhooksStore?: WebhooksStore;
  opts?: WebhookDeps & Record<string, unknown>;
}

function depsOf(ctx: V1Context): WebhookDeps {
  const deps = rec((ctx as { deps?: unknown }).deps) as WebhookDeps;
  const opts = rec(deps.opts) as WebhookDeps;
  return { ...opts, ...deps, opts: deps.opts };
}

/** Stable canonical JSON: object keys sorted recursively, compact separators. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  const entries = Object.entries(value as Rec)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`;
}

/** Signature a sender must produce: hex HMAC-SHA256 over `<timestamp>.<canonical-json>`. */
export function signWebhookPayload(secret: string, timestampSeconds: number, body: unknown): string {
  return createHmac('sha256', secret)
    .update(`${timestampSeconds}.${canonicalJson(body)}`, 'utf8')
    .digest('hex');
}

/**
 * Standard (GitHub-style) signature header value for a delivery:
 * `sha256=<hex HMAC-SHA256(secret, raw body bytes)>`. The bytes signed
 * here must be the exact bytes sent on the wire.
 */
export function signHubSignature(secret: string, rawBody: Buffer | string): string {
  const bytes = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
  return `sha256=${createHmac('sha256', secret).update(bytes).digest('hex')}`;
}

export interface WebhookDelivery {
  /** Exact body bytes to send (canonical JSON); sign/verify against these. */
  body: string;
  /** Both signature schemes at once, so either receiver style verifies. */
  headers: Record<string, string>;
}

/**
 * Build an outbound webhook delivery carrying BOTH signature formats:
 * the standard `x-hub-signature-256` (GitHub-style, over the raw body
 * bytes) and the Moho `x-moho-webhook-timestamp` +
 * `x-moho-webhook-signature` pair (over `<timestamp>.<canonical-json>`),
 * plus `x-moho-webhook-id` when an event id is given. Send `body`
 * verbatim — re-serializing it would break the standard signature.
 * MohoBot has no outbound delivery subsystem yet; this is the signing
 * surface any future sender (or an external sender targeting MohoBot)
 * should use instead of inventing a third scheme.
 */
export function buildWebhookDeliveryHeaders(
  secret: string,
  body: unknown,
  opts: { timestampSeconds?: number; eventId?: string } = {},
): WebhookDelivery {
  const timestamp = opts.timestampSeconds ?? Math.floor(Date.now() / 1000);
  const wireBody = canonicalJson(body);
  return {
    body: wireBody,
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': signHubSignature(secret, wireBody),
      'x-moho-webhook-timestamp': String(timestamp),
      'x-moho-webhook-signature': `sha256=${signWebhookPayload(secret, timestamp, body)}`,
      ...(opts.eventId ? { 'x-moho-webhook-id': opts.eventId } : {}),
    },
  };
}

function constantTimeEqual(a: string, b: string): boolean {
  const left = createHash('sha256').update(a, 'utf8').digest();
  const right = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(left, right);
}

async function registryOf(deps: WebhookDeps): Promise<WebhookRegistration[]> {
  const override = deps.webhookRegistry ?? deps.opts?.webhookRegistry;
  if (override) return typeof override === 'function' ? await override() : override;
  const store = resolveBotsConfigStore(deps as Parameters<typeof resolveBotsConfigStore>[0]);
  if (!store) return [];
  const records = await store.list().catch(() => []);
  const registrations: WebhookRegistration[] = [];
  for (const record of records) {
    const webhook = rec(record.config['webhook']);
    const uuid = str(webhook['uuid']).toLowerCase();
    if (!UUID_RE.test(uuid)) continue;
    registrations.push({
      uuid,
      botId: record.id,
      enabled: record.enabled && webhook['enabled'] !== false,
      secretEnv: str(webhook['secretEnv']) || undefined,
      verifyTokenEnv: str(webhook['verifyTokenEnv']) || undefined,
    });
  }
  return registrations;
}

async function registrationOf(deps: WebhookDeps, uuid: string): Promise<WebhookRegistration | undefined> {
  const registrations = await registryOf(deps);
  return registrations.find((entry) => entry.uuid === uuid);
}

function resolveSecret(deps: WebhookDeps, envName: string | undefined): string | undefined {
  if (!envName || !ENV_NAME_RE.test(envName)) return undefined;
  const env = deps.webhookEnv ?? deps.opts?.webhookEnv ?? process.env;
  const value = env[envName];
  return typeof value === 'string' && value.length >= MIN_SECRET_LENGTH ? value : undefined;
}

const storeCache = new Map<string, WebhooksStore>();
function storeOf(deps: WebhookDeps): WebhooksStore | undefined {
  const injected = deps.webhooksStore ?? deps.opts?.webhooksStore;
  if (injected) return injected;
  const dataDir = deps.dataDir ?? deps.opts?.dataDir;
  const rootDir = deps.rootDir ?? deps.opts?.rootDir;
  if (!dataDir && !rootDir) return undefined;
  const key = dataDir ?? `${rootDir}/data`;
  let store = storeCache.get(key);
  if (!store) {
    try {
      store = new WebhooksStore({ dataDir, rootDir });
    } catch {
      return undefined;
    }
    storeCache.set(key, store);
  }
  return store;
}

/* Fixed-window per-uuid rate limit for the public surface. */
const rateWindows = new Map<string, { windowStart: number; count: number }>();
function rateLimited(deps: WebhookDeps, uuid: string, now: number): boolean {
  const limit = deps.webhookRateLimit ?? deps.opts?.webhookRateLimit ?? DEFAULT_RATE_LIMIT;
  const current = rateWindows.get(uuid);
  if (!current || now - current.windowStart >= limit.windowMs) {
    rateWindows.set(uuid, { windowStart: now, count: 1 });
    if (rateWindows.size > 4096) {
      for (const [key, value] of rateWindows) {
        if (now - value.windowStart >= limit.windowMs) rateWindows.delete(key);
      }
    }
    return false;
  }
  current.count += 1;
  return current.count > limit.max;
}

function headerOf(ctx: V1Context, name: string): string {
  const headers = rec((ctx as { headers?: unknown }).headers);
  const value = headers[name];
  return typeof value === 'string' ? value.trim() : '';
}

interface ExtractedEvent {
  eventType: string;
  text: string;
  authorId: string;
  authorName: string;
  channelId: string;
  dm: boolean;
}

/**
 * Generic platform-event extraction. Accepts flat
 * `{type, content|text, author_id, channel_id}` and nested
 * `{type, message:{content|text, author:{id,name|username}, channel:{id}}}`.
 * Platform-specific adapters (QQ official etc.) do not exist in MohoBot;
 * senders adapt to this shape, anything else is recorded event-only.
 */
function extractEvent(body: Rec): ExtractedEvent {
  const data = rec(body['data']);
  const message = Object.keys(rec(body['message'])).length > 0 ? rec(body['message']) : rec(data['message']);
  const node = Object.keys(message).length > 0 ? message : body;
  const author = rec(node['author']);
  const channel = rec(node['channel']);
  const text = str(node['content']) || str(node['text']) || str(body['content']) || str(body['text']);
  const authorId = str(author['id']) || str(node['author_id']) || str(body['author_id']) || 'unknown';
  const authorName = str(author['name']) || str(author['username']) || str(node['author_name']) || authorId;
  const channelId = str(channel['id']) || str(node['channel_id']) || str(body['channel_id']);
  return {
    eventType: str(body['type']) || str(body['event']) || str(body['event_type']) || (text ? 'message' : 'event'),
    text,
    authorId,
    authorName,
    channelId,
    dm: !channelId || channel['dm'] === true,
  };
}

async function verifyPlatformWebhook(ctx: V1Context): Promise<Result> {
  const uuid = str(paramsOf(ctx)['webhook_uuid']).toLowerCase();
  if (!UUID_RE.test(uuid)) {
    return err(400, 'webhook_uuid must be a UUID', { code: 'invalid_webhook_uuid' });
  }
  const deps = depsOf(ctx);
  const registration = await registrationOf(deps, uuid);
  if (!registration) {
    return err(404, 'unknown platform webhook', { code: 'unknown_webhook', webhook_uuid: uuid, accepted: false });
  }
  if (!registration.enabled) {
    return err(503, 'platform webhook is disabled', { code: 'webhook_disabled', webhook_uuid: uuid, accepted: false });
  }
  const verifyToken = resolveSecret(deps, registration.verifyTokenEnv);
  if (!verifyToken) {
    return err(503, 'platform webhook verify token is not configured', {
      code: 'webhook_verify_token_unconfigured', webhook_uuid: uuid, accepted: false,
    });
  }
  const query = (ctx as { query?: unknown }).query;
  const param = (name: string): string => (query instanceof URLSearchParams ? str(query.get(name)) : '');
  const challenge = param('hub.challenge');
  const presented = param('hub.verify_token');
  if (!challenge) {
    return err(400, 'hub.challenge is required', { code: 'missing_challenge', webhook_uuid: uuid });
  }
  if (!presented || !constantTimeEqual(presented, verifyToken)) {
    return err(401, 'hub.verify_token mismatch', { code: 'verify_token_mismatch', webhook_uuid: uuid, accepted: false });
  }
  return ok({ webhook_uuid: uuid, verified: true, challenge });
}

async function receivePlatformWebhook(ctx: V1Context): Promise<Result> {
  const uuid = str(paramsOf(ctx)['webhook_uuid']).toLowerCase();
  if (!UUID_RE.test(uuid)) {
    return err(400, 'webhook_uuid must be a UUID', { code: 'invalid_webhook_uuid' });
  }
  const deps = depsOf(ctx);
  const now = Date.now();
  if (rateLimited(deps, uuid, now)) {
    return err(429, 'webhook rate limit exceeded', { code: 'webhook_rate_limited', webhook_uuid: uuid, accepted: false });
  }
  const registration = await registrationOf(deps, uuid);
  if (!registration) {
    return err(404, 'unknown platform webhook', { code: 'unknown_webhook', webhook_uuid: uuid, accepted: false });
  }
  if (!registration.enabled) {
    return err(503, 'platform webhook is disabled', { code: 'webhook_disabled', webhook_uuid: uuid, accepted: false });
  }
  const secret = resolveSecret(deps, registration.secretEnv);
  if (!secret) {
    // No secret configured = refuse, never accept unsigned traffic.
    return err(503, 'platform webhook secret is not configured; refusing unsigned events', {
      code: 'webhook_secret_unconfigured', webhook_uuid: uuid, accepted: false,
    });
  }
  const body = (ctx as { body?: unknown }).body;
  if (!body || typeof body !== 'object' || Array.isArray(body) || Buffer.isBuffer(body)) {
    return err(400, 'webhook payload must be a JSON object', { code: 'invalid_payload', webhook_uuid: uuid, accepted: false });
  }
  const canonical = canonicalJson(body);
  const rawBody = Buffer.isBuffer((ctx as { rawBody?: unknown }).rawBody)
    ? ((ctx as { rawBody?: Buffer }).rawBody as Buffer)
    : undefined;
  const payloadBytes = Math.max(Buffer.byteLength(canonical, 'utf8'), rawBody?.length ?? 0);
  if (payloadBytes > WEBHOOK_MAX_PAYLOAD_BYTES) {
    return err(413, `webhook payload exceeds ${WEBHOOK_MAX_PAYLOAD_BYTES} bytes`, {
      code: 'payload_too_large', webhook_uuid: uuid, accepted: false,
    });
  }
  // Replay window: a timestamp header, when present, is always enforced
  // (both schemes). The Moho scheme requires it; the standard GitHub
  // scheme has none, so there dedupe (delivery id / signature) is the
  // replay guard instead.
  const timestampRaw = headerOf(ctx, 'x-moho-webhook-timestamp');
  const timestamp = Number(timestampRaw);
  const hasTimestamp = timestampRaw.length > 0;
  if (hasTimestamp && (!Number.isInteger(timestamp) || timestamp <= 0)) {
    return err(401, 'x-moho-webhook-timestamp header must be unix seconds', {
      code: 'missing_timestamp', webhook_uuid: uuid, accepted: false,
    });
  }
  if (hasTimestamp && Math.abs(Math.floor(now / 1000) - timestamp) > WEBHOOK_TIMESTAMP_WINDOW_SECONDS) {
    return err(401, 'webhook timestamp outside the replay window', {
      code: 'stale_timestamp', webhook_uuid: uuid, accepted: false,
    });
  }

  // Scheme 1 (standard, GitHub-style): x-hub-signature-256 over the raw
  // body bytes; canonical-json bytes when no raw body reached us.
  const hubPresented = headerOf(ctx, 'x-hub-signature-256');
  const hubMatch = /^sha256=([0-9a-fA-F]{64})$/.exec(hubPresented);
  const hubExpected = signHubSignature(secret, rawBody ?? canonical).slice('sha256='.length);
  const hubOk = hubMatch !== null && constantTimeEqual(hubMatch[1]!.toLowerCase(), hubExpected);

  // Scheme 2 (Moho, existing senders): timestamp + signature over
  // `<timestamp>.<canonical-json>`.
  const mohoPresented = headerOf(ctx, 'x-moho-webhook-signature').replace(/^sha256=/i, '').toLowerCase();
  const mohoExpected = hasTimestamp ? signWebhookPayload(secret, timestamp, body) : '';
  const mohoOk = hasTimestamp
    && /^[0-9a-f]{64}$/.test(mohoPresented)
    && constantTimeEqual(mohoPresented, mohoExpected);

  if (!hubOk && !mohoOk) {
    if (!hubPresented && !mohoPresented) {
      return err(401, 'webhook signature header is required (x-hub-signature-256 or x-moho-webhook-signature)', {
        code: 'missing_signature', webhook_uuid: uuid, accepted: false,
      });
    }
    if (mohoPresented && !hasTimestamp && !hubPresented) {
      return err(401, 'x-moho-webhook-timestamp header (unix seconds) is required', {
        code: 'missing_timestamp', webhook_uuid: uuid, accepted: false,
      });
    }
    return err(401, 'webhook signature verification failed', {
      code: 'signature_mismatch', webhook_uuid: uuid, accepted: false,
    });
  }
  const verifiedSignature = hubOk ? hubExpected : mohoExpected;

  const event = extractEvent(body as Rec);
  if (!str((body as Rec)['type']) && !str((body as Rec)['event']) && !str((body as Rec)['event_type'])) {
    const githubEvent = headerOf(ctx, 'x-github-event');
    if (githubEvent) event.eventType = githubEvent.slice(0, 100);
  }
  const eventKey = (headerOf(ctx, 'x-moho-webhook-id') || headerOf(ctx, 'x-github-delivery')
    || str((body as Rec)['id']) || str((body as Rec)['event_id']) || verifiedSignature)
    .slice(0, 200);
  const store = storeOf(deps);
  if (!store) {
    return err(503, 'webhook event store is unavailable', {
      code: 'webhook_store_unavailable', webhook_uuid: uuid, accepted: false,
    });
  }
  const claim = store.claimEvent({
    webhookUuid: uuid,
    eventKey,
    eventType: event.eventType.slice(0, 100),
    payloadSha256: createHash('sha256').update(canonical, 'utf8').digest('hex'),
    payloadBytes,
  });
  if (claim === 'duplicate') {
    return ok({ webhook_uuid: uuid, accepted: false, duplicate: true, event_id: eventKey });
  }

  if (!event.text) {
    store.finishEvent(uuid, eventKey, 'recorded', 'no message text; recorded event-only');
    return ok({
      webhook_uuid: uuid, accepted: true, recorded: true, pipeline: 'skipped_no_message',
      event_id: eventKey, event_type: event.eventType,
    });
  }

  const runner = deps.webhookRunner ?? deps.opts?.webhookRunner;
  if (typeof runner !== 'function') {
    store.finishEvent(uuid, eventKey, 'failed', 'pipeline runner not wired');
    return err(503, 'webhook pipeline is not wired to a running bot', {
      code: 'webhook_pipeline_unavailable', webhook_uuid: uuid, accepted: false, event_id: eventKey,
    });
  }
  const truncated = event.text.length > MAX_TEXT_CHARS;
  const message: MohoMessage = {
    id: `webhook-${uuid}-${eventKey}`.slice(0, 200),
    platform: 'webhook',
    botId: registration.botId,
    channel: {
      id: `webhook:${uuid}:${event.channelId || event.authorId}`,
      name: 'webhook',
      dm: event.dm,
    },
    // Synthetic author is never a bot manager: admin text commands stay closed.
    author: { id: `webhook:${uuid}:${event.authorId}`, username: event.authorName, bot: false },
    content: truncated ? event.text.slice(0, MAX_TEXT_CHARS) : event.text,
    mentionsBot: true,
    attachments: [],
    createdAt: now,
  };
  try {
    const outcome = await runner(registration.botId, message);
    store.finishEvent(uuid, eventKey, 'accepted', `pipeline outcome: ${outcome.outcome}`);
    return ok({
      webhook_uuid: uuid,
      accepted: true,
      duplicate: false,
      event_id: eventKey,
      event_type: event.eventType,
      outcome: outcome.outcome,
      ...(outcome.reason ? { reason: outcome.reason } : {}),
      ...(outcome.reply ? { reply: outcome.reply } : {}),
      ...(truncated ? { truncated: true } : {}),
    });
  } catch {
    store.finishEvent(uuid, eventKey, 'failed', 'pipeline runner error');
    return err(503, 'webhook pipeline failed to process the event; retry is safe', {
      code: 'webhook_pipeline_failed', webhook_uuid: uuid, accepted: false, event_id: eventKey,
    });
  }
}

export const routes: V1Route[] = [
  defineRoute({
    method: 'GET', path: '/api/v1/webhooks/platforms/{webhook_uuid}', action: 'v1.webhooks.verify-platform-webhook', risk: 'read', confirmation: false, auth: 'public', status: 'real', transport: 'json',
    handler: (ctx: V1Context) => verifyPlatformWebhook(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/webhooks/platforms/{webhook_uuid}', action: 'v1.webhooks.receive-platform-webhook', risk: 'reversible', confirmation: false, auth: 'public', status: 'real', transport: 'json',
    handler: (ctx: V1Context) => receivePlatformWebhook(ctx),
  }),
];
