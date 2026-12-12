import { afterEach, describe, expect, it } from 'vitest';
import {
  applyPluginLogLevels,
  createLogger,
  getPluginLogLevel,
  setPluginLogLevel,
} from './logger.js';
import type { LogSinkRecord } from './log-buffer.js';

function harness(globalLevel: 'debug' | 'info' | 'error') {
  const records: LogSinkRecord[] = [];
  const logger = createLogger({
    name: 'test',
    pretty: false,
    level: globalLevel,
    sink: { write: (record) => records.push(record) },
  });
  return { logger, records, levels: () => records.map((r) => r.level) };
}

describe('per-plugin log levels', () => {
  afterEach(() => applyPluginLogLevels({}));

  it('without an override the sink keeps every level (unchanged behaviour)', () => {
    const { logger, levels } = harness('error');
    const plugin = logger.child({ plugin: 'ping' });
    plugin.debug({}, 'dbg');
    plugin.info({}, 'inf');
    expect(levels()).toEqual(['debug', 'info']);
    expect(getPluginLogLevel('ping')).toBeNull();
  });

  it('a stricter override drops below-level entries from the sink, live', () => {
    const { logger, levels } = harness('info');
    const plugin = logger.child({ plugin: 'ping' });
    const other = logger.child({ plugin: 'other' });
    setPluginLogLevel('ping', 'error');
    plugin.info({}, 'dropped');
    plugin.warn({}, 'dropped too');
    plugin.error({}, 'kept');
    other.info({}, 'unaffected');
    expect(levels()).toEqual(['error', 'info']);
    // Clearing restores follow-global immediately, no reload.
    setPluginLogLevel('ping', null);
    plugin.info({}, 'back');
    expect(levels()).toEqual(['error', 'info', 'info']);
  });

  it('a looser override admits below-global entries for that plugin only', () => {
    const { logger, levels } = harness('error');
    const plugin = logger.child({ plugin: 'ping' });
    setPluginLogLevel('ping', 'debug');
    plugin.debug({}, 'admitted');
    plugin.trace({}, 'still below override');
    logger.debug({}, 'core debug still sink-visible as before');
    expect(levels()).toEqual(['debug', 'debug']);
    expect(getPluginLogLevel('ping')).toBe('debug');
  });

  it('applyPluginLogLevels replaces the map and drops null/unknown values', () => {
    applyPluginLogLevels({ ping: 'warn', other: null, bogus: 'loud', num: 3 });
    expect(getPluginLogLevel('ping')).toBe('warn');
    expect(getPluginLogLevel('other')).toBeNull();
    expect(getPluginLogLevel('bogus')).toBeNull();
    applyPluginLogLevels({ other: 'fatal' });
    expect(getPluginLogLevel('ping')).toBeNull();
    expect(getPluginLogLevel('other')).toBe('fatal');
    applyPluginLogLevels(undefined);
    expect(getPluginLogLevel('other')).toBeNull();
  });

  it('sub-children of a plugin logger inherit the gate', () => {
    const { logger, levels } = harness('info');
    const sub = logger.child({ plugin: 'ping' }).child({ component: 'sub' });
    setPluginLogLevel('ping', 'warn');
    sub.info({}, 'dropped');
    sub.warn({}, 'kept');
    expect(levels()).toEqual(['warn']);
  });
});
