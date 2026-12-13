import { describe, expect, it } from 'vitest';
import {
  AIConfigSchema,
  BotConfigSchema,
  GlobalConfigSchema,
  MediaConfigSchema,
} from './schema.js';
import { BOT_FEATURES, botFeatureStates } from './features.js';

/**
 * Locks the reviewed feature defaults (docs/DEFAULTS.md). Flipping a
 * default is a deliberate product decision: update schema, catalog and
 * docs together, or this test fails.
 */
describe('feature defaults', () => {
  const bot = BotConfigSchema.parse({ id: 'defaults-probe' });
  const global = GlobalConfigSchema.parse({});

  it('defaults on: local/inert-until-configured features', () => {
    expect(bot.songs.enabled).toBe(true); // empty library matches nothing
    expect(bot.knowledge.enabled).toBe(true); // only admin-bound bases searched
    expect(bot.skills.enabled).toBe(true); // only installed+enabled skills injected
    expect(bot.social.talkGovernor.enabled).toBe(true); // budgets proactive speech only
  });

  it('defaults off: cost, external service, privacy or danger', () => {
    expect(bot.emotion.enabled).toBe(false); // extra model call per turn
    expect(bot.messagePlanner.enabled).toBe(false); // extra model call, may suppress replies
    expect(bot.messagePlanner.useDecisionProvider).toBe(false); // external endpoint
    expect(bot.jargonMemory.enabled).toBe(false); // passive group-message capture
    expect(bot.social.proactiveParticipation).toBe(false); // unprompted speech
    expect(bot.social.talkGovernor.governRoomQuestions).toBe(false);
    expect(bot.social.talkGovernor.governPeerBanter).toBe(false);
    expect(bot.presence.enabled).toBe(false); // public projection
    expect(bot.personaAb.enabled).toBe(false); // double model cost, needs prompt file
    expect(bot.admin.enabled).toBe(false); // privileged commands
    expect(global.mcp.enabled).toBe(false); // spawns/connects external servers
    expect(global.extensions.demo).toBe(false); // example capabilities stay unregistered
    expect(global.storage.allowEphemeralFallback).toBe(false); // fail closed on SQLite failure
    expect(global.supervisor.crashOnUnhandled).toBe(false);
    expect(AIConfigSchema.parse({}).stream).toBe(false);
    expect(AIConfigSchema.parse({}).tools.enabled).toBe(false); // model-called tools
    const media = MediaConfigSchema.parse({});
    expect(media.enabled).toBe(false);
    expect(media.vision.enabled).toBe(false);
    expect(media.ocr.enabled).toBe(false);
  });

  it('catalog defaults match the schemas (dashboard/docs cannot drift)', () => {
    const merged: Record<string, unknown> = {
      ...bot,
      ai: AIConfigSchema.parse({}),
      media: MediaConfigSchema.parse({}),
    };
    for (const feature of BOT_FEATURES) {
      let cur: unknown = merged;
      for (const seg of feature.path) cur = (cur as Record<string, unknown>)[seg];
      expect(cur, feature.key).toBe(feature.default);
    }
  });

  it('projection reports explicit bot-file values over defaults', () => {
    const states = botFeatureStates({ emotion: { enabled: true }, songs: { enabled: false } });
    const byKey = new Map(states.map((s) => [s.key, s]));
    expect(byKey.get('emotion.enabled')).toMatchObject({ enabled: true, explicit: true });
    expect(byKey.get('songs.enabled')).toMatchObject({ enabled: false, explicit: true });
    expect(byKey.get('knowledge.enabled')).toMatchObject({ enabled: true, explicit: false });
  });
});
