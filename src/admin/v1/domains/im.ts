/**
 * AstrBot `/api/v1/im/*` 域。
 *
 * - GET im/bots 做真：列真实运行中的 bot（MohoBot 平台为 discord，
 *   adapter 原样报告），数据来自 bot snapshots / botControl facade，
 *   无运行中 bot 时真实空数组。前端 dashboard 目前没有页面调用它
 *   （只有 generated client），data 给裸数组、每项带 id/bot_id，
 *   兼容「active IM bot IDs」的语义。
 * - POST im/messages 做真（im-messages 包）：经宿主注入的
 *   sendImMessage capability（src/admin/im-send.ts，模式同
 *   applyMcpServers/applyToolCommandPolicy）由 bot runtime 的
 *   Discord gateway 真实投递。UMO 形状
 *   `<botId>:<GroupMessage|FriendMessage>:<channelId|userId>`
 *   （session-policy 的 umoForMessage）；head 也可写平台名
 *   `discord`，此时必须恰有一个运行中的 Discord bot，否则
 *   明确报错要求写 bot id。只支持 Discord：非 Discord bot /
 *   非文本 part（图片/文件/语音…）明确拒绝，不静默丢弃或改道。
 *   对外发送是 impact + confirmation（框架 nonce 链）；内容上限
 *   4000 字（gateway 按 maxReplyLength 分片）、每 principal+bot
 *   10 次/分钟滑动窗口限流、mentions 一律抑制。bot 离线/频道
 *   不存在/无权限/DM 关明确错误码，`delivered` 只在 gateway
 *   确认并回 message_id 时为 true；宿主未注入 capability 时
 *   409 IM_SEND_UNAVAILABLE，绝不假装已发。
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
        gateway_state: typeof gateway['state'] === 'string'
          ? gateway['state']
          : gateway['connected'] === true ? 'connected' : 'disconnected',
        gateway_fallback: gateway['fallback'] === true,
        sessions: bot.sessions,
      };
    });
  return ok(bots);
}

const MAX_MESSAGE_CHARS = 4000;
const RATE_LIMIT_MAX = 10;
const RATE_LIMIT_WINDOW_MS = 60_000;
/** Sliding-window send attempts per principal+bot (in-memory guardrail). */
const sendAttempts = new Map<string, number[]>();

/** Test hook: rate-limit state is process-local by design. */
export function resetImSendRateLimitForTests(): void {
  sendAttempts.clear();
}

function checkRateLimit(key: string, now: number): number | undefined {
  const recent = (sendAttempts.get(key) ?? []).filter((at) => now - at < RATE_LIMIT_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX) {
    sendAttempts.set(key, recent);
    return Math.max(1, Math.ceil((RATE_LIMIT_WINDOW_MS - (now - recent[0]!)) / 1000));
  }
  recent.push(now);
  sendAttempts.set(key, recent);
  return undefined;
}

type SendCapability = (input: {
  botId: string;
  kind: 'group' | 'friend';
  targetId: string;
  content: string;
}) => Promise<Rec>;

function sendCapabilityOf(ctx: V1Context): SendCapability | undefined {
  const deps = depsOf(ctx);
  const opts = rec(deps['opts']);
  const capability = deps['sendImMessage'] ?? opts['sendImMessage'];
  return typeof capability === 'function' ? (capability as SendCapability) : undefined;
}

/** Snapshot gateway.connected for one bot, when snapshots carry it. */
function gatewayConnected(ctx: V1Context, botId: string): boolean | undefined {
  const deps = depsOf(ctx);
  const opts = rec(deps['opts']);
  const snapshotsFn = (deps['snapshots'] ?? opts['snapshots']) as
    | (() => unknown[])
    | undefined;
  try {
    for (const row of typeof snapshotsFn === 'function' ? snapshotsFn() ?? [] : []) {
      const bot = rec(row);
      if (bot['id'] === botId) {
        const gateway = rec(bot['gateway']);
        return typeof gateway['connected'] === 'boolean' ? gateway['connected'] : undefined;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

const ERROR_STATUS: Record<string, number> = {
  bot_not_found: 404,
  channel_not_found: 404,
  user_not_found: 404,
  permission_denied: 403,
  bot_offline: 409,
  platform_unsupported: 409,
  dm_unavailable: 409,
  delivery_rejected: 502,
  delivery_unknown: 502,
};

async function sendImMessage(ctx: V1Context): Promise<Result> {
  const body = bodyOf(ctx);
  const umo = str(body['umo']);
  if (!umo || umo.length > 512) return err(400, 'umo is required');
  // UMO shape: <botId>:<GroupMessage|FriendMessage>:<channelId|userId>
  // (pipeline/session-policy umoForMessage). The head may also be the
  // platform name "discord" when exactly one Discord bot is running.
  const parts = umo.split(':');
  const [head, messageType] = [parts[0] ?? '', parts[1] ?? ''];
  const targetId = parts.slice(2).join(':');
  if (!head || (messageType !== 'GroupMessage' && messageType !== 'FriendMessage') || !targetId) {
    return err(400, 'umo must look like <botId>:<GroupMessage|FriendMessage>:<channelId|userId>');
  }
  if (!/^\d{1,32}$/.test(targetId)) {
    return err(400, messageType === 'GroupMessage'
      ? 'umo target must be a numeric Discord channel id'
      : 'umo target must be a numeric Discord user id');
  }

  const message = body['message'];
  let text = '';
  if (typeof message === 'string') {
    text = message;
  } else if (Array.isArray(message)) {
    for (const part of message) {
      const row = rec(part);
      const type = str(row['type']) || 'plain';
      if (type !== 'plain' && type !== 'text') {
        return err(400, `unsupported message part type: ${type} (only text parts can be sent to Discord)`, {
          code: 'UNSUPPORTED_MESSAGE_PART',
          delivered: false,
        });
      }
      text += typeof row['text'] === 'string' ? row['text'] : '';
    }
  }
  if (!text.trim()) return err(400, 'message must contain text');
  if (text.length > MAX_MESSAGE_CHARS) {
    return err(400, `message must be at most ${MAX_MESSAGE_CHARS} characters`);
  }

  // Resolve the sending bot from real snapshots before touching the
  // gateway, so offline/unknown/ambiguous targets fail explicitly.
  const summaries = botSummaries(depsOf(ctx));
  let botId = head;
  if (head === 'discord') {
    const running = summaries.filter((bot) => bot.running && bot.adapter === 'discord');
    if (running.length === 0) {
      return err(409, 'no running Discord bot can send this message', {
        code: 'bot_offline', applied: false, delivered: false, platform: 'discord', umo,
      });
    }
    if (running.length > 1) {
      return err(400, 'multiple Discord bots are running; use <botId> as the umo head', {
        code: 'AMBIGUOUS_BOT', applied: false, delivered: false, platform: 'discord', umo,
        bots: running.map((bot) => bot.id),
      });
    }
    botId = running[0]!.id;
    if (gatewayConnected(ctx, botId) === false) {
      return err(409, `bot ${botId} is offline or its Discord gateway is not connected`, {
        code: 'bot_offline', applied: false, delivered: false, platform: 'discord', bot_id: botId, umo,
      });
    }
  } else {
    const bot = summaries.find((candidate) => candidate.id === head);
    if (!bot && summaries.length > 0) {
      return err(404, `bot not found: ${head}`, {
        code: 'bot_not_found', applied: false, delivered: false, platform: 'discord', umo,
      });
    }
    if (bot && bot.adapter !== 'discord') {
      return err(409, `only Discord bots can send IM messages from MohoBot (bot ${bot.id} is ${bot.adapter})`, {
        code: 'platform_unsupported', applied: false, delivered: false, platform: bot.adapter, bot_id: bot.id, umo,
      });
    }
    if (bot && (!bot.running || gatewayConnected(ctx, bot.id) === false)) {
      return err(409, `bot ${bot.id} is offline or its Discord gateway is not connected`, {
        code: 'bot_offline', applied: false, delivered: false, platform: 'discord', bot_id: bot.id, umo,
      });
    }
  }

  const capability = sendCapabilityOf(ctx);
  if (!capability) {
    return err(
      409,
      'IM send unavailable: the host did not wire a sendImMessage capability; '
        + 'the message was not delivered',
      {
        code: 'IM_SEND_UNAVAILABLE',
        applied: false,
        delivered: false,
        platform: 'discord',
        bot_id: botId,
        umo,
      },
    );
  }

  const principalId = str(rec((ctx as { principal?: unknown }).principal)['id']) || 'session';
  const retryAfter = checkRateLimit(`${principalId}:${botId}`, Date.now());
  if (retryAfter !== undefined) {
    return err(429, `IM send rate limit exceeded (max ${RATE_LIMIT_MAX} per minute per bot)`, {
      code: 'RATE_LIMITED',
      applied: false,
      delivered: false,
      platform: 'discord',
      bot_id: botId,
      umo,
      retry_after_seconds: retryAfter,
    });
  }

  let result: Rec;
  try {
    result = rec(await capability({
      botId,
      kind: messageType === 'GroupMessage' ? 'group' : 'friend',
      targetId,
      content: text,
    }));
  } catch {
    // A throw mid-send cannot prove non-delivery.
    return err(502, 'delivery outcome unknown; the message may or may not have been sent', {
      code: 'delivery_unknown',
      applied: false,
      delivered: 'unknown',
      platform: 'discord',
      bot_id: botId,
      umo,
    });
  }

  if (result['applied'] === true && result['delivered'] === true) {
    return ok({
      applied: true,
      delivered: true,
      platform: 'discord',
      bot_id: str(result['bot_id']) || botId,
      channel_id: str(result['channel_id']) || null,
      message_id: str(result['message_id']) || null,
      message_type: messageType,
      target_id: targetId,
      umo,
      mentions_suppressed: true,
    });
  }

  const code = str(result['code']) || 'delivery_unknown';
  return err(
    ERROR_STATUS[code] ?? 502,
    str(result['message']) || 'Discord delivery failed',
    {
      code,
      applied: false,
      delivered: result['delivered'] === 'unknown' ? 'unknown' : false,
      platform: str(result['platform']) || 'discord',
      bot_id: str(result['bot_id']) || botId,
      ...(str(result['channel_id']) ? { channel_id: str(result['channel_id']) } : {}),
      message_type: messageType,
      target_id: targetId,
      umo,
    },
  );
}

export const routes: V1Route[] = [
  defineRoute({
    method: 'GET', path: '/api/v1/im/bots', action: 'v1.im.list-im-bots', permission: 'chat.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json',
    handler: (ctx: V1Context) => listImBots(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/im/messages', action: 'v1.im.send-im-message', permission: 'chat.write', risk: 'impact', confirmation: true, auth: 'session', status: 'real', transport: 'json',
    handler: (ctx: V1Context) => sendImMessage(ctx),
  }),
];
