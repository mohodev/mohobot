/**
 * DuckDuckGo web search (keyless), part of the duck-provider plugin.
 *
 * PERSONAL / TESTING USE ONLY, same terms/rate-limit note as provider.ts:
 * searches are serialised process-wide with a minimum interval, a challenged
 * or 429 response is reported honestly as a rate_limit error, and nothing
 * retries in a loop. Endpoints (measured 2026-12-19, both answer without a
 * key): html.duckduckgo.com/html/ primary, lite.duckduckgo.com/lite/ as the
 * fallback when the HTML endpoint is challenged or returns nothing parseable.
 *
 * Result shape aligns with the existing search plugin's SearchResult
 * ({ title, snippet, url, source: 'duckduckgo' }) so callers can treat both
 * uniformly. The chat tool built here is registered through
 * ctx.registerChatTool() as `duckduckgo_search` for tool-capable providers;
 * the plugin also answers `ddg搜索 <关键词>` directly for keyless/duck bots
 * whose model cannot call tools.
 */

import type { ChatTool } from '../../src/ai/tools.js';
import { DUCK_DEFAULT_USER_AGENT } from './provider.js';

export interface DuckSearchResult {
  title: string;
  snippet: string;
  url: string;
  source: 'duckduckgo';
}

export type DuckSearchErrorKind = 'rate_limit' | 'timeout' | 'network' | 'server' | 'bad_request';

export class DuckSearchError extends Error {
  readonly kind: DuckSearchErrorKind;
  readonly status?: number;

  constructor(message: string, init: { kind: DuckSearchErrorKind; status?: number; cause?: unknown }) {
    super(message, init.cause !== undefined ? { cause: init.cause } : undefined);
    this.name = 'DuckSearchError';
    this.kind = init.kind;
    this.status = init.status;
  }
}

export interface DuckSearchOptions {
  maxResults?: number;
  timeoutMs?: number;
  userAgent?: string;
  fetchImpl?: typeof fetch;
  /** Endpoint bases in try-order; overridable for tests. */
  endpoints?: string[];
  /** Minimum gap between DDG requests, process-wide. Default 1000ms. */
  minIntervalMs?: number;
}

export const DUCK_SEARCH_ENDPOINTS = [
  'https://html.duckduckgo.com/html/',
  'https://lite.duckduckgo.com/lite/',
] as const;

export const DUCK_SEARCH_TOOL_NAME = 'duckduckgo_search';

/* -------------------------------------------------------------- parsing */

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, code: string) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&nbsp;/g, ' ');
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/** DDG wraps result links as //duckduckgo.com/l/?uddg=<encoded>&rut=... */
function unwrapUrl(rawHref: string): string {
  const href = decodeEntities(rawHref);
  const wrapped = /[?&]uddg=([^&]+)/.exec(href)?.[1];
  if (wrapped) {
    try {
      return decodeURIComponent(wrapped);
    } catch {
      return wrapped;
    }
  }
  return href.startsWith('//') ? `https:${href}` : href;
}

/**
 * Parse a DDG html/lite results page. Both markups are handled:
 *   html: <a class="result__a" href="...">title</a> + result__snippet
 *   lite: <a href="..." class='result-link'>title</a> + result-snippet
 * Tolerant by design: unknown markup degrades to [].
 */
export function parseDuckDuckGoResults(html: string, maxResults = 5): DuckSearchResult[] {
  const results: DuckSearchResult[] = [];
  const seen = new Set<string>();
  const anchorPattern =
    /<a\b[^>]*(?:class=["'][^"']*(?:result__a|result-link)[^"']*["'][^>]*href=["']([^"']+)["']|href=["']([^"']+)["'][^>]*class=["'][^"']*(?:result__a|result-link)[^"']*["'])[^>]*>([\s\S]*?)<\/a>/g;
  const snippetPattern =
    /class=["'][^"']*(?:result__snippet|result-snippet)[^"']*["'][^>]*>([\s\S]*?)(?:<\/a>|<\/td>)/;

  let match: RegExpExecArray | null;
  while ((match = anchorPattern.exec(html)) !== null && results.length < maxResults) {
    const url = unwrapUrl(match[1] ?? match[2] ?? '');
    const title = stripTags(match[3] ?? '');
    if (!title || !/^https?:\/\//.test(url) || seen.has(url)) continue;
    seen.add(url);
    const after = html.slice(match.index, match.index + 4000);
    const snippet = stripTags(after.match(snippetPattern)?.[1] ?? '').slice(0, 300);
    results.push({ title, snippet, url, source: 'duckduckgo' });
  }
  return results;
}

/** True when DDG served its anti-bot anomaly/challenge page instead. */
export function isDuckDuckGoChallenge(html: string): boolean {
  return html.includes('anomaly-modal') || html.includes('anomaly.js') || /challenge.*duckduckgo/i.test(html.slice(0, 2000)) && html.includes('anomaly');
}

/* --------------------------------------------------------------- search */

// Serial queue + pacing: a free endpoint must not be bursted by many bots.
let queueTail: Promise<unknown> = Promise.resolve();
let lastRequestAt = 0;
function enqueueSerial<T>(task: () => Promise<T>): Promise<T> {
  const run = queueTail.then(task, task);
  queueTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Search DuckDuckGo. Resolves with up to maxResults results (possibly [] when
 * DDG genuinely has none); throws DuckSearchError on rate limit / challenge /
 * timeout / transport failure so callers can report it honestly.
 */
export async function searchDuckDuckGo(
  query: string,
  options: DuckSearchOptions = {},
): Promise<DuckSearchResult[]> {
  const trimmed = query.trim();
  if (!trimmed) {
    throw new DuckSearchError('duckduckgo search: empty query', { kind: 'bad_request' });
  }
  const maxResults = Math.min(10, Math.max(1, Math.trunc(options.maxResults ?? 5)));
  const timeoutMs = Math.max(1_000, Math.trunc(options.timeoutMs ?? 12_000));
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const endpoints = options.endpoints ?? [...DUCK_SEARCH_ENDPOINTS];
  const minIntervalMs = options.minIntervalMs ?? 1_000;

  return enqueueSerial(async () => {
    let rateLimited: DuckSearchError | undefined;
    let lastError: DuckSearchError | undefined;

    for (const endpoint of endpoints) {
      const wait = lastRequestAt + minIntervalMs - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      lastRequestAt = Date.now();

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchImpl(`${endpoint}?q=${encodeURIComponent(trimmed)}`, {
          method: 'GET',
          headers: {
            'User-Agent': options.userAgent ?? DUCK_DEFAULT_USER_AGENT,
            Referer: 'https://duckduckgo.com/',
            'Accept-Language': 'en-US,en;q=0.9',
          },
          signal: controller.signal,
        });
        const html = await res.text();
        if (res.status === 429 || res.status === 403 || isDuckDuckGoChallenge(html)) {
          rateLimited = new DuckSearchError(
            `duckduckgo search rate limited / challenged (HTTP ${res.status} from ${new URL(endpoint).host}); try again later`,
            { kind: 'rate_limit', status: res.status },
          );
          continue; // the lite endpoint may still answer; no retry loop
        }
        if (!res.ok) {
          lastError = new DuckSearchError(`duckduckgo search HTTP ${res.status} from ${new URL(endpoint).host}`, {
            kind: res.status >= 500 ? 'server' : 'network',
            status: res.status,
          });
          continue;
        }
        const results = parseDuckDuckGoResults(html, maxResults);
        if (results.length > 0) return results;
        // Parseable page with zero results: try the next endpoint, then
        // honestly return [] if every endpoint agrees there is nothing.
      } catch (error) {
        const aborted = error instanceof Error && error.name === 'AbortError';
        lastError = new DuckSearchError(
          aborted
            ? `duckduckgo search timed out after ${timeoutMs}ms`
            : `duckduckgo search network error: ${error instanceof Error ? error.message : String(error)}`,
          { kind: aborted ? 'timeout' : 'network', cause: error },
        );
      } finally {
        clearTimeout(timer);
      }
    }

    if (rateLimited && !lastError) throw rateLimited;
    if (lastError) throw lastError;
    if (rateLimited) throw rateLimited;
    return [];
  });
}

/* ------------------------------------------------------------ chat tool */

/**
 * The `duckduckgo_search` chat tool for tool-capable providers. Handler
 * errors propagate as DuckSearchError; executeToolCall turns them into the
 * JSON error string the model reads (kind included via message).
 */
export function createDuckDuckGoSearchTool(
  config: Record<string, unknown> = {},
  deps: { fetchImpl?: typeof fetch } = {},
): ChatTool {
  const cfgTimeout = typeof config.searchTimeoutMs === 'number' ? config.searchTimeoutMs : undefined;
  const cfgMax = typeof config.searchMaxResults === 'number' ? config.searchMaxResults : undefined;
  return {
    policyKey: `plugin:duck-provider:${DUCK_SEARCH_TOOL_NAME}`,
    definition: {
      type: 'function',
      function: {
        name: DUCK_SEARCH_TOOL_NAME,
        description:
          '用 DuckDuckGo 联网搜索（免 key）。当问题涉及最新信息、实时事件或你不确定的事实时使用，返回标题/链接/摘要。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '搜索关键词' },
            max_results: { type: 'number', description: '最多返回几条结果（1-10，默认 5）' },
          },
          required: ['query'],
        },
      },
    },
    handler: async (args) => {
      const query = String(args.query ?? '').trim();
      if (!query) return { error: 'duckduckgo_search: query is required' };
      const maxResults =
        typeof args.max_results === 'number' ? args.max_results : cfgMax;
      try {
        const results = await searchDuckDuckGo(query, {
          ...(maxResults !== undefined ? { maxResults } : {}),
          ...(cfgTimeout !== undefined ? { timeoutMs: cfgTimeout } : {}),
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        });
        return { query, source: 'duckduckgo', results };
      } catch (error) {
        if (error instanceof DuckSearchError) {
          return { error: error.message, kind: error.kind };
        }
        throw error;
      }
    },
  };
}

/** Plain-text rendering for the `ddg搜索` trigger reply. */
export function formatDuckSearchResults(query: string, results: DuckSearchResult[]): string {
  if (results.length === 0) return `🦆 没搜到「${query}」相关结果，换个词试试？`;
  const lines = results.map((result, index) => {
    const body = result.snippet ? `\n   ${result.snippet}` : '';
    return `${index + 1}. ${result.title}${body}\n   ${result.url}`;
  });
  return [`🦆 DuckDuckGo 搜索：${query}`, ...lines].join('\n');
}
