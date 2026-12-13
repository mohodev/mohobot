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

async function readSourceTree(dir: URL): Promise<string> {
  const entries = await readdir(dir, { withFileTypes: true });
  const parts: string[] = [];
  for (const entry of entries) {
    if (entry.name === 'generated') continue; // generated API client; contract lives in hand-written code
    const target = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir);
    if (entry.isDirectory()) parts.push(await readSourceTree(target));
    else if (/\.(ts|tsx|vue)$/.test(entry.name)) parts.push(stripComments(await readFile(target, 'utf8')));
  }
  return parts.join('\n');
}

describe('Vue control center API contract', () => {
  it('issues the server confirmation method/path/body contract and never bypasses route policy', async () => {
    const api = await readFile(new URL('api/moho.ts', SRC), 'utf8');
    // Confirmation is requested with the exact replay payload the server verifies.
    expect(api).toContain("httpClient.post('/api/confirmations', { method, path, body })");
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
    // provider capabilities are mapped from the provider type
    expect(tree).toContain('providerTypeToCapabilities');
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
});
