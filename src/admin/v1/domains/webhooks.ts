/**
 * AstrBot `/api/v1/webhooks/platforms/{webhook_uuid}` 域
 * （degraded-sweep 包）。
 *
 * 保持 degraded，理由：MohoBot 没有平台 webhook 子系统——没有
 * webhook_uuid 注册表（uuid -> bot/平台/签名密钥的绑定）、没有各
 * 平台的签名校验（HMAC/verify token）、没有入站事件到消息管线的
 * 适配器。MohoBot 的平台接入是 discord 网关长连接，不走 webhook。
 *
 * 安全边界：这两条是 auth:'public' 路由。绝不裸开未鉴权写入口：
 * - GET verify 不回显 hub.challenge 之类验证串——对未知 uuid 回显
 *   等于替任何人完成平台验证绑定，是假成功。
 * - POST receive 不接受、不落盘、不触发任何处理，直接拒绝。
 * 响应形状对齐 AstrBot envelope 错误形，平台侧收到明确的 404
 * （未知 webhook），而不是 200 假装已接收。将来做真需要先有
 * uuid 注册表 + 每平台签名校验设计，再谈入站管线。
 *
 * Envelope：handler 自带 AstrBot envelope，框架不二次包裹。
 */
import { defineRoute, type V1Context, type V1Route } from '../registry.js';

type Result = { status: number; body: unknown };
type Rec = Record<string, unknown>;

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

const NOTE = 'MohoBot has no platform webhook subsystem: no webhook registry, '
  + 'no per-platform signature verification, and no inbound webhook pipeline. '
  + 'Platform access is via the Discord gateway connection.';

function unknownWebhook(ctx: V1Context): Result {
  const uuid = str(paramsOf(ctx)['webhook_uuid']);
  if (!UUID_RE.test(uuid)) {
    return err(400, 'webhook_uuid must be a UUID', {
      degraded: true,
      code: 'PLATFORM_WEBHOOK_UNAVAILABLE',
    });
  }
  return err(404, `degraded: unknown platform webhook; ${NOTE}`, {
    degraded: true,
    code: 'PLATFORM_WEBHOOK_UNAVAILABLE',
    webhook_uuid: uuid,
    accepted: false,
  });
}

export const routes: V1Route[] = [
  defineRoute({
    method: 'GET', path: '/api/v1/webhooks/platforms/{webhook_uuid}', action: 'v1.webhooks.verify-platform-webhook', risk: 'read', confirmation: false, auth: 'public', status: 'degraded', transport: 'json',
    handler: (ctx: V1Context) => unknownWebhook(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/webhooks/platforms/{webhook_uuid}', action: 'v1.webhooks.receive-platform-webhook', risk: 'reversible', confirmation: false, auth: 'public', status: 'degraded', transport: 'json',
    handler: (ctx: V1Context) => unknownWebhook(ctx),
  }),
];
