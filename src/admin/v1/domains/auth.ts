/**
 * AstrBot `/api/v1/auth/*` 域：真登录 / 登出 / 首跑初始化 / 账户改密。
 *
 * 旧实现（astrbot-v1.ts handleV1Auth）是形状桩：login 不发 token、
 * logout no-op、setup-status 硬编码 initialized，真实流程靠前端
 * fallback 到旧 `/api/auth/login` 等路径。本域直接复用既有服务：
 * - AdminAuthService（scrypt 校验、失败锁定限流、持久 session、撤销）
 * - SetupControl（首跑初始化、master token 落盘、重复初始化拒绝）
 * 不复制业务逻辑，只做 AstrBot 形状适配与错误映射。
 *
 * 冻结契约（框架包并行实现 registry.ts）：handler 返回 body 值时由
 * 框架出口统一包 `{ status:'ok', data }` envelope；需要非 200 状态码
 * 时返回 `{ status, body }`（body 仍是 data 载荷，不是 envelope）。
 * 失败抛 HttpError，由框架出口映射为
 * `{ status:'error', message, data:{} }`。
 *
 * 协调者接线需求（deps，见 AuthDomainDeps）：
 * - deps.auth：既有 AdminApiRouterDeps.auth 已有，直接透传。
 * - deps.setup：AdminServer 私有的 SetupControl 实例（与旧
 *   /api/setup/* 路由共用同一个），目前不在 AdminApiRouterDeps 里，
 *   需要框架/协调者在构造 v1 deps 时补上。
 * - deps.onSetupInitialized：setup 成功后把新 master token 热交换进
 *   AdminServer（旧 #setupInit 里的 `this.#token = result.masterToken`），
 *   否则 bootstrap exchange 在进程重启前仍认旧（空）token。
 * - deps.audit（可选）：若框架出口不统一审计 auth:'public' 路由的
 *   成功/失败，协调者应注入此钩子沿用旧 #login/#setupInit 的审计；
 *   框架若已统一审计则不要注入，避免双写。
 * - 框架 pre-auth 分发必须让 auth:'public' 路由（login / setup /
 *   setup-status）未登录可达 handler，且 handler ctx.headers 需带
 *   原始请求头（logout 靠 Authorization 头定位要撤销的 session）。
 */
import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import { HttpError } from '../../api-errors.js';
import {
  AdminAuthError,
  normalizeAdminUsername,
  type AdminAuthService,
  type AuthenticatedAdmin,
  type PublicAdminUser,
} from '../../auth-service.js';
import { SetupError, type SetupControl } from '../../setup-control.js';
import { permissionsFor, type AdminPrincipal } from '../../rbac.js';
import {
  totpStoreFor, verifyLoginSecondFactor, type TotpStore,
} from './totp-store.js';

export interface AuthAuditEntry {
  action: string;
  outcome: 'allowed' | 'denied';
  detail: string;
  /** normalized username when known; omitted for anonymous failures. */
  actor?: string;
}

/** 本域需要的 deps。auth 已在 AdminApiRouterDeps 中；setup 需协调者补线。 */
export interface AuthDomainDeps {
  auth: AdminAuthService;
  setup: SetupControl;
  /** TOTP store for the login second factor; or dataDir/rootDir below. */
  totpStore?: TotpStore;
  dataDir?: string;
  rootDir?: string;
  now?: () => number;
  /** setup 成功后热交换 deployment master token（见文件头说明）。 */
  onSetupInitialized?: (masterToken: string) => void;
  /** 可选审计钩子（见文件头说明）；框架统一审计时不要注入。 */
  audit?: (entry: AuthAuditEntry) => Promise<void> | void;
}

type Body = Record<string, unknown>;

function depsOf(ctx: V1Context): AuthDomainDeps {
  const deps = ctx.deps as AuthDomainDeps | undefined;
  if (!deps?.auth) throw new HttpError(409, 'auth service unavailable');
  return deps;
}

function setupOf(ctx: V1Context): SetupControl {
  const deps = depsOf(ctx);
  if (!deps.setup) throw new HttpError(409, 'setup control unavailable');
  return deps.setup;
}

function bodyOf(ctx: V1Context): Body {
  const body = ctx.body as unknown;
  return body !== null && typeof body === 'object' && !Array.isArray(body)
    ? (body as Body)
    : {};
}

/**
 * ctx.principal 的形状由框架决定：可能是 AdminPrincipal，也可能是
 * 完整的 AuthenticatedAdmin。两种都认，避免框架接线细节卡住本域。
 */
function principalOf(ctx: V1Context): AdminPrincipal | undefined {
  const raw = ctx.principal as
    | AdminPrincipal
    | AuthenticatedAdmin
    | undefined;
  if (!raw) return undefined;
  if ('principal' in raw && raw.principal) return raw.principal;
  return raw as AdminPrincipal;
}

function authenticatedUserOf(ctx: V1Context): PublicAdminUser | undefined {
  const raw = ctx.principal as AuthenticatedAdmin | undefined;
  return raw && 'user' in raw ? raw.user : undefined;
}

function bearerOf(ctx: V1Context): string {
  const headers = (ctx.headers ?? {}) as Record<
    string,
    string | string[] | undefined
  >;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== 'authorization') continue;
    const raw = Array.isArray(value) ? value[0] : value;
    return raw?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() ?? '';
  }
  return '';
}

async function audit(
  deps: AuthDomainDeps,
  entry: AuthAuditEntry,
): Promise<void> {
  try {
    await deps.audit?.(entry);
  } catch {
    // 审计失败不改变 auth 结果；框架侧审计有自己的兜底日志。
  }
}

function sessionPayload(token: string, auth: AuthenticatedAdmin): Body {
  return {
    token,
    username: auth.user.username,
    role: auth.principal.role,
    permissions: permissionsFor(auth.principal.role),
    // 与旧 /api/auth/login 的 { token, auth } 形状兼容，前端过渡期可共用解析。
    auth,
    user: auth.user,
  };
}

/** AdminAuthError -> HTTP，与旧 AdminServer.#login 的语义一致。 */
function loginHttpError(error: unknown): HttpError {
  if (error instanceof AdminAuthError && error.code === 'locked') {
    return new HttpError(409, 'account locked');
  }
  // invalid_credentials / disabled / invalid_input 一律泛化，避免枚举账户状态。
  return new HttpError(401, 'invalid credentials');
}

export async function loginHandler(
  ctx: V1Context,
): Promise<{ status: number; body: Body }> {
  const deps = depsOf(ctx);
  const body = bodyOf(ctx);
  const username = String(body.username ?? '');
  const password = String(body.password ?? '');
  // AstrBot LoginRequest.code carries the TOTP or recovery code.
  // trust_device_flag is accepted and ignored: trusted-device bypass is
  // not implemented, every login of a TOTP user needs the second factor.
  try {
    const result = await deps.auth.login(username, password);
    // Second factor, checked only after the password verified (so the
    // totp_required signal never enumerates accounts). The session
    // login() just minted is revoked unless the factor passes.
    const factor = verifyLoginSecondFactor(
      deps, result.auth.user.id, body.code ?? body.totp_code ?? body.recovery_code,
    );
    if (factor.required && !factor.ok) {
      await deps.auth.revokeSession(result.token);
      await audit(deps, {
        action: 'v1.auth.login',
        outcome: 'denied',
        detail: `totp ${factor.reason}`,
        actor: result.auth.user.normalizedUsername,
      });
      const locked = factor.reason === 'locked';
      return {
        status: locked ? 409 : 401,
        body: {
          status: 'error',
          message: locked
            ? 'account locked'
            : factor.reason === 'missing' ? 'totp_required' : 'invalid totp code',
          data: {
            totp_required: true,
            two_factor_required: true,
            supported: true,
            feature: 'totp',
            ...(factor.reason !== 'missing' ? { totp_invalid: true } : {}),
          },
        },
      };
    }
    await audit(deps, {
      action: 'v1.auth.login',
      outcome: 'allowed',
      detail: factor.required ? `password+${factor.method} login` : 'password login',
      actor: result.auth.user.normalizedUsername,
    });
    return { status: 201, body: sessionPayload(result.token, result.auth) };
  } catch (error) {
    // 失败限流/锁定在 AdminAuthService.login 内（failedLoginCount + lockout）。
    await audit(deps, {
      action: 'v1.auth.login',
      outcome: 'denied',
      detail: error instanceof AdminAuthError ? error.code : 'login failed',
    });
    throw loginHttpError(error);
  }
}

export async function logoutHandler(ctx: V1Context): Promise<Body> {
  const deps = depsOf(ctx);
  const token = bearerOf(ctx);
  if (token) {
    // 真撤销当前 session（含临时 token，revokeSession 两者都处理）。
    await deps.auth.revokeSession(token);
  } else {
    // 框架未透传 Authorization 头时的兜底：撤销该 principal 的全部
    // session。宁可多撤销也不能像旧桩一样 no-op 假装登出。
    const principal = principalOf(ctx);
    if (principal?.id) await deps.auth.revokeUserSessions(principal.id);
  }
  await audit(deps, {
    action: 'v1.auth.logout',
    outcome: 'allowed',
    detail: 'session revoked',
    actor: authenticatedUserOf(ctx)?.normalizedUsername,
  });
  return { loggedOut: true };
}

export async function setupStatusHandler(ctx: V1Context): Promise<Body> {
  const status = await setupOf(ctx).status();
  return {
    initialized: status.initialized,
    // AstrBot 前端期望字段；initialized/users 与旧 /api/setup/status 一致。
    setup_required: !status.initialized,
    setup_allowed: status.setupAllowed,
    users: status.users,
  };
}

export async function setupHandler(
  ctx: V1Context,
): Promise<{ status: number; body: Body }> {
  const deps = depsOf(ctx);
  const setup = setupOf(ctx);
  const body = bodyOf(ctx);
  const username = String(body.username ?? '');
  const password = String(body.password ?? '');
  const confirm = body.confirm_password;
  if (confirm !== undefined && String(confirm) !== password) {
    throw new HttpError(400, '两次输入的密码不一致');
  }
  // 首个到达 admin 端口的人完成初始化，信任前提是「能到达端口即
  // 操作者」：本地 loopback，或 Maritime 的 Private URL（平台鉴权后
  // 才进得来，setup 完成前保持 Private、之后再 Public）。
  // SetupControl 以 master token 存在或已有任一管理员账号判定
  // initialized（.env.local 丢失/空 env 覆盖也不能重开抢注），已
  // 初始化一律拒绝（already_initialized -> 409），并发 init 只有一个
  // 成功。普通非 loopback 绑定未预置 MOHO_ADMIN_TOKEN 时 setup 直接
  // 拒绝（setup_disabled -> 403），禁止公网抢注首个管理员；预置
  // token 的部署天然已 initialized，同样关闭 setup。
  try {
    const result = await setup.init({ username, password });
    deps.onSetupInitialized?.(result.masterToken);
    await audit(deps, {
      action: 'v1.auth.setup',
      outcome: 'allowed',
      detail: 'deployment initialized through setup',
      actor: result.auth.user.normalizedUsername,
    });
    return {
      status: 201,
      body: {
        ...sessionPayload(result.token, result.auth),
        // master token 只在初始化时返回一次（与旧 /api/setup/init 一致），
        // 前端负责一次性展示；落盘位置是 data/.env.local。
        masterToken: result.masterToken,
      },
    };
  } catch (error) {
    if (error instanceof SetupError) {
      await audit(deps, {
        action: 'v1.auth.setup',
        outcome: 'denied',
        detail: `setup init refused: ${error.code}`,
      });
      const status =
        error.code === 'already_initialized'
          ? 409
          : error.code === 'invalid_input'
            ? 400
            : error.code === 'setup_disabled'
              ? 403
              : 500;
      throw new HttpError(status, error.message);
    }
    throw error;
  }
}

export async function meHandler(ctx: V1Context): Promise<Body> {
  const deps = depsOf(ctx);
  const principal = principalOf(ctx);
  if (!principal) throw new HttpError(401, 'unauthorized');
  const user =
    authenticatedUserOf(ctx) ??
    (await deps.auth.resolveUserIdentifier(principal.id));
  const totpEnabled = user
    ? totpStoreFor(deps)?.isEnabled(user.id) ?? false
    : false;
  return {
    username: user?.username ?? principal.id,
    role: principal.role,
    permissions: permissionsFor(principal.role),
    totp_enabled: totpEnabled,
    two_factor_enabled: totpEnabled,
    ...(user ? { user } : {}),
    principal,
  };
}

/**
 * PATCH /api/v1/auth/account：AstrBot 账户对话框（改用户名/改密）。
 * 无 permission 字段：自助操作，任何已登录角色可改自己的账户；
 * confirmation 为 false，因为当前密码校验本身就是确认步骤
 * （且 nonce 发行要求目标路由有 permission，非管理员会被挡）。
 * 改密/改名都会 bump authVersion，全部旧 session 随即失效，
 * 前端成功后主动登出（VerticalHeader 既有行为）。
 */
export async function updateAccountHandler(ctx: V1Context): Promise<Body> {
  const deps = depsOf(ctx);
  const principal = principalOf(ctx);
  if (!principal) throw new HttpError(401, 'unauthorized');
  const current =
    authenticatedUserOf(ctx) ??
    (await deps.auth.resolveUserIdentifier(principal.id));
  if (!current) {
    // 临时 token 等无密码账户的 principal 不能改账户。
    throw new HttpError(403, 'account update requires a password account');
  }
  const body = bodyOf(ctx);
  const currentPassword = String(body.password ?? '');
  const newPassword =
    typeof body.new_password === 'string' && body.new_password
      ? body.new_password
      : undefined;
  const newUsername =
    typeof body.new_username === 'string' && body.new_username.trim()
      ? body.new_username.trim()
      : undefined;

  // 先做全部可预检的校验，避免改了一半才失败（改密成功但改名被拒）。
  if (newPassword !== undefined) {
    if (
      body.confirm_password !== undefined &&
      String(body.confirm_password) !== newPassword
    ) {
      throw new HttpError(400, '两次输入的密码不一致');
    }
    if (newPassword.length < 10 || Buffer.byteLength(newPassword, 'utf8') > 1024) {
      throw new HttpError(400, '密码至少 10 位');
    }
  }
  let renameTo: string | undefined;
  if (newUsername !== undefined) {
    let normalized: string;
    try {
      normalized = normalizeAdminUsername(newUsername);
    } catch {
      throw new HttpError(400, '用户名包含非法字符');
    }
    // 前端总是回传 new_username（未改时等于当前用户名），同名视为无操作。
    if (normalized !== current.normalizedUsername) {
      if (await deps.auth.getUser(newUsername)) {
        throw new HttpError(409, '用户名已被占用');
      }
      renameTo = newUsername;
    }
  }
  if (newPassword === undefined && renameTo === undefined) {
    return { username: current.username, updated: false };
  }

  // 校验当前密码：复用 login 的锁定/限流计数，校验后立刻撤销
  // 这次校验产生的 session，不留 stray session。
  try {
    const check = await deps.auth.login(current.username, currentPassword);
    await deps.auth.revokeSession(check.token);
  } catch (error) {
    await audit(deps, {
      action: 'v1.auth.account.update',
      outcome: 'denied',
      detail: error instanceof AdminAuthError ? error.code : 'account update refused',
      actor: current.normalizedUsername,
    });
    throw loginHttpError(error);
  }

  try {
    if (newPassword !== undefined) {
      await deps.auth.changePassword(current.normalizedUsername, newPassword);
    }
    const user = renameTo
      ? await deps.auth.updateUser(current.normalizedUsername, {
          username: renameTo,
        })
      : current;
    await audit(deps, {
      action: 'v1.auth.account.update',
      outcome: 'allowed',
      detail: renameTo ? 'account renamed' : 'password changed',
      actor: user.normalizedUsername,
    });
    return { username: user.username, updated: true, reauth_required: true };
  } catch (error) {
    if (error instanceof AdminAuthError) {
      if (error.code === 'username_taken') {
        throw new HttpError(409, '用户名已被占用');
      }
      if (error.code === 'invalid_input') {
        throw new HttpError(400, '输入不合法');
      }
    }
    throw error;
  }
}

// PATCH /api/v1/auth/account is owned by the account domain (same
// current-password check); updateAccountHandler stays exported for tests.
export const routes: V1Route[] = [
  defineRoute({
    method: 'POST',
    path: '/api/v1/auth/login',
    action: 'v1.auth.login',
    risk: 'reversible',
    confirmation: false,
    auth: 'public',
    status: 'real',
    transport: 'json',
    handler: loginHandler,
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/auth/logout',
    action: 'v1.auth.logout',
    risk: 'reversible',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: logoutHandler,
  }),
  defineRoute({
    method: 'GET',
    path: '/api/v1/auth/setup-status',
    action: 'v1.auth.setup-status',
    risk: 'read',
    confirmation: false,
    auth: 'public',
    status: 'real',
    transport: 'json',
    handler: setupStatusHandler,
  }),
  defineRoute({
    method: 'POST',
    path: '/api/v1/auth/setup',
    action: 'v1.auth.setup',
    // Public routes cannot bind a confirmation nonce (no permission),
    // so the framework caps risk at reversible; SetupControl itself
    // refuses re-initialization, which is the real guard.
    risk: 'reversible',
    confirmation: false,
    auth: 'public',
    status: 'real',
    transport: 'json',
    handler: setupHandler,
  }),
  defineRoute({
    method: 'GET',
    path: '/api/v1/auth/me',
    action: 'v1.auth.me',
    risk: 'read',
    confirmation: false,
    auth: 'session',
    status: 'real',
    transport: 'json',
    handler: meHandler,
  }),
];
