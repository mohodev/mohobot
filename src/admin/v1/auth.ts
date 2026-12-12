/**
 * Pre-auth dispatch wiring for `/api/v1`.
 *
 * Routes registered with `auth: 'public'` (login, setup, TOTP recovery,
 * platform webhooks) are dispatched before session authentication. The
 * real login/setup implementation belongs to the auth domain package;
 * this module only defines the hook surface the coordinator injects via
 * `AdminServerOptions.v1Auth` and the dispatch rule:
 *
 * 1. If a hook is registered for the route action, it handles the
 *    request (its return value is normalized like any handler result).
 * 2. Otherwise the route's own handler runs (legacy/degraded behavior).
 *
 * Hooks receive the same {@link V1Context} as handlers; `ctx.principal`
 * is set only when the client also presented a valid session. Hooks are
 * responsible for rate limiting and credential checks; the framework
 * still audits every public dispatch.
 */
import type { V1Context, V1Route } from './registry.js';

export type V1AuthHook = (ctx: V1Context) => Promise<unknown> | unknown;

/**
 * Auth domain hooks, keyed by well-known action. Additional public
 * actions can be wired through the index signature.
 */
export interface V1AuthHooks {
  /** `v1.auth.login` — verify credentials, issue a session token. */
  login?: V1AuthHook;
  /** `v1.auth.setup-status` — report first-run setup state. */
  setupStatus?: V1AuthHook;
  /** `v1.auth.setup` — first-run account creation. */
  setup?: V1AuthHook;
  /** `v1.auth.logout` — revoke the presented session. */
  logout?: V1AuthHook;
  /** `v1.auth.me` — current principal (session route, hook optional). */
  me?: V1AuthHook;
  [action: string]: V1AuthHook | undefined;
}

const ACTION_TO_HOOK: Record<string, keyof V1AuthHooks> = {
  'v1.auth.login': 'login',
  'v1.auth.setup-status': 'setupStatus',
  'v1.auth.setup': 'setup',
  'v1.auth.logout': 'logout',
  'v1.auth.me': 'me',
};

/** Resolve the hook for a route, if the coordinator registered one. */
export function v1AuthHookFor(route: V1Route, hooks: V1AuthHooks | undefined): V1AuthHook | undefined {
  if (!hooks) return undefined;
  const named = ACTION_TO_HOOK[route.action];
  if (named && hooks[named]) return hooks[named];
  return hooks[route.action];
}

export function isPublicV1Route(route: V1Route): boolean {
  return route.auth === 'public';
}
