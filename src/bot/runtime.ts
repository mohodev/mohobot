/**
 * BotRuntime - one self-contained bot instance.
 *
 * Owns its gateway, provider, sessions, plugins and pipeline. Registered with
 * the Supervisor as a Managed component, so a crash here restarts only THIS
 * bot; sibling bots and the runtime keep going.
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { GlobalConfig, ResolvedBotConfig } from '../config/schema.js';
import type { EventBus } from '../core/event.js';
import type { Logger } from '../core/logger.js';
import type { TaskManager } from '../core/task-manager.js';
import type { ComponentState, Managed, MohoMessage, OutboundMessage } from '../core/types.js';
import type { Registries } from '../core/registries.js';
import { createProvider } from '../ai/index.js';
import type { AIProvider } from '../ai/types.js';
import { MultiProviderRouter } from '../ai/multi-router.js';
import { HealthCoordinator, type HealthSnapshot } from '../ai/health-coordinator.js';
import { createGateway } from '../platform/index.js';
import type { Gateway, GatewayStatus } from '../platform/types.js';
import { SessionManager } from '../session/manager.js';
import { createProviderSummarizer, isOfflineProvider } from '../session/summarizer.js';
import { MaritimeChatUnavailableError } from '../admin/maritime.js';
import { ProfileReflectionWorker } from '../memory/profile-reflection.js';
import { PluginManager } from '../plugins/manager.js';
import { sharedViewActions } from '../plugins/view-actions.js';
import { resolveDataDir } from '../core/data-dir.js';
import { MessagePipeline, type PipelineRunOptions, type PipelineRunOutcome, type PipelineStats } from '../pipeline/pipeline.js';
import { PersonaAbService } from '../pipeline/persona-ab.js';
import { BroadcastManager } from '../admin/broadcast.js';
import { UsageRecorder, UsageRecordingProvider } from '../ai/usage.js';
import { SongStore } from '../songs/database.js';
import { formatSongBlock, matchSong } from '../songs/matcher.js';
import { DEFAULT_VCPEDIA_CONFIG, syncVcpedia } from '../songs/vcpedia.js';
import { ChatToolRegistry } from '../ai/tools.js';
import { workspaceChatTools } from '../ai/workspace-tools.js';
import { syncMcpTools } from '../ai/mcp-tools.js';
import { PublicRelationshipStore } from '../pipeline/public-relationships.js';
import { BanStore } from '../pipeline/ban-store.js';
import { EmotionManager } from '../emotion/manager.js';
import { scopeStorage } from '../storage/index.js';
import type { MemoryAdapter, Storage } from '../storage/types.js';
import { WorldStore } from '../admin/world.js';
import { MessageSync } from '../session/message-sync.js';
import { ThreadLifecycleStore } from '../session/thread-lifecycle.js';
import { SafeMediaDownloader } from '../media/downloader.js';
import { VisionRouter } from '../media/vision.js';
import { MediaRuntime } from '../media/runtime.js';
import { OpenAICompatibleOcrProvider, OpenAICompatibleVisionProvider } from '../media/openai-compatible.js';
import { ContextArchiver } from '../context-archiver/index.js';
import { MemoryDeletionCoordinator } from '../memory/deletion-coordinator.js';
import { ExpressionDeletionSink } from '../memory/expression-deletion-sink.js';
import { SemanticDeletionSink } from '../memory/semantic-deletion-sink.js';
import { SqliteTalkGovernorStateStore } from '../pipeline/talk-governor-sqlite-store.js';
import { SessionPolicyResolver } from '../pipeline/session-policy.js';
import {
  ToolCommandPolicyResolver,
  type ToolCommandPolicy,
} from '../pipeline/tool-command-policy.js';
import { JargonMemory } from '../memory/jargon-memory.js';
import { rebaseDataPath } from '../core/data-dir.js';
import { KnowledgeBaseStore } from '../knowledge/store.js';
import { loadConfiguredProviders, resolveCapabilityEndpoint, resolveChatSelection } from '../ai/configured-providers.js';
import { OpenAICompatibleProvider } from '../ai/openai-compatible.js';
import { AIConfigSchema } from '../config/schema.js';
import { OpenAIRerankProvider } from '../ai/rerank.js';
import {
  resolveEmbeddingProvider,
  searchKnowledgeHybrid,
  type ResolvedEmbeddingProvider,
} from '../knowledge/embedding.js';
import { KnowledgeVectorStore } from '../knowledge/vector-store.js';
import type { KnowledgeVectorSearch } from '../knowledge/retrieve.js';
import { DecisionProvider, decisionFlavorFor } from '../ai/decision.js';
import type { PlannerDecisionBridge } from '../pipeline/message-planner.js';
import { SkillsStore } from '../skills/store.js';
import { SkillScriptExecutor, skillScriptChatTool } from '../skills/executor.js';
import { LaneProvider } from '../ai/lane-provider.js';

export interface BotRuntimeDeps {
  config: ResolvedBotConfig;
  global: GlobalConfig;
  rootDir: string;
  /**
   * DATA_DIR for mutable state; uploaded plugins are scanned from
   * `<dataDir>/plugins-installed`. Absent = MOHO_DATA_DIR env, then
   * `<rootDir>/data` (core/data-dir.ts).
   */
  dataDir?: string;
  events: EventBus;
  logger: Logger;
  tasks: TaskManager;
  storage?: Storage;
  /** Extension registries. Defaults to the process-wide ones. */
  registries: Registries;
  /** Shared MCP manager; when present its tools are bridged into the reply path. */
  mcp?: import('../mcp/manager.js').McpManager;
}

export interface BotSnapshot {
  id: string;
  name: string;
  running: boolean;
  adapter: string;
  model: string;
  provider: string;
  gateway: GatewayStatus;
  sessions: number;
  plugins: { id: string; state: string; errors: number; source?: string }[];
  pipeline: PipelineStats;
  /**
   * Supervisor lifecycle state, overlaid by the host when it serves
   * snapshots to the admin plane (absent in bare BotRuntime snapshots).
   * A bot that failed to start reports 'crashed' here instead of merely
   * running=false, so the dashboard can tell "crashed" from "stopped".
   */
  state?: ComponentState;
  /** Last start/crash error (secret-scrubbed by the host), when crashed. */
  lastError?: string;
  /** Supervisor restart count, overlaid by the host. */
  restarts?: number;
  modelHealth?: HealthSnapshot;
  usage?: UsageRecorder;
}

export class BotRuntime implements Managed {
  readonly name: string;
  readonly #deps: BotRuntimeDeps;
  readonly #logger: Logger;
  #config: ResolvedBotConfig;

  #gateway?: Gateway;
  #provider?: AIProvider;
  #emotion?: EmotionManager;
  #usage?: UsageRecorder;
  #broadcast?: BroadcastManager;
  #songStore?: SongStore;
  #songSyncing = false;
  #sessions?: SessionManager;
  #plugins?: PluginManager;
  #pipeline?: MessagePipeline;
  /** Live chat-tool registry handed to the pipeline; MCP tools sync into it. */
  #chatTools?: ChatToolRegistry;
  #mcpToolNames: string[] = [];
  /** Names of plugin-registered chat tools currently synced into #chatTools. */
  #pluginToolNames: string[] = [];
  #archiver?: ContextArchiver;
  #deletionCoordinator?: MemoryDeletionCoordinator;
  #unsubscribe: Array<() => void> = [];
  /** Reply collectors for Maritime contract turns, keyed by channel id. */
  readonly #maritimeCollectors = new Map<string, string[]>();
  #sweepTaskId?: string;
  #worldTickTaskId?: string;
  #contextArchiveTaskId?: string;
  #emotionFlushTaskId?: string;
  #healthTaskId?: string;
  #health?: HealthCoordinator;
  #running = false;

  constructor(deps: BotRuntimeDeps) {
    this.#deps = deps;
    this.#config = deps.config;
    this.name = `bot:${deps.config.id}`;
    this.#logger = deps.logger.child({ bot: deps.config.id });
  }

  get id(): string {
    return this.#config.id;
  }

  get running(): boolean {
    return this.#running;
  }

  get pluginManager(): PluginManager | undefined {
    return this.#plugins;
  }

  get gateway(): Gateway | undefined {
    return this.#gateway;
  }

  async start(): Promise<void> {
    if (this.#running) return;
    const cfg = this.#config;
    this.#logger.info({ adapter: cfg.adapter, model: cfg.ai.model }, 'starting bot');

    // Long-term memory is an extension point: resolved from the registry so a
    // plugin can supply a vector/graph adapter with no change to this file.
    const memoryCfg = cfg.memory;
    let memory: MemoryAdapter | undefined;
    if (memoryCfg.enabled) {
      const factory = this.#deps.registries.memories.resolve(memoryCfg.adapter, 'null', this.#logger);
      try {
        memory = factory({
          botId: cfg.id,
          logger: this.#logger,
          storage: this.#deps.storage,
          options: memoryCfg.options,
          rootDir: this.#deps.rootDir,
          dataDir: this.#deps.dataDir,
        });
      } catch (error) {
        this.#logger.warn(
          { adapter: memoryCfg.adapter, err: String(error) },
          'memory adapter construction failed; continuing without long-term memory',
        );
      }
    }

    this.#sessions = new SessionManager({
      botId: cfg.id,
      config: cfg.session,
      storage: this.#deps.storage,
      logger: this.#logger,
      memory,
    });

    this.#gateway = createGateway(cfg, { events: this.#deps.events, logger: this.#logger, rootDir: this.#deps.rootDir, dataDir: this.#deps.dataDir, registries: this.#deps.registries });

    // Maritime contract turns reply into a collector instead of the
    // gateway; every other channel keeps the normal gateway path.
    const captureMaritime = (out: OutboundMessage): boolean => {
      const collector = this.#maritimeCollectors.get(out.channelId);
      if (!collector) return false;
      collector.push(out.content);
      return true;
    };
    const send = async (out: OutboundMessage): Promise<void> => {
      if (captureMaritime(out)) return;
      if (!this.#gateway) throw new Error('gateway not started');
      await this.#gateway.send(out);
    };
    const deliver = async (out: OutboundMessage) => {
      if (captureMaritime(out)) return { status: 'delivered' as const };
      if (!this.#gateway) throw new Error('gateway not started');
      return await this.#gateway.send(out);
    };

    if (this.#deps.global.plugins.enabled) {
      const configuredPluginDir = path.isAbsolute(this.#deps.global.plugins.dir)
        ? this.#deps.global.plugins.dir
        : path.join(this.#deps.rootDir, this.#deps.global.plugins.dir);
      // `node app.js` runs the compiled runtime. Its plugins must be compiled
      // too; development keeps loading the source tree through tsx.
      const pluginDir = process.env.MOHO_COMPILED === '1'
        ? path.join(this.#deps.rootDir, 'dist', 'plugins')
        : configuredPluginDir;
      this.#plugins = new PluginManager({
        dir: pluginDir,
        // Uploaded plugins (admin install) land here and load on bot
        // start / reload / enable; bundled ids shadow installed copies.
        installedDir: path.join(
          resolveDataDir({ dataDir: this.#deps.dataDir, rootDir: this.#deps.rootDir }),
          'plugins-installed',
        ),
        compiled: process.env.MOHO_COMPILED === '1',
        logger: this.#logger,
        events: this.#deps.events,
        hookTimeoutMs: this.#deps.global.plugins.hookTimeoutMs,
        maxErrors: this.#deps.global.plugins.maxErrors,
        allow: this.#deps.global.plugins.allow,
        deny: [...this.#deps.global.plugins.deny, ...cfg.disabledPlugins],
        storageFor: this.#deps.storage
          ? (pluginId) => scopeStorage(this.#deps.storage!, `plugin:${cfg.id}:${pluginId}`)
          : undefined,
        send,
        botConfig: cfg,
        registries: this.#deps.registries,
        pipelineHandle: {
          handle: async (message) => { await this.#pipeline?.handle(message); },
          traces: () => this.#pipeline?.traces() ?? [],
        },
        sessions: this.#sessions,
        getProvider: () => this.#provider,
        // Hot load/unload/disable re-syncs plugin chat tools into the live
        // registry; during loadAll #chatTools does not exist yet and the
        // initial sync below picks them up.
        onChatToolsChanged: () => this.#syncPluginChatTools(),
      });
      // View instances/receipts persist in the shared KV storage so
      // cards survive restarts (handler registry stays process-local).
      sharedViewActions.attachStorage(this.#deps.storage);
      // A broken plugin directory must not stop the bot from booting.
      // Plugins register their AI providers / gateways here, so this MUST run
      // before createProvider() below - otherwise a plugin-supplied provider
      // named in ai.provider would be unknown at resolution time.
      await this.#plugins.loadAll();
    }

    // Resolve the AI provider AFTER plugins have loaded, so a provider a
    // plugin registered (e.g. kilo) is selectable via ai.provider. Built-in
    // providers and extensions/*.ts are already registered by this point.
    const resolved = createProvider(cfg.ai, {
      logger: this.#logger,
      events: this.#deps.events,
      botId: cfg.id,
    });
    // Token accounting wraps the resolved provider (router included: usage is
    // recorded per call whatever the route). Never throws, never blocks.
    this.#usage = this.#deps.storage
      ? new UsageRecorder({ storage: this.#deps.storage, logger: this.#logger })
      : undefined;
    const recorded = this.#usage
      ? new UsageRecordingProvider(resolved, { recorder: this.#usage, botId: cfg.id })
      : resolved;
    this.#provider = new LaneProvider(recorded, cfg.ai.options.taskLanes, () => this.snapshot() ? [this.snapshot()] : []);
    // The summarizer needs the live provider, which is built after sessions
    // (plugins load in between). Offline/mock providers yield no summarizer, so
    // sessions then keep the legacy hard trim instead of storing canned text.
    if (this.#sessions && cfg.session.contextSummary.enabled) {
      const summarizer = createProviderSummarizer(this.#provider, { timeoutMs: cfg.ai.timeoutMs, logger: this.#logger });
      this.#sessions.setSummarizer(summarizer);
      this.#logger.info({ active: summarizer !== undefined }, 'context summary compaction');
    }
    if (resolved instanceof MultiProviderRouter) {
      this.#health = new HealthCoordinator({ router: resolved, logger: this.#logger });
      this.#healthTaskId = this.#health.start(this.#deps.tasks);
    }

    let media: MediaRuntime | undefined;
    if (cfg.media.enabled && (cfg.media.vision.enabled || cfg.media.ocr.enabled)) {
      const vision = cfg.media.vision.enabled ? new OpenAICompatibleVisionProvider(cfg.media.vision) : undefined;
      const ocr = cfg.media.ocr.enabled ? new OpenAICompatibleOcrProvider(cfg.media.ocr) : undefined;
      media = new MediaRuntime({
        downloader: new SafeMediaDownloader({ maxBytes: cfg.media.maxFileBytes, hostAllowlist: cfg.media.hostAllowlist }),
        vision: new VisionRouter({ vision, ocr, maxVisionBytes: cfg.media.maxFileBytes, maxOcrBytes: cfg.media.maxFileBytes, cacheTtlMs: cfg.media.cacheTtlMs }),
        maxAttachments: cfg.media.maxAttachments,
        maxTotalBytes: cfg.media.maxTotalBytes,
        concurrency: cfg.media.concurrency,
        cacheTtlMs: cfg.media.cacheTtlMs,
      });
    }

    const reflection = this.#deps.storage ? new ProfileReflectionWorker(this.#deps.storage, this.#logger) : undefined;
    const publicRelationships = await PublicRelationshipStore.load(this.#deps.rootDir, cfg.id, { dataDir: this.#deps.dataDir });
    // Relationship tracking (favor/intimacy/mood). Off unless the bot enables
    // it, and it owns its own debounced JSON store under data/emotion/<botId>.
    const emotion = cfg.emotion.enabled
      ? new EmotionManager({
        rootDir: this.#deps.rootDir,
        dataDir: this.#deps.dataDir,
        botId: cfg.id,
        logger: this.#logger,
        config: {
          enabled: true,
          analysisRoundCooldown: cfg.emotion.analysisRoundCooldown,
          minIntervalMs: cfg.emotion.minIntervalMs,
          forceUpdateInterval: cfg.emotion.forceUpdateInterval,
          keywordThreshold: cfg.emotion.keywordThreshold,
          significanceThreshold: cfg.emotion.significanceThreshold,
          smartUpdate: cfg.emotion.smartUpdate,
          analysisTimeoutMs: cfg.emotion.analysisTimeoutMs,
          maxConcurrent: cfg.emotion.maxConcurrent,
          favorMin: cfg.emotion.favorMin,
          favorMax: cfg.emotion.favorMax,
          intimacyMin: cfg.emotion.intimacyMin,
          intimacyMax: cfg.emotion.intimacyMax,
        },
        chat: async (prompt, model) => {
          const provider = this.#provider;
          if (!provider) return null;
          const response = await provider.chat([{ role: 'user', content: prompt }], {
            task: 'admin',
            temperature: 0.3,
            stream: false,
            ...(model ? { model } : {}),
          });
          return response.content;
        },
      })
      : undefined;
    this.#emotion = emotion;
    // Song library (VCPedia). Index loads at boot when enabled; matching is
    // pure CPU over the in-memory index, so per-turn cost is negligible.
    let songStore: SongStore | undefined;
    if (cfg.songs.enabled && this.#deps.storage) {
      songStore = new SongStore({ storage: this.#deps.storage, logger: this.#logger });
      const indexed = await songStore.reload().catch((error) => {
        this.#logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'song index load failed');
        return 0;
      });
      this.#logger.info({ songs: indexed }, 'song library ready');
    }
    this.#songStore = songStore;
    // Guild broadcast (preview -> confirm). All gateway calls happen lazily
    // inside command handling, so construction order vs gateway start is free.
    const broadcast = new BroadcastManager({
      botName: cfg.name,
      logger: this.#logger,
      listGuilds: async () => (await this.#gateway?.listGuilds?.().catch(() => undefined)) ?? [],
      resolveChannel: async (guildId: string) => {
        const inventory = await this.#gateway?.guildInventory?.(guildId).catch(() => undefined);
        const text = (inventory?.channels ?? [])
          .filter((channel) => channel.kind === 'text')
          .sort((a, b) => a.position - b.position);
        const first = text[0];
        return first ? { id: first.id, name: first.name } : null;
      },
      send: async (channelId: string, content: string) => {
        try {
          await this.#gateway?.send({ channelId, content, suppressMentions: true });
          return true;
        } catch {
          return false;
        }
      },
      announce: async (content: string) => {
        try {
          const logChannelId = cfg.discord.logChannelId;
          if (logChannelId && this.#gateway) {
            await this.#gateway.send({ channelId: logChannelId, content, suppressMentions: true });
          }
        } catch {
          /* ops surface is best effort */
        }
      },
    });
    this.#broadcast = broadcast;
    // Persona A/B evaluation (prompt beta testing). Off unless the bot enables
    // it; the store lives under data/persona-ab/<botId> and every mutation is
    // an atomic file write, so no flush task is needed.
    const personaAb = cfg.personaAb.enabled
      ? new PersonaAbService({
        rootDir: this.#deps.rootDir,
        dataDir: this.#deps.dataDir,
        botId: cfg.id,
        config: {
          enabled: true,
          baselinePromptFile: cfg.personaAb.baselinePromptFile,
          testPromptFile: cfg.personaAb.testPromptFile,
          probability: cfg.personaAb.probability,
          cooldownSeconds: cfg.personaAb.cooldownSeconds,
          pendingSeconds: cfg.personaAb.pendingSeconds,
        },
        loadPrompt: async (file) => {
          // `data/...` prompt paths rebase onto DATA_DIR (user prompts live
          // on the volume); other relative paths stay APP_ROOT-relative.
          const text = await fs.readFile(rebaseDataPath(file, { rootDir: this.#deps.rootDir, dataDir: this.#deps.dataDir }), 'utf8');
          if (!text.trim()) throw new Error(`persona prompt file is empty: ${file}`);
          return text;
        },
        // Fallback sender; the pipeline overrides it per evaluation so the
        // card lands in the DM channel being answered.
        send: async () => false,
      })
      : undefined;
    if (personaAb) {
      const repaired = await personaAb.recover().catch((error) => {
        this.#logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'persona-ab recovery failed');
        return 0;
      });
      if (repaired > 0) this.#logger.info({ repaired }, 'persona-ab interrupted evaluations repaired');
    }
    this.#archiver = new ContextArchiver({
      rootDir: this.#deps.rootDir,
      dataDir: this.#deps.dataDir,
      logger: this.#logger,
      maxTurnsPerFile: 40,
      archiveAgeHours: 24,
      compressArchived: true,
    });
    // Deletion coordinator: bridges message deletions → long-term memory sinks.
    // Uses the bot's storage for persistent idempotency markers.
    const deletionCoordinator = new MemoryDeletionCoordinator({
      storage: this.#deps.storage,
      logger: this.#logger,
    });
    if (this.#deps.storage) {
      // Expression Memory sink: tombstones expression records whose source
      // message was deleted. Only meaningful when expression memory is enabled
      // (the storage prefix scan is cheap even if no records exist).
      deletionCoordinator.register(new ExpressionDeletionSink({
        storage: this.#deps.storage,
        logger: this.#logger,
      }));
      deletionCoordinator.register(new SemanticDeletionSink({ storage: this.#deps.storage, logger: this.#logger }));
    }
    this.#deletionCoordinator = deletionCoordinator;
    // LLM function/tool-calling registry. Tools are offered to the model in the
    // reply path only when cfg.ai.tools.enabled (default off); the registry is
    // otherwise inert. Built-in: song-library lookup (port of upstream
    // song_tools), backed by the existing song store.
    const chatTools = new ChatToolRegistry();
    if (songStore) {
      const store = songStore;
      chatTools.register({
        policyKey: 'builtin:search_song',
        definition: {
          type: 'function',
          function: {
            name: 'search_song',
            description: '查询虚拟歌手歌曲库，按歌名或关键词返回歌曲信息（歌名/P主/歌词片段等）。当用户问起某首歌、想点歌或要歌词时使用。',
            parameters: { type: 'object', properties: { query: { type: 'string', description: '歌名或搜索关键词' } }, required: ['query'] },
          },
        },
        handler: async (args) => {
          const query = String(args.query ?? '').trim();
          if (!query) return { found: false };
          const hit = matchSong(query, store.index(), { minNameLength: 1 });
          if (!hit) return { found: false };
          const detail = await store.get(hit.name);
          return detail ? { found: true, info: formatSongBlock(detail) } : { found: false };
        },
      });
    }
    // Workspace file tools: registered always but only offered to a
    // run carrying a managed workspace (webchat session in a project);
    // gateway and project-less runs never see them.
    for (const tool of workspaceChatTools()) chatTools.register(tool);
    // Skill packs share the admin plane's <DATA_DIR>/skills directory, so
    // packs installed/enabled in the dashboard are the ones summarized in
    // chat context. Constructed only when opted in (config.skills.enabled,
    // default off). The run_skill_script tool is registered only when
    // config.skills.scripts.enabled is also on (default off); the executor
    // still enforces the per-skill scripts_enabled opt-in on every call
    // (see src/skills/executor.ts for the permission/trust model).
    const skills = cfg.skills.enabled
      ? SkillsStore.forDataDir(resolveDataDir({ dataDir: this.#deps.dataDir, rootDir: this.#deps.rootDir }))
      : undefined;
    if (skills && cfg.skills.scripts.enabled) {
      chatTools.register(skillScriptChatTool(
        new SkillScriptExecutor(skills, { timeoutMs: cfg.skills.scripts.timeoutMs }),
      ));
      this.#logger.info(
        { timeoutMs: cfg.skills.scripts.timeoutMs },
        'skill script execution enabled (per-skill scripts_enabled still required)',
      );
    }
    // Bridge configured MCP servers' tools into the same registry; each call is
    // attributed to a low-privilege role and still passes the MCP permission
    // gate + audit (src/ai/mcp-tools.ts).
    this.#chatTools = chatTools;
    if (this.#deps.mcp) {
      const synced = syncMcpTools(chatTools, this.#deps.mcp, this.#mcpToolNames, { logger: this.#logger });
      this.#mcpToolNames = synced.names;
      if (synced.added > 0) this.#logger.info({ bridged: synced.added }, 'mcp tools bridged into reply path');
    }
    // Commands/tools governance: disabled chat tools are removed from the
    // registry before the first reply; permission levels stamped on.
    if (this.#deps.storage) {
      const policy = await new ToolCommandPolicyResolver(this.#deps.storage).load();
      const applied = chatTools.applyPolicy(policy.tools);
      if (applied.disabled.length > 0) {
        this.#logger.info({ disabled: applied.disabled }, 'chat tools disabled by commands/tools policy');
      }
    }
    // Plugin-registered chat tools (e.g. duck-provider's duckduckgo_search).
    // Registered after the policy load; ChatToolRegistry.register consults
    // the stored policy, so a disabled plugin tool lands in the stash.
    this.#syncPluginChatTools();
    let talkGovernorStore: SqliteTalkGovernorStateStore | undefined;
    if (this.#deps.storage) {
      talkGovernorStore = new SqliteTalkGovernorStateStore(this.#deps.storage);
      await talkGovernorStore.init();
    }
    const jargonMemory = this.#deps.storage && cfg.jargonMemory.enabled ? new JargonMemory({ storage: this.#deps.storage, logger: this.#logger }) : undefined;
    // Knowledge retrieval shares the admin plane's storage (same key space as
    // the admin KnowledgeBaseStore), so bases/bindings created in the admin UI
    // are the ones searched here. Default on, but only bound bases are
    // searched, so an unbound bot retrieves nothing.
    const knowledge = this.#deps.storage && cfg.knowledge.enabled ? new KnowledgeBaseStore(this.#deps.storage) : undefined;
    // Optional rerank provider from <DATA_DIR>/config.json (providers
    // domain): first enabled rerank entry reorders knowledge chunks.
    // Resolved lazily with a short cache so adding/changing a rerank
    // provider hot-applies without a bot restart; absent/unresolvable
    // (e.g. key env unset) throws into retrieve(), which keeps keyword
    // order and logs — never silently pretended.
    let knowledgeReranker: { rerank: OpenAIRerankProvider['rerank'] } | undefined;
    if (knowledge) {
      let cache: { at: number; provider?: OpenAIRerankProvider; error?: string } | undefined;
      knowledgeReranker = {
        rerank: async (input) => {
          if (!cache || Date.now() - cache.at > 30_000) {
            try {
              const store = await loadConfiguredProviders({ rootDir: this.#deps.rootDir, dataDir: this.#deps.dataDir });
              const endpoint = resolveCapabilityEndpoint(store, 'rerank');
              cache = {
                at: Date.now(),
                provider: new OpenAIRerankProvider(
                  { baseUrl: endpoint.apiBase, apiKey: endpoint.apiKey, model: endpoint.model, timeoutMs: endpoint.timeoutMs },
                  this.#logger,
                ),
              };
            } catch (error) {
              cache = { at: Date.now(), error: error instanceof Error ? error.message : String(error) };
            }
          }
          if (!cache.provider) throw new Error(cache.error ?? 'no rerank provider configured');
          return cache.provider.rerank(input);
        },
      };
    }
    // Optional embedding vector search from <DATA_DIR>/config.json
    // (providers domain): the base's embedding_provider_id, else the
    // capability default, else the first enabled embedding entry.
    // Resolved lazily with the same short cache as rerank so provider
    // changes hot-apply; absent/unresolvable or no stored vectors throws
    // into retrieve(), which keeps keyword order and logs - never
    // silently pretended. Chat turns never index (backfill is an admin
    // upload/retrieve action); they only compare persisted vectors.
    let knowledgeVectorSearch: KnowledgeVectorSearch | undefined;
    if (knowledge) {
      const knowledgeStore = knowledge;
      let vectors: KnowledgeVectorStore | undefined;
      const cacheByBase = new Map<
        string,
        { at: number; resolved?: ResolvedEmbeddingProvider; error?: string }
      >();
      knowledgeVectorSearch = {
        search: async (baseId, query, limit) => {
          const base = await knowledgeStore.get(baseId);
          const cacheKey = base?.embeddingProviderId ?? '';
          let cache = cacheByBase.get(cacheKey);
          if (!cache || Date.now() - cache.at > 30_000) {
            try {
              cache = {
                at: Date.now(),
                resolved: await resolveEmbeddingProvider({
                  rootDir: this.#deps.rootDir,
                  dataDir: this.#deps.dataDir,
                  providerId: base?.embeddingProviderId,
                  logger: this.#logger,
                }),
              };
            } catch (error) {
              cache = {
                at: Date.now(),
                error: error instanceof Error ? error.message : String(error),
              };
            }
            cacheByBase.set(cacheKey, cache);
          }
          if (!cache.resolved) {
            throw new Error(cache.error ?? 'no embedding provider configured');
          }
          vectors ??= KnowledgeVectorStore.forDataDir({
            rootDir: this.#deps.rootDir,
            dataDir: this.#deps.dataDir,
          });
          const result = await searchKnowledgeHybrid({
            store: knowledgeStore,
            vectors,
            resolved: cache.resolved,
            baseId,
            query,
            limit,
            backfill: false,
          });
          if (result.mode !== 'hybrid') {
            throw new Error(result.degradedReason ?? 'embedding search unavailable');
          }
          return result.hits
            .filter((hit) => hit.vectorScore !== null)
            .map((hit) => ({
              documentId: hit.documentId,
              chunkId: hit.chunkId,
              index: hit.index,
              text: hit.text,
              score: hit.score,
              vectorScore: hit.vectorScore ?? undefined,
            }));
        },
      };
    }
    // Optional decision provider for the message planner, only when the
    // bot opted in (messagePlanner.enabled + useDecisionProvider).
    // Resolved lazily with a short cache like rerank above so adding or
    // changing a decision provider hot-applies; absent/unresolvable
    // throws into the planner, which logs and falls back to the
    // chat-provider planner — never a silent behavior change.
    let plannerDecision: PlannerDecisionBridge | undefined;
    if (cfg.messagePlanner.enabled && cfg.messagePlanner.useDecisionProvider) {
      let cache: { at: number; provider?: DecisionProvider; providerId?: string; model?: string; error?: string } | undefined;
      plannerDecision = {
        shouldReply: async (input) => {
          if (!cache || Date.now() - cache.at > 30_000) {
            try {
              const store = await loadConfiguredProviders({ rootDir: this.#deps.rootDir, dataDir: this.#deps.dataDir });
              const endpoint = resolveCapabilityEndpoint(store, 'decision', cfg.messagePlanner.decisionProviderId);
              cache = {
                at: Date.now(),
                providerId: endpoint.providerId,
                model: endpoint.model,
                provider: new DecisionProvider(
                  {
                    baseUrl: endpoint.apiBase,
                    apiKey: endpoint.apiKey,
                    model: endpoint.model,
                    flavor: decisionFlavorFor(endpoint.legacyType, endpoint.apiBase),
                    timeoutMs: endpoint.timeoutMs,
                    maxConcurrency: endpoint.maxConcurrency,
                    customHeaders: endpoint.customHeaders,
                  },
                  this.#logger,
                ),
              };
            } catch (error) {
              cache = { at: Date.now(), error: error instanceof Error ? error.message : String(error) };
            }
          }
          if (!cache.provider) throw new Error(cache.error ?? 'no decision provider configured');
          const answers = await cache.provider.decide({
            state: input.state,
            timeoutMs: input.timeoutMs,
            signal: input.signal,
            questions: {
              should_reply: {
                type: 'noul',
                instructions:
                  'Should the AI character reply to the current message in this group chat? Reply-worthy: substantive content, a question, an invitation to interact, something needing a response. Not reply-worthy: pure emoji/sticker spam, meaningless repetition, self-talk needing no response, conversation unrelated to the AI character.',
                criteria: {
                  true: 'The current message is worth an AI reply',
                  false: 'The current message should be ignored',
                },
              },
            },
          });
          const answer = answers['should_reply'];
          if (!answer || answer.type !== 'noul') throw new Error('decision provider returned no noul answer');
          return { probability: answer.probability, providerId: cache.providerId!, model: cache.model! };
        },
      };
    }
    this.#pipeline = new MessagePipeline({
      config: cfg,
      provider: this.#provider,
      sessions: this.#sessions,
      storage: this.#deps.storage,
      stateRoot: this.#deps.rootDir,
      dataDir: this.#deps.dataDir,
      jargonMemory,
      knowledge,
      knowledgeReranker,
      knowledgeVectorSearch,
      plannerDecision,
      skills,
      plugins: this.#plugins,
      events: this.#deps.events,
      logger: this.#logger,
      send: deliver,
      media,
      publicRelationships,
      reflection,
      contextArchiver: this.#archiver,
      bans: BanStore.for(this.#deps.storage, this.#logger),
      // AstrBot session governance: config-routes / session rules /
      // session-groups resolved per message from the shared KV.
      sessionPolicy: this.#deps.storage
        ? (() => { const resolver = new SessionPolicyResolver(this.#deps.storage!); return (message: MohoMessage) => resolver.resolve(message); })()
        : undefined,
      // Per-session chat provider (PATCH /api/v1/sessions/provider):
      // whitelist-resolve against <DATA_DIR>/config.json like the webchat
      // selected_provider path, cached briefly per provider id.
      sessionChatProvider: (() => {
        const cache = new Map<string, { at: number; provider?: AIProvider; error?: string }>();
        return async (providerId: string): Promise<AIProvider | undefined> => {
          const hit = cache.get(providerId);
          if (hit && Date.now() - hit.at < 30_000) {
            if (hit.provider) return hit.provider;
            throw new Error(hit.error ?? 'session provider unavailable');
          }
          try {
            const store = await loadConfiguredProviders({ rootDir: this.#deps.rootDir, dataDir: this.#deps.dataDir });
            const endpoint = resolveChatSelection(store, { selectedProvider: providerId });
            const cfg = AIConfigSchema.parse({
              provider: 'openai-compatible', baseUrl: endpoint.apiBase,
              apiKey: endpoint.apiKey, model: endpoint.model,
              ...(endpoint.timeoutMs ? { timeoutMs: endpoint.timeoutMs } : {}),
            });
            const provider = new OpenAICompatibleProvider(cfg, {
              logger: this.#logger.child({ component: 'session-provider', providerId: endpoint.providerId, model: endpoint.model }),
            });
            cache.set(providerId, { at: Date.now(), provider });
            return provider;
          } catch (error) {
            cache.set(providerId, { at: Date.now(), error: error instanceof Error ? error.message : String(error) });
            throw error;
          }
        };
      })(),
      talkGovernorStore,
      typing: async (channelId) => {
        await this.#gateway?.typing(channelId);
      },
      emotion,
      personaAb,
      chatTools,
      usage: this.#usage ? {
        report: (days: number) => this.#usage!.report(cfg.id, days),
        sessionReport: (days: number) => this.#usage!.sessionReport(cfg.id, days),
      } : undefined,
      broadcast: {
        preview: (content: string, authorId: string) => broadcast.preview(content, authorId),
        confirm: () => broadcast.confirm(),
        cancel: () => broadcast.cancel(),
      },
      songs: songStore ? {
        match: async (text: string) => {
          try {
            const hit = matchSong(text, songStore!.index(), { minNameLength: cfg.songs.minNameLength });
            if (!hit) return undefined;
            const detail = await songStore!.get(hit.name);
            return detail ? formatSongBlock(detail) : undefined;
          } catch {
            return undefined;
          }
        },
        status: async () => {
          const stats = await songStore!.stats().catch(() => ({ totalSongs: 0, updatedAt: 0 }));
          return { songs: stats.totalSongs, updatedAt: stats.updatedAt, syncing: this.#songSyncing };
        },
        startSync: async (channelId: string) => {
          if (this.#songSyncing) return { accepted: false, message: '已有同步任务在运行，请等待完成后再试。' };
          if (!this.#gateway) return { accepted: false, message: '网关未就绪，稍后再试。' };
          this.#songSyncing = true;
          const gateway = this.#gateway;
          this.#deps.tasks.spawn(async () => {
            const started = Date.now();
            try {
              const result = await syncVcpedia(
                { ...DEFAULT_VCPEDIA_CONFIG },
                (detail) => songStore!.upsert(detail),
              );
              const indexed = await songStore!.reload().catch(() => 0);
              const elapsed = Math.round((Date.now() - started) / 1000);
              await gateway.send({
                channelId,
                content: `✅ 歌曲库同步完成（${elapsed}秒）：新增 ${result.added.length} 首，跳过 ${result.skipped}，失败 ${result.failed.length}，当前共 ${indexed} 首。`,
                suppressMentions: true,
              }).catch(() => {});
              this.#logger.info({ added: result.added.length, indexed }, 'song sync completed');
            } catch (error) {
              await gateway.send({
                channelId,
                content: `❌ 歌曲库同步失败：${error instanceof Error ? error.message : String(error)}`,
                suppressMentions: true,
              }).catch(() => {});
              this.#logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'song sync failed');
            } finally {
              this.#songSyncing = false;
            }
          }, { name: `${this.name}:song-sync`, timeoutMs: 3_600_000 });
          return { accepted: true, message: '🔄 歌曲库同步已开始（约需十几分钟），完成后会在这里通知。' };
        },
      } : undefined,
    });

    // Redacted operational summaries go to the configured private log channel.
    // Never include user text, prompts, model output, tokens, or credentials.
    const logChannelId = cfg.discord.logChannelId;
    const reportOperational = async (title: string, fields: Record<string, string | number | boolean | undefined>): Promise<void> => {
      if (!logChannelId || !this.#gateway) return;
      const detail = Object.entries(fields).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}: ${value}`).join(' · ');
      try { await this.#gateway.send({ channelId: logChannelId, content: `⚠️ ${title}${detail ? `\n${detail}` : ''}`, suppressMentions: true }); }
      catch (error) { this.#logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'failed to deliver operational log'); }
    };

    // Only react to events addressed to THIS bot.
    const messageSync = this.#deps.storage ? new MessageSync({ storage: this.#deps.storage }) : undefined;
    const threadLifecycle = this.#deps.storage ? new ThreadLifecycleStore(this.#deps.storage, this.#logger) : undefined;
    this.#unsubscribe.push(
      this.#deps.events.on('chat:trace', ({ botId, traceId, messageId, channelId, event }) => {
        if (botId !== cfg.id) return;
        if (event.stage === 'model_failed' || event.stage === 'delivery_failed') void reportOperational('聊天链路异常', { trace: traceId, message: messageId, channel: channelId, stage: event.stage, kind: typeof event.detail?.kind === 'string' ? event.detail.kind : undefined });
      }),
      this.#deps.events.on('gateway:disconnect', ({ botId }) => { if (botId === cfg.id) void reportOperational('Discord 网关断开', { bot: cfg.id }); }),
      this.#deps.events.on('gateway:error', ({ botId }) => { if (botId === cfg.id) void reportOperational('Discord 网关错误', { bot: cfg.id }); }),
      this.#deps.events.on('config:reload:failed', () => { void reportOperational('配置重载失败', { bot: cfg.id }); }),
      this.#deps.events.on('message:create', ({ message }) => {
        if (message.botId !== cfg.id) return;
        if (jargonMemory && !message.author.bot && !message.channel.dm) void jargonMemory.capture({ content: message.content, authorId: message.author.id, channelId: message.channel.id, guildId: message.channel.guildId }).catch((error) => this.#logger.warn({ err: error }, 'jargon capture failed'));
        void this.#pipeline?.handle(message as MohoMessage);
      }),
      this.#deps.events.on('message:update', (event) => {
        if (event.botId !== cfg.id) return;
        void (async () => {
          const indexed = messageSync ? await messageSync.update(event) : undefined;
          const content = indexed?.content ?? event.content;
          if (content === undefined || indexed?.tombstone) return;
          await this.#sessions?.updateSourceMessage({
            botId: event.botId,
            channelId: event.location.channelId,
            userId: event.authorId ?? indexed?.authorId,
            sourceMessageId: event.messageId,
            sourcePlatform: event.platform,
            content,
          });
        })().catch((error) => this.#logger.warn({ err: error }, 'message update correction failed'));
      }),
      this.#deps.events.on('message:delete', (event) => {
        if (event.botId !== cfg.id) return;
        void (async () => {
          const indexed = messageSync ? await messageSync.delete(event) : undefined;
          await this.#sessions?.deleteSourceMessage({
            botId: event.botId,
            channelId: event.location.channelId,
            userId: event.authorId ?? indexed?.authorId,
            sourceMessageId: event.messageId,
            sourcePlatform: event.platform,
          });
          // Fan out to long-term memory sinks (expression memory tombstoning, etc.)
          await this.#deletionCoordinator?.notify({
            botId: event.botId,
            sourceMessageId: event.messageId,
            sourcePlatform: event.platform,
            channelId: event.location.channelId,
            userId: event.authorId ?? indexed?.authorId,
            content: indexed?.content,
            deletedAt: event.deletedAt,
          });
        })().catch((error) => this.#logger.warn({ err: error }, 'message delete correction failed'));
      }),
      this.#deps.events.on('thread:lifecycle', (event) => {
        if (event.botId !== cfg.id || !threadLifecycle || !this.#sessions) return;
        void threadLifecycle.apply(event, cfg.session, this.#sessions)
          .catch((error) => this.#logger.warn({ err: error }, 'thread lifecycle sync failed'));
      }),
      this.#deps.events.on('interaction:create', ({ botId, name, isBotManager, reply }) => {
        if (botId !== cfg.id || name !== 'status' || !cfg.admin.enabled || isBotManager !== true) return;
        const snapshot = this.snapshot();
        const gatewayLabel = snapshot.gateway.connected
          ? '已连接'
          : snapshot.gateway.state === 'console-fallback'
            ? `未连接（控制台兜底${snapshot.gateway.fallbackReason ? `：${snapshot.gateway.fallbackReason}` : ''}）`
            : snapshot.gateway.state === 'console'
              ? '控制台模式'
              : snapshot.gateway.state === 'unconfigured'
                ? '未配置'
                : '未连接';
        void reply(`状态：${snapshot.running ? '运行中' : '已停止'}\n网关：${gatewayLabel}\n模型：${snapshot.provider} / ${snapshot.model}\n会话：${snapshot.sessions}｜已回复：${snapshot.pipeline.replied}｜AI 失败：${snapshot.pipeline.aiFailures}`);
      }),
    );

    await this.#gateway.start();

    // Periodic housekeeping - owned by the TaskManager, never a bare interval.
    this.#sweepTaskId = this.#deps.tasks.spawn(
      async () => {
        // Queue age-based summaries first: a session being compacted is never evicted.
        const queued = (await this.#sessions?.sweepCompaction()) ?? 0;
        if (queued > 0) this.#logger.debug({ queued }, 'age-based context compaction queued');
        const removed = (await this.#sessions?.sweep()) ?? 0;
        this.#pipeline?.sweep();
        if (removed > 0) this.#logger.debug({ removed }, 'idle sessions swept');
      },
      { name: `${this.name}:housekeeping`, intervalMs: 60_000, timeoutMs: 10_000 },
    );

    this.#worldTickTaskId = this.#deps.tasks.spawn(
      async () => { await new WorldStore(this.#deps.rootDir, cfg.id, { dataDir: this.#deps.dataDir, storage: this.#deps.storage }).tick(); },
      { name: `${this.name}:world-tick`, intervalMs: 60_000, timeoutMs: 5_000 },
    );

    this.#contextArchiveTaskId = this.#deps.tasks.spawn(
      async () => {
        const processed = await this.#archiver?.sweep();
        if (processed && processed > 0) this.#logger.debug({ processed }, 'context archive sweep completed');
      },
      { name: `${this.name}:context-archive-sweep`, intervalMs: 300_000, timeoutMs: 10_000 }, // 5 minutes
    );

    this.#emotionFlushTaskId = emotion ? this.#deps.tasks.spawn(
      async () => {
        await emotion.settle();
        await emotion.flush();
      },
      { name: `${this.name}:emotion-flush`, intervalMs: 60_000, timeoutMs: 15_000 },
    ) : undefined;

    this.#running = true;
    this.#deps.events.emit('bot:started', { botId: cfg.id });
    this.#logger.info('bot started');
  }

  async stop(): Promise<void> {
    if (!this.#running && !this.#gateway) return;
    this.#logger.info('stopping bot');

    for (const off of this.#unsubscribe) {
      try {
        off();
      } catch {
        /* ignore */
      }
    }
    this.#unsubscribe = [];

    if (this.#sweepTaskId) {
      this.#deps.tasks.cancel(this.#sweepTaskId);
      this.#sweepTaskId = undefined;
    }
    if (this.#worldTickTaskId) {
      this.#deps.tasks.cancel(this.#worldTickTaskId);
      this.#worldTickTaskId = undefined;
    }
    if (this.#contextArchiveTaskId) {
      this.#deps.tasks.cancel(this.#contextArchiveTaskId);
      this.#contextArchiveTaskId = undefined;
    }
    if (this.#emotionFlushTaskId) {
      this.#deps.tasks.cancel(this.#emotionFlushTaskId);
      this.#emotionFlushTaskId = undefined;
    }
    if (this.#emotion) {
      try {
        await this.#emotion.settle();
        await this.#emotion.flush();
      } catch (error) {
        this.#logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'emotion flush on shutdown failed');
      }
      this.#emotion = undefined;
    }
    if (this.#healthTaskId) {
      this.#deps.tasks.cancel(this.#healthTaskId);
      this.#healthTaskId = undefined;
    }
    this.#health = undefined;

    this.#deletionCoordinator = undefined;

    // Each teardown step is independent - one failure must not skip the rest.
    try {
      await this.#plugins?.unloadAll();
    } catch (error) {
      this.#logger.warn({ err: String(error) }, 'plugin unload failed');
    }
    try {
      // Drain pending background session writes so shutdown loses no context.
      await this.#sessions?.flush();
    } catch (error) {
      this.#logger.warn({ err: String(error) }, 'session flush failed');
    }
    try {
      await this.#gateway?.stop();
    } catch (error) {
      this.#logger.warn({ err: String(error) }, 'gateway stop failed');
    }

    this.#pipeline?.stop();
    this.#gateway = undefined;
    this.#pipeline = undefined;
    this.#chatTools = undefined;
    this.#mcpToolNames = [];
    this.#pluginToolNames = [];
    this.#plugins = undefined;
    this.#provider = undefined;
    this.#sessions = undefined;
    this.#running = false;
    this.#deps.events.emit('bot:stopped', { botId: this.#config.id });
  }

  /** Apply a new config on the next (re)start. Used by hot reload. */
  applyConfig(config: ResolvedBotConfig): void {
    this.#config = config;
  }

  /**
   * Sync plugin-registered chat tools into the live registry. Called once
   * after the registry is built and again on every plugin load/unload/
   * disable (PluginManager onChatToolsChanged). Previously synced names are
   * removed first, so reloads replace rather than duplicate; a name that
   * collides with a builtin/MCP tool is skipped with a warning.
   */
  #syncPluginChatTools(): void {
    if (!this.#chatTools || !this.#plugins) return;
    for (const name of this.#pluginToolNames) this.#chatTools.unregister(name);
    this.#pluginToolNames = [];
    for (const { pluginId, tool } of this.#plugins.chatTools()) {
      const name = tool.definition.function.name;
      if (this.#chatTools.known(name)) {
        this.#logger.warn(
          { plugin: pluginId, tool: name },
          'plugin chat tool name collides with an existing tool; skipped',
        );
        continue;
      }
      tool.policyKey ??= `plugin:${pluginId}:${name}`;
      try {
        this.#chatTools.register(tool);
        this.#pluginToolNames.push(name);
      } catch (error) {
        this.#logger.warn(
          { plugin: pluginId, tool: name, err: String(error) },
          'plugin chat tool registration failed; skipped',
        );
      }
    }
    if (this.#pluginToolNames.length > 0) {
      this.#logger.info({ tools: this.#pluginToolNames }, 'plugin chat tools synced');
    }
  }

  /**
   * Live-refresh this bot's MCP chat tools after the shared McpManager was
   * reconciled (admin MCP CRUD). The pipeline holds the same registry
   * object, so the next reply offers the new tool set. A bot that is not
   * running has no registry yet and picks the tools up on start.
   */
  refreshMcpTools(): 'refreshed' | 'not-running' {
    if (!this.#chatTools || !this.#deps.mcp) return 'not-running';
    const synced = syncMcpTools(this.#chatTools, this.#deps.mcp, this.#mcpToolNames, { logger: this.#logger });
    this.#mcpToolNames = synced.names;
    this.#logger.info(
      { bot: this.#config.id, added: synced.added, removed: synced.removed },
      'mcp tools refreshed live',
    );
    return 'refreshed';
  }

  /**
   * Live-apply the commands/tools governance policy to this bot's chat
   * tool registry (admin tools enabled/permission writes). Disabled
   * tools are physically removed, re-enabled ones restored from stash.
   * A bot that is not running picks the policy up on start.
   */
  async refreshToolCommandPolicy(
    policy?: ToolCommandPolicy,
  ): Promise<'refreshed' | 'not-running'> {
    if (!this.#chatTools) return 'not-running';
    const resolved = policy ?? (this.#deps.storage
      ? await new ToolCommandPolicyResolver(this.#deps.storage).load()
      : undefined);
    if (!resolved) return 'not-running';
    const applied = this.#chatTools.applyPolicy(resolved.tools);
    this.#logger.info(
      { bot: this.#config.id, disabled: applied.disabled, restored: applied.restored },
      'commands/tools policy applied live',
    );
    return 'refreshed';
  }

  /** Reload plugins without restarting the gateway. */
  async reloadPlugin(pluginId: string): Promise<boolean> {
    if (!this.#plugins) return false;
    return this.#plugins.load(pluginId);
  }

  async unloadPlugin(pluginId: string): Promise<void> {
    await this.#plugins?.unload(pluginId);
  }

  /**
   * Dispatch one plugin HTTP extension request
   * (`/api/v1/plugins/extensions/{pluginId}{path}`) to this bot's plugin
   * manager. Absent manager = plugin not loaded in this bot.
   */
  async dispatchPluginHttp(
    pluginId: string,
    request: Omit<import('../plugins/types.js').PluginHttpRequest, 'pluginId' | 'params'>,
  ): Promise<import('../plugins/types.js').PluginHttpDispatchResult> {
    if (!this.#plugins) return { kind: 'plugin-not-loaded', pluginId };
    return this.#plugins.dispatchHttpRoute(pluginId, request);
  }

  /** Drop the live SessionManager cache for one persisted session key. */
  invalidateSession(key: string): boolean {
    return this.#sessions?.invalidate(key) ?? false;
  }

  /**
   * Live enable/disable for the admin plugins domain. Disable adds the
   * id to the manager's deny list and unloads it; enable removes the
   * deny entry and loads it (bundled first, then plugins-installed).
   * A plugin in this bot's own `disabledPlugins` stays off: global
   * enable never overrides the per-bot opt-out. Returns whether the
   * plugin is in the requested state in this bot afterwards.
   */
  async setPluginEnabled(pluginId: string, enabled: boolean): Promise<boolean> {
    if (!this.#plugins) return false;
    if (!enabled) {
      this.#plugins.setDenied(pluginId, true);
      await this.#plugins.unload(pluginId);
      return true;
    }
    if (this.#config.disabledPlugins.includes(pluginId)) return false;
    this.#plugins.setDenied(pluginId, false);
    return this.#plugins.load(pluginId);
  }

  /** Debug-only provider access. It deliberately excludes pipeline, gateway and state stores. */
  debugProvider(): AIProvider | undefined { return this.#provider; }

  /**
   * Formal-pipeline entry for webchat runs: the message travels the same
   * pipeline as a gateway DM (memory/plugins/social decisions intact),
   * with the caller's send override capturing ReplyPlan segments instead
   * of delivering them to the gateway. Throws when the bot is not
   * running so the caller can surface provider_unavailable.
   */
  async runChatPipeline(message: MohoMessage, options: PipelineRunOptions): Promise<PipelineRunOutcome> {
    if (!this.#running || !this.#pipeline || !this.#provider) {
      throw new Error(`bot ${this.#config.id} is not running`);
    }
    return this.#pipeline.handle(message, options);
  }

  /**
   * One Maritime BYO contract turn through the formal MessagePipeline:
   * same guards, plugin hooks, session/memory context and reply path as a
   * Discord DM, with the reply captured instead of sent to the gateway.
   * conversationId maps to the session channel (memory continuity per
   * conversation); source maps to the author identity. The author is never
   * a bot manager, so admin text commands stay closed on this surface.
   * Callers serialize per conversation (MaritimeChatService); concurrent
   * turns on one conversation would share a collector.
   */
  async maritimeChat(input: { message: string; source: string; conversationId: string }): Promise<string> {
    // Same honesty rule as webchat: without a real provider the turn
    // is refused (provider_unavailable), never answered with canned
    // mock replies that echo internal prompt scaffolding.
    if (!this.#running || !this.#pipeline || !this.#provider
      || isOfflineProvider(this.#provider)) {
      throw new MaritimeChatUnavailableError();
    }
    const channelId = `maritime:${input.conversationId}`;
    const parts: string[] = [];
    this.#maritimeCollectors.set(channelId, parts);
    try {
      await this.#pipeline.handle({
        id: `maritime-${crypto.randomUUID()}`,
        platform: 'webhook',
        botId: this.#config.id,
        channel: { id: channelId, name: 'maritime', dm: true },
        author: { id: `maritime:${input.source}`, username: input.source, bot: false },
        content: input.message,
        mentionsBot: true,
        attachments: [],
        createdAt: Date.now(),
      });
    } finally {
      if (this.#maritimeCollectors.get(channelId) === parts) this.#maritimeCollectors.delete(channelId);
    }
    return parts.join("\n");
  }

  /**
   * Cron prompt job execution: the stored prompt travels the formal
   * pipeline as a direct summon in the target channel, so plugin hooks,
   * session policy, rate limiting, memory and ReplyPlan delivery all
   * apply exactly as for a gateway message. The synthetic author is
   * never a bot manager, so `?` admin commands stay closed; per-job
   * persona/provider selection is not available (bot-fixed) and the
   * admin API reports those fields as stored-only.
   */
  async runCronPrompt(input: { jobId: string; channelId: string; prompt: string }): Promise<PipelineRunOutcome> {
    if (!this.#running || !this.#pipeline || !this.#provider) {
      throw new Error(`bot ${this.#config.id} is not running`);
    }
    const outcome = await this.#pipeline.handle({
      id: `cron-${input.jobId}-${Date.now()}`,
      platform: this.#config.adapter,
      botId: this.#config.id,
      channel: { id: input.channelId, dm: false },
      author: { id: `cron:${input.jobId}`, username: 'cron', bot: false },
      content: input.prompt,
      mentionsBot: true,
      attachments: [],
      createdAt: Date.now(),
    });
    if (outcome.outcome !== 'replied') {
      throw new Error(`cron prompt not delivered: ${outcome.outcome}${outcome.reason ? ` (${outcome.reason})` : ''}`);
    }
    return outcome;
  }

  snapshot(): BotSnapshot {
    return {
      id: this.#config.id,
      name: this.#config.name,
      running: this.#running,
      adapter: this.#config.adapter,
      model: this.#provider?.model ?? this.#config.ai.model,
      provider: this.#provider?.name ?? 'none',
      gateway: this.#gateway?.status() ?? {
        connected: false, state: 'disconnected', configured: false,
        fallback: false, ping: -1, reconnects: 0,
      },
      sessions: this.#sessions?.size() ?? 0,
      plugins: (this.#plugins?.list() ?? []).map((p) => ({
        id: p.id,
        state: p.state,
        errors: p.errors,
        source: p.source,
      })),
      pipeline: this.#pipeline?.stats() ?? {
        handled: 0,
        replied: 0,
        skipped: 0,
        aiFailures: 0,
        rateLimited: 0,
      },
      ...(this.#health ? { modelHealth: this.#health.snapshot() } : {}),
      ...(this.#usage ? { usage: this.#usage } : {}),
    };
  }
}
