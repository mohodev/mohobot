/**
 * Which `extensions/*.ts` modules load at boot.
 *
 * Operator-placed modules always load - putting a file there is the
 * opt-in. The one exception is the bundled proof-of-extensibility demo
 * (extensions/demo-extension.ts), which registers example capabilities
 * (echo-upper provider, webhook gateway, jsonl storage, keyword memory):
 * it loads only when explicitly enabled via global config
 * `extensions.demo: true` or env `MOHO_DEMO_EXTENSION=1`, so a
 * production boot does not carry demo registrations. See docs/DEFAULTS.md.
 */

export const DEMO_EXTENSION_FILE = 'demo-extension.ts';
export const DEMO_EXTENSION_ENV = 'MOHO_DEMO_EXTENSION';

export function demoExtensionEnabled(
  configDemo: boolean | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (configDemo === true) return true;
  const raw = env[DEMO_EXTENSION_ENV]?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

/** True when this extensions/ entry should be imported at boot. */
export function shouldLoadExtension(file: string, demoEnabled: boolean): boolean {
  if (file === DEMO_EXTENSION_FILE || file === 'demo-extension.js') return demoEnabled;
  return true;
}
