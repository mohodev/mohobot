import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// registry.ts 由 framework 包提供，本分支尚未合入；mock 为恒等函数以便独立跑域测试。
vi.mock('../registry.js', () => ({
  defineRoute: (route: unknown) => route,
}));

import { CharacterCatalog } from '../../../characters/catalog.js';
import { SqliteStorage } from '../../../storage/sqlite.js';
import type { Storage } from '../../../storage/types.js';
import { routes } from './personas.js';

type Handler = (ctx: Record<string, unknown>) => Promise<any>;
interface RouteShape {
  method: string;
  path: string;
  action: string;
  permission: string;
  risk: string;
  confirmation: boolean;
  successStatus?: number;
  handler: Handler;
}

const routeList = routes as unknown as RouteShape[];

function route(method: string, routePath: string): RouteShape {
  const found = routeList.find((item) => item.method === method && item.path === routePath);
  if (!found) throw new Error(`route not registered: ${method} ${routePath}`);
  return found;
}

/** 与 SqliteStorage 同语义的最小 KV（JSON 序列化 + compareAndSet）。 */
class FakeStorage implements Storage {
  readonly rows = new Map<string, string>();
  async init(): Promise<void> {}
  async save<T>(key: string, value: T): Promise<void> {
    this.rows.set(key, JSON.stringify(value ?? null));
  }
  async compareAndSet<T>(key: string, expected: T | undefined, value: T): Promise<boolean> {
    const current = this.rows.has(key) ? JSON.parse(this.rows.get(key)!) : undefined;
    if (JSON.stringify(current) !== JSON.stringify(expected)) return false;
    this.rows.set(key, JSON.stringify(value ?? null));
    return true;
  }
  async get<T>(key: string): Promise<T | undefined> {
    return this.rows.has(key) ? (JSON.parse(this.rows.get(key)!) as T) : undefined;
  }
  async delete(key: string): Promise<void> {
    this.rows.delete(key);
  }
  async query() {
    return [];
  }
  async purgeExpired(): Promise<number> {
    return 0;
  }
  async close(): Promise<void> {}
}

const PROMPT = 'You are a helpful test persona with a sufficiently long prompt.';

let root = '';
let characters: CharacterCatalog;
let storage: FakeStorage;
let deps: Record<string, unknown>;

function ctx(input: {
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
  body?: Record<string, unknown>;
  depsOverride?: Record<string, unknown>;
} = {}): Record<string, unknown> {
  return {
    deps: input.depsOverride ?? deps,
    params: input.params ?? {},
    query: input.query ?? {},
    body: input.body ?? {},
    headers: {},
  };
}

async function createPersona(personaId: string, extra: Record<string, unknown> = {}) {
  return route('POST', '/api/v1/personas').handler(ctx({
    body: { persona_id: personaId, system_prompt: PROMPT, ...extra },
  }));
}

async function createFolder(name: string, extra: Record<string, unknown> = {}) {
  const result = await route('POST', '/api/v1/persona-folders').handler(ctx({
    body: { name, ...extra },
  }));
  return result.folder;
}

async function listPersonas(query: Record<string, unknown> = {}) {
  return route('GET', '/api/v1/personas').handler(ctx({ query }));
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'personas-'));
  characters = new CharacterCatalog(root);
  storage = new FakeStorage();
  deps = { characters, opts: { storage } };
});

afterEach(async () => {
  if (root) await fs.rm(root, { recursive: true, force: true });
});

describe('personas routes metadata', () => {
  it('registers the full AstrBot persona surface with confirmation on writes', () => {
    const keys = routeList.map((item) => `${item.method} ${item.path}`);
    expect(keys).toEqual(expect.arrayContaining([
      'GET /api/v1/personas/tree',
      'GET /api/v1/personas',
      'POST /api/v1/personas',
      'GET /api/v1/personas/by-id',
      'PUT /api/v1/personas/by-id',
      'DELETE /api/v1/personas/by-id',
      'POST /api/v1/personas/move',
      'POST /api/v1/personas/reorder',
      'GET /api/v1/personas/{persona_id}',
      'PUT /api/v1/personas/{persona_id}',
      'DELETE /api/v1/personas/{persona_id}',
      'GET /api/v1/persona-folders',
      'POST /api/v1/persona-folders',
      'PUT /api/v1/persona-folders/{folder_id}',
      'DELETE /api/v1/persona-folders/{folder_id}',
    ]));
    for (const item of routeList) {
      if (item.method === 'GET') {
        expect(item.permission).toBe('characters.read');
        expect(item.confirmation).toBe(false);
      } else {
        expect(item.confirmation).toBe(true);
      }
      if (item.method === 'DELETE') {
        expect(item.permission).toBe('characters.delete');
        expect(item.risk).toBe('dangerous');
      }
    }
    expect(route('POST', '/api/v1/personas').successStatus).toBe(201);
    expect(route('POST', '/api/v1/persona-folders').successStatus).toBe(201);
  });
});

describe('personas CRUD', () => {
  it('creates, lists, gets and updates with AstrBot shape', async () => {
    const created = await createPersona('alice', {
      begin_dialogs: ['hi', 'hello there'],
      tools: ['search'],
      skills: null,
      custom_error_message: 'oops',
    });
    expect(created.persona_id).toBe('alice');
    expect(created.system_prompt).toBe(PROMPT);
    expect(created.begin_dialogs).toEqual(['hi', 'hello there']);
    expect(created.tools).toEqual(['search']);
    expect(created.skills).toBeNull();
    expect(created.custom_error_message).toBe('oops');
    // No runtime consumer reads these four; the projection must say so.
    expect(created.stored_only_fields).toEqual([
      'begin_dialogs', 'tools', 'skills', 'custom_error_message',
    ]);
    expect(created.folder_id).toBeNull();
    expect(created.revision).toHaveLength(64);

    await createPersona('bob');
    const all = await listPersonas();
    expect(all.map((p: any) => p.persona_id)).toEqual(['alice', 'bob']);
    const rootOnly = await listPersonas({ folder_id: '' });
    expect(rootOnly).toHaveLength(2);

    const byId = await route('GET', '/api/v1/personas/by-id').handler(ctx({
      query: { persona_id: 'alice' },
    }));
    expect(byId.persona_id).toBe('alice');
    const byPath = await route('GET', '/api/v1/personas/{persona_id}').handler(ctx({
      params: { persona_id: 'bob' },
    }));
    expect(byPath.persona_id).toBe('bob');

    const updated = await route('PUT', '/api/v1/personas/by-id').handler(ctx({
      body: { persona_id: 'alice', system_prompt: `${PROMPT} Updated.` },
    }));
    expect(updated.system_prompt).toContain('Updated.');
    expect(updated.begin_dialogs).toEqual(['hi', 'hello there']);
    expect(updated.revision).not.toBe(created.revision);
  });

  it('supports partial update of meta fields without touching the prompt', async () => {
    const created = await createPersona('alice');
    const updated = await route('PUT', '/api/v1/personas/by-id').handler(ctx({
      body: { persona_id: 'alice', tools: ['calculator'] },
    }));
    expect(updated.tools).toEqual(['calculator']);
    expect(updated.system_prompt).toBe(PROMPT);
    expect(updated.revision).toBe(created.revision);
  });

  it('rejects duplicate create, invalid ids and short prompts', async () => {
    await createPersona('alice');
    await expect(createPersona('alice')).rejects.toMatchObject({ status: 409 });
    await expect(createPersona('Alice Bob!')).rejects.toMatchObject({ status: 400 });
    await expect(createPersona('tree')).rejects.toMatchObject({ status: 400 });
    await expect(route('POST', '/api/v1/personas').handler(ctx({
      body: { persona_id: 'tiny', system_prompt: 'short' },
    }))).rejects.toMatchObject({ status: 400 });
    // 失败的 create 不应留下 meta 条目或文件
    expect((await listPersonas()).map((p: any) => p.persona_id)).toEqual(['alice']);
  });

  it('returns 404 for missing personas on get/update/delete', async () => {
    await expect(route('GET', '/api/v1/personas/by-id').handler(ctx({
      query: { persona_id: 'ghost' },
    }))).rejects.toMatchObject({ status: 404 });
    await expect(route('PUT', '/api/v1/personas/by-id').handler(ctx({
      body: { persona_id: 'ghost', tools: [] },
    }))).rejects.toMatchObject({ status: 404 });
    await expect(route('DELETE', '/api/v1/personas/by-id').handler(ctx({
      query: { persona_id: 'ghost' },
    }))).rejects.toMatchObject({ status: 404 });
  });

  it('honours expectedRevision on update', async () => {
    const created = await createPersona('alice');
    await expect(route('PUT', '/api/v1/personas/by-id').handler(ctx({
      body: {
        persona_id: 'alice',
        system_prompt: `${PROMPT} Changed.`,
        expectedRevision: '0'.repeat(64),
      },
    }))).rejects.toMatchObject({ status: 409 });
    const ok = await route('PUT', '/api/v1/personas/by-id').handler(ctx({
      body: {
        persona_id: 'alice',
        system_prompt: `${PROMPT} Changed.`,
        expectedRevision: created.revision,
      },
    }));
    expect(ok.system_prompt).toContain('Changed.');
  });
});

describe('persona delete', () => {
  it('really deletes the prompt file and meta entry', async () => {
    const folder = await createFolder('group');
    await createPersona('alice', { folder_id: folder.folder_id, tools: ['x'] });
    const result = await route('DELETE', '/api/v1/personas/by-id').handler(ctx({
      query: { persona_id: 'alice' },
    }));
    expect(result).toEqual({ deleted: true, persona_id: 'alice' });
    expect(await characters.get('alice')).toBeUndefined();
    await expect(fs.stat(path.join(root, 'data', 'characters', 'alice.md')))
      .rejects.toMatchObject({ code: 'ENOENT' });
    expect(await listPersonas()).toEqual([]);
    // 同 id 可重新创建（meta 已清）
    const recreated = await createPersona('alice');
    expect(recreated.folder_id).toBeNull();
    expect(recreated.tools).toBeNull();
  });

  it('refuses to delete the default persona', async () => {
    await createPersona('default');
    await expect(route('DELETE', '/api/v1/personas/{persona_id}').handler(ctx({
      params: { persona_id: 'default' },
    }))).rejects.toMatchObject({ status: 409 });
    expect(await characters.get('default')).toBeDefined();
  });

  it('refuses to delete a referenced persona when personaReferences is wired', async () => {
    await createPersona('alice');
    const referencedDeps = {
      ...deps,
      personaReferences: async (id: string) => (id === 'alice' ? ['bot:main'] : []),
    };
    await expect(route('DELETE', '/api/v1/personas/by-id').handler(ctx({
      query: { persona_id: 'alice' },
      depsOverride: referencedDeps,
    }))).rejects.toMatchObject({ status: 409 });
    expect(await characters.get('alice')).toBeDefined();
  });
});

describe('persona folders, move and reorder', () => {
  it('creates nested folders, lists by parent and builds the tree', async () => {
    const parent = await createFolder('parent');
    const child = await createFolder('child', { parent_id: parent.folder_id, description: 'd' });
    expect(child.parent_id).toBe(parent.folder_id);
    expect(child.description).toBe('d');

    const rootFolders = await route('GET', '/api/v1/persona-folders').handler(ctx({
      query: { parent_id: '' },
    }));
    expect(rootFolders.map((f: any) => f.name)).toEqual(['parent']);
    const childFolders = await route('GET', '/api/v1/persona-folders').handler(ctx({
      query: { parent_id: parent.folder_id },
    }));
    expect(childFolders.map((f: any) => f.name)).toEqual(['child']);

    const tree = await route('GET', '/api/v1/personas/tree').handler(ctx());
    expect(tree).toHaveLength(1);
    expect(tree[0].name).toBe('parent');
    expect(tree[0].children.map((f: any) => f.name)).toEqual(['child']);
  });

  it('renames, reparents with cycle protection, and deletes by moving contents up', async () => {
    const parent = await createFolder('parent');
    const child = await createFolder('child', { parent_id: parent.folder_id });
    await createPersona('alice', { folder_id: child.folder_id });

    const renamed = await route('PUT', '/api/v1/persona-folders/{folder_id}').handler(ctx({
      params: { folder_id: child.folder_id },
      body: { name: 'renamed' },
    }));
    expect(renamed.folder.name).toBe('renamed');

    await expect(route('PUT', '/api/v1/persona-folders/{folder_id}').handler(ctx({
      params: { folder_id: parent.folder_id },
      body: { parent_id: child.folder_id },
    }))).rejects.toMatchObject({ status: 400 });

    const deleted = await route('DELETE', '/api/v1/persona-folders/{folder_id}').handler(ctx({
      params: { folder_id: child.folder_id },
    }));
    expect(deleted).toMatchObject({ deleted: true, moved_personas: 1, moved_folders: 0 });
    const inParent = await listPersonas({ folder_id: parent.folder_id });
    expect(inParent.map((p: any) => p.persona_id)).toEqual(['alice']);

    await expect(route('DELETE', '/api/v1/persona-folders/{folder_id}').handler(ctx({
      params: { folder_id: 'default' },
    }))).rejects.toMatchObject({ status: 409 });
    await expect(route('DELETE', '/api/v1/persona-folders/{folder_id}').handler(ctx({
      params: { folder_id: 'missing' },
    }))).rejects.toMatchObject({ status: 404 });
  });

  it('moves personas between folders and back to root', async () => {
    const folder = await createFolder('group');
    await createPersona('alice');
    await createPersona('bob');

    const moved = await route('POST', '/api/v1/personas/move').handler(ctx({
      body: { persona_id: 'alice', folder_id: folder.folder_id },
    }));
    expect(moved.persona.folder_id).toBe(folder.folder_id);
    expect((await listPersonas({ folder_id: '' })).map((p: any) => p.persona_id))
      .toEqual(['bob']);
    expect((await listPersonas({ folder_id: folder.folder_id })).map((p: any) => p.persona_id))
      .toEqual(['alice']);

    await route('POST', '/api/v1/personas/move').handler(ctx({
      body: { persona_id: 'alice', folder_id: null },
    }));
    expect((await listPersonas({ folder_id: '' })).map((p: any) => p.persona_id))
      .toEqual(['bob', 'alice']);

    await expect(route('POST', '/api/v1/personas/move').handler(ctx({
      body: { persona_id: 'alice', folder_id: 'missing-folder' },
    }))).rejects.toMatchObject({ status: 404 });
  });

  it('reorders personas and folders atomically', async () => {
    const first = await createFolder('first');
    const second = await createFolder('second');
    await createPersona('alice');
    await createPersona('bob');
    await createPersona('carol');
    expect((await listPersonas()).map((p: any) => p.persona_id))
      .toEqual(['alice', 'bob', 'carol']);

    await route('POST', '/api/v1/personas/reorder').handler(ctx({
      body: {
        items: [
          { id: 'carol', type: 'persona', sort_order: 0 },
          { id: 'alice', type: 'persona', sort_order: 1 },
          { id: 'bob', type: 'persona', sort_order: 2 },
          { id: second.folder_id, type: 'folder', sort_order: 0 },
          { id: first.folder_id, type: 'folder', sort_order: 1 },
        ],
      },
    }));
    expect((await listPersonas()).map((p: any) => p.persona_id))
      .toEqual(['carol', 'alice', 'bob']);
    const folders = await route('GET', '/api/v1/persona-folders').handler(ctx({
      query: { parent_id: '' },
    }));
    expect(folders.map((f: any) => f.name)).toEqual(['second', 'first']);

    // 任一 item 不存在时整批拒绝，顺序不变
    await expect(route('POST', '/api/v1/personas/reorder').handler(ctx({
      body: {
        items: [
          { id: 'bob', type: 'persona', sort_order: -10 },
          { id: 'ghost', type: 'persona', sort_order: 0 },
        ],
      },
    }))).rejects.toMatchObject({ status: 404 });
    expect((await listPersonas()).map((p: any) => p.persona_id))
      .toEqual(['carol', 'alice', 'bob']);
  });
});

describe('legacy data migration and persistence', () => {
  it('treats pre-existing character files as root (default folder) personas', async () => {
    // 旧数据：只有 .md 文件，没有任何 meta 记录
    await characters.save({ id: 'legacy-b', name: 'Legacy B', prompt: PROMPT });
    await characters.save({ id: 'legacy-a', name: 'Legacy A', prompt: PROMPT });
    expect(storage.rows.size).toBe(0);

    const personas = await listPersonas({ folder_id: '' });
    expect(personas.map((p: any) => p.persona_id)).toEqual(['legacy-a', 'legacy-b']);
    expect(personas.every((p: any) => p.folder_id === null)).toBe(true);
    expect(personas[0].system_prompt).toBe(PROMPT);
    expect(personas[0].name).toBe('Legacy A');
    // 读操作不写 meta；首次写操作惰性创建
    expect(storage.rows.size).toBe(0);
    const folder = await createFolder('group');
    await route('POST', '/api/v1/personas/move').handler(ctx({
      body: { persona_id: 'legacy-a', folder_id: folder.folder_id },
    }));
    expect((await listPersonas({ folder_id: '' })).map((p: any) => p.persona_id))
      .toEqual(['legacy-b']);
    expect((await listPersonas({ folder_id: folder.folder_id })).map((p: any) => p.persona_id))
      .toEqual(['legacy-a']);
  });

  it('persists folders and ordering in the shared SQLite database', async () => {
    const logger = {
      trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
      child() { return this; },
    };
    const dbPath = path.join(root, 'data', 'mohobot.db');
    const sqlite = new SqliteStorage({ path: dbPath, logger: logger as never });
    await sqlite.init();
    const sqliteDeps = { characters, opts: { storage: sqlite } };
    try {
      const folderResult = await route('POST', '/api/v1/persona-folders').handler(ctx({
        body: { name: 'persisted' },
        depsOverride: sqliteDeps,
      }));
      const folderId = folderResult.folder.folder_id;
      await route('POST', '/api/v1/personas').handler(ctx({
        body: { persona_id: 'alice', system_prompt: PROMPT, folder_id: folderId },
        depsOverride: sqliteDeps,
      }));
      await route('POST', '/api/v1/personas').handler(ctx({
        body: { persona_id: 'bob', system_prompt: PROMPT, folder_id: folderId },
        depsOverride: sqliteDeps,
      }));
      await route('POST', '/api/v1/personas/reorder').handler(ctx({
        body: {
          items: [
            { id: 'bob', type: 'persona', sort_order: 0 },
            { id: 'alice', type: 'persona', sort_order: 1 },
          ],
        },
        depsOverride: sqliteDeps,
      }));
    } finally {
      await sqlite.close();
    }

    const reopened = new SqliteStorage({ path: dbPath, logger: logger as never });
    await reopened.init();
    try {
      const reopenedDeps = { characters, opts: { storage: reopened } };
      const folders = await route('GET', '/api/v1/persona-folders').handler(ctx({
        query: { parent_id: '' },
        depsOverride: reopenedDeps,
      }));
      expect(folders.map((f: any) => f.name)).toEqual(['persisted']);
      const personas = await route('GET', '/api/v1/personas').handler(ctx({
        query: { folder_id: folders[0].folder_id },
        depsOverride: reopenedDeps,
      }));
      expect(personas.map((p: any) => p.persona_id)).toEqual(['bob', 'alice']);
    } finally {
      await reopened.close();
    }
  });

  it('keeps old CharacterCatalog behaviour intact alongside v1 writes', async () => {
    await createPersona('alice', { tools: ['search'] });
    // 旧 API 走的 catalog list/get/save 形状不变
    const rows = await characters.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'alice', name: 'alice', promptFile: 'alice.md' });
    const saved = await characters.save({
      id: 'alice',
      name: 'Alice',
      prompt: `${PROMPT} Edited via old API.`,
      expectedRevision: rows[0]!.revision,
    });
    expect(saved.prompt).toContain('Edited via old API.');
    // v1 侧能看到旧 API 的修改，meta 字段保留
    const persona = await route('GET', '/api/v1/personas/by-id').handler(ctx({
      query: { persona_id: 'alice' },
    }));
    expect(persona.system_prompt).toContain('Edited via old API.');
    expect(persona.tools).toEqual(['search']);
  });
});
