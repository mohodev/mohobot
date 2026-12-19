export interface InstallSourceClassification {
  kind: 'github' | 'git' | 'url' | null;
  error: string;
  payload: Record<string, string> | null;
}
export function classifyInstallSource(raw: unknown): InstallSourceClassification;
export function buildValidatePayload(raw: unknown): Record<string, string> | null;
export function isRepositoryLocator(raw: unknown): boolean;
export function normalizeLocator(raw: unknown): string;
export function parseMarketResponse(envelope: unknown): {
  items: Array<Record<string, any>>;
  message: string;
};
export function compareVersions(left: unknown, right: unknown): number;
export function checkVersionSupport(
  spec: unknown,
  currentVersion: unknown,
): { checked: boolean; supported: boolean; reason: string };

export interface SkillRow {
  name: string;
  display_name: string;
  description: string;
  enabled: boolean;
  scripts_enabled: boolean;
  scripts_supported: boolean;
  [key: string]: any;
}
export function scriptsEnabledOf(skill: unknown): boolean | undefined;
export function normalizeSkill(row: unknown): SkillRow;
export function normalizeSkills(payload: unknown): SkillRow[];
export function skillMatches(skill: unknown, query: unknown): boolean;
export function mergeSkillPatch(
  skill: unknown,
  patchData: unknown,
  optimistic?: Record<string, boolean>,
): SkillRow;

export const PINNED_PLUGINS_KEY: string;
export const LEGACY_PINNED_PLUGINS_KEY: string;
export function readPinnedPlugins(
  storage?: Pick<Storage, 'getItem'> | null,
): string[];
export function writePinnedPlugins(
  names: string[],
  storage?: Pick<Storage, 'setItem'> | null,
): void;

export const COMPONENT_GROUPS: string[];
export function componentGroupKey(item: Record<string, any>): string;
export function groupPluginComponents(
  plugin: Record<string, any> | null | undefined,
): Array<{ key: string; items: Array<Record<string, any>> }>;

export const BRIDGE_CHANNEL_LEGACY: string;
export const BRIDGE_CHANNEL_MOA: string;
export const BRIDGE_CHANNELS: string[];
export function isBridgeChannel(channel: unknown): boolean;
export function normalizeBridgeEndpoint(endpoint: unknown): string;
export function buildBridgeApiPath(pluginId: string, endpoint: unknown): string;
export function filenameFromContentDisposition(headerValue: unknown): string;
export function parseSseBlock(
  block: string,
  previousLastEventId?: string,
): { eventType: string; lastEventId: string; data: string; hasData: boolean };
export const BRIDGE_THEME_ROLES: string[];
export function bridgeThemeColors(
  readVar: (cssVarName: string) => string | null | undefined,
): Record<string, string>;
