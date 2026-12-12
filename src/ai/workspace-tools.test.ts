import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  WORKSPACE_WRITE_MAX_BYTES, resolveChatWorkspace,
  type ResolvedChatWorkspace,
} from '../core/chat-workspace.js';
import { chatWithTools } from '../pipeline/chat-with-tools.js';
import { ChatToolRegistry, executeToolCall, type ChatToolContext } from './tools.js';
import { workspaceChatTools } from './workspace-tools.js';

let rootDir: string;
let dataDir: string;
let workspace: ResolvedChatWorkspace;
let registry: ChatToolRegistry;

beforeEach(async () => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mohobot-workspace-tools-test-'));
  dataDir = path.join(rootDir, 'state');
  workspace = await resolveChatWorkspace({
    dataDir,
    project: { project_id: 'proj-1', workspace_type: 'project', workspace_path: null },
    sessionId: 'sess-1',
  });
  registry = new ChatToolRegistry();
  for (const tool of workspaceChatTools()) registry.register(tool);
});
afterEach(() => {
  fs.rmSync(rootDir, { recursive: true, force: true });
});

function context(withWorkspace = true): ChatToolContext {
  return {
    botId: 'b1', channelId: 'webchat:sess-1', userId: 'webchat:alice',
    ...(withWorkspace ? { workspace } : {}),
  };
}
async function call(name: string, args: unknown, ctx = context()): Promise<any> {
  const raw = await executeToolCall(
    registry, { id: 'c1', name, arguments: JSON.stringify(args) }, ctx,
  );
  const parsed = JSON.parse(raw);
  return parsed.type === 'untrusted_data' ? JSON.parse(parsed.text) : parsed;
}

describe('workspace file tools', () => {
  it('writes, lists and reads back inside the managed root only', async () => {
    const written = await call('workspace_write_file', {
      path: 'notes/plan.md', content: '# plan\n',
    });
    expect(written).toEqual({ ok: true, path: 'notes/plan.md', size: 7 });
    expect(JSON.stringify(written)).not.toContain(dataDir);
    expect(fs.readFileSync(
      path.join(dataDir, 'chat', 'workspaces', 'projects', 'proj-1', 'notes', 'plan.md'),
      'utf8',
    )).toBe('# plan\n');

    const listed = await call('workspace_list_files', {});
    expect(listed.entries).toEqual([
      { name: 'notes', path: 'notes', type: 'directory', size: 0 },
    ]);
    const read = await call('workspace_read_file', { path: 'notes/plan.md' });
    expect(read).toMatchObject({ path: 'notes/plan.md', content: '# plan\n' });

    // Overwrite replaces, still inside the root.
    await call('workspace_write_file', { path: 'notes/plan.md', content: '# v2\n' });
    expect((await call('workspace_read_file', { path: 'notes/plan.md' })).content)
      .toBe('# v2\n');
  });

  it('refuses traversal, absolute paths, symlinks and credential names', async () => {
    const outside = path.join(rootDir, 'outside.txt');
    fs.writeFileSync(outside, 'secret');
    fs.symlinkSync(outside, path.join(workspace.root, 'link.txt'));
    fs.mkdirSync(path.join(rootDir, 'outside-dir'));
    fs.symlinkSync(path.join(rootDir, 'outside-dir'), path.join(workspace.root, 'dirlink'));

    for (const bad of [
      '../escape.txt', 'a/../../escape.txt', '/etc/passwd', 'C:/windows/x.txt',
      'link.txt', 'dirlink/x.txt', '.env', '.env.local', 'keys/id_rsa',
      'cert.pem', '.git/config', '.ssh/authorized_keys', 'credentials.json',
    ]) {
      const result = await call('workspace_write_file', { path: bad, content: 'x' });
      expect(result.error, bad).toBeTruthy();
    }
    expect(fs.readFileSync(outside, 'utf8')).toBe('secret');
    expect(fs.existsSync(path.join(rootDir, 'escape.txt'))).toBe(false);
    expect(fs.existsSync(path.join(rootDir, 'outside-dir', 'x.txt'))).toBe(false);
    expect((await call('workspace_read_file', { path: 'link.txt' })).error).toBeTruthy();
    const listed = await call('workspace_list_files', {});
    expect(listed.entries).toEqual([]);
  });

  it('enforces the write size cap', async () => {
    const result = await call('workspace_write_file', {
      path: 'big.txt', content: 'x'.repeat(WORKSPACE_WRITE_MAX_BYTES + 1),
    });
    expect(result.error).toContain('exceeds');
    expect(fs.existsSync(path.join(workspace.root, 'big.txt'))).toBe(false);
  });

  it('is neither offered nor callable without a workspace', async () => {
    expect(registry.definitions(false)).toEqual([]);
    expect(registry.definitions(false, { workspace: true })
      .map((d) => d.function.name)).toEqual([
      'workspace_write_file', 'workspace_read_file', 'workspace_list_files',
    ]);
    const result = await call(
      'workspace_write_file', { path: 'a.txt', content: 'x' }, context(false),
    );
    expect(result.error).toContain('工作区');
    expect(fs.existsSync(path.join(workspace.root, 'a.txt'))).toBe(false);
  });
});

describe('chatWithTools workspace gating', () => {
  function harness() {
    const seen: any[] = [];
    let round = 0;
    const provider: any = {
      chat: async (_messages: unknown, options: any) => {
        seen.push(options);
        round += 1;
        if (options.tools?.length && round === 1) {
          return {
            content: '', model: 'mock',
            toolCalls: [{
              id: 'c1', name: 'workspace_write_file',
              arguments: JSON.stringify({ path: 'out.md', content: 'from agent\n' }),
            }],
          };
        }
        return { content: 'done', model: 'mock' };
      },
    };
    const config: any = {
      id: 'b1',
      ai: {
        temperature: 0, timeoutMs: 1000, stream: false,
        tools: { enabled: true, allow: [], maxRounds: 3 },
      },
    };
    const message: any = {
      channel: { id: 'webchat:sess-1' },
      author: { id: 'webchat:alice', isBotManager: false },
    };
    return { seen, provider, config, message };
  }
  const base = (h: ReturnType<typeof harness>) => ({
    messages: [{ role: 'user', content: 'write it' }] as any,
    config: h.config, provider: h.provider, tools: registry,
    signal: new AbortController().signal, message: h.message,
    trace: { id: 't1' } as any, logger: { info: () => {} } as any,
    onTrace: () => {},
  });

  it('offers workspace tools and lands the write when the run has a workspace', async () => {
    const h = harness();
    const response = await chatWithTools({ ...base(h), workspace });
    expect(response.content).toBe('done');
    expect(h.seen[0].tools.map((t: any) => t.function.name))
      .toContain('workspace_write_file');
    expect(fs.readFileSync(path.join(workspace.root, 'out.md'), 'utf8'))
      .toBe('from agent\n');
  });

  it('keeps the no-tools path when the run has no workspace', async () => {
    const h = harness();
    const response = await chatWithTools(base(h));
    expect(response.content).toBe('done');
    expect(h.seen).toHaveLength(1);
    expect(h.seen[0].tools).toBeUndefined();
    expect(fs.existsSync(path.join(workspace.root, 'out.md'))).toBe(false);
  });
});
