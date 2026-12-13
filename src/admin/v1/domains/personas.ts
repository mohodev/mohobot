/**
 * AstrBot `/api/v1` personas + persona-folders 域（做真）。
 *
 * 数据模型：
 * - 人格正文仍是 CharacterCatalog 的 `data/characters/*.md` 文件，
 *   旧 `/api/characters` API 已退役，本域为其等价面；
 * - 文件夹树、persona 的 `folder_id` / `sort_order`，以及 AstrBot 专有字段
 *   （begin_dialogs / tools / skills / custom_error_message）持久化在共享
 *   （后四者目前没有运行时消费者：不注入预设对话、不按人格限制工具/技能、
 *   报错回复也不读 custom_error_message；投影里以 `stored_only_fields`
 *   明示，UI 同步标注「仅保存，未生效」，不假装生效）
 *   SQLite KV（经 Storage 接口，生产为 SqliteStorage）的 `persona-meta:v1`
 *   一条记录里，不新增任何 JSON 文件持久化；
 * - 迁移路径：旧数据没有 meta 记录时，persona 视为位于根目录（即默认文件夹，
 *   `folder_id: null`，与 AstrBot 前端的根目录语义一致），sort_order 按
 *   catalog 既有的文件名顺序。首次写操作时惰性创建 meta 状态，不批量改写
 *   旧 .md 文件；`folder_id: 'default'` / `''` 作为根目录别名被接受
 *   （兼容旧伪造实现返回的 default 文件夹 id）。
 *
 * deps 需求（框架接线）：`ctx.deps.characters`（CharacterCatalog）与
 * `ctx.deps.opts.storage`（Storage，现有 AdminApiRouterDeps 已具备；
 * 也接受 `ctx.deps.storage` 作为等价位置）。可选
 * `ctx.deps.personaReferences(personaId)` 返回引用说明数组，非空时拒绝删除；
 * 当前代码库没有 bot->character 引用注册表，未提供时只拦截默认人格。
 */
import { randomUUID } from 'node:crypto';

import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import { HttpError } from '../../api-errors.js';
import type { CharacterCatalog, CharacterRecord } from '../../../characters/catalog.js';
import type { Storage } from '../../../storage/types.js';

export interface PersonasDeps {
  characters: CharacterCatalog;
  opts?: { storage?: Storage };
  storage?: Storage;
  personaReferences?: (personaId: string) => Promise<string[]> | string[];
}

const META_KEY = 'persona-meta:v1';

/** Persona fields persisted for AstrBot compatibility with no runtime consumer. */
export const PERSONA_STORED_ONLY_FIELDS = [
  'begin_dialogs', 'tools', 'skills', 'custom_error_message',
] as const;
const DEFAULT_PERSONA_ID = 'default';

interface PersonaFolderRecord {
  folder_id: string;
  name: string;
  parent_id: string | null;
  description: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

interface PersonaMetaEntry {
  folder_id: string | null;
  sort_order: number;
  begin_dialogs: string[];
  tools: string[] | null;
  skills: string[] | null;
  custom_error_message: string | null;
  created_at: string | null;
}

interface PersonaMetaState {
  version: 1;
  folders: PersonaFolderRecord[];
  personas: Record<string, PersonaMetaEntry>;
}

function emptyState(): PersonaMetaState {
  return { version: 1, folders: [], personas: {} };
}

function defaultEntry(folderId: string | null, sortOrder: number): PersonaMetaEntry {
  return {
    folder_id: folderId,
    sort_order: sortOrder,
    begin_dialogs: [],
    tools: null,
    skills: null,
    custom_error_message: null,
    created_at: null,
  };
}

// ---------------------------------------------------------------------------
// ctx / 输入解析
// ---------------------------------------------------------------------------

function depsOf(ctx: V1Context): PersonasDeps {
  return (ctx as { deps: PersonasDeps }).deps;
}

function charactersOf(ctx: V1Context): CharacterCatalog {
  const characters = depsOf(ctx)?.characters;
  if (!characters) throw new HttpError(409, 'character catalog unavailable');
  return characters;
}

function storageOf(ctx: V1Context): Storage {
  const deps = depsOf(ctx);
  const storage = deps?.opts?.storage ?? deps?.storage;
  if (!storage) throw new HttpError(409, 'persona folder storage unavailable');
  return storage;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value instanceof URLSearchParams) return Object.fromEntries(value.entries());
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function bodyOf(ctx: V1Context): Record<string, unknown> {
  return asRecord((ctx as { body?: unknown }).body);
}

function queryOf(ctx: V1Context): Record<string, unknown> {
  return asRecord((ctx as { query?: unknown }).query);
}

function paramsOf(ctx: V1Context): Record<string, unknown> {
  return asRecord((ctx as { params?: unknown }).params);
}

function has(body: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined;
}

function optionalString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new HttpError(400, `${key} must be a string`);
  return value;
}

function requiredString(body: Record<string, unknown>, key: string): string {
  const value = optionalString(body, key);
  if (value === undefined || value.trim() === '') throw new HttpError(400, `${key} required`);
  return value;
}

/** folder_id 输入归一化：null / '' / 'default' 都是根目录（默认文件夹）。 */
function folderIdValue(value: unknown, key = 'folder_id'): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new HttpError(400, `${key} must be a string or null`);
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === 'default') return null;
  return trimmed;
}

function stringArrayField(
  body: Record<string, unknown>,
  key: string,
  nullable: boolean,
): string[] | null | undefined {
  if (!has(body, key)) return undefined;
  const value = body[key];
  if (value === null) {
    if (nullable) return null;
    throw new HttpError(400, `${key} must be an array of strings`);
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new HttpError(400, `${key} must be an array of strings`);
  }
  return [...value];
}

function sortOrderField(body: Record<string, unknown>): number | undefined {
  if (!has(body, 'sort_order')) return undefined;
  const value = body.sort_order;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new HttpError(400, 'sort_order must be a finite number');
  }
  return value;
}

/** 与 CharacterCatalog.save 相同的 id 归一化，用于提前拒绝会被改写的 id。 */
function normalizePersonaId(id: string): string {
  return id
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, '-')
    .replace(/^-|-$/g, '');
}

function validPersonaId(raw: string): string {
  const id = raw.trim();
  if (!id) throw new HttpError(400, 'persona_id required');
  if (normalizePersonaId(id) !== id) {
    throw new HttpError(
      400,
      'persona_id may only contain lowercase letters, digits, CJK characters, "-" and "_"',
    );
  }
  return id;
}

// ---------------------------------------------------------------------------
// meta 状态读写（SQLite KV，compareAndSet 重试防并发覆盖）
// ---------------------------------------------------------------------------

function normalizeState(raw: unknown): PersonaMetaState {
  if (raw === undefined || raw === null) return emptyState();
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(500, 'persona folder state is corrupt');
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.version === 'number' && record.version > 1) {
    throw new HttpError(409, `unsupported persona folder state version ${record.version}`);
  }
  const state = emptyState();
  if (Array.isArray(record.folders)) {
    for (const item of record.folders) {
      if (!item || typeof item !== 'object') continue;
      const folder = item as Record<string, unknown>;
      if (typeof folder.folder_id !== 'string' || typeof folder.name !== 'string') continue;
      state.folders.push({
        folder_id: folder.folder_id,
        name: folder.name,
        parent_id: typeof folder.parent_id === 'string' ? folder.parent_id : null,
        description: typeof folder.description === 'string' ? folder.description : null,
        sort_order: typeof folder.sort_order === 'number' ? folder.sort_order : 0,
        created_at: typeof folder.created_at === 'string' ? folder.created_at : '',
        updated_at: typeof folder.updated_at === 'string' ? folder.updated_at : '',
      });
    }
  }
  if (record.personas && typeof record.personas === 'object' && !Array.isArray(record.personas)) {
    for (const [id, item] of Object.entries(record.personas as Record<string, unknown>)) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      const strings = (value: unknown): string[] | null =>
        Array.isArray(value) && value.every((v) => typeof v === 'string') ? [...value] : null;
      state.personas[id] = {
        folder_id: typeof entry.folder_id === 'string' ? entry.folder_id : null,
        sort_order: typeof entry.sort_order === 'number' ? entry.sort_order : 0,
        begin_dialogs: strings(entry.begin_dialogs) ?? [],
        tools: strings(entry.tools),
        skills: strings(entry.skills),
        custom_error_message:
          typeof entry.custom_error_message === 'string' ? entry.custom_error_message : null,
        created_at: typeof entry.created_at === 'string' ? entry.created_at : null,
      };
    }
  }
  return state;
}

async function readState(storage: Storage): Promise<PersonaMetaState> {
  return normalizeState(await storage.get<unknown>(META_KEY));
}

async function mutateState<T>(
  storage: Storage,
  mutate: (state: PersonaMetaState) => T,
): Promise<T> {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const current = await storage.get<unknown>(META_KEY);
    const state = normalizeState(current);
    const result = mutate(state);
    if (typeof storage.compareAndSet === 'function') {
      if (await storage.compareAndSet(META_KEY, current, state)) return result;
      continue;
    }
    await storage.save(META_KEY, state);
    return result;
  }
  throw new HttpError(409, 'persona folder state changed concurrently; retry');
}

// ---------------------------------------------------------------------------
// 投影（AstrBot 形状 + MohoBot 兼容字段）
// ---------------------------------------------------------------------------

function systemPromptOf(record: CharacterRecord): string {
  const lines = record.prompt.split('\n');
  if (lines[0]?.trim() === `# ${record.name}`) {
    return lines.slice(1).join('\n').replace(/^\n+/, '').replace(/\n+$/, '');
  }
  return record.prompt;
}

function projectPersona(record: CharacterRecord, entry: PersonaMetaEntry) {
  return {
    persona_id: record.id,
    system_prompt: systemPromptOf(record),
    custom_error_message: entry.custom_error_message,
    begin_dialogs: entry.begin_dialogs,
    tools: entry.tools,
    skills: entry.skills,
    folder_id: entry.folder_id,
    sort_order: entry.sort_order,
    stored_only_fields: [...PERSONA_STORED_ONLY_FIELDS],
    created_at: entry.created_at ?? record.updatedAt,
    updated_at: record.updatedAt,
    // MohoBot 兼容字段（旧 v1 形状曾返回这些）
    id: record.id,
    name: record.name,
    prompt: record.prompt,
    promptLength: record.prompt.length,
    promptFile: record.promptFile,
    tags: record.tags,
    revision: record.revision,
    ...(record.source !== undefined ? { source: record.source } : {}),
  };
}

type ProjectedPersona = ReturnType<typeof projectPersona>;

function projectAll(records: CharacterRecord[], state: PersonaMetaState): ProjectedPersona[] {
  const folderIds = new Set(state.folders.map((folder) => folder.folder_id));
  return records
    .map((record, index) => {
      const entry = state.personas[record.id] ?? defaultEntry(null, index);
      // 文件夹已被删除/状态损坏时回落根目录，不让 persona 消失
      const folderId = entry.folder_id !== null && folderIds.has(entry.folder_id)
        ? entry.folder_id
        : null;
      return projectPersona(record, { ...entry, folder_id: folderId });
    })
    .sort((a, b) => a.sort_order - b.sort_order || a.persona_id.localeCompare(b.persona_id));
}

function projectFolder(folder: PersonaFolderRecord) {
  return { ...folder };
}

function sortedFolders(folders: PersonaFolderRecord[]): PersonaFolderRecord[] {
  return [...folders].sort(
    (a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name),
  );
}

interface FolderTreeNode extends PersonaFolderRecord {
  children: FolderTreeNode[];
}

function folderTree(state: PersonaMetaState): FolderTreeNode[] {
  const nodes = new Map<string, FolderTreeNode>(
    state.folders.map((folder) => [folder.folder_id, { ...folder, children: [] }]),
  );
  const roots: FolderTreeNode[] = [];
  for (const node of sortedFolders(state.folders).map((f) => nodes.get(f.folder_id)!)) {
    const parent = node.parent_id !== null ? nodes.get(node.parent_id) : undefined;
    if (parent && parent.folder_id !== node.folder_id) parent.children.push(node);
    else roots.push(node);
  }
  const sortChildren = (list: FolderTreeNode[]): FolderTreeNode[] =>
    list
      .sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name))
      .map((node) => ({ ...node, children: sortChildren(node.children) }));
  return sortChildren(roots);
}

function requireFolder(state: PersonaMetaState, folderId: string | null): void {
  if (folderId !== null && !state.folders.some((folder) => folder.folder_id === folderId)) {
    throw new HttpError(404, 'persona folder not found');
  }
}

function nextSortOrder(values: number[]): number {
  return values.length === 0 ? 0 : Math.max(...values) + 1;
}

function personaSortOrdersIn(
  state: PersonaMetaState,
  records: CharacterRecord[],
  folderId: string | null,
): number[] {
  return projectAll(records, state)
    .filter((persona) => persona.folder_id === folderId)
    .map((persona) => persona.sort_order);
}

// ---------------------------------------------------------------------------
// personas CRUD
// ---------------------------------------------------------------------------

async function saveCharacter(
  characters: CharacterCatalog,
  input: Parameters<CharacterCatalog['save']>[0],
): Promise<CharacterRecord> {
  try {
    return await characters.save(input);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('revision conflict')) throw new HttpError(409, message);
    if (message.includes('not found')) throw new HttpError(404, message);
    if (message.includes('too short') || message.includes('id is empty')) {
      throw new HttpError(400, message);
    }
    throw error;
  }
}

async function listPersonas(ctx: V1Context) {
  const query = queryOf(ctx);
  const [records, state] = await Promise.all([
    charactersOf(ctx).list(),
    readState(storageOf(ctx)),
  ]);
  const personas = projectAll(records, state);
  if (!has(query, 'folder_id')) return personas;
  const folderId = folderIdValue(query.folder_id);
  return personas.filter((persona) => persona.folder_id === folderId);
}

async function getPersona(ctx: V1Context, personaId: string) {
  const [records, state] = await Promise.all([
    charactersOf(ctx).list(),
    readState(storageOf(ctx)),
  ]);
  const projected = projectAll(records, state)
    .find((persona) => persona.persona_id === personaId
      || persona.promptFile === personaId);
  if (!projected) throw new HttpError(404, 'persona not found');
  return projected;
}

function personaIdFromQueryOrParams(ctx: V1Context): string {
  const params = paramsOf(ctx);
  const query = queryOf(ctx);
  const raw = params.persona_id ?? query.persona_id;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new HttpError(400, 'persona_id required');
  }
  return raw.trim();
}

async function createPersona(ctx: V1Context) {
  const body = bodyOf(ctx);
  const characters = charactersOf(ctx);
  const storage = storageOf(ctx);
  const rawId = optionalString(body, 'persona_id') ?? optionalString(body, 'id')
    ?? optionalString(body, 'name');
  if (rawId === undefined) throw new HttpError(400, 'persona_id required');
  const personaId = validPersonaId(rawId);
  if (['tree', 'by-id', 'move', 'reorder'].includes(personaId)) {
    throw new HttpError(400, `persona_id is reserved: ${personaId}`);
  }
  const systemPrompt = optionalString(body, 'system_prompt') ?? optionalString(body, 'prompt');
  if (systemPrompt === undefined || systemPrompt.trim() === '') {
    throw new HttpError(400, 'system_prompt required');
  }
  const name = optionalString(body, 'name')?.trim() || personaId;
  if (/[\r\n#]/.test(name) || name.length > 100) {
    throw new HttpError(400, 'name must be a single line without "#"');
  }
  const folderId = has(body, 'folder_id') ? folderIdValue(body.folder_id) : null;
  const beginDialogs = stringArrayField(body, 'begin_dialogs', false) ?? [];
  const tools = stringArrayField(body, 'tools', true) ?? null;
  const skills = stringArrayField(body, 'skills', true) ?? null;
  const customErrorMessage = has(body, 'custom_error_message')
    ? optionalString(body, 'custom_error_message') ?? null
    : null;
  const sortOrder = sortOrderField(body);

  if (await characters.get(personaId)) {
    throw new HttpError(409, `persona already exists: ${personaId}`);
  }
  const records = await characters.list();
  const now = new Date().toISOString();
  // 先写 meta（校验文件夹存在），正文保存失败时回滚 meta 条目
  await mutateState(storage, (state) => {
    requireFolder(state, folderId);
    state.personas[personaId] = {
      folder_id: folderId,
      sort_order: sortOrder ?? nextSortOrder(personaSortOrdersIn(state, records, folderId)),
      begin_dialogs: beginDialogs,
      tools,
      skills,
      custom_error_message: customErrorMessage,
      created_at: now,
    };
  });
  let saved: CharacterRecord;
  try {
    saved = await saveCharacter(characters, {
      id: personaId,
      name,
      prompt: systemPrompt,
      source: optionalString(body, 'source'),
    });
  } catch (error) {
    await mutateState(storage, (state) => {
      delete state.personas[personaId];
    }).catch(() => undefined);
    throw error;
  }
  const state = await readState(storage);
  return projectAll([saved], state)[0]!;
}

async function updatePersona(ctx: V1Context, personaId: string) {
  const body = bodyOf(ctx);
  const characters = charactersOf(ctx);
  const storage = storageOf(ctx);
  const existing = await characters.get(personaId);
  if (!existing) throw new HttpError(404, 'persona not found');

  const systemPrompt = has(body, 'system_prompt')
    ? optionalString(body, 'system_prompt')
    : has(body, 'prompt')
      ? optionalString(body, 'prompt')
      : undefined;
  if (systemPrompt !== undefined && systemPrompt.trim() === '') {
    throw new HttpError(400, 'system_prompt must not be empty');
  }
  const name = has(body, 'name') ? optionalString(body, 'name')?.trim() : undefined;
  if (name !== undefined && name === '') throw new HttpError(400, 'name must not be empty');
  if (name !== undefined && (/[\r\n#]/.test(name) || name.length > 100)) {
    throw new HttpError(400, 'name must be a single line without "#"');
  }
  const folderId = has(body, 'folder_id') ? folderIdValue(body.folder_id) : undefined;
  const beginDialogs = stringArrayField(body, 'begin_dialogs', false);
  const tools = stringArrayField(body, 'tools', true);
  const skills = stringArrayField(body, 'skills', true);
  const customErrorMessage = has(body, 'custom_error_message')
    ? optionalString(body, 'custom_error_message') ?? null
    : undefined;
  const sortOrder = sortOrderField(body);
  const expectedRevision = optionalString(body, 'expectedRevision');

  const stateBefore = await readState(storage);
  if (folderId !== undefined) requireFolder(stateBefore, folderId);

  let record = existing;
  if (systemPrompt !== undefined || name !== undefined || expectedRevision !== undefined) {
    const nextName = name ?? existing.name;
    const nextPrompt = systemPrompt ?? systemPromptOf(existing);
    record = await saveCharacter(characters, {
      id: existing.id,
      name: nextName,
      // 改名时重写标题行；catalog 对以 '# ' 开头的 prompt 不再加标题
      prompt: name !== undefined && name !== existing.name
        ? `# ${nextName}\n\n${nextPrompt.trim()}\n`
        : nextPrompt,
      source: optionalString(body, 'source'),
      expectedRevision,
    });
  }

  const records = await characters.list();
  const index = records.findIndex((item) => item.id === existing.id);
  await mutateState(storage, (state) => {
    if (folderId !== undefined) requireFolder(state, folderId);
    const entry = state.personas[existing.id] ?? defaultEntry(null, index < 0 ? 0 : index);
    if (folderId !== undefined && folderId !== entry.folder_id && sortOrder === undefined) {
      entry.sort_order = nextSortOrder(personaSortOrdersIn(state, records, folderId));
    }
    if (folderId !== undefined) entry.folder_id = folderId;
    if (sortOrder !== undefined) entry.sort_order = sortOrder;
    if (beginDialogs !== undefined) entry.begin_dialogs = beginDialogs ?? [];
    if (tools !== undefined) entry.tools = tools;
    if (skills !== undefined) entry.skills = skills;
    if (customErrorMessage !== undefined) entry.custom_error_message = customErrorMessage;
    state.personas[existing.id] = entry;
  });
  const state = await readState(storage);
  return projectAll([record], state)[0]!;
}

async function deletePersona(ctx: V1Context, personaId: string) {
  const characters = charactersOf(ctx);
  const storage = storageOf(ctx);
  const existing = await characters.get(personaId);
  if (!existing) throw new HttpError(404, 'persona not found');
  if (existing.id === DEFAULT_PERSONA_ID) {
    throw new HttpError(409, 'default persona cannot be deleted');
  }
  const references = await depsOf(ctx).personaReferences?.(existing.id);
  if (references && references.length > 0) {
    throw new HttpError(
      409,
      `persona is still referenced by: ${references.join(', ')}`,
    );
  }
  let deleted: boolean;
  try {
    deleted = await characters.delete(existing.id);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('default')) throw new HttpError(409, message);
    throw error;
  }
  if (!deleted) throw new HttpError(404, 'persona not found');
  await mutateState(storage, (state) => {
    delete state.personas[existing.id];
  });
  return { deleted: true, persona_id: existing.id };
}

// ---------------------------------------------------------------------------
// persona-folders
// ---------------------------------------------------------------------------

async function listFolders(ctx: V1Context) {
  const query = queryOf(ctx);
  const state = await readState(storageOf(ctx));
  const folders = sortedFolders(state.folders);
  if (!has(query, 'parent_id')) return folders.map(projectFolder);
  const parentId = folderIdValue(query.parent_id, 'parent_id');
  return folders.filter((folder) => folder.parent_id === parentId).map(projectFolder);
}

async function createFolder(ctx: V1Context) {
  const body = bodyOf(ctx);
  const name = requiredString(body, 'name').trim();
  if (name.length > 100) throw new HttpError(400, 'folder name too long');
  const parentId = has(body, 'parent_id') ? folderIdValue(body.parent_id, 'parent_id') : null;
  const description = has(body, 'description')
    ? optionalString(body, 'description') ?? null
    : null;
  const sortOrder = sortOrderField(body);
  const now = new Date().toISOString();
  const folder = await mutateState(storageOf(ctx), (state) => {
    requireFolder(state, parentId);
    const created: PersonaFolderRecord = {
      folder_id: randomUUID(),
      name,
      parent_id: parentId,
      description,
      sort_order: sortOrder ?? nextSortOrder(
        state.folders.filter((f) => f.parent_id === parentId).map((f) => f.sort_order),
      ),
      created_at: now,
      updated_at: now,
    };
    state.folders.push(created);
    return created;
  });
  return { folder: projectFolder(folder) };
}

function isDescendant(state: PersonaMetaState, folderId: string, candidateParentId: string): boolean {
  let current: string | null = candidateParentId;
  const seen = new Set<string>();
  while (current !== null && !seen.has(current)) {
    if (current === folderId) return true;
    seen.add(current);
    current = state.folders.find((folder) => folder.folder_id === current)?.parent_id ?? null;
  }
  return false;
}

async function updateFolder(ctx: V1Context, folderId: string) {
  const body = bodyOf(ctx);
  const name = has(body, 'name') ? requiredString(body, 'name').trim() : undefined;
  if (name !== undefined && name.length > 100) throw new HttpError(400, 'folder name too long');
  const parentId = has(body, 'parent_id') ? folderIdValue(body.parent_id, 'parent_id') : undefined;
  const description = has(body, 'description')
    ? optionalString(body, 'description') ?? null
    : undefined;
  const sortOrder = sortOrderField(body);
  const folder = await mutateState(storageOf(ctx), (state) => {
    const target = state.folders.find((item) => item.folder_id === folderId);
    if (!target) throw new HttpError(404, 'persona folder not found');
    if (parentId !== undefined) {
      requireFolder(state, parentId);
      if (parentId !== null && isDescendant(state, folderId, parentId)) {
        throw new HttpError(400, 'folder cannot be moved into itself or its descendant');
      }
      target.parent_id = parentId;
    }
    if (name !== undefined) target.name = name;
    if (description !== undefined) target.description = description;
    if (sortOrder !== undefined) target.sort_order = sortOrder;
    target.updated_at = new Date().toISOString();
    return target;
  });
  return { folder: projectFolder(folder) };
}

async function deleteFolder(ctx: V1Context, folderId: string) {
  if (folderId === 'default') {
    throw new HttpError(409, 'default folder (root) cannot be deleted');
  }
  const characters = charactersOf(ctx);
  const records = await characters.list();
  return mutateState(storageOf(ctx), (state) => {
    const target = state.folders.find((item) => item.folder_id === folderId);
    if (!target) throw new HttpError(404, 'persona folder not found');
    // 与 AstrBot 前端预期一致：内容上移到被删文件夹的父级，而不是连带删除
    let movedFolders = 0;
    for (const folder of state.folders) {
      if (folder.parent_id === folderId) {
        folder.parent_id = target.parent_id;
        folder.updated_at = new Date().toISOString();
        movedFolders += 1;
      }
    }
    let movedPersonas = 0;
    for (const record of records) {
      const entry = state.personas[record.id];
      if (entry && entry.folder_id === folderId) {
        entry.folder_id = target.parent_id;
        entry.sort_order = nextSortOrder(
          personaSortOrdersIn(state, records, target.parent_id),
        );
        movedPersonas += 1;
      }
    }
    for (const entry of Object.values(state.personas)) {
      if (entry.folder_id === folderId) entry.folder_id = target.parent_id;
    }
    state.folders = state.folders.filter((item) => item.folder_id !== folderId);
    return {
      deleted: true,
      folder_id: folderId,
      moved_personas: movedPersonas,
      moved_folders: movedFolders,
    };
  });
}

// ---------------------------------------------------------------------------
// move / reorder
// ---------------------------------------------------------------------------

async function movePersona(ctx: V1Context) {
  const body = bodyOf(ctx);
  const personaId = requiredString(body, 'persona_id').trim();
  const folderRaw = has(body, 'folder_id') ? body.folder_id : body.target_folder_id;
  const folderId = folderIdValue(folderRaw);
  const characters = charactersOf(ctx);
  const record = await characters.get(personaId);
  if (!record) throw new HttpError(404, 'persona not found');
  const records = await characters.list();
  const index = records.findIndex((item) => item.id === record.id);
  await mutateState(storageOf(ctx), (state) => {
    requireFolder(state, folderId);
    const entry = state.personas[record.id] ?? defaultEntry(null, index < 0 ? 0 : index);
    if (entry.folder_id !== folderId) {
      entry.folder_id = folderId;
      entry.sort_order = nextSortOrder(personaSortOrdersIn(state, records, folderId));
    }
    state.personas[record.id] = entry;
  });
  const state = await readState(storageOf(ctx));
  return { persona: projectAll([record], state)[0]! };
}

async function reorderItems(ctx: V1Context) {
  const body = bodyOf(ctx);
  const items = body.items;
  if (!Array.isArray(items) || items.length === 0) {
    throw new HttpError(400, 'items must be a non-empty array');
  }
  const parsed = items.map((item) => {
    if (!item || typeof item !== 'object') throw new HttpError(400, 'invalid reorder item');
    const record = item as Record<string, unknown>;
    const id = typeof record.id === 'string' ? record.id.trim() : '';
    const type = record.type;
    const sortOrder = record.sort_order;
    if (!id || (type !== 'persona' && type !== 'folder')
      || typeof sortOrder !== 'number' || !Number.isFinite(sortOrder)) {
      throw new HttpError(400, 'reorder items require id, type (persona|folder) and sort_order');
    }
    return { id, type, sort_order: sortOrder };
  });
  const seen = new Set<string>();
  for (const item of parsed) {
    const key = `${item.type}:${item.id}`;
    if (seen.has(key)) throw new HttpError(400, `duplicate reorder item: ${key}`);
    seen.add(key);
  }
  const characters = charactersOf(ctx);
  const records = await characters.list();
  const personaIds = new Set(records.map((record) => record.id));
  await mutateState(storageOf(ctx), (state) => {
    // 先全量校验再应用，保证 reorder 原子性
    for (const item of parsed) {
      if (item.type === 'persona' && !personaIds.has(item.id)) {
        throw new HttpError(404, `persona not found: ${item.id}`);
      }
      if (item.type === 'folder' && !state.folders.some((f) => f.folder_id === item.id)) {
        throw new HttpError(404, `persona folder not found: ${item.id}`);
      }
    }
    for (const item of parsed) {
      if (item.type === 'folder') {
        const folder = state.folders.find((f) => f.folder_id === item.id)!;
        folder.sort_order = item.sort_order;
        folder.updated_at = new Date().toISOString();
      } else {
        const index = records.findIndex((record) => record.id === item.id);
        const entry = state.personas[item.id] ?? defaultEntry(null, index < 0 ? 0 : index);
        entry.sort_order = item.sort_order;
        state.personas[item.id] = entry;
      }
    }
  });
  return { reordered: parsed.length, items: parsed };
}

// ---------------------------------------------------------------------------
// 路由登记（静态路径在 {persona_id} 之前）
// ---------------------------------------------------------------------------

export const routes: V1Route[] = [
  defineRoute({
    method: 'GET',
    path: '/api/v1/personas/tree',
    action: 'v1.personas.tree',
    permission: 'characters.read',
    risk: 'read',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: async (ctx: V1Context) => folderTree(await readState(storageOf(ctx))),
  }),
  defineRoute({
    method: 'GET',
    path: '/api/v1/personas',
    action: 'v1.personas.list',
    permission: 'characters.read',
    risk: 'read',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: listPersonas,
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/personas',
    action: 'v1.personas.create',
    permission: 'characters.write',
    risk: 'impact',
    confirmation: true,
    auth: 'session',
    status: 'real',
    transport: 'json',
    successStatus: 201,
    handler: createPersona,
  }),
  defineRoute({
    method: 'GET',
    path: '/api/v1/personas/by-id',
    action: 'v1.personas.get',
    permission: 'characters.read',
    risk: 'read',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: async (ctx: V1Context) => getPersona(ctx, personaIdFromQueryOrParams(ctx)),
  }),
  defineRoute({
    method: 'PUT',
    path: '/api/v1/personas/by-id',
    action: 'v1.personas.update',
    permission: 'characters.write',
    risk: 'impact',
    confirmation: true,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: async (ctx: V1Context) => {
      const body = bodyOf(ctx);
      const personaId = requiredString(body, 'persona_id').trim();
      return updatePersona(ctx, personaId);
    },
  }),
  defineRoute({
    method: 'DELETE',
    path: '/api/v1/personas/by-id',
    action: 'v1.personas.delete',
    permission: 'characters.delete',
    risk: 'dangerous',
    confirmation: true,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: async (ctx: V1Context) => {
      const query = queryOf(ctx);
      const body = bodyOf(ctx);
      const raw = query.persona_id ?? body.persona_id;
      if (typeof raw !== 'string' || raw.trim() === '') {
        throw new HttpError(400, 'persona_id required');
      }
      return deletePersona(ctx, raw.trim());
    },
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/personas/move',
    action: 'v1.personas.move',
    permission: 'characters.write',
    risk: 'impact',
    confirmation: true,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: movePersona,
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/personas/reorder',
    action: 'v1.personas.reorder',
    permission: 'characters.write',
    risk: 'impact',
    confirmation: true,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: reorderItems,
  }),
  defineRoute({
    method: 'GET',
    path: '/api/v1/personas/{persona_id}',
    action: 'v1.personas.get-path',
    permission: 'characters.read',
    risk: 'read',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: async (ctx: V1Context) => getPersona(ctx, personaIdFromQueryOrParams(ctx)),
  }),
  defineRoute({
    method: 'PUT',
    path: '/api/v1/personas/{persona_id}',
    action: 'v1.personas.update-path',
    permission: 'characters.write',
    risk: 'impact',
    confirmation: true,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: async (ctx: V1Context) => updatePersona(ctx, personaIdFromQueryOrParams(ctx)),
  }),
  defineRoute({
    method: 'DELETE',
    path: '/api/v1/personas/{persona_id}',
    action: 'v1.personas.delete-path',
    permission: 'characters.delete',
    risk: 'dangerous',
    confirmation: true,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: async (ctx: V1Context) => deletePersona(ctx, personaIdFromQueryOrParams(ctx)),
  }),
  defineRoute({
    method: 'GET',
    path: '/api/v1/persona-folders',
    action: 'v1.persona-folders.list',
    permission: 'characters.read',
    risk: 'read',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: listFolders,
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/persona-folders',
    action: 'v1.persona-folders.create',
    permission: 'characters.write',
    risk: 'impact',
    confirmation: true,
    auth: 'session',
    status: 'real',
    transport: 'json',
    successStatus: 201,
    handler: createFolder,
  }),
  defineRoute({
    method: 'PUT',
    path: '/api/v1/persona-folders/{folder_id}',
    action: 'v1.persona-folders.update',
    permission: 'characters.write',
    risk: 'impact',
    confirmation: true,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: async (ctx: V1Context) => {
      const folderId = paramsOf(ctx).folder_id;
      if (typeof folderId !== 'string' || folderId.trim() === '') {
        throw new HttpError(400, 'folder_id required');
      }
      return updateFolder(ctx, folderId.trim());
    },
  }),
  defineRoute({
    method: 'DELETE',
    path: '/api/v1/persona-folders/{folder_id}',
    action: 'v1.persona-folders.delete',
    permission: 'characters.delete',
    risk: 'dangerous',
    confirmation: true,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: async (ctx: V1Context) => {
      const folderId = paramsOf(ctx).folder_id;
      if (typeof folderId !== 'string' || folderId.trim() === '') {
        throw new HttpError(400, 'folder_id required');
      }
      return deleteFolder(ctx, folderId.trim());
    },
  }),
];
