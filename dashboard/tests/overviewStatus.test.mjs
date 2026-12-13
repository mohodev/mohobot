import test from 'node:test';
import assert from 'node:assert/strict';

import {
  botIssues,
  isBotIssue,
  isConsoleBot,
} from '../src/components/overview/overviewStatus.mjs';

test('console-mode bots are not issues despite no gateway', () => {
  // Baseline shape: adapter/type console, gateway disconnected.
  assert.equal(isBotIssue({
    id: 'main', adapter: 'console', type: 'console',
    running: true, gateway: { connected: false },
  }), false);
  // Config-only console bot: not running either.
  assert.equal(isBotIssue({
    id: 'main', adapter: 'console', running: false,
    gateway: { connected: false },
  }), false);
  // Future state/console semantics, in their plausible shapes.
  for (const bot of [
    { id: 'a', state: 'console', running: false, gateway: { connected: false } },
    { id: 'b', status: 'console', gateway: { connected: false } },
    { id: 'c', console: true, running: false },
    { id: 'd', is_console: true, gateway: { connected: false } },
    { id: 'e', mode: 'console', running: false },
    { id: 'f', platform: 'console', running: false },
    { id: 'g', gateway: { connected: false, state: 'console' } },
  ]) {
    assert.equal(isConsoleBot(bot), true, JSON.stringify(bot));
    assert.equal(isBotIssue(bot), false, JSON.stringify(bot));
  }
});

test('explicit error state still counts, even for console bots', () => {
  assert.equal(isBotIssue({
    id: 'main', adapter: 'console', state: 'error',
    running: false, gateway: { connected: false },
  }), true);
  assert.equal(isBotIssue({ id: 'x', state: 'failed', running: true }), true);
});

test('non-console bots keep the original issue rule', () => {
  assert.equal(isBotIssue({
    id: 'd1', adapter: 'discord', running: true, gateway: { connected: true },
  }), false);
  assert.equal(isBotIssue({
    id: 'd2', adapter: 'discord', running: true, gateway: { connected: false },
  }), true);
  assert.equal(isBotIssue({
    id: 'd3', adapter: 'discord', running: false, gateway: { connected: false },
  }), true);
  // Fields absent entirely: no crash, not an issue row.
  assert.equal(isBotIssue({}), false);
  assert.equal(isBotIssue(null), false);
  assert.deepEqual(botIssues(null), []);
});

test('explicit disabled/healthy states are not misreported', () => {
  assert.equal(isBotIssue({
    id: 'off', adapter: 'discord', state: 'disabled',
    running: false, gateway: { connected: false },
  }), false);
  assert.equal(isBotIssue({ id: 'up', state: 'running', gateway: {} }), false);
  // Healthy state does not mask a disconnected gateway.
  assert.equal(isBotIssue({
    id: 'down', state: 'running', running: true, gateway: { connected: false },
  }), true);
});

test('botIssues filters a mixed list', () => {
  const issues = botIssues([
    { id: 'console-bot', adapter: 'console', running: false, gateway: { connected: false } },
    { id: 'discord-ok', adapter: 'discord', running: true, gateway: { connected: true } },
    { id: 'discord-down', adapter: 'discord', running: true, gateway: { connected: false } },
  ]);
  assert.deepEqual(issues.map((bot) => bot.id), ['discord-down']);
});
