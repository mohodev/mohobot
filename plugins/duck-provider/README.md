# duck-provider

Adds the **`duck`** AI provider to moa: the free models on
[duck.ai](https://duck.ai), with **no API key and no account**.

> **Personal / testing use only.** This uses the duck.ai web chat backend the
> way the duck.ai page itself does. Respect duck.ai's terms and rate limits:
> calls are serialised process-wide, a 429 is surfaced immediately instead of
> being retried, and the anti-bot challenge is re-solved at most 6 times.
> duck.ai may block datacenter IPs (`ERR_BN_LIMIT`) or reject the challenge
> (`ERR_CHALLENGE`) depending on egress reputation - that is duck.ai's call,
> and this provider reports it honestly instead of working around it harder.

```
plugins/duck-provider/
  plugin.json        manifest + tunables (defaultModel, timeoutMs, ...)
  index.ts           registers the factory as `duck` (needsKey: () => false)
  provider.ts        DuckProvider implements AIProvider
  search.ts          DuckDuckGo search + duckduckgo_search chat tool
  provider.test.ts   vitest, injected fetch + solver, no network
  tsconfig.json      the root tsconfig excludes plugins/ - this type-checks it
  vitest.config.ts   the root vitest config globs src/ only - this runs these tests
```

`jsdom` is a production dependency (dynamic import in the challenge solver);
if it is missing, `chat()` fails with a clear `AIError` telling you to run
`npm install`.

## Enable it

Bot yaml / `data/provider.yaml`:

```yaml
ai:
  provider: duck
  model: gpt-6-luna
```

Or from the dashboard: create a provider source with provider `duck`,
api_base `https://duck.ai`, any placeholder key (duck needs none and the
value is never sent - the dashboard projection just requires the field),
add a model entry (e.g. `gpt-6-luna`), and set it as the default provider.
The config loader projects a `duck` source onto this plugin instead of
`openai-compatible`.

`needsKey: () => false` in `index.ts` is load-bearing: without it the
framework would treat a keyless provider as unusable and degrade to mock.

## Models (free, measured 2026-12-19)

```
gpt-6-luna            <- default
gpt-5.4-mini
claude-haiku-5-5
mistral-small-2603
tinfoil/gpt-oss-120b  (reasoningEffort: low; others use none)
tinfoil/gemma4-31b
```

An unknown model fails fast with `AIError kind: bad_request` listing these.

## Configuration precedence

Highest wins:

1. `ai.options.<key>` in the bot yaml (passthrough block - always explicit)
2. `ai.model`, when it differs from the framework sentinel `gpt-4o-mini`
3. `plugin.json` -> `config.defaultModel`
4. built-in default `gpt-6-luna`

| key | plugin default | note |
|---|---|---|
| `defaultModel` | `gpt-6-luna` | `ai.model` / `ai.options.model` override |
| `timeoutMs` | `90000` | whole chat, including challenge retries |
| `stream` | `true` | real SSE deltas when `onDelta` is set |
| `maxChallengeAttempts` | `6` | 418 re-solve cap (clamped to 6) |
| `maxChars` | `16000` | conversation cap; earliest history truncated with a note |
| `userAgent` | Chrome 131 Linux | must stay consistent with the challenge solve |
| `baseUrl` | `https://duck.ai` | `ai.baseUrl` honoured only if it is duck.ai |

## How it works

1. `GET https://duck.ai/` - scrape `data-version-tag`/`data-version-sha`,
   cache `x-fe-version: <tag>-<sha>` (best-effort; omitted on failure).
2. `GET /duckchat/v1/status` (`x-vqd-accept: 1`) - response header
   `x-vqd-hash-1` is a base64 JS challenge. A 418 chat response carries **no**
   fresh challenge, so every retry re-runs this step.
3. Solve the challenge in jsdom (`pretendToBeVisual`, patched layout
   metrics + navigator profile, `#jsa` iframe,
   `window.__DDG_BE_VERSION__`/`__DDG_FE_CHAT_HASH__`,
   `client_hashes[0]` forced to the request UA, each client hash sha256
   base64, meta origin/stack/duration). Base64 JSON -> `X-Vqd-Hash-1` header.
4. `POST /duckchat/v1/chat` with `x-fe-signals` and the wire messages:
   user `{role, content:[{type:'text',text}]}`,
   assistant `{role, content:'', parts:[{type:'text',text}]}`; system text
   folds into the first user message. SSE `data:` frames: assistant
   `message` text is concatenated (and streamed via `onDelta`);
   `[DONE]`/`[PING]`/`[CHAT_TITLE...]` and reasoning/ui frames are skipped.

## Errors

Only `AIError` escapes `chat()`:

| upstream | kind | retry behaviour |
|---|---|---|
| 418 `ERR_CHALLENGE` | `auth` after cap | fresh challenge, max 6 serial attempts |
| 418 `ERR_BN_LIMIT` | `rate_limit` | IP-level limit; reported, not hammered |
| 429 `ERR_RATE_LIMIT` | `rate_limit` | surfaced immediately, no blind retry |
| 404 / unknown model | `bad_request` | lists available models |
| timeout / caller abort | `timeout` / `aborted` | |
| network / 5xx / empty stream | `network` / `server` | `retryable: true` for the caller |

`health()` probes the status endpoint (reachable + challenge issued); it
cannot prove a chat will pass the challenge from this IP.

## Tests

```bash
npx tsc -p plugins/duck-provider/tsconfig.json
npx vitest run --config plugins/duck-provider/vitest.config.ts
```

## DuckDuckGo web search

The plugin also adds keyless DuckDuckGo search (`search.ts`), result shape
aligned with the existing `search` plugin (`{title, snippet, url,
source: 'duckduckgo'}`):

- **Chat tool `duckduckgo_search`** - registered via the new
  `ctx.registerChatTool()` plugin capability; the runtime syncs plugin tools
  into the live `ChatToolRegistry` (policy key
  `plugin:duck-provider:duckduckgo_search`, so dashboard tools governance can
  disable it). Offered to tool-capable providers when `ai.tools` is enabled.
  Note the `duck` provider itself cannot call tools (duck.ai chat is
  text-only here), so pair it with e.g. kilo for model-driven search.
- **`ddg搜索 <关键词>` / `duck搜索 <关键词>`** trigger and **`!ddg <关键词>`**
  command - direct search reply that works with any provider, including
  duck. (Plain `搜索 <关键词>` still belongs to the existing search plugin:
  Anysearch -> DuckDuckGo -> Wikipedia.)

Endpoints, measured 2026-12-19: `html.duckduckgo.com/html/?q=` primary,
`lite.duckduckgo.com/lite/?q=` fallback when HTML is challenged/empty.
Searches are serialised with a 1s minimum interval; challenge/429 on both
endpoints throws an honest `rate_limit` error, timeouts map to `timeout`.
Config: `searchMaxResults` (5), `searchTimeoutMs` (12000) in plugin.json.
