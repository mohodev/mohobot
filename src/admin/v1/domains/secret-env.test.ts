import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { loadProviderEnv } from '../../../ai/configured-providers.js';
import {
  clearEnvSecret,
  discordTokenEnvName,
  maskSecret,
  providerKeyEnvName,
  publicSecretWrite,
  rollbackEnvSecret,
  secretStatus,
  validateSecretValue,
  writeEnvSecret,
} from './secret-env.js';

const FAKE = 'fake-secret-value-1234';

async function makeDataDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'moho-secret-env-'));
}

describe('maskSecret', () => {
  it('shows only the last 4 chars for long values, nothing for short ones', () => {
    expect(maskSecret(FAKE)).toBe('••••••••1234');
    expect(maskSecret('short')).toBe('••••••••');
    expect(maskSecret('')).toBeNull();
    expect(maskSecret(undefined)).toBeNull();
    expect(maskSecret(FAKE)).not.toContain('fake-secret');
  });
});

describe('validateSecretValue', () => {
  it('rejects placeholders, whitespace and empty values without echoing them', () => {
    expect(() => validateSecretValue('${AI_API_KEY}', 'api key')).toThrow(/placeholder/);
    expect(() => validateSecretValue('two words', 'api key')).toThrow(/whitespace/);
    expect(() => validateSecretValue('  ', 'api key')).toThrow(/non-empty/);
    expect(validateSecretValue(`  ${FAKE}  `, 'api key')).toBe(FAKE);
  });
});

describe('env names', () => {
  it('derives per-bot and per-source names without fold collisions', () => {
    expect(discordTokenEnvName('main')).toBe('MOHO_BOT_MAIN_DISCORD_TOKEN');
    expect(discordTokenEnvName('side-bot')).toBe('MOHO_BOT_SIDE_BOT_DISCORD_TOKEN');
    expect(providerKeyEnvName('a-b')).not.toBe(providerKeyEnvName('a_b'));
    expect(providerKeyEnvName('deepseek')).toMatch(/^MOHO_PROVIDER_DEEPSEEK_[0-9A-F]{6}_API_KEY$/);
  });
});

describe('writeEnvSecret', () => {
  it('writes .env.local mode 0600, preserves other lines, returns mask only', async () => {
    const dataDir = await makeDataDir();
    await writeFile(path.join(dataDir, '.env.local'), '# keep me\nOTHER=1\n', 'utf8');
    const result = await writeEnvSecret(dataDir, 'MOHO_TEST_KEY', FAKE, {});
    expect(result.masked).toBe('••••••••1234');
    expect(JSON.stringify(publicSecretWrite(result))).not.toContain(FAKE);
    const text = await readFile(path.join(dataDir, '.env.local'), 'utf8');
    expect(text).toContain('# keep me');
    expect(text).toContain('OTHER=1');
    expect(text).toContain(`MOHO_TEST_KEY=${FAKE}`);
    const mode = (await stat(path.join(dataDir, '.env.local'))).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('replaces an existing entry in place and drops duplicates', async () => {
    const dataDir = await makeDataDir();
    await writeFile(
      path.join(dataDir, '.env.local'),
      'MOHO_TEST_KEY=old-value-0000\nexport MOHO_TEST_KEY=older-value-1111\n',
      'utf8',
    );
    await writeEnvSecret(dataDir, 'MOHO_TEST_KEY', FAKE, {});
    const text = await readFile(path.join(dataDir, '.env.local'), 'utf8');
    expect(text.match(/MOHO_TEST_KEY=/g)).toHaveLength(1);
    expect(text).toContain(`MOHO_TEST_KEY=${FAKE}`);
    expect(text).not.toContain('old-value');
  });

  it('reports process-env override and supports rollback + clear', async () => {
    const dataDir = await makeDataDir();
    const first = await writeEnvSecret(dataDir, 'MOHO_TEST_KEY', FAKE, {
      MOHO_TEST_KEY: 'process-env-value-9999',
    });
    expect(first.overridden_by_process_env).toBe(true);
    expect(publicSecretWrite(first)).toMatchObject({
      warning: expect.stringContaining('wins over'),
    });
    const second = await writeEnvSecret(dataDir, 'MOHO_TEST_KEY', 'fake-secret-value-5678', {});
    await rollbackEnvSecret(dataDir, second);
    let text = await readFile(path.join(dataDir, '.env.local'), 'utf8');
    expect(text).toContain(`MOHO_TEST_KEY=${FAKE}`);
    const cleared = await clearEnvSecret(dataDir, 'MOHO_TEST_KEY', {});
    expect(cleared.masked).toBeNull();
    text = await readFile(path.join(dataDir, '.env.local'), 'utf8');
    expect(text).not.toContain('MOHO_TEST_KEY=');
    await rollbackEnvSecret(dataDir, cleared);
    text = await readFile(path.join(dataDir, '.env.local'), 'utf8');
    expect(text).toContain(`MOHO_TEST_KEY=${FAKE}`);
  });
});

describe('secretStatus', () => {
  it('process env wins over the file; only the mask is returned', async () => {
    const dataDir = await makeDataDir();
    await writeEnvSecret(dataDir, 'MOHO_TEST_KEY', FAKE, {});
    const fromFile = await secretStatus({ rootDir: dataDir, dataDir, env: {} }, 'MOHO_TEST_KEY');
    expect(fromFile).toEqual({
      configured: true,
      masked: '••••••••1234',
      env_name: 'MOHO_TEST_KEY',
      source: 'env-file',
    });
    const fromProcess = await secretStatus(
      { rootDir: dataDir, dataDir, env: { MOHO_TEST_KEY: 'process-value-9999' } },
      'MOHO_TEST_KEY',
    );
    expect(fromProcess).toMatchObject({ source: 'process-env', masked: '••••••••9999' });
    expect(JSON.stringify(fromProcess)).not.toContain('process-value');
    const unset = await secretStatus({ rootDir: dataDir, dataDir, env: {} }, 'MOHO_MISSING_KEY');
    expect(unset).toMatchObject({ configured: false, masked: null, source: 'unset' });
  });
});

describe('save -> read chain', () => {
  it('a dashboard-saved key resolves through the provider env layers', async () => {
    const dataDir = await makeDataDir();
    const name = providerKeyEnvName('filled');
    await writeEnvSecret(dataDir, name, FAKE, {});
    const env = await loadProviderEnv(dataDir, dataDir, {});
    expect(env[name]).toBe(FAKE);
    // Process env still wins over the file (loader parity).
    const overridden = await loadProviderEnv(dataDir, dataDir, { [name]: 'process-value-9999' });
    expect(overridden[name]).toBe('process-value-9999');
  });
});
