/**
 * Host-wired IM send capability for `POST /api/v1/im/messages`.
 *
 * The v1 domain never touches a gateway directly (same pattern as
 * applyMcpServers / applyToolCommandPolicy): the host injects this
 * capability, built over the live bot runtimes, and every outcome is
 * reported honestly — `applied/delivered` are only true when the
 * Discord gateway confirmed the send and returned a message id.
 *
 * Scope: Discord only. Other adapters report `platform_unsupported`
 * instead of silently routing somewhere else. Mentions are always
 * suppressed: an admin-triggered send must not ping @everyone/roles.
 */
import type { DeliveryResult, Gateway } from '../platform/types.js';

export interface ImSendTargetBot {
  id: string;
  running: boolean;
  gateway?: Gateway;
}

export interface ImSendInput {
  botId: string;
  /** GroupMessage -> targetId is a channel id; FriendMessage -> user id. */
  kind: 'group' | 'friend';
  targetId: string;
  content: string;
}

export type ImSendErrorCode =
  | 'bot_not_found'
  | 'bot_offline'
  | 'platform_unsupported'
  | 'channel_not_found'
  | 'user_not_found'
  | 'permission_denied'
  | 'dm_unavailable'
  | 'delivery_rejected'
  | 'delivery_unknown';

export type ImSendResult =
  | {
      applied: true;
      delivered: true;
      bot_id: string;
      platform: 'discord';
      channel_id: string;
      message_id: string | null;
    }
  | {
      applied: false;
      /** 'unknown' means Discord may have accepted it; never claim either way. */
      delivered: false | 'unknown';
      code: ImSendErrorCode;
      message: string;
      bot_id: string;
      platform: string;
      channel_id?: string;
    };

export type ImSendCapability = (input: ImSendInput) => Promise<ImSendResult>;

/** Discord API error codes worth distinguishing for the caller. */
function classifyCode(code: unknown, kind: 'group' | 'friend'): ImSendErrorCode | undefined {
  switch (code) {
    case 10003: return 'channel_not_found'; // Unknown Channel
    case 10013: return 'user_not_found'; // Unknown User
    case 50001: // Missing Access
    case 50013: return 'permission_denied'; // Missing Permissions
    case 50007: return kind === 'friend' ? 'dm_unavailable' : 'permission_denied';
    default: return undefined;
  }
}

function classifyMessage(message: string, kind: 'group' | 'friend'): ImSendErrorCode | undefined {
  const text = message.toLowerCase();
  if (text.includes('gateway is not started') || text.includes('not started')) return 'bot_offline';
  if (text.includes('not sendable')) return 'permission_denied';
  if (text.includes('not text based')) return 'channel_not_found';
  if (text.includes('channel') && text.includes('not found')) return 'channel_not_found';
  if (text.includes('unknown user')) return 'user_not_found';
  if (text.includes('cannot send messages to this user')) {
    return kind === 'friend' ? 'dm_unavailable' : 'permission_denied';
  }
  if (text.includes('missing permissions') || text.includes('missing access')) return 'permission_denied';
  return undefined;
}

function errorCodeOf(error: unknown): unknown {
  return error && typeof error === 'object' && 'code' in error
    ? (error as { code: unknown }).code
    : undefined;
}

function failure(
  input: ImSendInput,
  platform: string,
  code: ImSendErrorCode,
  message: string,
  extra: { delivered?: false | 'unknown'; channelId?: string } = {},
): ImSendResult {
  return {
    applied: false,
    delivered: extra.delivered ?? false,
    code,
    message,
    bot_id: input.botId,
    platform,
    ...(extra.channelId ? { channel_id: extra.channelId } : {}),
  };
}

const MESSAGES: Record<ImSendErrorCode, string> = {
  bot_not_found: 'bot not found',
  bot_offline: 'bot is offline or its Discord gateway is not connected',
  platform_unsupported: 'only Discord bots can send IM messages from MohoBot',
  channel_not_found: 'Discord channel not found or not visible to this bot',
  user_not_found: 'Discord user not found',
  permission_denied: 'Discord refused the send: missing access or permissions',
  dm_unavailable: 'Discord refused the DM (user may not share a server or has DMs closed)',
  delivery_rejected: 'Discord rejected the message',
  delivery_unknown: 'delivery outcome unknown; the message may or may not have been sent',
};

export function createImSendCapability(
  bots: () => Iterable<ImSendTargetBot>,
): ImSendCapability {
  return async (input) => {
    let bot: ImSendTargetBot | undefined;
    try {
      for (const candidate of bots()) {
        if (candidate.id === input.botId) { bot = candidate; break; }
      }
    } catch {
      return failure(input, 'discord', 'bot_offline', MESSAGES.bot_offline);
    }
    if (!bot) return failure(input, 'discord', 'bot_not_found', MESSAGES.bot_not_found);
    const gateway = bot.gateway;
    const platform = gateway?.platform ?? 'discord';
    if (gateway && platform !== 'discord') {
      return failure(input, platform, 'platform_unsupported', MESSAGES.platform_unsupported);
    }
    if (!bot.running || !gateway) {
      return failure(input, platform, 'bot_offline', MESSAGES.bot_offline);
    }
    let connected = false;
    try {
      connected = gateway.status().connected === true;
    } catch {
      connected = false;
    }
    if (!connected) return failure(input, platform, 'bot_offline', MESSAGES.bot_offline);

    let channelId = input.targetId;
    if (input.kind === 'friend') {
      if (typeof gateway.resolveDmChannel !== 'function') {
        return failure(input, platform, 'dm_unavailable', MESSAGES.dm_unavailable);
      }
      try {
        channelId = await gateway.resolveDmChannel(input.targetId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = classifyCode(errorCodeOf(error), input.kind)
          ?? classifyMessage(message, input.kind)
          ?? 'dm_unavailable';
        return failure(input, platform, code, MESSAGES[code]);
      }
      if (!channelId) return failure(input, platform, 'dm_unavailable', MESSAGES.dm_unavailable);
    }

    let result: DeliveryResult;
    try {
      result = await gateway.send({
        channelId,
        content: input.content,
        suppressMentions: true,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = classifyCode(errorCodeOf(error), input.kind)
        ?? classifyMessage(message, input.kind);
      if (code) return failure(input, platform, code, MESSAGES[code], { channelId });
      // An unclassified throw mid-send: Discord may have accepted it.
      return failure(input, platform, 'delivery_unknown', MESSAGES.delivery_unknown, {
        delivered: 'unknown',
        channelId,
      });
    }

    if (result.status === 'delivered') {
      return {
        applied: true,
        delivered: true,
        bot_id: input.botId,
        platform: 'discord',
        channel_id: channelId,
        message_id: result.messageId ?? null,
      };
    }
    const code = classifyCode(result.code, input.kind)
      ?? classifyMessage(result.error ?? '', input.kind)
      ?? (result.status === 'unknown' ? 'delivery_unknown' : 'delivery_rejected');
    return failure(input, platform, code, MESSAGES[code], {
      delivered: code === 'delivery_unknown' ? 'unknown' : false,
      channelId,
    });
  };
}
