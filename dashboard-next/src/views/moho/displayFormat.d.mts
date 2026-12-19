// Types for displayFormat.mjs (pure shaping, shared with node --test).
// Returns status codes/numbers only; copy is rendered via i18n (moho.*).
export type Tone = 'success' | 'warning' | 'error' | 'default';

export function availabilityTone(state: string): Tone;
export function circuitTone(circuit: string): Tone;
export function formatLatencyMs(value: unknown): string;
export function formatEpoch(value: unknown): string;

export interface ModelProfileRow {
  profileId: string;
  modelId: string;
  availability: string;
  circuit: string;
  latencyMs: number | null;
  consecutiveFailures: number;
  checkedAt: number | null;
  nextProbeAt: number | null;
  retryAt: number | null;
}

export interface ModelDashboard {
  generatedAt: number | null;
  totals: { bots: number; running: number; models: number; availableModels: number };
  bots: Array<{
    botId: string;
    botName: string;
    running: boolean;
    provider: string;
    model: string;
    sessions: number;
    usage: { calls: number; input: number; output: number } | null;
    healthModels: ModelProfileRow[];
  }>;
  providers: Array<{
    provider: string;
    modelCount: number;
    availableCount: number;
    avgLatencyMs: number | null;
    models: ModelProfileRow[];
  }>;
  events: Array<{
    at: number | null;
    kind: string;
    lane: string;
    model: string;
    detail: string;
  }>;
}
export function normalizeModelDashboard(raw: unknown): ModelDashboard;

export interface HealthGroup {
  botId: string;
  configured: boolean;
  generatedAt: number | null;
  profiles: ModelProfileRow[];
}
export function normalizeHealthByBot(raw: unknown): HealthGroup[];

export interface ProviderHealth {
  provider: string;
  avgLatencyMs: number | null;
  availableCount: number;
  totalCount: number;
  bots: Array<{ botId: string; botName: string; model: string }>;
  models: ModelProfileRow[];
}
export function normalizeProviderHealth(raw: unknown): ProviderHealth;

export interface BotUsage {
  botId: string;
  botName: string;
  running: boolean;
  provider: string;
  model: string;
  rows: Array<{
    module: string;
    name: string;
    calls: number;
    input: number;
    output: number;
  }>;
  totals: { calls: number; input: number; output: number };
  healthModels: ModelProfileRow[];
}
export function normalizeBotUsage(raw: unknown): BotUsage;

export interface ModelCatalog {
  source: string;
  fetchedAt: string;
  totalModels: number;
  freeEndpointCount: number;
  models: Array<{
    id: string;
    publisher: string;
    description: string;
    capabilities: string[];
    freeEndpoint: boolean;
    downloadable: boolean;
    sourceUrl: string;
    observedAt: string;
  }>;
}
export function normalizeModelCatalog(raw: unknown): ModelCatalog;

export interface GatewayView {
  connected: boolean;
  state: string;
  configured: boolean;
  fallback: boolean;
  fallbackReason?: string;
  platform?: string;
  ping: number | null;
  username: string;
  guilds: number | null;
  reconnects: number;
}
export function normalizeGateway(raw: unknown): GatewayView;

export interface GuildInventory {
  guildId: string;
  name: string;
  ownerId: string;
  communityEnabled: boolean;
  digest: string;
  channels: Array<{
    id: string;
    name: string;
    kind: string;
    parentId: string;
    position: number;
    topic: string;
  }>;
  roles: Array<{
    id: string;
    name: string;
    position: number;
    managed: boolean;
  }>;
}
export function normalizeGuildInventory(raw: unknown): GuildInventory;

export function guildActionText(action: unknown): { kind: string; detail: string };

export interface GuildPlan {
  guildId: string;
  generatedAt: string;
  digest: string;
  summary: { create: number; move: number; rename: number; topic: number };
  preservedCount: number;
  actions: Array<{ kind: string; detail: string }>;
}
export function normalizeGuildPlan(raw: unknown): GuildPlan;
