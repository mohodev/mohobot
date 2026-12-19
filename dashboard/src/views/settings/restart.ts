// Restart orchestration for the settings page: desktop-bridge restart
// when available, otherwise the opt-in HTTP restart, then wait for the
// backend to come back (start-time changes, or down-then-up) and reload.
import { getSessionToken } from '@/api/http';
import { statsApi } from '@/api/v1';

interface DesktopBridge {
  isDesktop?: boolean;
  isDesktopRuntime?: () => Promise<boolean> | boolean;
  restartBackend?: (
    token: string | null,
  ) => Promise<{ ok: boolean; reason?: string }>;
}

function desktopBridge(): DesktopBridge | undefined {
  return (window as unknown as { astrbotDesktop?: DesktopBridge })
    .astrbotDesktop;
}

export async function desktopRestartCapable(): Promise<boolean> {
  const bridge = desktopBridge();
  if (!bridge?.restartBackend || !bridge.isDesktopRuntime) return false;
  try {
    return Boolean(bridge.isDesktop || (await bridge.isDesktopRuntime()));
  } catch {
    return Boolean(bridge.isDesktop);
  }
}

/** Raw fetch probe: bypasses axios interceptors so a 401 mid-restart
 *  does not bounce the waiting UI to the login page. */
async function probeStartTime(): Promise<number | null> {
  try {
    const token = getSessionToken();
    const res = await fetch('/api/v1/stats/start-time', {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      data?: { start_time?: unknown };
    };
    const value = Number(body.data?.start_time);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

export type RestartWaitResult = 'restarted' | 'timeout' | 'cancelled';

/**
 * Poll until the backend is back with a new start time (or was observed
 * down and answers again). `isCancelled` lets the dialog abort the wait.
 */
export async function waitForRestart(
  initialStartTime: number | null,
  isCancelled: () => boolean,
  timeoutMs = 90_000,
): Promise<RestartWaitResult> {
  const deadline = Date.now() + timeoutMs;
  let sawDown = false;
  // Give the process a moment to actually go down first.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  while (Date.now() < deadline) {
    if (isCancelled()) return 'cancelled';
    const current = await probeStartTime();
    if (current === null) {
      sawDown = true;
    } else if (
      sawDown ||
      (initialStartTime !== null && current !== initialStartTime)
    ) {
      return 'restarted';
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return 'timeout';
}

export function reloadWithCacheBuster(): void {
  const url = new URL(window.location.href);
  url.searchParams.set('_r', Date.now().toString());
  window.location.replace(url.toString());
}

/**
 * Trigger a restart (desktop bridge first, HTTP opt-in otherwise) and
 * wait for the backend to return. Resolves with the wait result; the
 * caller reloads on 'restarted'. Throws when the trigger itself fails
 * (e.g. opt-in off — the backend message explains how to enable).
 */
export async function restartAndWait(
  isCancelled: () => boolean,
): Promise<RestartWaitResult> {
  const initialStartTime = await probeStartTime();
  const bridge = desktopBridge();
  if (bridge?.restartBackend && (await desktopRestartCapable())) {
    const resultPromise = bridge.restartBackend(getSessionToken());
    const wait = waitForRestart(initialStartTime, isCancelled);
    const result = await resultPromise;
    if (!result.ok) {
      throw new Error(result.reason || 'desktop restart failed');
    }
    return wait;
  }
  const res = await statsApi.restart();
  const body = res.data as { status?: string; message?: string };
  if (body.status !== 'ok') {
    throw new Error(body.message || 'restart failed');
  }
  return waitForRestart(initialStartTime, isCancelled);
}
