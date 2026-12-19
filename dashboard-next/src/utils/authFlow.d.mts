// Types for the dependency-free authFlow.mjs (shared with node --test).
export const SETUP_STATUS_PATH: string;
export const LOGIN_ROUTE: string;
export const SETUP_ROUTE: string;
export const POST_LOGIN_ROUTE: string;
export const AUTH_CHALLENGE_PATHS: string[];
export function parseSetupStatus(payload: unknown): {
  initialized: boolean | null;
  setupRequired: boolean | null;
  users: number;
};
export function setupRedirectFor(
  path: string,
  initialized: boolean | null,
): string | null;
export function safeReturnUrl(returnUrl: unknown): string | null;
export function accountUpdateOutcome(payload: unknown): {
  requiresRelogin: boolean;
  passwordChanged: boolean;
  usernameChanged: boolean;
};
export function totpLoginOutcome(errorOrPayload: unknown): {
  required: boolean;
  invalid: boolean;
};
export function hasPendingMasterToken(masterToken: unknown): boolean;
export function masterTokenGateBlocks(path: string, masterToken: unknown): boolean;
export function attemptMasterTokenCopy(
  masterToken: string,
  writeText: (text: string) => Promise<boolean>,
): Promise<'copied' | 'manual'>;
