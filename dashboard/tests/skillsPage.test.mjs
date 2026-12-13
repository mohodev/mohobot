import test from 'node:test';
import assert from 'node:assert/strict';

import {
  mergeSkillPatch,
  normalizeSkill,
  normalizeSkills,
  scriptsEnabledOf,
  skillMatches,
} from '../src/views/extension/skillsPage.mjs';

test('baseline SkillView without scripts_enabled is unsupported, not an error', () => {
  const skill = normalizeSkill({
    name: 'demo', display_name: 'Demo', description: 'd',
    enabled: true, active: true,
    runtime: { scripts_executed: false, note: 'never executed' },
  });
  assert.equal(skill.scripts_enabled, false);
  assert.equal(skill.scripts_supported, false);
  // runtime.scripts_executed must not be mistaken for the switch state.
  assert.equal(scriptsEnabledOf({ runtime: { scripts_executed: true } }), undefined);
});

test('scripts_enabled is read from every plausible backend shape', () => {
  for (const row of [
    { name: 'a', scripts_enabled: true },
    { name: 'b', scriptsEnabled: true },
    { name: 'c', runtime: { scripts_enabled: true } },
    { name: 'd', runtime: { scriptsEnabled: true } },
  ]) {
    const skill = normalizeSkill(row);
    assert.equal(skill.scripts_enabled, true, JSON.stringify(row));
    assert.equal(skill.scripts_supported, true, JSON.stringify(row));
  }
  const off = normalizeSkill({ name: 'e', scripts_enabled: false });
  assert.equal(off.scripts_enabled, false);
  assert.equal(off.scripts_supported, true);
});

test('normalizeSkills accepts array and wrapped payloads', () => {
  assert.deepEqual(
    normalizeSkills([{ name: 'a' }, { name: '' }, null]).map((s) => s.name),
    ['a'],
  );
  assert.deepEqual(
    normalizeSkills({ skills: [{ name: 'b' }] }).map((s) => s.name),
    ['b'],
  );
  assert.deepEqual(normalizeSkills(undefined), []);
  // enabled falls back to active for older rows.
  assert.equal(normalizeSkill({ name: 'x', active: false }).enabled, false);
  assert.equal(normalizeSkill({ name: 'x' }).enabled, true);
});

test('mergeSkillPatch prefers the response, keeps optimistic value otherwise', () => {
  const before = normalizeSkill({ name: 'a', enabled: true, scripts_enabled: false });
  const fromResponse = mergeSkillPatch(
    before, { name: 'a', scripts_enabled: true }, { scripts_enabled: true },
  );
  assert.equal(fromResponse.scripts_enabled, true);
  assert.equal(fromResponse.scripts_supported, true);

  const optimisticOnly = mergeSkillPatch(before, {}, { scripts_enabled: true });
  assert.equal(optimisticOnly.scripts_enabled, true);
  assert.equal(optimisticOnly.scripts_supported, true);
});

test('skillMatches searches name, display name and description', () => {
  const skill = normalizeSkill({
    name: 'pdf-tools', display_name: 'PDF 工具', description: 'Merge files',
  });
  assert.equal(skillMatches(skill, ''), true);
  assert.equal(skillMatches(skill, 'pdf'), true);
  assert.equal(skillMatches(skill, 'merge'), true);
  assert.equal(skillMatches(skill, 'nope'), false);
});
