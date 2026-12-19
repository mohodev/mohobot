// Persona workspace pure logic (no Vue / no network), shared by pages
// and node --test: folder tree helpers, capability selection semantics
// (null = everything allowed), import id de-duplication, drag reorder,
// and display normalization for the world/memory sub-pages.

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function asString(value) {
  return typeof value === 'string' ? value : '';
}
function asNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function asArray(value) {
  return Array.isArray(value) ? value : [];
}

/* ---------------------------------------------------------- folder tree */

/** Keep nodes whose name matches, plus ancestors of matching children. */
export function filterFolderTree(nodes, query) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return asArray(nodes);
  const walk = (list) =>
    asArray(list)
      .map((node) => ({ ...node, children: walk(node.children) }))
      .filter(
        (node) =>
          asString(node.name).toLowerCase().includes(q) || node.children.length > 0,
      );
  return walk(nodes);
}

/** Path of folder nodes from root to `folderId` (empty when not found). */
export function findFolderPath(nodes, folderId) {
  if (!folderId) return [];
  for (const node of asArray(nodes)) {
    if (node.folder_id === folderId) return [node];
    const childPath = findFolderPath(node.children, folderId);
    if (childPath.length) return [node, ...childPath];
  }
  return [];
}

export function findFolderNode(nodes, folderId) {
  const path = findFolderPath(nodes, folderId);
  return path.length ? path[path.length - 1] : null;
}

/** A folder plus every descendant id (move targets that must be banned). */
export function collectFolderAndChildrenIds(nodes, folderId) {
  const node = findFolderNode(nodes, folderId);
  if (!node) return folderId ? [folderId] : [];
  const ids = [];
  const walk = (n) => {
    ids.push(n.folder_id);
    asArray(n.children).forEach(walk);
  };
  walk(node);
  return ids;
}

/** Flatten the tree for a move-target list: [{ folder, depth }]. */
export function flattenFolders(nodes, depth = 0) {
  const rows = [];
  for (const node of asArray(nodes)) {
    rows.push({ folder: node, depth });
    rows.push(...flattenFolders(node.children, depth + 1));
  }
  return rows;
}

/* ------------------------------------------------------- capabilities */

/**
 * Toggle names in a capability field. `current === null` means "all
 * available"; the result collapses back to null when every available
 * name ends up selected. Group toggles select-all-or-clear the group,
 * single toggles flip one name.
 */
export function toggleCapabilityValue(current, availableNames, names, group = false) {
  const available = asArray(availableNames);
  const selected = current === null ? [...available] : [...asArray(current)];
  const targets = asArray(names);
  const allSelected = targets.length > 0 && targets.every((n) => selected.includes(n));
  if (group && !allSelected) {
    for (const name of targets) {
      if (!selected.includes(name)) selected.push(name);
    }
  } else {
    for (const name of targets) {
      const index = selected.indexOf(name);
      if (index === -1) selected.push(name);
      else selected.splice(index, 1);
    }
  }
  return available.length > 0 && available.every((n) => selected.includes(n))
    ? null
    : selected;
}

/** Apply a dialog selection for one group onto the current field value. */
export function applyCapabilitySelection(current, availableNames, groupNames, chosenNames) {
  const available = asArray(availableNames);
  const selected = current === null ? [...available] : [...asArray(current)];
  const group = new Set(asArray(groupNames));
  const next = selected.filter((name) => !group.has(name));
  for (const name of asArray(chosenNames)) {
    if (!next.includes(name)) next.push(name);
  }
  return available.length > 0 && available.every((n) => next.includes(n)) ? null : next;
}

export function isCapabilitySelected(current, name) {
  return current === null || (Array.isArray(current) && current.includes(name));
}

/* ------------------------------------------------------------ import */

/** Imported persona id, suffixed until free. Returns { id, renamed }. */
export function nextImportedPersonaId(existingIds, baseId) {
  const base = asString(baseId) || 'imported_persona';
  const existing = new Set(asArray(existingIds));
  if (!existing.has(base)) return { id: base, renamed: false };
  let candidate = `${base}_imported`;
  let counter = 1;
  while (existing.has(candidate)) {
    candidate = `${base}_imported_${counter}`;
    counter += 1;
  }
  return { id: candidate, renamed: true };
}

/* ------------------------------------------------------------- reorder */

/**
 * Move `draggedId` to just before `targetId` in a mixed folder/persona
 * list and return reorder API items [{ id, type, sort_order }].
 * `items` entries: { id, type }. Returns null when nothing changes.
 */
export function reorderAfterDrop(items, draggedId, targetId) {
  const list = asArray(items).map((item) => ({ id: item.id, type: item.type }));
  const from = list.findIndex((item) => item.id === draggedId);
  const to = list.findIndex((item) => item.id === targetId);
  if (from === -1 || to === -1 || from === to) return null;
  const [moved] = list.splice(from, 1);
  const insertAt = list.findIndex((item) => item.id === targetId);
  list.splice(insertAt, 0, moved);
  return list.map((item, index) => ({ ...item, sort_order: index }));
}

/* ---------------------------------------------------- display helpers */

/** epoch seconds/ms or ISO string -> locale string, else the raw value. */
export function formatEpoch(value) {
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toLocaleString();
    return value;
  }
  const n = asNumber(value) ?? (typeof value === 'string' ? asNumber(Number(value)) : null);
  if (n === null || n <= 0) return '—';
  return new Date(n < 1e12 ? n * 1000 : n).toLocaleString();
}

/** Signed decimal: 0.18 -> "+0.18", -0.25 -> "-0.25", missing -> "—". */
export function formatSigned(value) {
  const n = asNumber(value);
  if (n === null) return '—';
  const text = Number(n.toFixed(2)).toString();
  return n > 0 ? `+${text}` : text;
}

function unwrap(raw, key) {
  const row = isRecord(raw) ? raw : {};
  return isRecord(row[key]) ? row[key] : row;
}

/** Day plan payload -> { date, source, items[] } (source label is i18n). */
export function normalizeDayPlan(raw) {
  const plan = unwrap(raw, 'plan');
  return {
    date: asString(plan.date),
    source: asString(plan.source),
    items: asArray(plan.items).map((rawItem) => {
      const item = isRecord(rawItem) ? rawItem : {};
      return {
        at: asString(item.at),
        activity: asString(item.activity),
        location: asString(item.location),
        reason: asString(item.reason),
        energyCost: asNumber(item.energyCost),
      };
    }),
  };
}

function normalizeChatMessage(raw) {
  const row = isRecord(raw) ? raw : {};
  const content = asString(row.content);
  if (!content && !asString(row.role)) return null;
  return { role: asString(row.role), name: asString(row.name), content };
}

/** Memory detail (or a list row as fallback) -> structured detail. */
export function normalizeMemoryDetail(raw) {
  const detail = unwrap(raw, 'memory');
  return {
    id: asString(detail.id),
    key: asString(detail.key),
    botId: asString(detail.botId),
    channelId: asString(detail.channelId),
    userId: asString(detail.userId),
    scope: asString(detail.scope),
    createdAt: asNumber(detail.createdAt),
    textLength: asNumber(detail.textLength),
    textHash: asString(detail.textHash),
    hasEmbedding: detail.hasEmbedding === true,
    embeddingModel: asString(detail.embeddingModel),
    text: asString(detail.text),
    user: normalizeChatMessage(detail.user),
    assistant: normalizeChatMessage(detail.assistant),
  };
}
