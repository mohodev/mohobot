/**
 * AstrBot `/api/v1/im/*` 域（degraded-sweep 包）。
 *
 * - GET im/bots 做真：列真实运行中的 bot（MohoBot 平台为 discord，
 *   adapter 原样报告），数据来自 bot snapshots / botControl facade，
 *   无运行中 bot 时真实空数组。前端 dashboard 目前没有页面调用它
 *   （只有 generated client），data 给裸数组、每项带 id/bot_id，
 *   兼容「active IM bot IDs」的语义。
 * - POST im/messages 保持 degraded：admin 层没有安全的消息投递
 *   facade。BotControlFacade 只有 restart/reload/enable，
 *   discordChatLog 是只读日志缓冲（record/query/clear），都不能
 *   发消息；网关发送能力在 bot runtime 内部，未暴露 channel
 *   校验（目标 channel 是否属于该 bot/可写）、防滥用限流与审计
 *   绑定。裸开一个「按 UMO 任意发消息」入口等于给被盗 session
 *   一个冒充 bot 群发面，所以先校验形状、再明确 409，绝不假装
 *   已投递。卡点：需要 runtime 暴露 sendToChannel(botId, channelId,
 *   content) 且做 channel 归属校验 + 限流后才能做真。
 *
 * Envelope：handler 自带 AstrBot envelope，框架不二次包裹。
 */
import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import { botSummaries } from './agent-configs.js';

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
function bodyOf(ctx: V1Context): Rec {
  return rec((ctx as { body?: unknown }).body);
}
function depsOf(ctx: V1Context): Rec {
  return rec((ctx as { deps?: unknown }).deps);
}
function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

async function listImBots(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const opts = rec(deps['opts']);
  const snapshotsFn = (deps['snapshots'] ?? opts['snapshots']) as
    | (() => unknown[])
    | undefined;
  const gatewayByBot = new Map<string, Rec>();
  try {
    for (const row of typeof snapshotsFn === 'function' ? snapshotsFn() ?? [] : []) {
      const bot = rec(row);
      if (typeof bot['id'] === 'string') gatewayByBot.set(bot['id'], rec(bot['gateway']));
    }
  } catch {
    // botSummaries already tolerates snapshot failure via botControl.
  }
  const bots = botSummaries(deps)
    .filter((bot) => bot.running)
    .map((bot) => {
      const gateway = gatewayByBot.get(bot.id) ?? {};
      return {
        id: bot.id,
        bot_id: bot.id,
        name: bot.name,
        platform: bot.adapter,
        type: bot.adapter,
        running: true,
        connected: gateway['connected'] === true,
        sessions: bot.sessions,
      };
    });
  return ok(bots);
}

const MAX_MESSAGE_CHARS = 4000;

async function sendImMessage(ctx: V1Context): Promise<Result> {
  const body = bodyOf(ctx);
  const umo = str(body['umo']);
  if (!umo || umo.length > 512) return err(400, 'umo is required');
  // UMO shape: <platform>:<message_type>:<session_id> (see
  // conversations domain / chatConfigBinding). Validate before the
  // degraded refusal so callers can tell bad input from unsupported.
  const parts = umo.split(':');
  if (parts.length < 3 || !parts[0] || !parts[2]) {
    return err(400, 'umo must look like <platform>:<message_type>:<session_id>');
  }
  const message = body['message'];
  const text = typeof message === 'string'
    ? message
    : Array.isArray(message)
      ? message
        .map((part) => str(rec(part)['text']))
        .filter(Boolean)
        .join('')
      : '';
  if (!text.trim()) return err(400, 'message must contain text');
  if (text.length > MAX_MESSAGE_CHARS) {
    return err(400, `message must be at most ${MAX_MESSAGE_CHARS} characters`);
  }
  return err(
    409,
    'degraded: MohoBot admin has no channel-validated IM send facade; '
      + 'messages cannot be delivered from this endpoint yet',
    {
      degraded: true,
      code: 'IM_SEND_UNAVAILABLE',
      umo,
      delivered: false,
    },
  );
}

export const routes: V1Route[] = [
  defineRoute({
    method: 'GET', path: '/api/v1/im/bots', action: 'v1.im.list-im-bots', permission: 'chat.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json',
    handler: (ctx: V1Context) => listImBots(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/im/messages', action: 'v1.im.send-im-message', permission: 'chat.write', risk: 'reversible', confirmation: false, auth: 'session', status: 'degraded', transport: 'json',
    handler: (ctx: V1Context) => sendImMessage(ctx),
  }),
];
