// Conversation history -> display records (pure, unit-tested in
// tests/p2-pages.test.mjs). History entries are OpenAI-style messages:
// { role, content: string | parts[], reasoning_content?, tool_calls?,
//   tool_call_id? }. Unsupported parts are preserved as 'data' parts so
// nothing silently disappears; the page labels them honestly and the
// raw JSON view keeps the original.

const KNOWN_ROLES = new Set(['user', 'assistant', 'system', 'tool']);
const IMAGE_URL_RE = /^(https?:\/\/|data:image\/(png|jpeg|jpg|gif|webp);base64,)/i;

function rec(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

/** Parse a history payload (array or JSON string) into message objects. */
export function parseHistory(history) {
  let parsed = history;
  if (typeof history === 'string') {
    if (!history.trim()) return [];
    parsed = JSON.parse(history);
  }
  if (!Array.isArray(parsed)) throw new Error('history is not an array');
  return parsed;
}

function partOf(item) {
  if (typeof item === 'string') return { kind: 'text', text: item };
  const obj = rec(item);
  if (!obj) return { kind: 'data', text: JSON.stringify(item) ?? '' };
  if (obj.type === 'text' && typeof obj.text === 'string') {
    return { kind: 'text', text: obj.text };
  }
  const imageUrl = rec(obj.image_url)?.url;
  if (obj.type === 'image_url' && typeof imageUrl === 'string' && IMAGE_URL_RE.test(imageUrl)) {
    return { kind: 'image', text: imageUrl };
  }
  return { kind: 'data', text: JSON.stringify(obj) };
}

/**
 * Normalize parsed history into records:
 * { role, knownRole, toolCallId, parts: [{kind: text|image|data|reasoning|tool, text, label?}] }
 */
export function historyRecords(history) {
  return parseHistory(history).map((entry) => {
    const message = rec(entry) ?? { content: entry };
    const role = typeof message.role === 'string' ? message.role : 'unknown';
    const parts = [];
    if (typeof message.reasoning_content === 'string' && message.reasoning_content) {
      parts.push({ kind: 'reasoning', text: message.reasoning_content });
    }
    if ('content' in message && message.content !== null && message.content !== undefined) {
      const content = Array.isArray(message.content) ? message.content : [message.content];
      for (const item of content) parts.push(partOf(item));
    }
    if (Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        const fn = rec(rec(call)?.function);
        const name = typeof fn?.name === 'string' ? fn.name : '';
        const args = typeof fn?.arguments === 'string' ? fn.arguments : '';
        parts.push({
          kind: 'tool',
          label: name,
          text: args || JSON.stringify(call),
        });
      }
    }
    return {
      role,
      knownRole: KNOWN_ROLES.has(role),
      toolCallId: typeof message.tool_call_id === 'string' ? message.tool_call_id : '',
      parts,
    };
  });
}
