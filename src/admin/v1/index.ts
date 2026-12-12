/**
 * `/api/v1` adaptation framework entry point. Domain packages import
 * from `registry.js` / `degraded.js` / `facades.js` directly; the
 * server imports the assembled registry from `domains/index.ts`.
 */
export * from './registry.js';
export * from './envelope.js';
export * from './degraded.js';
export * from './transport.js';
export * from './facades.js';
export * from './auth.js';
export { routes, V1_ROUTES, v1Registry } from './domains/index.js';
