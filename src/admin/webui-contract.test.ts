import { readFile, readdir } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

/**
 * The Vue (AstrBot-ported) control center in `dashboard/` is the shipped
 * console. These tests preserve the guarantees the legacy vanilla and React
 * suites enforced, now guarding the Vue source that actually ships:
 * confirmation replay payload, session-scoped token storage (never
 * localStorage), and the documented write payload shapes.
 */

const SRC = new URL('../../dashboard/src/', import.meta.url);

/** Forbidden usages below are code-level; strip comments so prose never trips them. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

async function readSourceTree(dir: URL, opts?: { exclude?: string[] }): Promise<string> {
  const entries = await readdir(dir, { withFileTypes: true });
  const parts: string[] = [];
  for (const entry of entries) {
    if (entry.name === 'generated') continue; // generated API client; contract lives in hand-written code
    if (opts?.exclude?.includes(entry.name)) continue;
    const target = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir);
    if (entry.isDirectory()) parts.push(await readSourceTree(target, opts));
    else if (/\.(ts|tsx|vue)$/.test(entry.name)) parts.push(stripComments(await readFile(target, 'utf8')));
  }
  return parts.join('\n');
}

async function readMohoTree(): Promise<string> {
  return readSourceTree(new URL('views/moho/', SRC));
}

describe('Vue control center API contract', () => {
  it('issues the server confirmation method/path/body contract and never bypasses route policy', async () => {
    const api = await readFile(new URL('api/moho.ts', SRC), 'utf8');
    // Confirmation is requested with the exact replay payload the server verifies.
    expect(api).toContain('body: { method, path, body }');
    expect(api).toContain("phrase !== '确认'");
    expect(api).toContain("'X-Admin-Confirmation': nonce");
    expect(api).not.toContain("'CONFIRM'");
    expect(api).not.toContain('x-admin-actor');
  });

  it('keeps the session token in sessionStorage via getSessionToken, never localStorage', async () => {
    const tree = await readSourceTree(SRC);
    // The session token and username must never be read back from localStorage.
    expect(tree).not.toMatch(/localStorage\.getItem\(["']token["']\)/);
    expect(tree).not.toMatch(/localStorage\.getItem\(["']user["']\)/);
    expect(tree).toContain('getSessionToken');
    expect(tree).toContain('MOHO_SESSION_USER_KEY');
    expect(tree).not.toContain('x-admin-actor');
    expect(tree).not.toContain('/remote/health');
    expect(tree).not.toContain('outbox');
  });

  it('collects the documented payload shapes for write operations', async () => {
    const tree = await readSourceTree(SRC);
    // knowledge base creation goes through the API client
    expect(tree).toContain('knowledgeApi.create');
    // debug capabilities are read from the `capabilities` envelope
    expect(tree).toContain('d.capabilities');
    // log streaming resumes from the last event id
    expect(tree).toContain('lastEventId');
    // device network matrix uses `wifi`, never the retired `online`
    expect(tree).toContain("'wifi'");
    expect(tree).not.toContain('value="online"');
    // affinity adjustment payload names
    expect(tree).toContain('botId');
    expect(tree).toContain('userId');
    expect(tree).toContain('delta');
    expect(tree).toContain('note');
    // signed-in username is read from the session envelope store
    expect(tree).toContain('auth?.user?.username');
  });

  it('keeps MohoBot pages on the shared AstrBot appearance system', async () => {
    const tree = await readMohoTree();
    // No hand-rolled layout/spacing/width styles on MohoBot pages.
    expect(tree).not.toContain('style="max-width:');
    expect(tree).not.toContain('style="white-space: pre-wrap"');
    expect(tree).not.toContain('class="d-flex align-center mb-4"');
    expect(tree).not.toContain('class="text-h5"');
    // Every MohoBot page uses the shared shell: container, header row, title.
    const pageCount = (tree.match(/moho-page__head/g) ?? []).length;
    expect(pageCount).toBeGreaterThanOrEqual(12);
    expect((tree.match(/moho-page__title/g) ?? []).length).toBeGreaterThanOrEqual(12);
    // Shared surfaces come from the design tokens, never hard-coded hex.
    expect(tree).toContain('moho-json');
    expect(tree).toContain('moho-card-title');
    expect(tree).toContain('moho-pages.css');
    expect(tree).not.toMatch(/#[0-9a-fA-F]{6}\b/);
  });
});
