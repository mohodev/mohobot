import test from 'node:test';
import assert from 'node:assert/strict';

import {
  KB_ACCEPT_ATTR,
  KB_SUPPORTED_EXTENSIONS,
  botKnowledgeState,
  kbBindingSummary,
  normalizeBindings,
} from '../src/utils/kbBinding.mjs';

const bot = (knowledge) => ({ id: 'main', knowledge });

test('supported formats include docx family and exclude pdf/legacy ole', () => {
  for (const ext of ['txt', 'md', 'docx', 'pptx', 'xlsx', 'epub', 'odt']) {
    assert.ok(KB_SUPPORTED_EXTENSIONS.includes(ext), ext);
  }
  for (const ext of ['pdf', 'doc', 'xls', 'ppt']) {
    assert.ok(!KB_SUPPORTED_EXTENSIONS.includes(ext), ext);
  }
  assert.ok(KB_ACCEPT_ATTR.includes('.docx'));
  assert.ok(!KB_ACCEPT_ATTR.includes('.pdf'));
});

test('normalizeBindings accepts snake_case and camelCase, drops junk', () => {
  assert.deepEqual(
    normalizeBindings([
      { target_type: 'bot', target_id: 'main' },
      { targetType: 'character', targetId: 'luotianyi' },
      { target_type: 'session', target_id: 'x' },
      { target_type: 'bot', target_id: '' },
      null,
    ]),
    [
      { targetType: 'bot', targetId: 'main' },
      { targetType: 'character', targetId: 'luotianyi' },
    ],
  );
  assert.deepEqual(normalizeBindings(undefined), []);
});

test('botKnowledgeState: default off + unbound is off, not active', () => {
  const state = botKnowledgeState(bot({ enabled: false, character_id: null }), []);
  assert.equal(state.status, 'off');
  assert.equal(state.effective, false);
});

test('botKnowledgeState: bound but switch off does not take effect', () => {
  const state = botKnowledgeState(
    bot({ enabled: false, character_id: null }),
    [{ target_type: 'bot', target_id: 'main' }],
  );
  assert.equal(state.status, 'bound-disabled');
  assert.equal(state.effective, false);
});

test('botKnowledgeState: switch on but unbound does not take effect', () => {
  const state = botKnowledgeState(bot({ enabled: true, character_id: null }), []);
  assert.equal(state.status, 'enabled-unbound');
  assert.equal(state.effective, false);
});

test('botKnowledgeState: bot binding + switch on is active', () => {
  const state = botKnowledgeState(
    bot({ enabled: true, character_id: null }),
    [{ target_type: 'bot', target_id: 'main' }],
  );
  assert.equal(state.status, 'active');
  assert.equal(state.effective, true);
});

test('botKnowledgeState: character binding matches only configured characterId', () => {
  const bindings = [{ target_type: 'character', target_id: 'luotianyi' }];
  const matched = botKnowledgeState(bot({ enabled: true, character_id: 'luotianyi' }), bindings);
  assert.equal(matched.status, 'active');
  assert.equal(matched.boundCharacter, true);
  // No implicit matching: bot id is not a character id.
  const unmatched = botKnowledgeState(bot({ enabled: true, character_id: null }), [
    { target_type: 'character', target_id: 'main' },
  ]);
  assert.equal(unmatched.bound, false);
  assert.equal(unmatched.status, 'enabled-unbound');
});

test('botKnowledgeState: knowledge null is unknown, not fake-off', () => {
  const state = botKnowledgeState(bot(null), [{ target_type: 'bot', target_id: 'main' }]);
  assert.equal(state.enabled, null);
  assert.equal(state.status, 'unknown');
  assert.equal(state.effective, false);
});

test('kbBindingSummary distinguishes active / bound-disabled / unbound', () => {
  const kb = {
    binding_count: 1,
    bindings: [{ target_type: 'bot', target_id: 'main' }],
  };
  assert.deepEqual(
    kbBindingSummary(kb, [bot({ enabled: true, character_id: null })]),
    { bindingCount: 1, activeBotIds: ['main'], status: 'active' },
  );
  assert.equal(kbBindingSummary(kb, [bot({ enabled: false, character_id: null })]).status, 'bound-disabled');
  assert.equal(kbBindingSummary({ binding_count: 0, bindings: [] }, []).status, 'unbound');
});
