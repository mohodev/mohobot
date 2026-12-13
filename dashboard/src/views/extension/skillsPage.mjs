// Skills 页纯逻辑（单测见 dashboard/tests/skillsPage.test.mjs）。
//
// scripts_enabled 容错：基线后端 SkillView 还没有该字段，PATCH
// /api/v1/skills 也还不接受它。字段不存在时 scripts_supported=false，
// 页面把开关置灰并说明原因，不报错、不假装可切换；后端补上字段后
// （顶层 scripts_enabled/scriptsEnabled，或 runtime 下同名字段）
// 开关自动可用。注意 runtime.scripts_executed 是「是否执行过/会执行」
// 的运行时声明，不是开关状态，不拿它冒充 scripts_enabled。

function rec(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/** 读取 scripts_enabled；后端未提供时返回 undefined。 */
export function scriptsEnabledOf(skill) {
  const s = rec(skill);
  const runtime = rec(s.runtime);
  for (const value of [
    s.scripts_enabled, s.scriptsEnabled,
    runtime.scripts_enabled, runtime.scriptsEnabled,
  ]) {
    if (typeof value === 'boolean') return value;
  }
  return undefined;
}

/** 归一化一行 skill（保留后端未知字段，供页面透传展示）。 */
export function normalizeSkill(row) {
  const s = rec(row);
  const scripts = scriptsEnabledOf(s);
  return {
    ...s,
    name: typeof s.name === 'string' ? s.name : '',
    display_name: typeof s.display_name === 'string' && s.display_name
      ? s.display_name
      : (typeof s.name === 'string' ? s.name : ''),
    description: typeof s.description === 'string' ? s.description : '',
    enabled: typeof s.enabled === 'boolean' ? s.enabled : s.active !== false,
    scripts_enabled: scripts ?? false,
    scripts_supported: scripts !== undefined,
  };
}

/** list 响应 data（数组或 {skills|items}）-> 归一化行。 */
export function normalizeSkills(payload) {
  const rows = Array.isArray(payload)
    ? payload
    : (Array.isArray(rec(payload).skills)
      ? rec(payload).skills
      : (Array.isArray(rec(payload).items) ? rec(payload).items : []));
  return rows.map(normalizeSkill).filter((skill) => skill.name);
}

export function skillMatches(skill, query) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return true;
  const s = rec(skill);
  return [s.name, s.display_name, s.description]
    .some((value) => typeof value === 'string' && value.toLowerCase().includes(q));
}

/**
 * PATCH 成功后合并响应：响应带 scripts_enabled 时以响应为准；
 * 响应不带字段但 PATCH 已被接受时保留乐观值并标记 supported，
 * 避免开关刚拨过去又跳回置灰。
 */
export function mergeSkillPatch(skill, patchData, optimistic) {
  const current = normalizeSkill(skill);
  const data = rec(patchData);
  const merged = normalizeSkill({ ...current, ...data, name: current.name });
  if (scriptsEnabledOf(data) === undefined && optimistic
      && typeof optimistic.scripts_enabled === 'boolean') {
    merged.scripts_enabled = optimistic.scripts_enabled;
    merged.scripts_supported = true;
  }
  if (optimistic && typeof optimistic.enabled === 'boolean'
      && typeof data.enabled !== 'boolean') {
    merged.enabled = optimistic.enabled;
  }
  return merged;
}
