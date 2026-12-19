import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyStreamPayload,
  buildChatRequestFlags,
  drainSseFrames,
  messageBlocks,
  normalizeHistoryRecord,
  normalizeMessageParts,
  partToPayload,
} from '../src/views/chat/chatCore.mjs';
import {
  chatPreferences,
  CHAT_PREFERENCES_KEY,
  LEGACY_CHAT_PREFERENCES_KEY,
} from '../src/views/chat/preferences.ts';

function botRecord() {
  return {
    id: 'local-bot-1',
    content: { type: 'bot', message: [], reasoning: '', isLoading: true },
  };
}

test('chat request flags keep the wire shape', () => {
  assert.deepEqual(buildChatRequestFlags(), {
    enable_inline_genui: true,
    enable_default_system_prompt: true,
    enable_streaming: true,
    enable_reasoning: true,
  });
  assert.equal(buildChatRequestFlags(false, false).enable_streaming, false);
});

test('streaming plain/reasoning/tool payloads accumulate in order', () => {
  const record = botRecord();
  applyStreamPayload(record, { type: 'run_started', data: { run_id: 'r1' } });
  applyStreamPayload(record, {
    type: 'plain',
    chain_type: 'reasoning',
    data: 'think',
  });
  applyStreamPayload(record, {
    type: 'plain',
    chain_type: 'tool_call',
    data: JSON.stringify({ id: 't1', name: 'search', arguments: { q: 'x' } }),
  });
  applyStreamPayload(record, {
    type: 'plain',
    chain_type: 'tool_call_result',
    data: JSON.stringify({ id: 't1', result: 'found', ts: 2 }),
  });
  applyStreamPayload(record, { type: 'plain', data: 'Hel' });
  applyStreamPayload(record, { type: 'plain', data: 'lo' });
  const result = applyStreamPayload(record, { type: 'end', data: '' });
  assert.equal(result.completed, true);
  assert.equal(record.content.isLoading, false);
  assert.deepEqual(
    record.content.message.map((part) => part.type),
    ['think', 'tool_call', 'plain'],
  );
  assert.equal(record.content.message[2].text, 'Hello');
  assert.equal(record.content.message[1].tool_calls[0].result, 'found');
  assert.equal(record.content.reasoning, 'think');
});

test('complete fills only the missing tail; break does not duplicate', () => {
  const record = botRecord();
  applyStreamPayload(record, { type: 'plain', data: 'partial' });
  applyStreamPayload(record, { type: 'complete', data: 'partial answer' });
  assert.equal(record.content.message[0].text, 'partial answer');

  const broken = botRecord();
  applyStreamPayload(broken, { type: 'plain', data: 'kept' });
  applyStreamPayload(broken, { type: 'break', data: 'kept' });
  assert.equal(broken.content.message[0].text, 'kept');
});

test('websocket ct/t framing and message_saved bookkeeping', () => {
  const record = botRecord();
  const started = applyStreamPayload(record, {
    ct: 'chat',
    t: 'run_started',
    data: { run_id: 'run-9' },
  });
  assert.equal(started.runId, 'run-9');
  applyStreamPayload(record, {
    ct: 'chat',
    t: 'plain',
    data: 'hi',
  });
  const saved = applyStreamPayload(record, {
    type: 'message_saved',
    data: { id: 42, turn_id: 'turn-1', refs: { items: [1] } },
  });
  assert.equal(saved.messageSaved, true);
  assert.equal(record.id, 42);
  assert.equal(record.turn_id, 'turn-1');
  assert.deepEqual(record.content.refs, { items: [1] });
});

test('error, media, actionrow and view parts', () => {
  const record = botRecord();
  applyStreamPayload(record, {
    type: 'error',
    data: { code: 'rate_limited', message: 'slow down' },
  });
  const media = applyStreamPayload(record, {
    type: 'image',
    data: '[IMAGE]stored.png|pretty.png',
  });
  assert.equal(media.mediaPart.filename, 'pretty.png');
  assert.equal(media.mediaPart.stored_filename, 'stored.png');
  // file parts land immediately, other media wait for blob resolution
  applyStreamPayload(record, { type: 'file', data: '[FILE]doc.pdf' });
  applyStreamPayload(record, {
    type: 'actionrow',
    data: { rows: [[{ text: 'Yes', callback_data: 'yes' }]] },
  });
  applyStreamPayload(record, {
    type: 'view',
    data: { id: 'view-1', name: 'card' },
  });
  assert.deepEqual(
    record.content.message.map((part) => part.type),
    ['error', 'file', 'actionrow', 'view'],
  );
  assert.equal(record.content.message[0].code, 'rate_limited');
  assert.equal(record.content.message[3].workbenchLive, true);
});

test('run_snapshot replaces content and keeps loading state honest', () => {
  const record = botRecord();
  applyStreamPayload(record, { type: 'plain', data: 'stale' });
  applyStreamPayload(record, {
    type: 'run_snapshot',
    data: {
      run_id: 'r2',
      status: 'running',
      turn_id: 'turn-2',
      content: {
        type: 'bot',
        message: [{ type: 'plain', text: 'fresh' }],
        reasoning: 'why',
      },
    },
  });
  assert.equal(record.turn_id, 'turn-2');
  assert.equal(record.content.message.at(-1).text, 'fresh');
  assert.equal(record.content.isLoading, false);
});

test('history normalization and thinking/content blocks', () => {
  const record = normalizeHistoryRecord({
    id: 7,
    sender_id: 'bot',
    content: {
      message: [
        { type: 'reasoning', text: 'because' },
        { type: 'plain', text: 'answer' },
      ],
    },
  });
  assert.equal(record.content.type, 'bot');
  assert.equal(record.content.reasoning, 'because');
  const blocks = messageBlocks(record.content);
  assert.deepEqual(
    blocks.map((block) => block.kind),
    ['thinking', 'content'],
  );
  assert.deepEqual(normalizeMessageParts('plain string'), [
    { type: 'plain', text: 'plain string' },
  ]);
});

test('outgoing part payloads strip display-only fields', () => {
  assert.deepEqual(partToPayload({ type: 'plain', text: 'x' }), {
    type: 'plain',
    text: 'x',
  });
  assert.deepEqual(
    partToPayload({
      type: 'image',
      attachment_id: 'a1',
      filename: 'f.png',
      embedded_url: 'blob:xyz',
    }),
    { type: 'image', attachment_id: 'a1', filename: 'f.png' },
  );
  assert.deepEqual(
    partToPayload({ type: 'reply', message_id: 3, selected_text: '' }),
    { type: 'reply', message_id: 3, selected_text: '' },
  );
});

test('SSE frame draining tolerates partial and malformed frames', () => {
  const first = drainSseFrames('data: {"type":"plain","data":"a"}\n\ndata: {bad');
  assert.equal(first.payloads.length, 1);
  const second = drainSseFrames(`${first.rest}}\n\ndata: [DONE]\n\n`);
  assert.equal(second.payloads.length, 0);
});

function fakeStorage(entries) {
  const map = new Map(Object.entries(entries));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    key: (index) => [...map.keys()][index] ?? null,
    get length() {
      return map.size;
    },
    map,
  };
}

test('chat preferences migrate legacy keys and mirror for parallel run', () => {
  const storage = fakeStorage({
    user: 'alice',
    'chat.transportMode': 'websocket',
    selectedProvider: 'p1',
    selectedProviderModel: 'm1',
    'astrbot.chat.draft.new': 'hello draft',
    'chat.sessionProvider.s1': JSON.stringify({
      providerId: 'p2',
      modelName: 'm2',
    }),
  });
  const prefs = chatPreferences(undefined, storage);
  assert.equal(prefs.global.transportMode, 'websocket');
  assert.deepEqual(prefs.global.provider, { providerId: 'p1', modelName: 'm1' });
  assert.equal(prefs.global.draft, 'hello draft');
  assert.deepEqual(prefs.sessions.s1.provider, {
    providerId: 'p2',
    modelName: 'm2',
  });
  // consolidated record written under both keys, legacy singles removed
  assert.ok(storage.map.has(CHAT_PREFERENCES_KEY));
  assert.equal(
    storage.map.get(CHAT_PREFERENCES_KEY),
    storage.map.get(LEGACY_CHAT_PREFERENCES_KEY),
  );
  assert.equal(storage.map.has('chat.transportMode'), false);
});

test('chat preferences read the legacy record when the new key is absent', () => {
  const legacy = JSON.stringify({
    version: 1,
    users: {
      bob: {
        global: { transportMode: 'websocket', draft: 'old' },
        sessions: {},
      },
    },
  });
  const storage = fakeStorage({
    user: 'bob',
    [LEGACY_CHAT_PREFERENCES_KEY]: legacy,
  });
  const prefs = chatPreferences(undefined, storage);
  assert.equal(prefs.global.transportMode, 'websocket');
  assert.equal(prefs.global.draft, 'old');
});
