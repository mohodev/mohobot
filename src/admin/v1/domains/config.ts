/**
 * Config domain routes for the AstrBot `/api/v1` surface:
 * config-profiles (schema/list/create/get/update/rename/delete) and
 * system-config (schema/get/update/runtime).
 *
 * This file is only registry wiring. The store, handlers and route table
 * live in `./config-store.js` so they stay testable without the registry.
 *
 * Deps contract (see `resolveConfigStore` in config-store.ts): the domain
 * needs a SQLite KV `storage`, and optionally `rootDir` (enables
 * `data/config/global.local.yaml` write-back) and `configPublication`
 * (existing ConfigPublicationAdapter). The current AdminApiRouterDeps shape
 * already carries all three under `deps.opts.*`, so no server.ts change is
 * required beyond registering these routes and the `config.read` /
 * `config.write` permissions.
 *
 * Handlers return the AstrBot envelope `{ status:'ok', message?, data }` as
 * the response body; the framework must not wrap it a second time.
 */
import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import {
  configHandlers,
  configRouteDescriptors,
  resolveConfigStore,
  type ConfigDomainStore,
  type ConfigKv,
  type ConfigPublicationPort,
} from './config-store.js';

export type { ConfigDomainStore, ConfigKv, ConfigPublicationPort };
export { resolveConfigStore };

/** What this domain needs from the framework deps (all optional-but-storage). */
export interface ConfigDomainDeps {
  /** Pre-built store; wins over every other field. */
  configStore?: ConfigDomainStore;
  /** Explicit config deps, if the framework prefers a namespaced shape. */
  config?: {
    storage?: ConfigKv;
    kv?: ConfigKv;
    rootDir?: string;
    publication?: ConfigPublicationPort;
    readGlobalConfig?: () => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
  };
  /** Existing AdminApiRouterDeps shape. */
  opts?: {
    storage?: ConfigKv;
    rootDir?: string;
    configPublication?: ConfigPublicationPort;
  };
  storage?: ConfigKv;
  rootDir?: string;
  configPublication?: ConfigPublicationPort;
}

export const routes: V1Route[] = configRouteDescriptors.map((descriptor) => {
  const { handlerKey, ...route } = descriptor;
  return defineRoute({
    ...route,
    handler: (ctx: V1Context) =>
      configHandlers[handlerKey]({
        store: resolveConfigStore(ctx.deps),
        params: ctx.params,
        body: ctx.body,
        principal: ctx.principal,
      }),
  });
});
