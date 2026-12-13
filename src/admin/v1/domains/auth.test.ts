import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 框架包的 registry.ts 与本包并行实现中；测试只依赖冻结契约的
// defineRoute 形状，用 identity mock 让域文件可独立导入与断言元数据。
vi.mock('../registry.js', () => ({
  defineRoute: (route: unknown) => route,
}));

import { createNullLogger } from '../../../core/logger.js';
import { MemoryStorage } from '../../../storage/memory.js';
import { AdminAuthService } from '../../auth-service.js';
import { SetupControl } from '../../setup-control.js';
import {
  loginHandler,
  logoutHandler,
  meHandler,
  routes,
  setupHandler,
  setupStatusHandler,
  updateAccountHandler,
  type AuthDomainDeps,
} from './auth.js';
import { TotpStore, base32Decode, totpCode } from './totp-store.js';

interface Fixture {
  root: string;
  storage: MemoryStorage;
  auth: AdminAuthService;
  deps: AuthDomainDeps;
  audits: Array<{ action: string; outcome: string }>;
  masterToken: () => string;
}

let fixture: Fixture;

beforeEach(async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mohobot-v1-auth-'));
  const storage = new MemoryStorage({ logger: createNullLogger() });
  await storage.init();
  let random = 0;
  const auth = new AdminAuthService({
    storage,
    randomBytes: (size) => Buffer.alloc(size, ++random),
    scrypt: { N: 1024, r: 8, p: 1, keyLength: 32 },
    maxFailedLogins: 3,
    lockoutMs: 60_000,
  });
  let masterToken = '';
  const setup = new SetupControl({ rootDir: root, auth, token: () => masterToken });
  const audits: Fixture['audits'] = [];
  fixture = {
    root,
    storage,
    auth,
    audits,
    masterToken: () => masterToken,
    deps: {
      auth,
      setup,
      // 模拟 AdminServer 的 master token 热交换接线。
      onSetupInitialized: (token) => {
        masterToken = token;
      },
      audit: (entry) => {
        audits.push({ action: entry.action, outcome: entry.outcome });
      },
    },
  };
});

afterEach(async () => {
  await fixture.storage.close();
  await fs.rm(fixture.root, { recursive: true, force: true });
});

function ctx(overrides: Record<string, unknown> = {}): never {
  return {
    deps: fixture.deps,
    params: {},
    query: {},
    body: {},
    headers: {},
    ...overrides,
  } as never;
}

async function seedUser(): Promise<void> {
  await fixture.auth.createUser({
    username: 'miko',
    password: 'correct horse battery',
    role: 'developer',
  });
}

describe('v1 auth routes metadata', () => {
  it('registers login/setup/setup-status as public and the rest as session', () => {
    const byPath = new Map(routes.map((r) => [`${r.method} ${r.path}`, r]));
    expect(byPath.get('POST /api/v1/auth/login')?.auth).toBe('public');
    expect(byPath.get('POST /api/v1/auth/setup')?.auth).toBe('public');
    expect(byPath.get('GET /api/v1/auth/setup-status')?.auth).toBe('public');
    expect(byPath.get('POST /api/v1/auth/logout')?.auth).toBe('session');
    expect(byPath.get('GET /api/v1/auth/me')?.auth).toBe('session');
    // PATCH /api/v1/auth/account is registered by the account domain.
    expect(byPath.has('PATCH /api/v1/auth/account')).toBe(false);
    for (const route of routes) {
      expect(route.status).toBe('real');
      expect(route.transport).toBe('json');
      expect(route.confirmation).toBe(false);
    }
  });
});

describe('v1 auth login/logout/me', () => {
  it('login issues a real session token the auth service accepts', async () => {
    await seedUser();
    const result = await loginHandler(
      ctx({ body: { username: 'miko', password: 'correct horse battery' } }),
    );
    expect(result.status).toBe(201);
    expect(result.body.token).toMatch(/^mohos_/);
    expect(result.body.username).toBe('miko');
    expect(result.body.role).toBe('developer');
    const authed = await fixture.auth.authenticate(String(result.body.token));
    expect(authed?.user.username).toBe('miko');
    expect(fixture.audits).toContainEqual({
      action: 'v1.auth.login',
      outcome: 'allowed',
    });
  });

  it('rejects a wrong password with 401 and locks after repeated failures', async () => {
    await seedUser();
    for (let i = 0; i < 2; i += 1) {
      await expect(
        loginHandler(ctx({ body: { username: 'miko', password: 'wrong password' } })),
      ).rejects.toMatchObject({ status: 401, message: 'invalid credentials' });
    }
    // 第 3 次失败触发 auth-service 锁定（maxFailedLogins=3）。
    await expect(
      loginHandler(ctx({ body: { username: 'miko', password: 'wrong password' } })),
    ).rejects.toMatchObject({ status: 409, message: 'account locked' });
    await expect(
      loginHandler(
        ctx({ body: { username: 'miko', password: 'correct horse battery' } }),
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      fixture.audits.filter((a) => a.action === 'v1.auth.login' && a.outcome === 'denied'),
    ).toHaveLength(4);
  });

  it('does not reveal whether the account exists', async () => {
    await expect(
      loginHandler(ctx({ body: { username: 'ghost', password: 'whatever password' } })),
    ).rejects.toMatchObject({ status: 401, message: 'invalid credentials' });
  });

  it('logout really revokes the session token', async () => {
    await seedUser();
    const login = await loginHandler(
      ctx({ body: { username: 'miko', password: 'correct horse battery' } }),
    );
    const token = String(login.body.token);
    expect(await fixture.auth.authenticate(token)).toBeDefined();
    const result = await logoutHandler(
      ctx({ headers: { authorization: `Bearer ${token}` } }),
    );
    expect(result).toEqual({ loggedOut: true });
    expect(await fixture.auth.authenticate(token)).toBeUndefined();
  });

  it('me returns the current user with role and permissions', async () => {
    await seedUser();
    const login = await fixture.auth.login('miko', 'correct horse battery');
    const me = await meHandler(ctx({ principal: login.auth.principal }));
    expect(me.username).toBe('miko');
    expect(me.role).toBe('developer');
    expect(me.permissions).toContain('status.read');
  });
});

describe('v1 auth setup', () => {
  it('setup-status reflects the real initialization state', async () => {
    expect(await setupStatusHandler(ctx())).toEqual({
      initialized: false,
      setup_required: true,
      setup_allowed: true,
      users: 0,
    });
    await setupHandler(
      ctx({
        body: {
          username: 'miko',
          password: 'correct horse battery',
          confirm_password: 'correct horse battery',
        },
      }),
    );
    expect(await setupStatusHandler(ctx())).toEqual({
      initialized: true,
      setup_required: false,
      setup_allowed: false,
      users: 1,
    });
  });

  it('setup creates the first admin, returns session + master token once, then refuses repeats', async () => {
    const result = await setupHandler(
      ctx({ body: { username: 'miko', password: 'correct horse battery' } }),
    );
    expect(result.status).toBe(201);
    expect(result.body.token).toMatch(/^mohos_/);
    expect(result.body.masterToken).toMatch(/^moho_/);
    expect(result.body.role).toBe('developer');
    // onSetupInitialized 接线把 master token 热交换进部署状态。
    expect(fixture.masterToken()).toBe(result.body.masterToken);
    const authed = await fixture.auth.authenticate(String(result.body.token));
    expect(authed?.user.username).toBe('miko');

    await expect(
      setupHandler(
        ctx({ body: { username: 'mallory', password: 'another password 1' } }),
      ),
    ).rejects.toMatchObject({ status: 409 });
    // 重复初始化没有创建第二个账户。
    expect((await fixture.auth.listUsers()).map((u) => u.username)).toEqual(['miko']);
  });

  it('setup rejects mismatched confirm password and short passwords', async () => {
    await expect(
      setupHandler(
        ctx({
          body: {
            username: 'miko',
            password: 'correct horse battery',
            confirm_password: 'different password',
          },
        }),
      ),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      setupHandler(ctx({ body: { username: 'miko', password: 'short' } })),
    ).rejects.toMatchObject({ status: 400 });
    expect((await setupStatusHandler(ctx())).initialized).toBe(false);
  });
});

describe('v1 auth account update', () => {
  it('changes password after verifying the current one and invalidates old sessions', async () => {
    await seedUser();
    const login = await fixture.auth.login('miko', 'correct horse battery');
    const result = await updateAccountHandler(
      ctx({
        principal: login.auth.principal,
        body: {
          password: 'correct horse battery',
          new_password: 'replacement password 9',
          confirm_password: 'replacement password 9',
          // 前端未改名时回传当前用户名，应视为无操作而非占用冲突。
          new_username: 'miko',
        },
      }),
    );
    expect(result).toMatchObject({ username: 'miko', updated: true });
    expect(await fixture.auth.authenticate(login.token)).toBeUndefined();
    await expect(
      loginHandler(ctx({ body: { username: 'miko', password: 'correct horse battery' } })),
    ).rejects.toMatchObject({ status: 401 });
    const relogin = await loginHandler(
      ctx({ body: { username: 'miko', password: 'replacement password 9' } }),
    );
    expect(relogin.body.token).toMatch(/^mohos_/);
  });

  it('rejects a wrong current password and a taken new username without mutating', async () => {
    await seedUser();
    await fixture.auth.createUser({
      username: 'taken',
      password: 'taken password 123',
      role: 'viewer',
    });
    const login = await fixture.auth.login('miko', 'correct horse battery');
    await expect(
      updateAccountHandler(
        ctx({
          principal: login.auth.principal,
          body: { password: 'wrong password', new_password: 'replacement password 9' },
        }),
      ),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      updateAccountHandler(
        ctx({
          principal: login.auth.principal,
          body: { password: 'correct horse battery', new_username: 'taken' },
        }),
      ),
    ).rejects.toMatchObject({ status: 409 });
    // 两次失败都没有改动账户：原密码与原用户名仍可用。
    const relogin = await loginHandler(
      ctx({ body: { username: 'miko', password: 'correct horse battery' } }),
    );
    expect(relogin.body.username).toBe('miko');
  });

  it('renames the account when the new username is free', async () => {
    await seedUser();
    const login = await fixture.auth.login('miko', 'correct horse battery');
    const result = await updateAccountHandler(
      ctx({
        principal: login.auth.principal,
        body: { password: 'correct horse battery', new_username: 'MikoChan' },
      }),
    );
    expect(result).toMatchObject({ username: 'MikoChan', updated: true });
    const relogin = await loginHandler(
      ctx({ body: { username: 'mikochan', password: 'correct horse battery' } }),
    );
    expect(relogin.body.username).toBe('MikoChan');
  });
});

describe('v1 auth login TOTP second factor', () => {
  let totpNow: number;
  let totpStore: TotpStore;
  let secret: string;
  let recoveryCodes: string[];

  beforeEach(async () => {
    await seedUser();
    totpNow = 1_700_000_000_000;
    totpStore = new TotpStore({ rootDir: fixture.root, now: () => totpNow });
    fixture.deps.totpStore = totpStore;
    const user = await fixture.auth.getUser('miko');
    const begin = totpStore.beginSetup(user!.id, 'miko');
    secret = begin.secret;
    const confirm = totpStore.confirmSetup(
      user!.id, totpCode(base32Decode(secret), totpNow),
    );
    expect(confirm.ok).toBe(true);
    recoveryCodes = confirm.ok ? confirm.recoveryCodes! : [];
    totpNow += 30_000; // confirming code step is consumed
  });

  afterEach(() => {
    totpStore.close();
  });

  function code(): string {
    return totpCode(base32Decode(secret), totpNow);
  }

  it('password alone prompts totp_required and issues no session', async () => {
    const result = await loginHandler(
      ctx({ body: { username: 'miko', password: 'correct horse battery' } }),
    );
    expect(result.status).toBe(401);
    expect(result.body).toMatchObject({
      status: 'error',
      message: 'totp_required',
      data: { totp_required: true, two_factor_required: true },
    });
    expect(result.body.token).toBeUndefined();
    expect(await fixture.auth.listSessions()).toHaveLength(0);
    // Repeated prompts do not lock the second factor.
    for (let i = 0; i < 6; i += 1) {
      await loginHandler(ctx({ body: { username: 'miko', password: 'correct horse battery' } }));
    }
    const ok = await loginHandler(ctx({
      body: { username: 'miko', password: 'correct horse battery', code: code() },
    }));
    expect(ok.status).toBe(201);
  });

  it('wrong code is rejected, right code logs in, replay is rejected', async () => {
    const wrong = await loginHandler(ctx({
      body: { username: 'miko', password: 'correct horse battery', code: '000000' },
    }));
    expect(wrong.status).toBe(401);
    expect(wrong.body).toMatchObject({ message: 'invalid totp code' });
    expect(await fixture.auth.listSessions()).toHaveLength(0);

    const ok = await loginHandler(ctx({
      body: { username: 'miko', password: 'correct horse battery', code: code() },
    }));
    expect(ok.status).toBe(201);
    expect(ok.body.token).toMatch(/^mohos_/);

    const replay = await loginHandler(ctx({
      body: { username: 'miko', password: 'correct horse battery', code: code() },
    }));
    expect(replay.status).toBe(401);
    expect(replay.body).toMatchObject({ message: 'invalid totp code' });

    totpNow += 30_000;
    const next = await loginHandler(ctx({
      body: { username: 'miko', password: 'correct horse battery', code: code() },
    }));
    expect(next.status).toBe(201);
  });

  it('recovery code logs in once and only once; TOTP stays enabled', async () => {
    const ok = await loginHandler(ctx({
      body: { username: 'miko', password: 'correct horse battery', code: recoveryCodes[0] },
    }));
    expect(ok.status).toBe(201);
    const reuse = await loginHandler(ctx({
      body: { username: 'miko', password: 'correct horse battery', code: recoveryCodes[0] },
    }));
    expect(reuse.status).toBe(401);
    const user = await fixture.auth.getUser('miko');
    expect(totpStore.isEnabled(user!.id)).toBe(true);
  });

  it('locks the second factor after repeated wrong codes', async () => {
    for (let i = 0; i < 5; i += 1) {
      const res = await loginHandler(ctx({
        body: { username: 'miko', password: 'correct horse battery', code: '000000' },
      }));
      expect(res.status).toBe(401);
    }
    const locked = await loginHandler(ctx({
      body: { username: 'miko', password: 'correct horse battery', code: code() },
    }));
    expect(locked.status).toBe(409);
    expect(locked.body).toMatchObject({ message: 'account locked' });
    totpNow += 16 * 60_000;
    const ok = await loginHandler(ctx({
      body: { username: 'miko', password: 'correct horse battery', code: code() },
    }));
    expect(ok.status).toBe(201);
  });

  it('wrong password still fails generically before any TOTP prompt', async () => {
    await expect(loginHandler(ctx({
      body: { username: 'miko', password: 'wrong password', code: code() },
    }))).rejects.toMatchObject({ status: 401, message: 'invalid credentials' });
  });
});
