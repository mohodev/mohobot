import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  botKnowledgeState,
  formatFileSize,
  kbBindingSummary,
  normalizeBindings,
  parseImportUrls,
} from '../src/views/knowledge/kbLogic.mjs';
import {
  applyCapabilitySelection,
  collectFolderAndChildrenIds,
  filterFolderTree,
  findFolderPath,
  nextImportedPersonaId,
  normalizeDayPlan,
  normalizeMemoryDetail,
  reorderAfterDrop,
  toggleCapabilityValue,
} from '../src/views/persona/personaLogic.mjs';

test('kb bindings normalize both casings and drop junk', () => {
  assert.deepEqual(
    normalizeBindings([
      { target_type: 'bot', target_id: 'b1' },
      { targetType: 'character', targetId: 'c1' },
      { target_type: 'user', target_id: 'u1' },
      null,
    ]),
    [
      { targetType: 'bot', targetId: 'b1' },
      { targetType: 'character', targetId: 'c1' },
    ],
  );
});

test('bot knowledge state needs switch AND binding to be active', () => {
  const bindings = [{ target_type: 'character', target_id: 'hero' }];
  const on = { id: 'b1', knowledge: { enabled: true, character_id: 'hero' } };
  assert.equal(botKnowledgeState(on, bindings).status, 'active');
  const off = { id: 'b1', knowledge: { enabled: false, character_id: 'hero' } };
  assert.equal(botKnowledgeState(off, bindings).status, 'bound-disabled');
  const unbound = { id: 'b2', knowledge: { enabled: true, character_id: 'x' } };
  assert.equal(botKnowledgeState(unbound, bindings).status, 'enabled-unbound');
  assert.equal(botKnowledgeState({ id: 'b3', knowledge: null }, []).status, 'unknown');
  assert.equal(
    botKnowledgeState({ id: 'b4', knowledge: { enabled: false } }, []).status,
    'off',
  );
});

test('kb binding summary counts only truly effective bots', () => {
  const kb = { bindings: [{ target_type: 'bot', target_id: 'b1' }], binding_count: 1 };
  const bots = [
    { id: 'b1', knowledge: { enabled: false } },
    { id: 'b2', knowledge: { enabled: true } },
  ];
  assert.deepEqual(kbBindingSummary(kb, bots), {
    bindingCount: 1,
    activeBotIds: [],
    status: 'bound-disabled',
  });
  bots[0].knowledge.enabled = true;
  assert.equal(kbBindingSummary(kb, bots).status, 'active');
  assert.equal(kbBindingSummary({}, []).status, 'unbound');
});

test('file size + import url parsing', () => {
  assert.equal(formatFileSize(0), '-');
  assert.equal(formatFileSize(1536), '1.50 KB');
  assert.deepEqual(parseImportUrls('https://a/x.txt\nhttps://b/y.txt, https://a/x.txt'), [
    'https://a/x.txt',
    'https://b/y.txt',
  ]);
});

const tree = [
  {
    folder_id: 'f1',
    name: 'Main',
    children: [{ folder_id: 'f2', name: 'Nested', children: [] }],
  },
  { folder_id: 'f3', name: 'Other', children: [] },
];

test('folder tree filter keeps ancestors, path and banned ids work', () => {
  const filtered = filterFolderTree(tree, 'nested');
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].children[0].folder_id, 'f2');
  assert.deepEqual(
    findFolderPath(tree, 'f2').map((n) => n.folder_id),
    ['f1', 'f2'],
  );
  assert.deepEqual(collectFolderAndChildrenIds(tree, 'f1'), ['f1', 'f2']);
});

test('capability toggle: null means all, full selection collapses to null', () => {
  const available = ['a', 'b', 'c'];
  assert.deepEqual(toggleCapabilityValue(null, available, ['a']), ['b', 'c']);
  assert.equal(toggleCapabilityValue(['b', 'c'], available, ['a']), null);
  assert.deepEqual(toggleCapabilityValue(null, available, ['a', 'b'], true), ['c']);
  assert.equal(toggleCapabilityValue(['c'], available, ['a', 'b'], true), null);
  assert.deepEqual(applyCapabilitySelection(null, available, ['a', 'b'], ['a']), [
    'c',
    'a',
  ]);
});

test('imported persona id suffixes until free', () => {
  assert.deepEqual(nextImportedPersonaId([], 'hero'), { id: 'hero', renamed: false });
  assert.deepEqual(nextImportedPersonaId(['hero'], 'hero'), {
    id: 'hero_imported',
    renamed: true,
  });
  assert.deepEqual(nextImportedPersonaId(['hero', 'hero_imported'], 'hero'), {
    id: 'hero_imported_1',
    renamed: true,
  });
});

test('drag reorder moves before target with fresh sort orders', () => {
  const items = [
    { id: 'f1', type: 'folder' },
    { id: 'p1', type: 'persona' },
    { id: 'p2', type: 'persona' },
  ];
  assert.deepEqual(reorderAfterDrop(items, 'p2', 'f1'), [
    { id: 'p2', type: 'persona', sort_order: 0 },
    { id: 'f1', type: 'folder', sort_order: 1 },
    { id: 'p1', type: 'persona', sort_order: 2 },
  ]);
  assert.equal(reorderAfterDrop(items, 'p1', 'p1'), null);
});

test('day plan + memory detail normalization tolerate envelopes', () => {
  const plan = normalizeDayPlan({
    ok: true,
    plan: { date: '2026-12-19', source: 'rules', items: [{ at: '09:00', activity: 'x' }] },
  });
  assert.equal(plan.source, 'rules');
  assert.equal(plan.items[0].energyCost, null);
  const detail = normalizeMemoryDetail({
    memory: { id: 'm1', scope: 'private', text: 'hi', user: { role: 'user', content: 'yo' } },
  });
  assert.equal(detail.text, 'hi');
  assert.equal(detail.user.content, 'yo');
  assert.equal(detail.assistant, null);
});
