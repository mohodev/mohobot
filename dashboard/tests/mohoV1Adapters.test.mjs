import test from 'node:test';
import assert from 'node:assert/strict';

import {
  botRows,
  conversationRow,
  futureScheduleBody,
  futureTaskRow,
  intervalTaskRow,
  logsHistoryData,
  normalizeLogEntry,
  parseSseFrames,
  runtimeStatusData,
} from '../src/api/mohoV1Adapters.mjs';

test('normalizeLogEntry maps v1 uppercase level and seq cursor', () => {
  assert.deepEqual(
    normalizeLogEntry({
      seq: 7, timestamp: 1700000000000, time: 1700000000, level: 'WARNING',
      component: 'gateway', message: 'slow', data: '[gateway] slow',
    }),
    {
      id: 7, seq: 7, ts: 1700000000000, level: 'warn',
      component: 'gateway', msg: 'slow', message: 'slow',
    },
  );
  assert.equal(normalizeLogEntry({ level: 'CRITICAL', message: 'x' }).level, 'fatal');
  assert.equal(normalizeLogEntry({ level: 'DEBUG', message: 'x' }).level, 'debug');
});

test('logsHistoryData flattens logs and seq metadata', () => {
  const out = logsHistoryData({
    logs: [{ seq: 1, timestamp: 1000, level: 'INFO', component: 'core', message: 'a' }],
    latest_seq: 9, next_seq: 1, gap: true,
  });
  assert.equal(out.logs[0].msg, 'a');
  assert.equal(out.latestSeq, 9);
  assert.equal(out.nextSeq, 1);
  assert.equal(out.gap, true);
  assert.deepEqual(logsHistoryData(undefined).logs, []);
});

test('parseSseFrames splits frames, skips comments, keeps rest', () => {
  const chunk = ': keep-alive\n\nid: 3\ndata: {"seq":3}\n\nid: 4\ndata: {"seq":4}';
  const { frames, rest } = parseSseFrames(chunk);
  assert.deepEqual(frames, [{ id: '3', data: '{"seq":3}' }]);
  assert.equal(rest, 'id: 4\ndata: {"seq":4}');
  const next = parseSseFrames(rest + '\n\n');
  assert.deepEqual(next.frames, [{ id: '4', data: '{"seq":4}' }]);
  assert.equal(next.rest, '');
});

test('botRows/runtimeStatusData keep bot fields and gateway default', () => {
  const data = { bots: [{ id: 'main', running: true }, { id: 'b2', gateway: { connected: true } }] };
  assert.deepEqual(botRows(data)[0].gateway, {});
  const status = runtimeStatusData(data, new Date('2026-01-01T00:00:00Z'));
  assert.equal(status.now, '2026-01-01T00:00:00.000Z');
  assert.equal(status.bots.length, 2);
});

test('intervalTaskRow strips prefix and maps state', () => {
  assert.deepEqual(
    intervalTaskRow({ id: 'interval:t1', name: 'tick', status: 'paused', enabled: false, runs: 3, errors: 1 }),
    { id: 't1', name: 'tick', kind: 'interval', state: 'paused', runs: 3, errors: 1, lastError: undefined },
  );
});

test('futureTaskRow maps run_at/retry fields', () => {
  const row = futureTaskRow({
    id: 'future:abc', type: 'world.tick', status: 'pending', owner: 'admin-1',
    run_at: '2026-01-01T01:00:00.000Z', retry_count: 2, max_retries: 5, error: null,
  });
  assert.equal(row.id, 'abc');
  assert.equal(row.scheduledAt, Date.parse('2026-01-01T01:00:00.000Z'));
  assert.equal(row.attempts, 2);
  assert.equal(row.maxRetries, 5);
  assert.equal(row.lastError, undefined);
});

test('futureScheduleBody builds run_once cron body with max_retries', () => {
  const body = futureScheduleBody(
    { type: 'discord.deliver', payload: { botId: 'main', channelId: '123' }, scheduledAt: 1700000000000, maxRetries: 5 },
    0,
  );
  assert.deepEqual(body, {
    name: 'discord.deliver',
    run_once: true,
    run_at: new Date(1700000000000).toISOString(),
    payload: { type: 'discord.deliver', botId: 'main', channelId: '123' },
    max_retries: 5,
  });
  // scheduledAt 缺省立即、maxRetries 缺省不带字段（后端默认 3）
  const immediate = futureScheduleBody({ type: 'world.tick', payload: { botId: 'main' } }, 1700000000000);
  assert.equal(immediate.run_at, new Date(1700000000000).toISOString());
  assert.equal('max_retries' in immediate, false);
});

test('conversationRow parses UMO, counts and deletable', () => {
  const row = conversationRow({
    cid: 'session:main:123', platform_id: 'main',
    user_id: 'main:FriendMessage:user-9',
    umo_info: { session_id: '123' },
    message_count: 4, updated_at: 1700000000, source: 'session',
  });
  assert.equal(row.key, 'session:main:123');
  assert.equal(row.botId, 'main');
  assert.equal(row.channelId, '123');
  assert.equal(row.userId, 'user-9');
  assert.equal(row.user_id, 'main:FriendMessage:user-9');
  assert.equal(row.messageCount, 4);
  assert.equal(row.updatedAt, 1700000000000);
  assert.equal(row.deletable, true);

  const chatlog = conversationRow({
    cid: 'chatlog:123', platform_id: 'discord',
    user_id: 'discord:GroupMessage:123', umo_info: { session_id: '123' },
    message_count: 10, updated_at: 1700000000, source: 'chatlog',
  });
  assert.equal(chatlog.userId, undefined);
  assert.equal(chatlog.deletable, false);
});
