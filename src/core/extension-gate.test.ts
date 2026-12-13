import { describe, expect, it } from 'vitest';
import { demoExtensionEnabled, shouldLoadExtension } from './extension-gate.js';

describe('extension gate', () => {
  it('demo extension is off by default, on via config or env', () => {
    expect(demoExtensionEnabled(undefined, {})).toBe(false);
    expect(demoExtensionEnabled(false, {})).toBe(false);
    expect(demoExtensionEnabled(true, {})).toBe(true);
    expect(demoExtensionEnabled(false, { MOHO_DEMO_EXTENSION: '1' })).toBe(true);
    expect(demoExtensionEnabled(false, { MOHO_DEMO_EXTENSION: 'true' })).toBe(true);
    expect(demoExtensionEnabled(false, { MOHO_DEMO_EXTENSION: '0' })).toBe(false);
  });

  it('only the bundled demo module is gated; operator modules always load', () => {
    expect(shouldLoadExtension('demo-extension.ts', false)).toBe(false);
    expect(shouldLoadExtension('demo-extension.js', false)).toBe(false);
    expect(shouldLoadExtension('demo-extension.ts', true)).toBe(true);
    expect(shouldLoadExtension('my-provider.ts', false)).toBe(true);
  });
});
