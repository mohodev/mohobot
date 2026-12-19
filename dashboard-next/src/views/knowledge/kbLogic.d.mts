export const KB_SUPPORTED_EXTENSIONS: string[];
export const KB_ACCEPT_ATTR: string;
export interface KbBinding {
  targetType: string;
  targetId: string;
}
export function normalizeBindings(raw: unknown): KbBinding[];
export interface BotKnowledgeState {
  enabled: boolean | null;
  characterId: string | null;
  boundBot: boolean;
  boundCharacter: boolean;
  bound: boolean;
  effective: boolean;
  status: 'active' | 'bound-disabled' | 'enabled-unbound' | 'off' | 'unknown';
}
export function botKnowledgeState(bot: any, bindings: unknown): BotKnowledgeState;
export function kbBindingSummary(
  kb: any,
  bots: any[],
): { bindingCount: number; activeBotIds: string[]; status: string };
export function formatFileSize(bytes: unknown): string;
export function parseImportUrls(text: unknown): string[];
export function uploadStageSuffix(stage: unknown): string;
