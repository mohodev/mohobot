/**
 * duck-provider plugin entry point.
 *
 * Registers the keyless `duck` AI provider (duck.ai free models) into
 * `ctx.registry.providers`, plus DuckDuckGo web search as the
 * `duckduckgo_search` chat tool (for tool-capable providers) and a direct
 * `ddg搜索 <关键词>` trigger (for duck/keyless bots whose model cannot call
 * tools). Personal/testing use only - respect duck.ai/DuckDuckGo terms and
 * rate limits (see provider.ts / search.ts).
 *
 * Select the provider from a bot yaml / data/provider.yaml:
 *
 *   ai:
 *     provider: duck
 *     model: gpt-6-luna
 *
 * or in the dashboard by creating a provider source with provider `duck`,
 * api_base `https://duck.ai`, any placeholder key (duck needs none; the
 * dashboard projection requires a key field, the value is never sent), a
 * model entry such as `gpt-6-luna`, and making it the default provider.
 *
 * `needsKey: () => false` is load-bearing: without it the framework treats a
 * keyless provider as unusable and silently degrades to the mock provider.
 */

import type { MohoMessage } from '../../src/core/types.js';
import type { Plugin, PluginContext } from '../../src/plugins/types.js';
import { DUCK_MODELS, DUCK_PROVIDER_NAME, createDuckProviderFactory } from './provider.js';
import {
  DuckSearchError,
  createDuckDuckGoSearchTool,
  formatDuckSearchResults,
  searchDuckDuckGo,
} from './search.js';

let ctx: PluginContext | undefined;

const SEARCH_PATTERN = /^(?:\/)?(?:ddg|duck)搜索[\s　：:]+(.+)$/is;
const SEARCH_HELP_PATTERN = /^(?:\/)?(?:ddg|duck)搜索[\s　：:]*$/i;

export function parseDuckSearchCommand(text: string): string | null {
  const trimmed = text.trim();
  if (SEARCH_HELP_PATTERN.test(trimmed)) return '';
  const query = SEARCH_PATTERN.exec(trimmed)?.[1]?.trim() ?? '';
  return query ? query : null;
}

async function runSearch(query: string, config: Record<string, unknown>): Promise<string> {
  const maxResults = typeof config.searchMaxResults === 'number' ? config.searchMaxResults : 5;
  const timeoutMs = typeof config.searchTimeoutMs === 'number' ? config.searchTimeoutMs : 12_000;
  try {
    const results = await searchDuckDuckGo(query, { maxResults, timeoutMs });
    return formatDuckSearchResults(query, results);
  } catch (error) {
    if (error instanceof DuckSearchError) {
      return `🦆 DuckDuckGo 搜索失败（${error.kind}）：${error.message}`;
    }
    throw error;
  }
}

const plugin: Plugin = {
  name: 'duck-provider',
  triggers: [/^(?:\/)?(?:ddg|duck)搜索[\s　：:]/i],

  onLoad(context) {
    ctx = context;

    const factory = createDuckProviderFactory(context.config);
    context.registry.providers.register(DUCK_PROVIDER_NAME, factory, {
      source: `plugin:${context.pluginId}`,
      description: 'Duck.ai free models (keyless, personal/testing use)',
      needsKey: () => false,
    });

    // LLM chat tool for tool-capable providers (ai.tools enabled). Guarded
    // so the plugin still loads on a runtime without registerChatTool.
    if (typeof context.registerChatTool === 'function') {
      context.registerChatTool(createDuckDuckGoSearchTool(context.config));
    }
    if (typeof context.registerCommand === 'function') {
      context.registerCommand({
        name: 'ddg',
        description: 'DuckDuckGo 联网搜索（免 key）。Usage: !ddg <关键词>',
        execute: async (cmd) => {
          const query = cmd.args.join(' ').trim();
          if (!query) return '用法：`!ddg <关键词>` 或 `ddg搜索 <关键词>`。';
          return runSearch(query, context.config);
        },
      });
    }

    context.logger.info(
      {
        provider: DUCK_PROVIDER_NAME,
        defaultModel: context.config.defaultModel,
        models: [...DUCK_MODELS],
        searchTool: 'duckduckgo_search',
      },
      'duck provider + DuckDuckGo search registered (keyless)',
    );
  },

  async onMessage(message: MohoMessage, context) {
    if (message.author.bot) return undefined;
    const query = parseDuckSearchCommand(message.content);
    if (query === null) return undefined;
    if (!query) return { stop: true, reply: '用法：`ddg搜索 <关键词>`（如：ddg搜索 洛天依 新歌）。' };
    return { stop: true, reply: await runSearch(query, context.config ?? {}) };
  },

  onUnload() {
    ctx?.logger.info({ provider: DUCK_PROVIDER_NAME }, 'duck provider plugin unloaded');
    ctx = undefined;
  },
};

export default plugin;
