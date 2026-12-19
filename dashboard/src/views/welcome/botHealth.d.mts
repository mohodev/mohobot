export interface BotSnapshotLike {
  id?: string;
  name?: string;
  adapter?: string;
  type?: string;
  platform?: string;
  mode?: string;
  state?: string;
  status?: string;
  console?: boolean;
  is_console?: boolean;
  running?: boolean;
  sessions?: number;
  gateway?: {
    connected?: boolean;
    state?: string;
    status?: string;
    configured?: boolean;
    fallback?: boolean;
    ping?: number;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}
export declare function botState(bot: unknown): string;
export declare function isConsoleBot(bot: unknown): boolean;
export declare function isBotIssue(bot: unknown): boolean;
export declare function botIssues<T extends BotSnapshotLike>(bots: readonly T[]): T[];
export declare function gatewayState(
  bot: unknown,
): 'connected' | 'console' | 'console-fallback' | 'unconfigured' | 'disconnected';
