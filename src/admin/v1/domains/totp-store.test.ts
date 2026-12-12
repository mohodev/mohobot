import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  TotpStore, base32Decode, base32Encode, hotp, matchTotpStep,
  otpauthUri, totpCode, verifyLoginSecondFactor,
} from './totp-store.js';

const RFC_SECRET = Buffer.from('12345678901234567890', 'ascii');

let rootDir: string;
let nowMs: number;
let store: TotpStore;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mohobot-totp-test-'));
  nowMs = 1_700_000_000_000;
  store = new TotpStore({ rootDir, now: () => nowMs });
});

afterEach(() => {
  store.close();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

/** Enroll a user end-to-end; returns secret + recovery codes. */
function enroll(userId = 'user-1', username = 'alice') {
  const begin = store.beginSetup(userId, username);
  const code = totpCode(base32Decode(begin.secret), nowMs);
  const confirm = store.confirmSetup(userId, code);
  expect(confirm.ok).toBe(true);
  return { secret: begin.secret, recoveryCodes: confirm.ok ? confirm.recoveryCodes! : [] };
}

function currentCode(secretBase32: string): string {
  return totpCode(base32Decode(secretBase32), nowMs);
}

describe('RFC 4226 / 6238 primitives', () => {
  it('matches the RFC 4226 Appendix D HOTP vectors', () => {
    const expected = [
      '755224', '287082', '359152', '969429', '338314',
      '254676', '287922', '162583', '399871', '520489',
    ];
    expected.forEach((code, counter) => {
      expect(hotp(RFC_SECRET, counter)).toBe(code);
    });
  });

  it('matches the RFC 6238 Appendix B SHA-1 TOTP vectors (8 digits)', () => {
    const vectors: Array<[number, string]> = [
      [59, '94287082'],
      [1_111_111_109, '07081804'],
      [1_111_111_111, '14050471'],
      [1_234_567_890, '89005924'],
      [2_000_000_000, '69279037'],
      [20_000_000_000, '65353130'],
    ];
    for (const [seconds, code] of vectors) {
      expect(totpCode(RFC_SECRET, seconds * 1000, 8)).toBe(code);
    }
  });

  it('base32 round-trips and matches the known RFC secret encoding', () => {
    expect(base32Encode(RFC_SECRET)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(base32Decode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')).toEqual(RFC_SECRET);
    expect(base32Decode('gezdgnbv gy3tqojq')).toEqual(
      Buffer.from('1234567890', 'ascii'),
    );
    expect(() => base32Decode('not!base32')).toThrow();
  });

  it('accepts codes within +/-1 step and rejects outside the window', () => {
    const stepMs = 30_000;
    const code = totpCode(RFC_SECRET, nowMs);
    expect(matchTotpStep(RFC_SECRET, code, nowMs)).not.toBeNull();
    expect(matchTotpStep(RFC_SECRET, code, nowMs + stepMs)).not.toBeNull();
    expect(matchTotpStep(RFC_SECRET, code, nowMs - stepMs)).not.toBeNull();
    expect(matchTotpStep(RFC_SECRET, code, nowMs + 2 * stepMs)).toBeNull();
    expect(matchTotpStep(RFC_SECRET, code, nowMs - 2 * stepMs)).toBeNull();
    expect(matchTotpStep(RFC_SECRET, '12345', nowMs)).toBeNull();
    expect(matchTotpStep(RFC_SECRET, 'abcdef', nowMs)).toBeNull();
  });

  it('builds an otpauth URI with issuer, SHA1, 6 digits, 30s period', () => {
    const uri = otpauthUri('alice', 'GEZDGNBVGY3TQOJQ');
    expect(uri).toContain('otpauth://totp/MohoBot%3Aalice?');
    expect(uri).toContain('secret=GEZDGNBVGY3TQOJQ');
    expect(uri).toContain('issuer=MohoBot');
    expect(uri).toContain('algorithm=SHA1');
    expect(uri).toContain('digits=6');
    expect(uri).toContain('period=30');
  });
});

describe('setup two-step', () => {
  it('pending does not enable; confirm with a valid code enables + issues recovery codes', () => {
    const begin = store.beginSetup('user-1', 'alice');
    expect(begin.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(begin.otpauthUri).toContain(begin.secret);
    expect(store.status('user-1')).toMatchObject({ enabled: false, pending: true });
    expect(store.verifyCode('user-1', currentCode(begin.secret)))
      .toMatchObject({ ok: false, reason: 'not_enabled' });

    expect(store.confirmSetup('user-1', '000000')).toMatchObject({ ok: false });
    expect(store.isEnabled('user-1')).toBe(false);

    const confirm = store.confirmSetup('user-1', currentCode(begin.secret));
    expect(confirm.ok).toBe(true);
    expect(confirm.ok && confirm.recoveryCodes).toHaveLength(8);
    expect(store.status('user-1')).toMatchObject({
      enabled: true, pending: false, recoveryRemaining: 8,
    });
  });

  it('expired pending secrets cannot be confirmed', () => {
    const begin = store.beginSetup('user-1', 'alice');
    nowMs += 11 * 60_000;
    expect(store.status('user-1').pending).toBe(false);
    expect(store.confirmSetup('user-1', currentCode(begin.secret)))
      .toMatchObject({ ok: false });
    expect(store.isEnabled('user-1')).toBe(false);
  });

  it('the confirming code cannot be replayed as a login code', () => {
    const { secret } = enroll();
    expect(store.verifyCode('user-1', currentCode(secret)))
      .toMatchObject({ ok: false, reason: 'replay' });
    nowMs += 30_000;
    expect(store.verifyCode('user-1', currentCode(secret))).toMatchObject({ ok: true });
    // Same code again in the same step: replay.
    expect(store.verifyCode('user-1', currentCode(secret)))
      .toMatchObject({ ok: false, reason: 'replay' });
    // Previous step code after a newer one was used: also replay.
    nowMs += 30_000;
    const prevCode = totpCode(base32Decode(secret), nowMs - 30_000);
    expect(store.verifyCode('user-1', currentCode(secret))).toMatchObject({ ok: true });
    expect(store.verifyCode('user-1', prevCode)).toMatchObject({ ok: false, reason: 'replay' });
  });
});

describe('recovery codes', () => {
  it('are one-time, hash-stored, and regeneration revokes the old set', () => {
    const { recoveryCodes } = enroll();
    const [first, second] = recoveryCodes as [string, string];
    expect(store.verifyCode('user-1', first)).toMatchObject({ ok: true, method: 'recovery' });
    expect(store.verifyCode('user-1', first)).toMatchObject({ ok: false, reason: 'invalid' });
    expect(store.status('user-1').recoveryRemaining).toBe(7);
    // TOTP stays enabled after recovery use.
    expect(store.isEnabled('user-1')).toBe(true);

    const regenerated = store.regenerateRecoveryCodes('user-1')!;
    expect(regenerated).toHaveLength(8);
    expect(store.verifyCode('user-1', second)).toMatchObject({ ok: false });
    expect(store.verifyCode('user-1', regenerated[0]!)).toMatchObject({ ok: true });

    const db = new Database(store.dbPath, { readonly: true });
    try {
      const rows = db.prepare('SELECT * FROM totp_credentials').all() as any[];
      const serialized = JSON.stringify(rows);
      for (const code of [...recoveryCodes, ...regenerated]) {
        expect(serialized).not.toContain(code);
        expect(serialized).not.toContain(code.replace(/-/g, ''));
      }
    } finally {
      db.close();
    }
  });

  it('accepts recovery codes case/dash-insensitively', () => {
    const { recoveryCodes } = enroll();
    const messy = recoveryCodes[0]!.toLowerCase().replace(/-/g, ' ');
    expect(store.verifyCode('user-1', messy)).toMatchObject({ ok: true, method: 'recovery' });
  });
});

describe('lockout', () => {
  it('locks after 5 failures, even for the right code, until the lockout passes', () => {
    const { secret } = enroll();
    nowMs += 30_000;
    for (let i = 0; i < 5; i += 1) {
      expect(store.verifyCode('user-1', '000000')).toMatchObject({ ok: false });
    }
    expect(store.verifyCode('user-1', currentCode(secret)))
      .toMatchObject({ ok: false, reason: 'locked' });
    expect(store.status('user-1').lockedUntil).toBeGreaterThan(nowMs);
    nowMs += 16 * 60_000;
    expect(store.verifyCode('user-1', currentCode(secret))).toMatchObject({ ok: true });
  });

  it('a success resets the failure counter', () => {
    const { secret } = enroll();
    nowMs += 30_000;
    for (let i = 0; i < 4; i += 1) store.verifyCode('user-1', '000000');
    expect(store.verifyCode('user-1', currentCode(secret))).toMatchObject({ ok: true });
    nowMs += 30_000;
    for (let i = 0; i < 4; i += 1) store.verifyCode('user-1', '000000');
    expect(store.verifyCode('user-1', currentCode(secret))).toMatchObject({ ok: true });
  });
});

describe('secret storage', () => {
  it('encrypts the secret at rest and keeps the key file 0600 in .secrets', () => {
    const { secret } = enroll();
    const db = new Database(store.dbPath, { readonly: true });
    try {
      const row = db.prepare('SELECT * FROM totp_credentials').get() as any;
      expect(row.secret_enc).toMatch(/^v1\./);
      expect(JSON.stringify(row)).not.toContain(secret);
    } finally {
      db.close();
    }
    expect(store.keyPath).toContain(`${path.sep}.secrets${path.sep}`);
    expect(fs.statSync(store.keyPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(store.keyPath)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(store.dbPath).mode & 0o777).toBe(0o600);
  });

  it('a store with the wrong key fails closed instead of verifying', () => {
    const { secret } = enroll();
    const other = new TotpStore({
      rootDir,
      now: () => nowMs,
      encryptionKey: Buffer.alloc(32, 7),
    });
    try {
      nowMs += 30_000;
      expect(() => other.verifyCode('user-1', currentCode(secret))).toThrow(/decrypt/);
    } finally {
      other.close();
    }
  });

  it('refuses to overwrite a corrupt key file', () => {
    const otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mohobot-totp-key-'));
    try {
      fs.mkdirSync(path.join(otherRoot, '.secrets'), { recursive: true });
      fs.writeFileSync(path.join(otherRoot, '.secrets', 'totp.key'), 'garbage\n');
      expect(() => new TotpStore({ rootDir: otherRoot })).toThrow(/refusing to overwrite/);
      expect(fs.readFileSync(path.join(otherRoot, '.secrets', 'totp.key'), 'utf8'))
        .toBe('garbage\n');
    } finally {
      fs.rmSync(otherRoot, { recursive: true, force: true });
    }
  });

  it('disable removes the credential entirely', () => {
    enroll();
    expect(store.disable('user-1')).toBe(true);
    expect(store.status('user-1')).toMatchObject({ enabled: false, recoveryRemaining: 0 });
    expect(store.disable('user-1')).toBe(false);
  });
});

describe('verifyLoginSecondFactor', () => {
  it('is a no-op without a store or without enrollment, strict otherwise', () => {
    expect(verifyLoginSecondFactor(undefined, 'user-1', undefined))
      .toEqual({ required: false });
    expect(verifyLoginSecondFactor({ totpStore: store }, 'user-1', undefined))
      .toEqual({ required: false });
    const { secret, recoveryCodes } = enroll();
    // Missing code prompts without feeding the lockout.
    for (let i = 0; i < 6; i += 1) {
      expect(verifyLoginSecondFactor({ totpStore: store }, 'user-1', ''))
        .toMatchObject({ required: true, ok: false, reason: 'missing' });
    }
    nowMs += 30_000;
    expect(verifyLoginSecondFactor({ totpStore: store }, 'user-1', '000000'))
      .toMatchObject({ required: true, ok: false, reason: 'invalid' });
    expect(verifyLoginSecondFactor({ totpStore: store }, 'user-1', currentCode(secret)))
      .toMatchObject({ required: true, ok: true, method: 'totp' });
    expect(verifyLoginSecondFactor({ totpStore: store }, 'user-1', recoveryCodes[0]))
      .toMatchObject({ required: true, ok: true, method: 'recovery' });
  });
});
