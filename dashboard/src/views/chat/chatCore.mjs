// Chat stream core — pure message/payload logic for the moa chat page.
//
// Protocol semantics mirror the backend contract (unchanged from the old
// dashboard): SSE POST /api/v1/chat and WS /api/v1/unified-chat/ws both
// deliver the same payload vocabulary — run_started / user_message_saved /
// message_saved / plain (chain_type: reasoning | tool_call |
// tool_call_result) / complete / break / end / error / agent_stats /
// run_snapshot / follow_up_captured / actionrow / view / media parts.
// Pure data in/out so node --test can cover it without a browser.

export function buildChatRequestFlags(enableStreaming = true, enableReasoning = true) {
  return {
    enable_inline_genui: true,
    enable_default_system_prompt: true,
    enable_streaming: enableStreaming,
    enable_reasoning: enableReasoning,
  };
}

export function payloadText(value) {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    if (typeof value.message === 'string') return value.message;
  }
  return String(value);
}

export function parseJsonSafe(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** Normalize stored message parts; `reasoning` parts become `think`. */
export function normalizeMessageParts(parts, fallbackReasoning = '') {
  let normalized;
  if (typeof parts === 'string') {
    normalized = parts ? [{ type: 'plain', text: parts }] : [];
  } else if (!Array.isArray(parts)) {
    normalized = [];
  } else {
    normalized = parts.map((part) => {
      if (!part || typeof part !== 'object') {
        return { type: 'plain', text: String(part ?? '') };
      }
      if (part.type === 'reasoning') {
        return { ...part, type: 'think', think: String(part.think ?? part.text ?? '') };
      }
      return { ...part };
    });
  }
  if (fallbackReasoning && !normalized.some((part) => part.type === 'think')) {
    normalized.unshift({ type: 'think', think: fallbackReasoning });
  }
  return normalized;
}

export function extractReasoningText(parts, fallbackReasoning = '') {
  const normalized = Array.isArray(parts)
    ? parts
    : normalizeMessageParts(parts, fallbackReasoning);
  const text = normalized
    .filter((part) => part.type === 'think')
    .map((part) => String(part.think || ''))
    .join('');
  return text || fallbackReasoning;
}

/** Split a message into thinking (think/tool_call) and content blocks. */
export function messageBlocks(content) {
  const parts = Array.isArray(content?.message)
    ? content.message
    : normalizeMessageParts(content?.message, content?.reasoning || '');
  const blocks = [];
  let kind = null;
  let group = [];
  const flush = () => {
    if (kind && group.length) blocks.push({ kind, parts: group });
    group = [];
  };
  for (const part of parts) {
    if (part.type === 'plain' && !String(part.text || '')) continue;
    const next = part.type === 'think' || part.type === 'tool_call' ? 'thinking' : 'content';
    if (kind !== next) {
      flush();
      kind = next;
    }
    group.push(part);
  }
  flush();
  if (!blocks.length && content?.reasoning) {
    return [{ kind: 'thinking', parts: [{ type: 'think', think: String(content.reasoning) }] }];
  }
  return blocks;
}

export function plainTextOf(record) {
  const parts = record?.content?.message;
  if (typeof parts === 'string') return parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((part) => part.type === 'plain' && part.text)
    .map((part) => part.text)
    .join('\n');
}

export function hasPlainText(record) {
  return (record?.content?.message || []).some(
    (part) => part.type === 'plain' && typeof part.text === 'string' && part.text,
  );
}

/** Outgoing wire shape for one message part. */
export function partToPayload(part) {
  if (part.type === 'plain') return { type: 'plain', text: part.text || '' };
  if (part.type === 'reply') {
    return {
      type: 'reply',
      message_id: part.message_id,
      selected_text: part.selected_text || '',
    };
  }
  if (part.type === 'button_interaction') {
    return {
      type: 'button_interaction',
      callback_data: part.callback_data,
      source_message_id: part.source_message_id,
    };
  }
  return {
    type: part.type,
    attachment_id: part.attachment_id,
    filename: part.filename,
  };
}

export function markMessageStarted(record) {
  record.content.isLoading = false;
}

export function appendPlain(record, text, append = true) {
  markMessageStarted(record);
  const message = record.content.message;
  let last = message[message.length - 1];
  if (!last || last.type !== 'plain') {
    last = { type: 'plain', text: '' };
    message.push(last);
  }
  last.text = append ? `${last.text || ''}${text}` : text;
}

export function appendReasoning(record, text) {
  markMessageStarted(record);
  if (!text) return;
  const message = record.content.message;
  const last = message[message.length - 1];
  if (last?.type === 'think') {
    last.think = `${String(last.think || '')}${text}`;
  } else {
    message.push({ type: 'think', think: text });
  }
  record.content.reasoning = extractReasoningText(message);
}

export function appendError(record, error, code = 'agent_error') {
  markMessageStarted(record);
  const data = error && typeof error === 'object' ? error : undefined;
  record.content.message.push({
    type: 'error',
    code: typeof data?.code === 'string' ? data.code : code,
    message: typeof data?.message === 'string' ? data.message : payloadText(error),
  });
}

export function upsertToolCall(record, toolCall) {
  markMessageStarted(record);
  if (!toolCall || typeof toolCall !== 'object') return;
  if (toolCall.id != null) {
    for (const part of record.content.message) {
      if (part.type !== 'tool_call' || !Array.isArray(part.tool_calls)) continue;
      const matched = part.tool_calls.find((item) => item.id === toolCall.id);
      if (matched) {
        Object.assign(matched, toolCall);
        return;
      }
    }
  }
  record.content.message.push({ type: 'tool_call', tool_calls: [{ ...toolCall }] });
}

export function finishToolCall(record, result) {
  markMessageStarted(record);
  if (!result || typeof result !== 'object') return;
  for (const part of record.content.message) {
    if (part.type !== 'tool_call' || !Array.isArray(part.tool_calls)) continue;
    const tool = part.tool_calls.find((item) => item.id === result.id);
    if (tool) {
      tool.result = result.result;
      tool.finished_ts = result.ts || Date.now() / 1000;
      return;
    }
  }
  record.content.message.push({
    type: 'tool_call',
    tool_calls: [
      { id: result.id, result: result.result, finished_ts: result.ts || Date.now() / 1000 },
    ],
  });
}

const MEDIA_TYPES = ['image', 'record', 'file', 'video'];

/**
 * Apply one stream payload to the bot record being built.
 * Returns a descriptor for connection-level bookkeeping the caller owns:
 *   { type, runId?, userSaved?, messageSaved?, followUpTargetRunId?,
 *     mediaPart? } — mediaPart is returned (not pushed) for non-file media
 *   so the caller can resolve its blob URL before showing it, matching the
 *   old behaviour; file parts are pushed immediately.
 */
export function applyStreamPayload(record, payload) {
  const normalized =
    payload?.ct === 'chat' ? { ...payload, type: payload.type || payload.t } : payload;
  const type = normalized?.type || normalized?.t;
  const chainType = normalized?.chain_type;
  const data = normalized?.data ?? '';

  switch (type) {
    case 'follow_up_captured':
      return { type, followUpTargetRunId: String(data?.target_run_id || '') };
    case 'run_started':
      return { type, runId: String(data?.run_id || '') };
    case 'session_id':
    case 'session_bound':
      return { type };
    case 'run_snapshot': {
      const snapshot = data && typeof data === 'object' ? data : {};
      const content = snapshot.content || { type: 'bot', message: [] };
      const message = normalizeMessageParts(content.message || [], content.reasoning || '');
      record.content = {
        type: content.type || 'bot',
        message,
        reasoning: extractReasoningText(message, content.reasoning || ''),
        agentStats: content.agentStats || content.agent_stats,
        refs: content.refs,
        isLoading: snapshot.status === 'running' && message.length === 0,
      };
      record.turn_id = snapshot.turn_id || null;
      return { type, snapshot: true };
    }
    case 'user_message_saved':
      return { type, userSaved: data && typeof data === 'object' ? data : {} };
    case 'message_saved': {
      markMessageStarted(record);
      if (data && typeof data === 'object') {
        if (data.id != null) record.id = data.id;
        if (data.created_at) record.created_at = data.created_at;
        if (data.turn_id) record.turn_id = data.turn_id;
        if (data.refs) record.content.refs = data.refs;
      }
      return { type, messageSaved: true };
    }
    case 'agent_stats':
      markMessageStarted(record);
      record.content.agentStats = data;
      return { type };
    case 'error':
      appendError(record, data);
      return { type };
    case 'complete':
    case 'break': {
      markMessageStarted(record);
      const finalText = payloadText(data);
      const existingText = record.content.message
        .filter((part) => part.type === 'plain')
        .map((part) => part.text || '')
        .join('');
      const missingText = finalText.slice(existingText.length);
      if (type === 'complete' && missingText && finalText.startsWith(existingText)) {
        appendPlain(record, missingText);
      } else if (finalText && !hasPlainText(record)) {
        appendPlain(record, finalText, false);
      }
      return { type };
    }
    case 'end':
      markMessageStarted(record);
      return { type, completed: true };
    case 'plain': {
      if (chainType === 'reasoning') {
        appendReasoning(record, payloadText(data));
      } else if (chainType === 'tool_call') {
        upsertToolCall(record, parseJsonSafe(data));
      } else if (chainType === 'tool_call_result') {
        finishToolCall(record, parseJsonSafe(data));
      } else if (chainType === 'agent_stats') {
        markMessageStarted(record);
        record.content.agentStats = data;
      } else {
        appendPlain(record, payloadText(data), normalized.streaming !== false);
      }
      return { type };
    }
    case 'actionrow':
    case 'view': {
      if (data && typeof data === 'object') {
        markMessageStarted(record);
        record.content.message.push({
          ...data,
          type,
          ...(type === 'view' ? { workbenchLive: true } : {}),
        });
      }
      return { type };
    }
    default: {
      if (MEDIA_TYPES.includes(type)) {
        markMessageStarted(record);
        const raw = String(data).replace(`[${type.toUpperCase()}]`, '');
        const separator = raw.indexOf('|');
        const stored = separator >= 0 ? raw.slice(0, separator) : raw;
        const display = separator >= 0 ? raw.slice(separator + 1) : stored;
        const part = { type, filename: display || stored };
        if (stored && stored !== part.filename) part.stored_filename = stored;
        if (type === 'file') {
          record.content.message.push(part);
          return { type };
        }
        return { type, mediaPart: part };
      }
      return { type: type || 'unknown' };
    }
  }
}

/** Normalize one history record from GET /chat/sessions/{id}. */
export function normalizeHistoryRecord(record) {
  const content = record?.content || {};
  const message = normalizeMessageParts(content.message || [], content.reasoning || '');
  return {
    ...record,
    content: {
      type: content.type || (record?.sender_id === 'bot' ? 'bot' : 'user'),
      message,
      reasoning: extractReasoningText(message, content.reasoning || ''),
      agentStats: content.agentStats || content.agent_stats,
      refs: content.refs,
    },
  };
}

/** Parse complete SSE frames out of a growing buffer. */
export function drainSseFrames(buffer) {
  const events = buffer.split('\n\n');
  const rest = events.pop() || '';
  const payloads = [];
  for (const event of events) {
    const data = event
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (!data || data === '[DONE]') continue;
    try {
      payloads.push(JSON.parse(data));
    } catch {
      // A malformed frame must not kill the stream.
    }
  }
  return { payloads, rest };
}
