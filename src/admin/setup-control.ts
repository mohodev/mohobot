import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveDataDir } from '../core/data-dir.js';
import { runSetup } from '../setup.js';
import { AdminAuthError, type AdminAuthService, type AuthenticatedAdmin } from './auth-service.js';

export interface SetupStatus {
  /**
   * true once the deployment has been initialized: a master token exists
   * (<DATA_DIR>/.env.local MOHO_ADMIN_TOKEN) OR at least one admin account
   * exists. Either signal alone closes setup permanently, so losing
   * .env.local (or an empty env value shadowing the token) can never
   * reopen unauthenticated first-admin creation on a live deployment.
   */
  initialized: boolean;
  /** number of admin accounts in the directory. */
  users: number;
  /**
   * Whether POST setup/init would currently be accepted: not initialized
   * and unauthenticated setup allowed for this binding (loopback, or a
   * Maritime deployment behind its Private-by-default URL). A plain
   * non-loopback deployment without a preset master token reports false
   * and init is refused with setup_disabled.
   */
  setupAllowed: boolean;
}

export type SetupErrorCode = 'already_initialized' | 'invalid_input' | 'setup_failed' | 'setup_disabled';

export class SetupError extends Error {
  constructor(readonly code: SetupErrorCode, message?: string) {
    super(message ?? code);
  }
}

export interface SetupInitResult {
  /** bearer session token for the freshly created administrator (auto-login). */
  token: string;
  auth: AuthenticatedAdmin;
  /**
   * The generated deployment master token (break-glass recovery credential,
   * persisted to <DATA_DIR>/.env.local). Returned exactly once, at initialization.
   */
  masterToken: string;
}

export interface SetupControlOptions {
  rootDir: string;
  /** DATA_DIR setup writes to; explicit wins over MOHO_DATA_DIR (runSetup). */
  dataDir?: string;
  auth: AdminAuthService;
  /** live read of the deployment master token (empty string before setup). */
  token: () => string;
  /**
   * Whether unauthenticated first-run setup may run on this binding.
   * Defaults to true (loopback local-resident deployment). AdminServer
   * passes false for plain non-loopback hosts: there, a preset
   * MOHO_ADMIN_TOKEN is required and setup/init is refused instead of
   * letting whoever reaches the public port first claim the deployment.
   * Maritime deployments pass true on their non-loopback bind because
   * the agent URL is Private (platform-authenticated) until the
   * operator completes setup and flips it Public.
   */
  allowUnauthenticatedSetup?: boolean;
}

/** Cross-process init claim inside DATA_DIR; see #acquireInitLock. */
const INIT_LOCK_FILE = '.setup-init.lock';
/** A lock older than this is assumed abandoned by a crashed initializer. */
const INIT_LOCK_STALE_MS = 10 * 60 * 1000;

/**
 * First-run deployment initialization behind the admin WebUI.
 *
 * The pre-setup trust model matches the CLI: whoever reaches the admin
 * port first owns the deployment, so unauthenticated setup is only
 * offered where reaching the port already implies operator trust --
 * loopback locally, or Maritime's Private-by-default agent URL. Setup
 * closes permanently as soon as a master token exists OR any admin
 * account exists, and concurrent initializers are serialized by an
 * in-process claim plus an atomic lock file, so exactly one init can
 * ever succeed. Plain non-loopback bindings never offer unauthenticated
 * setup (preset token required).
 */
export class SetupControl {
  readonly #opts: SetupControlOptions;
  /** Synchronous claim: set before the first await in init(). */
  #initClaimed = false;

  constructor(opts: SetupControlOptions) {
    this.#opts = opts;
  }

  async status(): Promise<SetupStatus> {
    let users: number;
    try {
      users = (await this.#opts.auth.listUsers()).length;
    } catch {
      // Fail closed: if the account directory cannot be read we cannot
      // prove the deployment is uninitialized, so do not invite setup.
      return { initialized: true, users: 0, setupAllowed: false };
    }
    const initialized = this.#opts.token().trim().length > 0 || users > 0;
    return { initialized, users, setupAllowed: !initialized && this.#setupAllowed() };
  }

  async init(input: Record<string, unknown>): Promise<SetupInitResult> {
    // Claim synchronously, before any await, so a second concurrent init
    // is always rejected instead of racing the checks below.
    if (this.#initClaimed) {
      throw new SetupError('already_initialized', 'setup is already in progress');
    }
    this.#initClaimed = true;
    let releaseLock: (() => Promise<void>) | undefined;
    try {
      if (this.#opts.token().trim()) throw new SetupError('already_initialized');
      const username = String(input.username ?? '').trim();
      const password = String(input.password ?? '');
      if (username.length < 1 || username.length > 64) {
        throw new SetupError('invalid_input', '用户名长度需为 1-64 字符');
      }
      if (password.length < 10 || Buffer.byteLength(password, 'utf8') > 1024) {
        throw new SetupError('invalid_input', '密码至少 10 位');
      }
      await this.#assertNoExistingUsers();
      if (!this.#setupAllowed()) {
        throw new SetupError(
          'setup_disabled',
          'unauthenticated setup is disabled on a non-loopback binding; preset MOHO_ADMIN_TOKEN in the environment, bind to loopback, or deploy behind a private platform front door (Maritime: MOHO_PLATFORM=maritime, URL kept Private until setup is done), then restart',
        );
      }
      releaseLock = await this.#acquireInitLock();
      // Re-check under the lock: another process may have initialized
      // (token file written and/or account created) while we waited.
      if (this.#opts.token().trim()) throw new SetupError('already_initialized');
      await this.#assertNoExistingUsers();
      let masterToken: string;
      try {
        const result = await runSetup({ rootDir: this.#opts.rootDir, dataDir: this.#opts.dataDir, nonInteractive: true });
        masterToken = result.adminToken;
      } catch (error) {
        // runSetup writes .env.local with flag wx: a concurrent initializer loses
        // the race with EEXIST, which means the deployment is already taken.
        if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') throw new SetupError('already_initialized');
        throw new SetupError('setup_failed', error instanceof Error ? error.message : String(error));
      }
      if (!masterToken) throw new SetupError('setup_failed', 'master token unavailable after setup');
      try {
        await this.#opts.auth.createUser({ username, password, role: 'developer', enabled: true });
      } catch (error) {
        if (error instanceof AdminAuthError && error.code === 'invalid_input') {
          throw new SetupError('invalid_input', '用户名包含非法字符');
        }
        if (error instanceof AdminAuthError && error.code === 'username_taken') {
          throw new SetupError('invalid_input', '用户名已被占用');
        }
        throw error;
      }
      const session = await this.#opts.auth.login(username, password);
      return { token: session.token, auth: session.auth, masterToken };
    } finally {
      await releaseLock?.().catch(() => { /* best effort; stale-lock reclaim covers crashes */ });
      this.#initClaimed = false;
    }
  }

  #setupAllowed(): boolean {
    return this.#opts.allowUnauthenticatedSetup !== false;
  }

  /**
   * Any existing admin account means the deployment was already
   * initialized, even if the master token is missing (lost .env.local,
   * empty env value shadowing it). Refuse rather than mint a new
   * developer account + master token for an unauthenticated caller;
   * legitimate recovery is the local CLI (setup --force), not the WebUI.
   */
  async #assertNoExistingUsers(): Promise<void> {
    let users: unknown[];
    try {
      users = await this.#opts.auth.listUsers();
    } catch {
      throw new SetupError('setup_failed', 'cannot verify existing admin accounts; refusing setup');
    }
    if (users.length > 0) {
      throw new SetupError(
        'already_initialized',
        'deployment already has admin accounts; setup is closed (recover the master token locally via the setup CLI)',
      );
    }
  }

  /**
   * Atomically claim initialization across processes sharing DATA_DIR
   * (flag wx create). The loser is rejected, never queued: by the time
   * the winner finishes, the deployment is initialized anyway. A lock
   * left by a crashed initializer is reclaimed once it is stale.
   */
  async #acquireInitLock(): Promise<() => Promise<void>> {
    const dataDir = resolveDataDir({ dataDir: this.#opts.dataDir, rootDir: this.#opts.rootDir });
    await fs.mkdir(dataDir, { recursive: true });
    const lockPath = path.join(dataDir, INIT_LOCK_FILE);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await fs.writeFile(lockPath, `${process.pid} ${new Date().toISOString()}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        return async () => { await fs.rm(lockPath, { force: true }); };
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
          throw new SetupError('setup_failed', error instanceof Error ? error.message : String(error));
        }
        const stat = await fs.stat(lockPath).catch(() => undefined);
        const stale = stat !== undefined && Date.now() - stat.mtimeMs > INIT_LOCK_STALE_MS;
        if (!stale || attempt > 0) {
          throw new SetupError('already_initialized', 'setup is already in progress');
        }
        await fs.rm(lockPath, { force: true });
      }
    }
    throw new SetupError('already_initialized', 'setup is already in progress');
  }
}
