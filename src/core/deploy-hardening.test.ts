/**
 * Deploy hardening: pm2 paths are derived (never one machine's absolute
 * path) and the Docker seed is allowlist-only at every layer.
 *
 * The seed allowlist exists in four places that must agree:
 *   - SEED_FILES (src/core/data-dir.ts) -- app fill-missing seeding;
 *   - Dockerfile explicit `COPY data/<file> data-seed/<file>` lines --
 *     what enters the runtime image (never `COPY data ./data-seed`);
 *     sole exception: `COPY data/prompts/ data-seed/prompts/` whole-dir,
 *     because per-file COPY of the Chinese-named templates fails
 *     checksum on some builders (Maritime). .dockerignore still keeps
 *     *.local.* out of prompts/, and the entrypoint seeds allowlist-only;
 *   - scripts/docker-entrypoint.sh seed_allowlist() -- first-boot copy
 *     into the data volume (never a whole-tree cp);
 *   - .dockerignore default-deny under data/ -- what enters the build
 *     context at all (builder stage included).
 * A whole-tree copy at any layer would carry a deployer's local data/
 * state (.env*, *.local.* overlays, databases, private notes) into the
 * image or the volume. These tests fail if the lists drift apart; the
 * entrypoint's runtime behaviour with decoy files is covered by
 * scripts/docker-entrypoint.test.sh.
 *
 * Maritime contract (docs/DEPLOY.md section 3): zero manual env. The
 * platform sets HOME=/data and its forwarder targets 18789 (built-in
 * PORT semantics; a dashboard GitHub deploy was measured not injecting
 * PORT). The entrypoint detects HOME=/data, asserts MOHO_PLATFORM=
 * maritime (first-run setup trust model) and defaults any unset bind
 * variable to 0.0.0.0:18789; the Dockerfile HEALTHCHECK mirrors that
 * resolution because entrypoint exports never reach it. Image ENV must
 * NOT pin MOHO_ADMIN_HOST/PORT (local Docker keeps 127.0.0.1:3210),
 * and all mutable state must resolve under MOHO_DATA_DIR=/data/
 * mohobot-data. maritime.json carries only the documented `name`
 * field -- template/persona/env shapes are not published, do not
 * fabricate them.
 */

import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { SEED_FILES } from './data-dir.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

async function readRepo(relative: string): Promise<string> {
  return fs.readFile(path.join(repoRoot, relative), 'utf8');
}

const sortedSeed = [...SEED_FILES].sort();
// prompts/* seeds ride the whole-directory COPY (see header); every
// other seed is copied / re-included by explicit name.
const sortedSeedNonPrompts = sortedSeed.filter((f) => !f.startsWith('prompts/'));

describe('Docker seed allowlist stays in sync with SEED_FILES', () => {
  it('Dockerfile copies each seed template by explicit name, nothing else from data/', async () => {
    const dockerfile = await readRepo('Dockerfile');
    const pairs: Array<[string, string]> = [];
    for (const line of dockerfile.split('\n')) {
      const match = /^COPY\s+(.+)$/.exec(line.trim());
      if (!match?.[1]) continue;
      const rest = match[1].trim();
      const parts = rest.startsWith('[')
        ? (JSON.parse(rest) as string[])
        : rest.split(/\s+/).filter((part) => !part.startsWith('--'));
      const [src, dest] = parts;
      if (src?.startsWith('data/') || dest?.startsWith('data-seed/')) {
        expect(parts, line).toHaveLength(2);
        pairs.push([src ?? '', dest ?? '']);
      }
    }
    // No whole-tree seed copy in any spelling.
    expect(dockerfile).not.toMatch(/^COPY\s+data\s/m);
    expect(dockerfile).not.toMatch(/^COPY\s+data\/\s/m);
    expect(pairs).toContainEqual(['data/prompts/', 'data-seed/prompts/']);
    expect(
      pairs
        .map(([src]) => src.replace(/^data\//, ''))
        .filter((src) => src !== 'prompts/')
        .sort(),
    ).toEqual(sortedSeedNonPrompts);
    for (const [src, dest] of pairs) {
      expect(dest).toBe(`data-seed/${src.replace(/^data\//, '')}`);
    }
  });

  it('entrypoint seeds only the allowlist, never a whole-tree cp', async () => {
    const entrypoint = await readRepo('scripts/docker-entrypoint.sh');
    expect(entrypoint).not.toContain('cp -a "$SEED_DIR/."');
    const heredoc = /cat <<'MOHO_SEED_ALLOWLIST'\n([\s\S]*?)\nMOHO_SEED_ALLOWLIST/.exec(entrypoint);
    expect(heredoc?.[1], 'seed_allowlist heredoc present').toBeTruthy();
    const listed = (heredoc?.[1] ?? '').split('\n').filter(Boolean).sort();
    expect(listed).toEqual(sortedSeed);
  });

  it('.dockerignore default-denies data/ except the allowlist', async () => {
    const dockerignore = await readRepo('.dockerignore');
    const lines = dockerignore.split('\n').map((line) => line.trim()).filter(Boolean);
    // Every ancestor directory level is excluded...
    const ancestors = new Set<string>(['data']);
    for (const relative of SEED_FILES) {
      const parts = relative.split('/');
      for (let i = 1; i < parts.length; i += 1) {
        ancestors.add(`data/${parts.slice(0, i).join('/')}`);
      }
    }
    ancestors.delete('data/prompts'); // whole-dir exception, see header
    for (const dir of ancestors) {
      expect(lines, `${dir}/* exclusion`).toContain(`${dir}/*`);
    }
    expect(lines).toContain('!data/prompts/');
    expect(lines).not.toContain('data/prompts/*');
    // Local overlays inside prompts/ stay out of the context.
    expect(lines).toContain('data/prompts/*.local.*');
    expect(lines).toContain('**/*.local.md');
    // ...and the only re-included files under data/ are the seed list.
    const reincluded = lines
      .filter((line) => line.startsWith('!data/') && !line.endsWith('/'))
      .map((line) => line.slice('!data/'.length))
      .sort();
    expect(reincluded).toEqual(sortedSeedNonPrompts);
  });

  it('allowlist carries no secret-shaped file', () => {
    for (const relative of SEED_FILES) {
      expect(relative, relative).not.toMatch(/\.(db|key|pem|p12|pfx)(-wal|-shm)?$/);
      if (path.basename(relative).startsWith('.env')) {
        expect(relative).toBe('.env.example');
      }
      if (relative.includes('.local.')) {
        expect(relative).toBe('config/global.local.example.yaml');
      }
    }
  });
});

describe('Maritime zero-env contract stays wired', () => {
  it('entrypoint detects HOME=/data, asserts the platform, defaults the bind', async () => {
    const entrypoint = await readRepo('scripts/docker-entrypoint.sh');
    expect(entrypoint).toContain('MOHO_PLATFORM=maritime');
    expect(entrypoint).toContain('MOHO_ADMIN_PORT=18789');
    expect(entrypoint).toContain('MOHO_ADMIN_HOST="0.0.0.0"');
    // Explicit vars and the injected-$PORT mapping are consulted before
    // the Maritime defaults (per-variable priority, behaviour-tested in
    // scripts/docker-entrypoint.test.sh scenario 10).
    expect(entrypoint.indexOf('MOHO_ADMIN_PORT="$PORT"'))
      .toBeLessThan(entrypoint.indexOf('MOHO_ADMIN_PORT=18789'));
  });

  it('Dockerfile keeps local defaults, persists state on /data, healthcheck mirrors the bind', async () => {
    const dockerfile = await readRepo('Dockerfile');
    // All mutable state on the persistent volume; seed read-only.
    expect(dockerfile).toContain('MOHO_DATA_DIR=/data/mohobot-data');
    expect(dockerfile).toContain('MOHO_SEED_DIR=/app/data-seed');
    expect(dockerfile).toContain('TMPDIR=/data/tmp');
    // Image ENV must not pin the admin bind: local Docker keeps the app
    // default 127.0.0.1:3210, Maritime resolution is the entrypoint's.
    expect(dockerfile).not.toMatch(/^\s*MOHO_ADMIN_(HOST|PORT)=/m);
    expect(dockerfile).not.toMatch(/^ENV[^\n]*MOHO_ADMIN_(HOST|PORT)/m);
    // HEALTHCHECK probe port mirrors entrypoint resolution, including
    // the HOME=/data -> 18789 Maritime fallback.
    const healthcheck = dockerfile.split('\n').find((line) => line.trimStart().startsWith('CMD') && line.includes('/health'));
    expect(healthcheck).toBeTruthy();
    expect(healthcheck).toContain('MOHO_ADMIN_PORT');
    expect(healthcheck).toContain('18789');
    expect(healthcheck).toContain("HOME==='/data'");
  });

  it('maritime.json carries only the documented name field; .maritime/ is git-ignored', async () => {
    const manifest = JSON.parse(await readRepo('maritime.json')) as Record<string, unknown>;
    expect(Object.keys(manifest)).toEqual(['name']);
    expect(manifest['name']).toBe('moa');
    const gitignore = await readRepo('.gitignore');
    expect(gitignore.split('\n').map((line) => line.trim())).toContain('.maritime/');
  });
});

interface EcosystemApp {
  cwd: string;
  script: string;
  out_file: string;
  error_file: string;
  env: Record<string, string>;
}

const requireCjs = createRequire(import.meta.url);
const ecosystemPath = path.join(repoRoot, 'ecosystem.config.cjs');
const savedEnv: Record<string, string | undefined> = {};

function loadEcosystem(env: Record<string, string | undefined>): EcosystemApp {
  for (const key of ['MOHO_ROOT', 'MOHO_DATA_DIR']) {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key];
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  delete requireCjs.cache[ecosystemPath];
  const config = requireCjs(ecosystemPath) as { apps: EcosystemApp[] };
  const app = config.apps[0];
  if (!app) throw new Error('ecosystem.config.cjs exports no apps');
  return app;
}

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  delete requireCjs.cache[ecosystemPath];
});

describe('pm2 ecosystem paths are derived, not hardcoded', () => {
  it('contains no machine-specific absolute path', async () => {
    const source = await readRepo('ecosystem.config.cjs');
    expect(source).not.toMatch(/['"]\/(home|Users|srv|opt|data)\//);
  });

  it('defaults APP_ROOT to the config file directory (any checkout)', () => {
    const app = loadEcosystem({});
    expect(app.cwd).toBe(repoRoot);
    expect(app.env['MOHO_ROOT']).toBe(repoRoot);
    expect(app.script).toBe(path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs'));
    expect(app.out_file).toBe(path.join(repoRoot, 'logs/moa-out.log'));
    expect(app.error_file).toBe(path.join(repoRoot, 'logs/moa-err.log'));
    expect(app.env['MOHO_DATA_DIR']).toBeUndefined();
  });

  it('MOHO_ROOT overrides the tree; relative resolves against the config dir', () => {
    const absolute = loadEcosystem({ MOHO_ROOT: '/opt/moho' });
    expect(absolute.cwd).toBe('/opt/moho');
    expect(absolute.env['MOHO_ROOT']).toBe('/opt/moho');
    expect(absolute.out_file).toBe('/opt/moho/logs/moa-out.log');

    const relative = loadEcosystem({ MOHO_ROOT: 'elsewhere' });
    expect(relative.cwd).toBe(path.join(repoRoot, 'elsewhere'));
  });

  it('MOHO_DATA_DIR moves pm2 logs under it, mirroring resolveLogsDir', () => {
    const external = loadEcosystem({ MOHO_DATA_DIR: '/srv/moho-data' });
    expect(external.out_file).toBe('/srv/moho-data/logs/moa-out.log');
    expect(external.env['MOHO_DATA_DIR']).toBe('/srv/moho-data');

    const relative = loadEcosystem({ MOHO_DATA_DIR: 'state' });
    expect(relative.out_file).toBe(path.join(repoRoot, 'state/logs/moa-out.log'));

    // Explicit in-tree data dir keeps the historical <APP_ROOT>/logs.
    const inTree = loadEcosystem({ MOHO_DATA_DIR: 'data' });
    expect(inTree.out_file).toBe(path.join(repoRoot, 'logs/moa-out.log'));
  });
});
