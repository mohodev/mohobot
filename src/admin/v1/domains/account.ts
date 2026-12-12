/**
 * Account + API-keys domain: AstrBot /api/v1 auth/account, api-keys, totp.
 *
 * Routes mirror the frontend generated client exactly (sdk.gen.ts):
 *   PATCH  /api/v1/auth/account            {password, new_password?,
 *                                           confirm_password?, new_username?}
 *   GET    /api/v1/api-keys                list (masked, never plaintext)
 *   POST   /api/v1/api-keys                {name, scopes?, expires_at?,
 *                                           expires_in_days?}
 *   POST   /api/v1/api-keys/{key_id}/revoke
 *   DELETE /api/v1/api-keys/{key_id}
 *   POST   /api/v1/auth/totp/setup         degraded (not supported)
 *   POST   /api/v1/auth/totp/recovery      degraded (not supported)
 * GET and PUT /api/v1/auth/account are registered alongside PATCH: GET is
 * the self-service account read the dashboard needs, PUT is an alias of
 * PATCH for clients that model the update as a replacement.
 *
 * Account policy:
 * - The current password is always required and verified through the
 *   existing AdminAuthService (login() is its only public password check,
 *   so a wrong guess also counts toward its lockout; the throwaway session
 *   a successful check creates is revoked immediately).
 * - A password or username change bumps authVersion in AdminAuthService,
 *   which invalidates every existing session on next use; this handler
 *   additionally purges them eagerly via revokeUserSessions(). That
 *   includes the caller's own session: after a change the client must log
 *   in again (`requires_relogin: true`). API keys are separate credentials
 *   and are NOT revoked by a password change; revoke them explicitly.
 * - Temporary-token and API-key principals have no account and cannot
 *   manage account credentials or API keys (403), even if the framework
 *   lets them reach these session routes.
 *
 * API-key policy: plaintext is returned once at creation; only its SHA-256
 * hash is stored (see apikeys-store.ts). Create is dangerous+confirmation
 * (mirrors temporary-token creation), revoke impact+confirmation (mirrors
 * temporary-token revoke), delete dangerous+confirmation. Omitted scopes
 * mean no scopes (least privilege), omitted expiry means never expires.
 *
 * TOTP is a cut feature: both routes are registered as degraded and answer
 * 501 with the standard error envelope (data carries the degraded markers
 * {supported:false, feature:'totp', degraded:true} so the dashboard's
 * degradedTotpMessage translation keeps working) instead of faking success.
 *
 * Deps wiring (server/framework package):
 * - deps.auth or deps.authService: the shared AdminAuthService instance.
 *   Alternatively deps.storage, from which one is constructed (cached).
 * - deps.apiKeysStore (or deps.apiKeys): a shared ApiKeysStore. Otherwise
 *   one is built from deps.dataDir / deps.rootDir (cached per directory),
 *   falling back to MOHO_DATA_DIR / MOHO_ROOT/data / ./data, exactly like
 *   the files domain. For API-key authentication the server should hold
 *   the same store (or the same dataDir) and call verifyApiKey(deps, key)
 *   below; see its doc comment for the principal-mapping contract.
 */

import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import { AdminAuthService, type PublicAdminUser } from '../../auth-service.js';
import type { Storage } from '../../../storage/types.js';
import { resolveDataDir } from '../../../core/data-dir.js';
import {
  ApiKeysStore, ApiKeysStoreError,
  type ApiKeyRecord, type ApiKeyScope,
} from './apikeys-store.js';

export { API_KEY_SCOPES, type ApiKeyScope } from './apikeys-store.js';

/** The slice of AdminAuthService this domain needs; the real class fits. */
export interface AccountAuthService {
  getUser(username: string): Promise<PublicAdminUser | undefined>;
  resolveUserIdentifier?(identifier: string): Promise<PublicAdminUser | undefined>;
  login(username: string, password: string): Promise<{ token: string }>;
  changePassword(username: string, password: string): Promise<void>;
  updateUser(
    username: string,
    patch: { username?: string },
  ): Promise<PublicAdminUser>;
  revokeSession?(token: string): Promise<void>;
  revokeUserSessions?(userId: string): Promise<number>;
}

export interface AccountDeps {
  auth?: AccountAuthService;
  authService?: AccountAuthService;
  storage?: Storage;
  apiKeysStore?: ApiKeysStore;
  apiKeys?: ApiKeysStore;
  dataDir?: string;
  rootDir?: string;
  now?: () => number;
}

interface AccountContext {
  deps: AccountDeps;
  params: Record<string, string>;
  query: Record<string, string | string[] | undefined> | URLSearchParams;
  body: unknown;
  principal?: { id?: string; username?: string; role?: string };
  headers?: Record<string, string | string[] | undefined> | { get(name: string): string | null };
}

interface HandlerResult {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

class AccountError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'AccountError';
    this.status = status;
  }
}

const storeCache = new Map<string, ApiKeysStore>();
const authByStorage = new WeakMap<Storage, AdminAuthService>();

function storeFor(deps: AccountDeps | undefined): ApiKeysStore {
  const injected = deps?.apiKeysStore ?? deps?.apiKeys;
  if (injected) return injected;
  const key = resolveDataDir({ dataDir: deps?.dataDir, rootDir: deps?.rootDir });
  let store = storeCache.get(key);
  if (!store) {
    store = new ApiKeysStore({ dataDir: deps?.dataDir, rootDir: deps?.rootDir, now: deps?.now });
    storeCache.set(key, store);
  }
  return store;
}

function authFor(deps: AccountDeps | undefined): AccountAuthService {
  const injected = deps?.auth ?? deps?.authService;
  if (injected) return injected;
  if (deps?.storage) {
    let auth = authByStorage.get(deps.storage);
    if (!auth) {
      auth = new AdminAuthService({ storage: deps.storage, now: deps.now });
      authByStorage.set(deps.storage, auth);
    }
    return auth;
  }
  throw new AccountError(500, 'account domain is not wired: deps.auth/authService/storage missing');
}

/** A verified API key, as the server should see it after authentication. */
export interface VerifiedApiKey {
  keyId: string;
  name: string;
  scopes: ApiKeyScope[];
  createdBy: string | null;
  expiresAt: number | null;
}

/**
 * API-key authentication entry point for the server wiring.
 *
 * Call with the same deps object the routes receive (or at least the same
 * apiKeysStore / dataDir) and the presented key (e.g. from an
 * `Authorization: Bearer <key>` or `x-api-key` header — header choice is
 * the server's). Returns null for unknown/revoked/expired keys.
 *
 * Principal mapping is deliberately left to the server/framework: build a
 * principal like { id: `apikey:${keyId}`, scopes } and authorize routes by
 * scope; never grant account or api-keys management to such a principal
 * (these handlers also refuse `apikey:`/`temp:` principals with 403).
 */
export function verifyApiKey(
  deps: AccountDeps,
  plaintext: unknown,
): VerifiedApiKey | null {
  const record = storeFor(deps).verify(plaintext);
  if (!record) return null;
  return {
    keyId: record.id,
    name: record.name,
    scopes: record.scopes,
    createdBy: record.createdBy,
    expiresAt: record.expiresAt,
  };
}

function ok(data: unknown, status = 200): HandlerResult {
  return { status, body: { status: 'ok', data } };
}

function errorResult(status: number, message: string): HandlerResult {
  return { status, body: { status: 'error', message, data: {} } };
}

function guard(handler: (ctx: AccountContext) => HandlerResult | Promise<HandlerResult>) {
  return async (rawCtx: V1Context): Promise<HandlerResult> => {
    try {
      return await handler(rawCtx as unknown as AccountContext);
    } catch (error) {
      if (error instanceof AccountError) return errorResult(error.status, error.message);
      if (error instanceof ApiKeysStoreError) return errorResult(error.status, error.message);
      const mapped = mapAuthError(error);
      if (mapped) return mapped;
      throw error;
    }
  };
}

/** Map AdminAuthError codes (duck-typed) onto HTTP + envelope errors. */
function mapAuthError(error: unknown): HandlerResult | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  switch (code) {
    case 'invalid_credentials':
      return errorResult(401, 'current password is incorrect');
    case 'locked':
      return errorResult(423, 'account is temporarily locked');
    case 'disabled':
      return errorResult(403, 'account is disabled');
    case 'username_taken':
      return errorResult(409, 'username is already taken');
    case 'not_found':
      return errorResult(404, 'account not found');
    case 'invalid_input':
      return errorResult(400, 'invalid account input');
    case 'last_admin':
      return errorResult(409, 'cannot remove the last administrator');
    default:
      return undefined;
  }
}

function jsonBody(ctx: AccountContext): Record<string, unknown> {
  return ctx.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body)
    ? ctx.body as Record<string, unknown>
    : {};
}

function assertSessionPrincipal(ctx: AccountContext): void {
  const id = ctx.principal?.id;
  if (typeof id === 'string' && (id.startsWith('apikey:') || id.startsWith('temp:'))) {
    throw new AccountError(403, 'this credential cannot manage account or api keys');
  }
}

async function currentUser(ctx: AccountContext): Promise<PublicAdminUser> {
  assertSessionPrincipal(ctx);
  const auth = authFor(ctx.deps);
  const identifier = ctx.principal?.username ?? ctx.principal?.id;
  if (!identifier) throw new AccountError(401, 'authentication required');
  const user = auth.resolveUserIdentifier
    ? await auth.resolveUserIdentifier(identifier)
    : await auth.getUser(identifier);
  if (!user) throw new AccountError(404, 'account not found for this session');
  return user;
}

function iso(ms: number | null | undefined): string | null {
  return ms === null || ms === undefined ? null : new Date(ms).toISOString();
}

function accountData(user: PublicAdminUser): Record<string, unknown> {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    enabled: user.enabled,
    created_at: iso(user.createdAt),
    updated_at: iso(user.updatedAt),
    last_login_at: iso(user.lastLoginAt),
    // TOTP is a cut feature; report it honestly instead of implying setup.
    totp_enabled: false,
    two_factor_enabled: false,
  };
}

const getAccount = guard(async (ctx) => ok(accountData(await currentUser(ctx))));

const updateAccount = guard(async (ctx) => {
  const body = jsonBody(ctx);
  const user = await currentUser(ctx);
  const auth = authFor(ctx.deps);

  const currentPassword = body['password'] ?? body['old_password'] ?? body['current_password'];
  if (typeof currentPassword !== 'string' || currentPassword === '') {
    throw new AccountError(400, 'current password is required');
  }
  const newPassword = body['new_password'];
  const confirmPassword = body['confirm_password'];
  const newUsername = body['new_username'];
  const passwordChange = newPassword !== undefined && newPassword !== null && newPassword !== '';
  const usernameChange = typeof newUsername === 'string'
    && newUsername.trim() !== '' && newUsername.trim() !== user.username;
  if (newUsername !== undefined && typeof newUsername !== 'string') {
    throw new AccountError(400, 'new_username must be a string');
  }
  if (!passwordChange && !usernameChange) {
    throw new AccountError(400, 'nothing to update: provide new_password and/or new_username');
  }
  if (passwordChange) {
    // Mirror AdminAuthService's password rule so we fail before verifying.
    if (typeof newPassword !== 'string' || newPassword.length < 10
      || Buffer.byteLength(newPassword, 'utf8') > 1024) {
      throw new AccountError(400, 'new password must be at least 10 characters');
    }
    if (confirmPassword !== undefined && confirmPassword !== newPassword) {
      throw new AccountError(400, 'confirm_password does not match new_password');
    }
  }

  // Verify the current password through AdminAuthService. login() is its
  // only public check; it also feeds the lockout counter on failure. The
  // session it creates on success is revoked immediately and never used.
  const { token } = await auth.login(user.username, currentPassword);
  await auth.revokeSession?.(token);

  let updated = user;
  if (usernameChange) {
    updated = await auth.updateUser(user.username, { username: (newUsername as string).trim() });
  }
  if (passwordChange) {
    await auth.changePassword(updated.username, newPassword as string);
    updated = (await auth.getUser(updated.username)) ?? updated;
  }
  // authVersion was bumped by the change(s), so every session is already
  // invalid; purge eagerly so revocation is immediate and countable. This
  // includes the caller's session — re-login is required (see header).
  const sessionsRevoked = await auth.revokeUserSessions?.(user.id) ?? null;

  return ok({
    ...accountData(updated),
    password_changed: passwordChange,
    username_changed: usernameChange,
    sessions_revoked: sessionsRevoked,
    requires_relogin: true,
  });
});

function apiKeyData(record: ApiKeyRecord): Record<string, unknown> {
  return {
    key_id: record.id,
    id: record.id,
    name: record.name,
    // Masked display only; the plaintext exists solely in the create reply.
    key_prefix: record.keyPrefix,
    masked_key: `${record.keyPrefix}...`,
    scopes: record.scopes,
    status: record.status,
    created_by: record.createdBy,
    created_at: iso(record.createdAt),
    expires_at: iso(record.expiresAt),
    last_used_at: iso(record.lastUsedAt),
    revoked_at: iso(record.revokedAt),
  };
}

const MAX_EXPIRES_IN_DAYS = 3650;

function parseExpiry(body: Record<string, unknown>, now: number): number | null {
  const expiresAt = body['expires_at'];
  const expiresInDays = body['expires_in_days'];
  if (expiresAt !== undefined && expiresAt !== null && expiresAt !== '') {
    const ms = typeof expiresAt === 'number'
      ? expiresAt
      : typeof expiresAt === 'string'
        ? Date.parse(expiresAt)
        : NaN;
    if (!Number.isFinite(ms)) throw new AccountError(400, 'expires_at is not a valid date');
    if (ms <= now) throw new AccountError(400, 'expires_at must be in the future');
    if (ms > now + MAX_EXPIRES_IN_DAYS * 86_400_000) {
      throw new AccountError(400, `expires_at must be within ${MAX_EXPIRES_IN_DAYS} days`);
    }
    return Math.floor(ms);
  }
  if (expiresInDays !== undefined && expiresInDays !== null) {
    if (typeof expiresInDays !== 'number' || !Number.isFinite(expiresInDays)
      || expiresInDays <= 0 || expiresInDays > MAX_EXPIRES_IN_DAYS) {
      throw new AccountError(400, `expires_in_days must be between 1 and ${MAX_EXPIRES_IN_DAYS}`);
    }
    return now + Math.floor(expiresInDays * 86_400_000);
  }
  return null;
}

const listApiKeys = guard((ctx) => {
  assertSessionPrincipal(ctx);
  return ok(storeFor(ctx.deps).list().map(apiKeyData));
});

const createApiKey = guard((ctx) => {
  assertSessionPrincipal(ctx);
  const body = jsonBody(ctx);
  const now = ctx.deps?.now?.() ?? Date.now();
  const { apiKey, record } = storeFor(ctx.deps).create({
    name: body['name'],
    scopes: body['scopes'],
    expiresAt: parseExpiry(body, now),
    createdBy: typeof ctx.principal?.id === 'string' ? ctx.principal.id : null,
  });
  // The one and only time the plaintext leaves the server.
  return ok({ ...apiKeyData(record), api_key: apiKey }, 201);
});

const revokeApiKey = guard((ctx) => {
  assertSessionPrincipal(ctx);
  const id = ctx.params['key_id'] ?? '';
  const store = storeFor(ctx.deps);
  const before = store.get(id);
  if (!before) throw new AccountError(404, 'api key not found');
  const record = store.revoke(id)!;
  return ok({
    ...apiKeyData(record),
    revoked: true,
    already_revoked: before.status === 'revoked',
  });
});

const deleteApiKey = guard((ctx) => {
  assertSessionPrincipal(ctx);
  const id = ctx.params['key_id'] ?? '';
  if (!storeFor(ctx.deps).delete(id)) throw new AccountError(404, 'api key not found');
  return ok({ key_id: id, id, deleted: true });
});

function degradedTotp(): HandlerResult {
  return {
    status: 501,
    body: {
      status: 'error',
      message: 'TOTP two-factor authentication is not supported in this build',
      data: { supported: false, feature: 'totp', degraded: true },
    },
  };
}

export const routes: V1Route[] = [
  defineRoute({
    method: 'GET',
    path: '/api/v1/auth/account',
    action: 'account.get',
    risk: 'read',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: getAccount,
  }),
  defineRoute({
    method: 'PATCH',
    path: '/api/v1/auth/account',
    action: 'account.update',
    // Self-service route: no permission to bind a confirmation nonce
    // to, so risk is capped at reversible; the mandatory current-
    // password check in the handler is the confirmation step.
    risk: 'reversible',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: updateAccount,
  }),
  defineRoute({
    method: 'PUT',
    path: '/api/v1/auth/account',
    action: 'account.update.put',
    risk: 'reversible',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: updateAccount,
  }),
  defineRoute({
    method: 'GET',
    path: '/api/v1/api-keys',
    action: 'apikeys.list',
    permission: 'apikeys.read',
    risk: 'read',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: listApiKeys,
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/api-keys',
    action: 'apikeys.create',
    permission: 'apikeys.write',
    risk: 'dangerous',
    confirmation: true,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: createApiKey,
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/api-keys/{key_id}/revoke',
    action: 'apikeys.revoke',
    permission: 'apikeys.write',
    risk: 'impact',
    confirmation: true,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: revokeApiKey,
  }),
  defineRoute({
    method: 'DELETE',
    path: '/api/v1/api-keys/{key_id}',
    action: 'apikeys.delete',
    permission: 'apikeys.write',
    risk: 'dangerous',
    confirmation: true,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: deleteApiKey,
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/auth/totp/setup',
    action: 'account.totp.setup',
    risk: 'reversible',
    confirmation: false,
    auth: 'session',
    status: 'degraded',
    transport: 'json',
    handler: guard(() => degradedTotp()),
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/auth/totp/recovery',
    action: 'account.totp.recovery',
    risk: 'reversible',
    confirmation: false,
    auth: 'session',
    status: 'degraded',
    transport: 'json',
    handler: guard(() => degradedTotp()),
  }),
];
