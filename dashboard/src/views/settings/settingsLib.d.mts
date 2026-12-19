export type SettingsSection =
  | 'general'
  | 'appearance'
  | 'security'
  | 'maintenance'
  | 'access'
  | 'resources';

export const SETTINGS_SECTIONS: SettingsSection[];
export const SECTION_HASHES: Record<SettingsSection, string>;
export function sectionFromHash(hash: string): SettingsSection;

export interface OptInStatus {
  env: string;
  enabled: boolean;
  howToEnable: string;
  behavior: string;
}
export const RESTART_OPT_IN_ENV: string;
export const UPDATE_OPT_IN_ENV: string;
export function normalizeOptIn(raw: unknown, fallbackEnv: string): OptInStatus | null;
export function optInsFromVersion(data: unknown): {
  restart: OptInStatus | null;
  update: OptInStatus | null;
};
export function optInButtonDisabled(
  optIn: OptInStatus | null,
  desktopCapable?: boolean,
): boolean;

export function getConfigValue(config: unknown, dottedKey: string): unknown;
export function setConfigValue(
  config: Record<string, unknown>,
  dottedKey: string,
  value: unknown,
): Record<string, unknown>;

export interface SystemConfigGroup {
  key: string;
  section: SettingsSection;
  fields: string[];
}
export const SYSTEM_CONFIG_GROUPS: SystemConfigGroup[];
export function configFieldI18nKey(dottedKey: string): string;
export function splitStoredOnlyHint(hint: unknown): {
  storedOnly: boolean;
  rest: string;
};

export interface ApiKeyScope {
  value: string;
  children?: { value: string }[];
}
export const API_KEY_SCOPES: ApiKeyScope[];
export const API_KEY_SCOPE_ORDER: string[];
export const CONFIG_INCLUDED_SCOPES: string[];
export const SENSITIVE_API_KEY_SCOPES: string[];
export function normalizeApiKeyScopes(next: string[], previous: string[]): string[];

export const CHAT_PREFERENCES_KEY: string;
export function readChatNavigationInSidebar(
  storage: Pick<Storage, 'getItem'> | null,
  username: string,
): boolean;
export function writeChatNavigationInSidebar(
  storage: Pick<Storage, 'getItem' | 'setItem'> | null,
  username: string,
  value: boolean,
): boolean;

export function maskSecret(value: unknown): string;
export function formatBytes(bytes: unknown): string;
export function formatDateTime(value: unknown): string;
export function backupRenameError(name: unknown): string | null;
export function serverClockPreview(
  utcEpochMs: number,
  offsetMinutes: number,
  elapsedMs: number,
): { localTime: string; offsetLabel: string } | null;
