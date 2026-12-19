import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  botIssues,
  gatewayState,
  isBotIssue,
  isConsoleBot,
} from '../src/views/welcome/botHealth.mjs';
import {
  historyRecords,
  parseHistory,
} from '../src/views/data/conversationHistory.mjs';
import { flattenRoutes, routeTable } from '../src/router/routeTable.mjs';

test('P2 routes are real components, not stubs', () => {
  const byName = new Map(
    flattenRoutes(routeTable).filter((r) => r.name).map((r) => [r.name, r]),
  );
  assert.equal(byName.get('MainPage').component, 'welcome');
  assert.equal(byName.get('Welcome').component, 'welcome');
  assert.equal(byName.get('Data').component, 'dataLayout');
  assert.equal(byName.get('DataStatistics').component, 'dataStatistics');
  assert.equal(byName.get('Conversation').component, 'dataConversations');
  assert.equal(byName.get('Console').component, 'dataLogs');
  assert.equal(byName.get('DataSessions').component, 'dataSessions');
  assert.equal(byName.get('DataTrace').component, 'dataTrace');
  // Route names/paths unchanged (legacy compatibility).
  assert.equal(byName.get('Welcome').path, '/welcome');
  assert.equal(byName.get('DataTrace').path, '/data/trace');
});

test('bot health: running+connected is healthy, stopped is an issue', () => {
  assert.equal(isBotIssue({ id: 'a', running: true, gateway: { connected: true } }), false);
  assert.equal(isBotIssue({ id: 'a', running: false, gateway: { connected: false } }), true);
  assert.equal(isBotIssue({ id: 'a', running: true, gateway: { connected: false } }), true);
});

test('bot health: console bots are exempt unless explicitly errored', () => {
  const consoleBot = { id: 'c', adapter: 'console', running: false, gateway: { connected: false } };
  assert.equal(isConsoleBot(consoleBot), true);
  assert.equal(isBotIssue(consoleBot), false);
  assert.equal(isBotIssue({ ...consoleBot, state: 'error' }), true);
  assert.equal(isBotIssue({ id: 'd', state: 'disabled', running: false }), false);
  assert.equal(isBotIssue({ id: 'e', state: 'running' }), false);
  assert.deepEqual(
    botIssues([consoleBot, { id: 'x', running: false }]).map((b) => b.id),
    ['x'],
  );
  assert.deepEqual(botIssues(null), []);
});

test('gateway state labels', () => {
  assert.equal(gatewayState({ gateway: { connected: true } }), 'connected');
  assert.equal(gatewayState({ adapter: 'console', gateway: {} }), 'console');
  assert.equal(gatewayState({ gateway: { state: 'console-fallback' } }), 'console-fallback');
  assert.equal(gatewayState({ gateway: { configured: false } }), 'unconfigured');
  assert.equal(gatewayState({ gateway: { connected: false } }), 'disconnected');
});

test('parseHistory accepts arrays and JSON strings, rejects junk', () => {
  assert.deepEqual(parseHistory([{ role: 'user' }]), [{ role: 'user' }]);
  assert.deepEqual(parseHistory('[{"role":"user"}]'), [{ role: 'user' }]);
  assert.deepEqual(parseHistory(''), []);
  assert.throws(() => parseHistory('{"role":"user"}'));
  assert.throws(() => parseHistory('not json'));
});

test('historyRecords normalizes text, image, reasoning, tool parts', () => {
  const records = historyRecords([
    { role: 'user', content: 'hello' },
    {
      role: 'assistant',
      reasoning_content: 'thinking',
      content: [
        { type: 'text', text: 'hi' },
        { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
        { type: 'image_url', image_url: { url: 'javascript:alert(1)' } },
        { type: 'audio', data: '...' },
      ],
      tool_calls: [{ function: { name: 'search', arguments: '{"q":1}' } }],
    },
    { role: 'tool', tool_call_id: 'call-1', content: 'result' },
    { content: 'no role' },
    'plain string entry',
  ]);
  assert.equal(records[0].role, 'user');
  assert.deepEqual(records[0].parts, [{ kind: 'text', text: 'hello' }]);
  assert.deepEqual(
    records[1].parts.map((p) => p.kind),
    ['reasoning', 'text', 'image', 'data', 'data', 'tool'],
  );
  assert.equal(records[1].parts.at(-1).label, 'search');
  assert.equal(records[2].toolCallId, 'call-1');
  assert.equal(records[3].role, 'unknown');
  assert.equal(records[3].knownRole, false);
  assert.deepEqual(records[4].parts, [{ kind: 'text', text: 'plain string entry' }]);
});
