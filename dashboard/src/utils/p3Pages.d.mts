// Types for the dependency-free p3Pages.mjs (shared with node --test).
export type Rec = Record<string, any>;

export const REDACTED_KEY: string;
export function isRecord(value: unknown): value is Rec;
export function pageErrorMessage(error: unknown, fallback: string): string;
export function assertEnvelopeOk(response: unknown, fallback: string): any;

export interface SecretStatus {
  configured: boolean;
  masked: string;
  envName: string;
  source: string;
  overriddenByProcessEnv: boolean;
}
export function normalizeSecretStatus(raw: unknown): SecretStatus;

export interface BotRow {
  id: string;
  name: string;
  adapter: string;
  type: string;
  provider: string | null;
  model: string | null;
  personaId: string;
  running: boolean;
  state: string;
  lastError: string;
  restarts?: number;
  enabled: boolean;
  configured: boolean;
  configFile: string;
  sessions: number;
  gateway: {
    connected: boolean;
    state: string;
    configured: boolean;
    fallback: boolean;
    fallbackReason?: string;
    platform?: string;
    ping?: number;
    username?: string;
    guilds?: number;
    reconnects: number;
  };
  plugins: Array<Record<string, any>>;
  modelHealth?: unknown;
  discordToken: SecretStatus;
}
export function normalizeBot(raw: unknown): BotRow;
export function normalizePlaintextSecret(value: unknown, labelCode: string): string;
export function buildBotCreateConfig(form: Rec): Rec;
export function buildBotUpdateConfig(form: Rec): Rec;
export interface BotWriteNoteParts {
  note: string;
  localOverrideNote: string;
  runtimeError: string;
  strippedSecretFields: string[];
  secretEnvHint: string;
  tokenSaved: { masked: string; envName: string; overriddenByProcessEnv: boolean } | null;
  cleanup: { requested: string[]; performed: boolean; note: string } | null;
}
export function botWriteNoteParts(data: unknown): BotWriteNoteParts;
export function botTogglePlan(bot: BotRow, nextEnabled: boolean): { kind: string };
export function gatewayStatusKey(gateway: unknown): string;
export function botTestOutcome(data: unknown): { ok: boolean; statusKey: string; detail: string };
export const BOT_CLEANUP_TARGETS: string[];

export const CAPABILITY_TABS: string[];
export const PROVIDER_TYPES: string[];
export function inCapabilityTab(providerType: string, tab: string): boolean;
export interface VendorPreset { id: string; title: string; provider: string; apiBase: string }
export const VENDOR_PRESETS: VendorPreset[];

export interface SourceRow {
  id: string;
  provider: string;
  providerType: string;
  type: string;
  apiBase: string;
  apiBaseConfigured: boolean;
  keyEnv: string;
  keyMasked: string;
  keySource: string;
  adaptedFrom: string;
  keyConfigured: boolean;
  enabled: boolean;
  managedBy: string;
  botId: string;
  runtimeSupport: string;
  raw: Rec;
}
export interface ProviderRow {
  id: string;
  model: string;
  providerType: string;
  capability: string;
  sourceId: string;
  source: SourceRow | null;
  apiBase: string;
  keyEnv: string;
  keyMasked: string;
  keySource: string;
  keyConfigured: boolean;
  enabled: boolean;
  isDefault: boolean;
  managedBy: string;
  deletable: boolean;
  modalities: string[];
  maxContextTokens: number;
  embeddingDimensions?: number;
  runtimeSupport: string;
  botId: string;
  taskRoutes: Rec;
  raw: Rec;
}
export function normalizeProviderSource(raw: unknown): SourceRow;
export function normalizeProvider(raw: unknown, sourcesById?: Record<string, SourceRow>): ProviderRow;
export function normalizeEnvPlaceholder(value: unknown): string;
export function buildProviderSourceConfig(form: Rec): Rec;
export function buildProviderConfig(form: Rec): Rec;
export function buildFetchedModelConfig(sourceId: string, modelName: string, metadata?: unknown): Rec;
export function providerTestOutcome(data: unknown): { ok: boolean; detail: string };
export function isProviderDefault(row: unknown): boolean;
export interface Plan { kind: string; code?: string; params?: Record<string, string> }
export function providerDefaultPlan(row: unknown): Plan;
export function providerClearDefaultPlan(row: unknown): Plan;
export interface ProviderDefaultOutcome {
  saved: boolean;
  applied: boolean;
  cleared: boolean;
  restartRequired: boolean;
  defaultProviderId: string;
  detail: string;
}
export function providerDefaultOutcome(data: unknown, targetId?: string | null): ProviderDefaultOutcome;
export interface EffectiveNoteParts {
  note: string;
  applies: string;
  materializedFrom: string;
  secret: { masked: string; envName: string; overriddenByProcessEnv: boolean } | null;
}
export function effectiveNoteParts(data: unknown): EffectiveNoteParts;

export function getPathValue(root: unknown, path: string): any;
export function setPathValue(root: Rec, path: string, value: unknown): Rec;
export function cloneJson<T>(value: T): T;
export const CONFIG_GROUP_ORDER: string[];
export interface SchemaField { key: string; meta: Rec }
export interface SchemaSection { key: string; description: string; hint: string; fields: SchemaField[] }
export interface SchemaGroup { key: string; name: string; sections: SchemaSection[] }
export function flattenConfigMetadata(metadata: unknown): SchemaGroup[];
export function schemaFieldKind(meta: unknown): string;
export function schemaConditionMet(meta: unknown, configRoot: unknown): boolean;
export function schemaFieldMatches(
  field: SchemaField,
  keyword: string,
  resolveText: (text: unknown) => string,
): boolean;
export function coerceSchemaNumber(meta: unknown, raw: unknown): number | null;
export function schemaSelectOptions(meta: unknown, labels?: unknown): Array<{ value: string; label: string }>;
export function templateListEntry(meta: unknown): Rec;
export function defaultForSchemaType(type: unknown): unknown;
export function dictEntries(meta: unknown, value: unknown): Array<{ key: string; value: any; meta: Rec }>;

export function buildMappingRows(input: {
  sessions?: Array<Rec>;
  routes?: Record<string, string>;
  profiles?: Array<Rec>;
}): Array<Rec>;
export interface OverrideField { path: string; label: string; group: string; meta: Rec }
export function overrideFields(runtime?: string): OverrideField[];
export const BLACKLIST_PATH: string;
export function editorOverrideValues(values: unknown, umo: string): Rec;
export function applyBlacklistToggle(currentList: unknown, umo: string, enabled: boolean): string[];
export function overrideDisplayKind(value: unknown, path?: string): { kind: string; text?: string };
export function configNamePlan(
  name: unknown,
  profiles: Array<Rec>,
  excludeId?: string | null,
): { kind: string; code?: string; name?: string };
