// Knowledge-base pure logic (no Vue / no network), shared by pages and
// node --test. Binding model: chat retrieval needs BOTH the bot config
// switch (knowledge.enabled) AND a binding to that bot (target_type=bot)
// or to the bot's configured character id (target_type=character).
// Default off + unbound, so the UI must surface both facts separately.

/** Upload extensions accepted by the backend ingest paths. */
export const KB_SUPPORTED_EXTENSIONS = [
  'txt', 'md', 'markdown', 'rst', 'adoc', 'text', 'log', 'csv', 'tsv',
  'json', 'yaml', 'yml', 'toml', 'ini', 'xml', 'html', 'htm',
  'docx', 'pptx', 'xlsx', 'epub', 'odt', 'ods', 'odp',
];

export const KB_ACCEPT_ATTR = KB_SUPPORTED_EXTENSIONS.map((ext) => `.${ext}`).join(',');

/** Normalize backend bindings (snake_case and camelCase both accepted). */
export function normalizeBindings(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => ({
      targetType: item?.target_type ?? item?.targetType ?? '',
      targetId: item?.target_id ?? item?.targetId ?? '',
    }))
    .filter(
      (item) =>
        (item.targetType === 'bot' || item.targetType === 'character') && item.targetId,
    );
}

/**
 * One bot's effective state for a knowledge base.
 * bot.knowledge === null means "no config file, state unknown" and is
 * kept distinct from "default off".
 */
export function botKnowledgeState(bot, bindings) {
  const list = normalizeBindings(bindings);
  const knowledge = bot?.knowledge ?? null;
  const characterId = knowledge?.character_id ?? null;
  const boundBot = list.some((b) => b.targetType === 'bot' && b.targetId === bot?.id);
  const boundCharacter = Boolean(
    characterId &&
      list.some((b) => b.targetType === 'character' && b.targetId === characterId),
  );
  const bound = boundBot || boundCharacter;
  if (knowledge === null) {
    return {
      enabled: null,
      characterId,
      boundBot,
      boundCharacter,
      bound,
      effective: false,
      status: 'unknown',
    };
  }
  const enabled = knowledge.enabled === true;
  const effective = enabled && bound;
  const status = effective
    ? 'active'
    : bound
      ? 'bound-disabled'
      : enabled
        ? 'enabled-unbound'
        : 'off';
  return { enabled, characterId, boundBot, boundCharacter, bound, effective, status };
}

/** List-page summary: binding count + bots where retrieval truly fires. */
export function kbBindingSummary(kb, bots) {
  const bindings = normalizeBindings(kb?.bindings);
  const bindingCount =
    typeof kb?.binding_count === 'number' ? kb.binding_count : bindings.length;
  const activeBotIds = (Array.isArray(bots) ? bots : [])
    .filter((bot) => botKnowledgeState(bot, bindings).effective)
    .map((bot) => bot.id);
  const status = activeBotIds.length
    ? 'active'
    : bindingCount > 0
      ? 'bound-disabled'
      : 'unbound';
  return { bindingCount, activeBotIds, status };
}

/** Bytes -> "1.25 MB"; missing/zero -> "-". */
export function formatFileSize(bytes) {
  const n = typeof bytes === 'number' && Number.isFinite(bytes) ? bytes : 0;
  if (!n) return '-';
  const units = ['B', 'KB', 'MB', 'GB'];
  let size = n;
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex += 1;
  }
  return `${size.toFixed(2)} ${units[unitIndex]}`;
}

/** URL import box: one URL per line (commas also split), deduped. */
export function parseImportUrls(text) {
  const seen = new Set();
  const urls = [];
  for (const part of String(text ?? '').split(/[\s,]+/)) {
    const url = part.trim();
    if (url && !seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  }
  return urls;
}

/** Upload task stage -> i18n key suffix under knowledge.upload.stage*. */
export function uploadStageSuffix(stage) {
  const known = ['waiting', 'extracting', 'cleaning', 'parsing', 'chunking', 'embedding'];
  return known.includes(stage) ? stage : 'waiting';
}
