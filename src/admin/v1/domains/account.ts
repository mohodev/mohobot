/**
 * Account + API-keys domain: AstrBot /api/v1 auth/account, api-keys, totp.
 *
 * Routes mirror the frontend generated client exactly (sdk.gen.ts):
 *   PATCH  /api/v1/auth/account            {password, new_password?,
 *                                           confirm_password?, new_username?}
 *   GET    /api/v1/api-keys                list (masked, never plaintext)
 *   POST   /api/v1/api-keys                {name, scopes?, access?,
 *                                           expires_at?, expires_in_days?}
 *   POST   /api/v1/api-keys/{key_id}/revoke
 *   DELETE /api/v1/api-keys/{key_id}
 *   POST   /api/v1/auth/totp/setup         TOTP setup/confirm/rotate/disable
 *   POST   /api/v1/auth/totp/recovery      regenerate recovery codes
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
 * `access` splits read/write orthogonally to scopes: 'read' (the default
 * when omitted) may only call read routes, 'write' may also write within
 * its scopes; the server enforces this on every v1 route and on
 * confirmation issuance. Keys created before the split have no stored
 * access and keep their old write behaviour, flagged `legacy: true` in
 * listings -- rotate them into an explicit read/write key.
 *
 * TOTP policy (totp-store.ts holds the crypto/storage design):
 * - setup is two-step: {password} mints a pending secret + otpauth URI
 *   (shown once), {password, code} proves possession and enables,
 *   returning one-time recovery codes (shown once, hashes stored).
 *   The AstrBot TotpSetupRequest {code, secret} shape is accepted on
 *   confirm; the client-supplied secret is ignored, never trusted.
 * - Rotating an enabled secret (setup begin while enabled) additionally
 *   requires a current code; the old secret keeps working until the new
 *   one is confirmed, and confirmation replaces the recovery codes.
 * - {action:'disable', password, code} disables: password + second
 *   factor double confirmation, then every session is revoked.
 * - recovery {password, code} regenerates recovery codes, revoking the
 *   old set immediately.
 * - Like PATCH account, these self-service routes have no permission to
 *   bind a confirmation nonce to, so risk is capped at reversible and
 *   the password (+ code) check in the handler is the confirmation.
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
  type ApiKeyAccess, type ApiKeyRecord, type ApiKeyScope,
} from './apikeys-store.js';
import {
  TotpStoreError, totpStoreFor,
  TOTP_DIGITS, TOTP_ISSUER, TOTP_PERIOD_SECONDS,
  type TotpStore, type TotpVerifyResult,
} from './totp-store.js';

export { API_KEY_SCOPES, type ApiKeyAccess, type ApiKeyScope } from './apikeys-store.js';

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
  totpStore?: TotpStore;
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
  /** Effective read/write access; legacy pre-split keys report 'write'. */
  access: ApiKeyAccess;
  /** True for pre-split keys with no stored access (rotate to fix). */
  legacy: boolean;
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
 * scope AND access (a 'read' key must be refused write routes with 403,
 * see apiKeyAccessAllows in apikeys-store.ts); never grant account or
 * api-keys management to such a principal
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
    access: record.access,
    legacy: record.legacy,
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
      if (error instanceof TotpStoreError) return errorResult(error.status, error.message);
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

function accountData(user: PublicAdminUser, totpEnabled = false): Record<string, unknown> {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    enabled: user.enabled,
    created_at: iso(user.createdAt),
    updated_at: iso(user.updatedAt),
    last_login_at: iso(user.lastLoginAt),
    totp_enabled: totpEnabled,
    two_factor_enabled: totpEnabled,
  };
}

function totpEnabledFor(ctx: AccountContext, userId: string): boolean {
  return totpStoreFor(ctx.deps)?.isEnabled(userId) ?? false;
}

const getAccount = guard(async (ctx) => {
  const user = await currentUser(ctx);
  const store = totpStoreFor(ctx.deps);
  const status = store?.status(user.id);
  return ok({
    ...accountData(user, status?.enabled ?? false),
    totp_pending: status?.pending ?? false,
    recovery_codes_remaining: status?.recoveryRemaining ?? 0,
  });
});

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
    ...accountData(updated, totpEnabledFor(ctx, user.id)),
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
    access: record.access,
    legacy: record.legacy,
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
    access: body['access'],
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

function totpStoreOrThrow(ctx: AccountContext): TotpStore {
  const store = totpStoreFor(ctx.deps);
  if (!store) {
    throw new AccountError(500, 'totp domain is not wired: deps.totpStore/dataDir/rootDir missing');
  }
  return store;
}

/**
 * Verify the current password through AdminAuthService.login (its only
 * public password check; failures feed the account lockout, the
 * throwaway session is revoked immediately). This internal check is
 * deliberately not second-factor gated: the caller already holds a
 * session and the TOTP handlers verify a code separately where needed.
 */
async function requireCurrentPassword(
  ctx: AccountContext,
  user: PublicAdminUser,
  body: Record<string, unknown>,
): Promise<void> {
  const password = body['password'] ?? body['current_password'] ?? body['old_password'];
  if (typeof password !== 'string' || password === '') {
    throw new AccountError(400, 'current password is required');
  }
  const auth = authFor(ctx.deps);
  const { token } = await auth.login(user.username, password);
  await auth.revokeSession?.(token);
}

function assertTotpVerified(result: TotpVerifyResult): void {
  if (result.ok) return;
  if (result.reason === 'locked') {
    throw new AccountError(423, 'totp verification is temporarily locked');
  }
  throw new AccountError(401, 'invalid totp code');
}

function codeOf(body: Record<string, unknown>, ...fields: string[]): string {
  for (const field of fields) {
    const value = body[field];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

const setupTotp = guard(async (ctx) => {
  const body = jsonBody(ctx);
  const user = await currentUser(ctx);
  const store = totpStoreOrThrow(ctx);
  const action = typeof body['action'] === 'string' ? body['action'] : '';

  // Disable: password + second factor, then revoke every session.
  if (action === 'disable' || body['disable'] === true) {
    if (!store.isEnabled(user.id)) throw new AccountError(409, 'totp is not enabled');
    await requireCurrentPassword(ctx, user, body);
    const code = codeOf(body, 'code', 'totp_code', 'recovery_code');
    if (!code) throw new AccountError(400, 'totp code is required to disable two-factor authentication');
    assertTotpVerified(store.verifyCode(user.id, code));
    store.disable(user.id);
    const sessionsRevoked = await authFor(ctx.deps).revokeUserSessions?.(user.id) ?? null;
    return ok({
      totp_enabled: false,
      two_factor_enabled: false,
      disabled: true,
      sessions_revoked: sessionsRevoked,
      requires_relogin: true,
    });
  }

  const code = codeOf(body, 'code', 'totp_code');
  // Confirm step: a code (and no explicit begin) promotes the pending
  // secret. A client-supplied `secret` (AstrBot shape) is ignored.
  if (code && action !== 'begin') {
    if (!store.status(user.id).pending) {
      throw new AccountError(409, 'no pending totp setup; start setup first');
    }
    await requireCurrentPassword(ctx, user, body);
    const result = store.confirmSetup(user.id, code);
    assertTotpVerified(result);
    const recoveryCodes = result.ok ? result.recoveryCodes ?? [] : [];
    // Recovery codes are shown exactly once, here at enable time.
    return ok({
      totp_enabled: true,
      two_factor_enabled: true,
      enabled: true,
      recovery_codes: recoveryCodes,
      recovery_code: recoveryCodes[0] ?? null,
      recovery_codes_remaining: recoveryCodes.length,
    });
  }

  // Begin step (also rotation begin when already enabled).
  await requireCurrentPassword(ctx, user, body);
  if (store.isEnabled(user.id)) {
    const currentCode = codeOf(body, 'current_code', 'code', 'recovery_code');
    if (!currentCode) {
      throw new AccountError(400, 'current totp code is required to rotate the totp secret');
    }
    assertTotpVerified(store.verifyCode(user.id, currentCode));
  }
  const begin = store.beginSetup(user.id, user.username);
  // The pending secret is shown exactly once, here; it only becomes the
  // live secret after the confirm step proves possession.
  return ok({
    pending: true,
    secret: begin.secret,
    otpauth_uri: begin.otpauthUri,
    otpauth_url: begin.otpauthUri,
    issuer: TOTP_ISSUER,
    account: user.username,
    algorithm: 'SHA1',
    digits: TOTP_DIGITS,
    period: TOTP_PERIOD_SECONDS,
    expires_at: iso(begin.expiresAt),
    totp_enabled: begin.alreadyEnabled,
    two_factor_enabled: begin.alreadyEnabled,
    already_enabled: begin.alreadyEnabled,
  });
});

const recoveryTotp = guard(async (ctx) => {
  const body = jsonBody(ctx);
  const user = await currentUser(ctx);
  const store = totpStoreOrThrow(ctx);
  if (!store.isEnabled(user.id)) throw new AccountError(409, 'totp is not enabled');
  await requireCurrentPassword(ctx, user, body);
  const code = codeOf(body, 'code', 'totp_code', 'recovery_code', 'current_code');
  if (!code) throw new AccountError(400, 'totp code is required to regenerate recovery codes');
  assertTotpVerified(store.verifyCode(user.id, code));
  const recoveryCodes = store.regenerateRecoveryCodes(user.id) ?? [];
  // Shown exactly once; the previous set stopped working above.
  return ok({
    totp_enabled: true,
    two_factor_enabled: true,
    recovery_codes: recoveryCodes,
    recovery_code: recoveryCodes[0] ?? null,
    recovery_codes_remaining: recoveryCodes.length,
  });
});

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
    // Self-service: no permission to bind a nonce to (see header);
    // password (+ code) verification in the handler is the confirmation.
    risk: 'reversible',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: setupTotp,
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/auth/totp/recovery',
    action: 'account.totp.recovery',
    risk: 'reversible',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: recoveryTotp,
  }),
];
