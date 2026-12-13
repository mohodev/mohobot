/**
 * MohoBot entry point.
 *
 * Responsibilities:
 *  1. resolve config (yaml + env)
 *  2. build storage, the supervisor, the task manager
 *  3. build one BotRuntime per enabled bot and register them
 *  4. start the admin console BEFORE starting any bot, so a bot that
 *     throws or hangs on start can never take the console down with it
 *  5. start bots under the supervisor; failures degrade to state=crashed
 *     (visible + restartable in the dashboard), never to process exit
 *  6. wire hot reload -> config reload / plugin reload
 *  7. install signal handlers for a graceful shutdown
 *
 * Anything that can fail is contained. The process exits only on an explicit
 * signal or an unrecoverable critical failure.
 */

import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ConfigLoader } from './config/loader.js';
import type { ResolvedConfig } from './config/schema.js';
import { EventBus } from './core/event.js';
import { HotReloader, type ReloadEvent } from './core/hot-reload.js';
import { applyPluginLogLevels, createLogger, type Logger } from './core/logger.js';
import { LogBuffer } from './core/log-buffer.js';
import { discordChatLog } from './core/discord-chat-log.js';
import { registries } from './core/registries.js';
import { demoExtensionEnabled, shouldLoadExtension } from './core/extension-gate.js';
import { Supervisor } from './core/supervisor.js';
import { TaskManager } from './core/task-manager.js';
import { BotRuntime, type BotSnapshot } from './bot/runtime.js';
import type { PluginHttpDispatchResult } from './plugins/types.js';
import { createStorage } from './storage/index.js';
import { resolveAppRoot, resolveDataDir, seedDataDir } from './core/data-dir.js';
import type { Storage } from './storage/types.js';
import { AdminServer } from './admin/server.js';
import{ConfigPublicationStateMachine,InMemoryPublicationStateStore,type PublicationStateStore}from'./config/publication-state.js';
import{SqlitePublicationStateStore}from'./config/sqlite-publication-store.js';
import{ActivationReceiptLedger}from'./config/activation-receipt.js';
import{ConfigPublicationAdminAdapter}from'./config/publication-admin.js';
import{DebugChatFacade}from'./admin/debug-chat.js';
import{createPipelineChatRunner}from'./admin/v1/domains/chat-runs.js';
import{FilesStore}from'./admin/v1/domains/files-store.js';
import{loadConfiguredProviders,resolveChatSelection}from'./ai/configured-providers.js';
import{OpenAICompatibleProvider}from'./ai/openai-compatible.js';
import{AIConfigSchema}from'./config/schema.js';
import{CrossChatRunner}from'./characters/cross-chat.js';
import{CharacterCatalog}from'./characters/catalog.js';
import{ProviderControlFacade}from'./admin/provider-control.js';
import{McpManager,type McpLiveApplyResult,type McpServerConfig}from'./mcp/manager.js';
import{ExtensionsControlFacade}from'./admin/extensions-control.js';
import { BotControlFacade } from './admin/bot-control.js';
import { createImSendCapability } from './admin/im-send.js';
import{OpsControlFacade}from'./admin/ops-control.js';
import{TaskControlFacade}from'./admin/task-control.js';
import{GuildPlanner,type GuildPlanAdapter}from'./admin/guild-plan.js';
import { FutureTaskRunner } from './tasks/future-task-runner.js';
import { CronRescheduler } from './tasks/cron-schedule.js';
import {
  MaritimeChatUnavailableError, isMockProviderName,
  maritimeTokenFromEnv, schedulerModeFromEnv,
} from './admin/maritime.js';
import { registerSecret, scrub } from './core/logger.js';
import { FutureTaskStore } from './tasks/future-task.js';
import type { ToolCommandPolicy } from './pipeline/tool-command-policy.js';
import { WorldStore } from './admin/world.js';
import { chatLogPurgeExpired } from './storage/chatlog.js';
import { DiscordDeliveryOutbox } from './discord/outbox.js';
import { AUTO_BACKUP_TASK_TYPE, runAutoBackup } from './admin/v1/domains/misc.js';
import type { DeliveryResult } from './platform/types.js';

const here = path.dirname(fileURLToPath(import.meta.url));
/** APP_ROOT: code tree (MOHO_ROOT, else cwd). See docs/DATA_DIR.md. */
const ROOT_DIR = resolveAppRoot();
/** DATA_DIR: mutable state (MOHO_DATA_DIR, else <APP_ROOT>/data). */
const DATA_DIR = resolveDataDir({ rootDir: ROOT_DIR });

export interface RuntimeOptions {
  exit?: (code: number) => never | void;
}

export class Runtime {
  #logger: Logger;
  readonly #logs = new LogBuffer();
  #events: EventBus;
  #tasks!: TaskManager;
  #supervisor!: Supervisor;
  #storage?: Storage;
  #futureRunner?: FutureTaskRunner;
  #loader!: ConfigLoader;
  #config!: ResolvedConfig;
  #bots = new Map<string, BotRuntime>();
  /**
   * Bots whose construction/registration threw before the supervisor could
   * own them. Kept so the admin plane can still show the bot as crashed
   * (with the scrubbed error) and retry registration via restart, instead
   * of the failure killing boot or the bot silently vanishing.
   */
  #botFailures = new Map<string, { config: ResolvedConfig['bots'][number]; error: string; at: number }>();
  #mcp: McpManager | undefined;
  #hotReload?: HotReloader;
  #admin?: AdminServer;
  #shuttingDown = false;
  readonly #options: RuntimeOptions;

  constructor(options: RuntimeOptions = {}) {
    this.#options = options;
    // Bootstrap logger; replaced once config is known.
    this.#logger = createLogger({ name: 'mohobot', sink: this.#logs });
    this.#events = new EventBus({
      onHandlerError: ({ event, error }) => {
        this.#logger.error({ event, err: error instanceof Error ? error.message : String(error) }, 'event handler failed');
      },
    });
  }

  async boot(): Promise<void> {
    // Seed-on-first-boot: fill an external DATA_DIR with tracked templates
    // (never overwrites user files; no-op in the default in-tree layout).
    // A seed failure must not add a new boot failure mode: storage init
    // below still fails closed if the volume is genuinely unwritable.
    try {
      const seed = await seedDataDir({ rootDir: ROOT_DIR, dataDir: DATA_DIR });
      if (!seed.inTree) {
        this.#logger.info(
          { dataDir: DATA_DIR, seeded: seed.seeded.length, kept: seed.kept.length, seedVersion: seed.seedVersion },
          'DATA_DIR seeded',
        );
      }
    } catch (error) {
      this.#logger.warn(
        { dataDir: DATA_DIR, err: error instanceof Error ? error.message : String(error) },
        'DATA_DIR seeding failed (continuing)',
      );
    }
    this.#loader = new ConfigLoader({ rootDir: ROOT_DIR, dataDir: DATA_DIR, logger: this.#logger, events: this.#events });
    this.#config = await this.#loader.load();

    this.#logger = createLogger({ name: 'mohobot', level: this.#config.global.logLevel, sink: this.#logs });
    applyPluginLogLevels(this.#config.global.plugins.logLevels);
    discordChatLog.configure(this.#config.global.chatLog);
    this.#logger.info(
      { root: ROOT_DIR, dataDir: DATA_DIR, bots: this.#config.bots.length, storage: this.#config.global.storage.driver },
      'MohoBot booting',
    );

    this.#tasks = new TaskManager({ logger: this.#logger, events: this.#events });
    this.#supervisor = new Supervisor({
      config: this.#config.global.supervisor,
      logger: this.#logger,
      events: this.#events,
    });
    this.#supervisor.installGlobalHandlers();
    this.#supervisor.onFatal((reason) => {
      this.#logger.fatal({ reason }, 'fatal condition; shutting down');
      void this.shutdown(1);
    });
    this.#installSignalHandlers();

    // Extensions first: a registered storage driver (e.g. the demo
    // extension's jsonl) must exist before createStorage resolves the
    // configured driver name.
    await this.#loadExtensions();

    // Storage is optional: if it fails, the runtime degrades to memory-only.
    try {
      this.#storage = createStorage(this.#config.global.storage, { rootDir: ROOT_DIR, dataDir: DATA_DIR, logger: this.#logger });
      await this.#storage.init();
      this.#logger.info({ driver: this.#config.global.storage.driver }, 'storage ready');
       this.#tasks.spawn(async () => {
         await this.#storage?.purgeExpired();
         chatLogPurgeExpired(this.#config.global.chatLog.retentionDays);
       }, {
        name: 'housekeeping',
        intervalMs: 300_000,
        timeoutMs: 30_000,
      });
    } catch (error) {
      const detail=error instanceof Error?error.message:String(error);
      if(this.#config.global.storage.driver==='sqlite'&&!this.#config.global.storage.allowEphemeralFallback){
        this.#logger.fatal({err:detail},'SQLite init/migration failed; refusing unsafe ephemeral fallback');
        throw error;
      }
      this.#logger.error({err:detail},'storage init failed; explicit ephemeral fallback enabled');
      this.#storage=undefined;
    }

    this.#logGatewayEvents();

    // MCP client manager: started BEFORE bots so the reply path can offer MCP
    // tools to the model (ai.tools.enabled) and the admin API can list/audit/
    // call them. Always constructed (possibly empty) so admin CRUD can
    // live-apply the first server without a restart; with the global switch
    // off, configured servers stay disabled until an admin mutation flips
    // `mcp.enabled` on and reconciles. A broken server never blocks startup.
    const mcpConfig = this.#config.global.mcp;
    this.#mcp = new McpManager({
      servers: mcpConfig.enabled
        ? mcpConfig.servers
        : mcpConfig.servers.map((server) => ({ ...server, enabled: false })),
      logger: this.#logger,
    });
    await this.#mcp.start();
    this.#logger.info({ servers: this.#mcp.status().length, tools: this.#mcp.tools().length }, 'mcp servers ready');

    for (const botConfig of this.#config.bots) {
      if (!botConfig.enabled) {
        this.#logger.info({ bot: botConfig.id }, 'bot disabled by config; skipping');
        continue;
      }
      this.#tryRegisterBot(botConfig);
    }

    if (this.#bots.size === 0 && this.#botFailures.size === 0) {
      this.#logger.warn('no enabled bots found; runtime will idle');
    }

    const adminToken = this.#config.global.admin.token.trim();
    // The admin server starts whenever persistent storage is available. With no
    // master token it comes up in first-run setup mode: only /api/setup/* and
    // the static WebUI are reachable until initialization completes.
    if (this.#storage) {
      const publicationStore:PublicationStateStore=this.#storage
        ? new SqlitePublicationStateStore({storage:this.#storage,logger:this.#logger})
        : new InMemoryPublicationStateStore();
      await publicationStore.init();
      const activationReceipts=new ActivationReceiptLedger({storage:this.#storage,logger:this.#logger});
      await activationReceipts.init();
      const publicationMachine=new ConfigPublicationStateMachine(publicationStore);
      const publicationAdmin=new ConfigPublicationAdminAdapter(publicationMachine,{receipts:activationReceipts,onActivated:async(snapshot,scope)=>{
        this.#logger.info({scope,revision:snapshot.state.activeRevision},'config publication activated; reloading runtime');
        try{
          const next=await this.#loader.reload();
          for(const botConfig of next.bots){
            const bot=this.#bots.get(botConfig.id);
            if(!bot){this.#logger.info({bot:botConfig.id},'new bot in published config; restart required to activate');continue;}
            const before=JSON.stringify(this.#config.bots.find(b=>b.id===botConfig.id));
            const after=JSON.stringify(botConfig);
            if(before===after)continue;
            this.#logger.info({bot:botConfig.id},'bot config changed via publication; restarting');
            bot.applyConfig(botConfig);
            await this.#supervisor.restartComponent(bot.name);
          }
          this.#config=next;
          await activationReceipts.recordFromSnapshot(snapshot,{actor:'runtime-publication',now:publicationMachine.now(),detail:`activated revision ${snapshot.state.activeRevision} via publication`});
          this.#logger.info({scope,revision:snapshot.state.activeRevision},'config publication reload complete');
        }catch(error){
          this.#logger.error({scope,revision:snapshot.state.activeRevision,err:error instanceof Error?error.message:String(error)},'config publication reload failed; previous config remains active');
        }
      }});
      // Boot activation: whatever is already active in persisted publication
      // state is what this process is running; record the receipt so the
      // audit plane can tell "published" apart from "actually effective".
      try{
        for(const scope of await publicationStore.scopes()){
          await publicationMachine.reconcile(scope,'runtime-boot');
          const snapshot=await publicationMachine.get(scope);
          const activeRevision=snapshot.state.activeRevision;
          if(activeRevision===undefined)continue;
          const receipt=await activationReceipts.forRevision(scope,activeRevision);
          if(receipt)continue;
          await activationReceipts.recordFromSnapshot(snapshot,{actor:'runtime-boot',now:publicationMachine.now(),detail:'runtime boot activation'});
        }
      }catch(error){
        this.#logger.warn({err:error instanceof Error?error.message:String(error)},'publication boot activation receipt failed (continuing)');
      }
      const botControl = new BotControlFacade({
        snapshots: () => this.#snapshots(),
        restart: async (botId) => {
          const bot = this.#bots.get(botId);
          if (bot) return this.#supervisor.restartComponent(bot.name);
          // Construction-failed bot: restart re-attempts registration with
          // the freshest config, then starts it.
          return this.#retryFailedBot(botId);
        },
        reloadPlugin: async (botId, pluginId) => this.#bots.get(botId)?.reloadPlugin(pluginId) ?? false,
        setEnabled: async (botId, enabled) => {
          const bot = this.#bots.get(botId);
          if (!bot) {
            if (!this.#botFailures.has(botId)) return false;
            // Not constructed, hence not running: disabling is already true
            // at runtime (config persistence is the caller's job); enabling
            // retries construction + start.
            return enabled ? this.#retryFailedBot(botId) : true;
          }
          if (enabled) return this.#supervisor.startComponent(bot.name);
          await this.#supervisor.stopComponent(bot.name);
          return !bot.running;
        },
      });
      const debugChat=new DebugChatFacade({providers:()=>[...this.#bots.entries()].map(([id,bot])=>({id,provider:bot.debugProvider()})),logger:this.#logger});
      // Webchat streaming runs go through the formal per-bot pipeline
      // (never debugChat): first running bot with a real provider answers.
      let webchatFilesStore:FilesStore|undefined;
      const chatRunner=createPipelineChatRunner({filesStore:()=>webchatFilesStore??=new FilesStore({dataDir:DATA_DIR,rootDir:ROOT_DIR}),bots:()=>[...this.#bots.entries()].map(([id,bot])=>{const snap=bot.snapshot();return{id,running:bot.running,provider:snap.provider,model:snap.model,handle:(message,options)=>bot.runChatPipeline(message,options)};}),
        // Per-request selected_provider/selected_model: whitelist-resolve
        // against <DATA_DIR>/config.json on every run (fresh read, so a
        // provider saved seconds ago is selectable; key env must resolve).
        resolveSelectedProvider:async(selection)=>{
          const store=await loadConfiguredProviders({rootDir:ROOT_DIR,dataDir:DATA_DIR});
          const endpoint=resolveChatSelection(store,selection);
          const cfg=AIConfigSchema.parse({provider:'openai-compatible',baseUrl:endpoint.apiBase,apiKey:endpoint.apiKey,model:endpoint.model,...(endpoint.timeoutMs?{timeoutMs:endpoint.timeoutMs}:{})});
          return new OpenAICompatibleProvider(cfg,{logger:this.#logger.child({component:'webchat-selected-provider',providerId:endpoint.providerId,model:endpoint.model})});
        }});
      const crossChatCatalog=new CharacterCatalog(ROOT_DIR,{dataDir:DATA_DIR});
      const crossChat=async(input:{characterIds:string[];topic:string;startWith?:string;botId?:string})=>{
        const botId=input.botId??[...this.#bots.keys()][0];
        const provider=botId?this.#bots.get(botId)?.debugProvider():undefined;
        if(!provider)throw new Error('provider_unavailable');
        const runner=new CrossChatRunner({catalog:crossChatCatalog,provider,logger:this.#logger});
        return runner.run({characterIds:input.characterIds,topic:input.topic,startWith:input.startWith});
      };
      const guildPlanAdapter:GuildPlanAdapter={
        inventory:async(botId,guildId)=>{
          const gw=this.#bots.get(botId)?.gateway;
          if(!gw?.guildInventory)throw new Error('gateway does not support guild inventory');
          return gw.guildInventory(guildId);
        },
        apply:async(botId,plan)=>{
          const gw=this.#bots.get(botId)?.gateway;
          if(!gw?.applyGuildPlan)throw new Error('gateway does not support guild plan application');
          return gw.applyGuildPlan(plan);
        },
      };
      const guildPlanner=new GuildPlanner(guildPlanAdapter);
      this.#admin = new AdminServer({
        rootDir: ROOT_DIR,
        v1DataDir: DATA_DIR,
        host: this.#config.global.admin.host,
        port: this.#config.global.admin.port,
        token: adminToken,
        logger: this.#logger,
        storage: this.#storage,
        snapshots: () => this.#snapshots(),
        botControl,
        // Live plugin fan-out for the v1 plugins domain: reload loads a
        // not-yet-loaded plugin (e.g. a fresh upload in
        // plugins-installed), enable/disable applies immediately, and
        // uninstall unloads before deleting the installed directory.
        // Success = at least one bot applied it (a bot whose own
        // disabledPlugins opts out does not veto the others).
        reloadPlugin: async (pluginId) => {
          let ok = false;
          for (const bot of this.#bots.values()) ok = (await bot.reloadPlugin(pluginId)) || ok;
          return ok;
        },
        setPluginEnabled: async (pluginId, enabled) => {
          let ok = false;
          for (const bot of this.#bots.values()) ok = (await bot.setPluginEnabled(pluginId, enabled)) || ok;
          return ok;
        },
        unloadPlugin: async (pluginId) => {
          for (const bot of this.#bots.values()) await bot.unloadPlugin(pluginId);
          return this.#bots.size > 0;
        },
        // Plugin HTTP extensions: the same plugin may be loaded under
        // several bots; the first bot that actually handles the route
        // wins. Non-handled outcomes never invoke plugin code, so trying
        // the next bot is side-effect free; precedence keeps the most
        // specific failure (405 > 404 route > not loaded).
        dispatchPluginHttp: async (pluginId, request) => {
          let fallback: PluginHttpDispatchResult = {
            kind: 'plugin-not-loaded',
            pluginId,
          };
          const rank = (kind: string): number => (
            kind === 'method-not-allowed' ? 3 : kind === 'route-not-found' ? 2 : 1
          );
          for (const bot of this.#bots.values()) {
            const result = await bot.dispatchPluginHttp(pluginId, request);
            if (result.kind === 'handled' || result.kind === 'handler-error') return result;
            if (rank(result.kind) > rank(fallback.kind)) fallback = result;
          }
          return fallback;
        },
        modelHealth: async () => botControl.modelHealth(),
        configPublication:publicationAdmin,
        ops:new OpsControlFacade({storage:this.#storage,listTasks:()=>this.#tasks.list()}),
        taskControl:new TaskControlFacade({tasks:this.#tasks}),
        logs:this.#logs,
        discordChatLog,
        providers:new ProviderControlFacade({bots:()=>this.#config.bots,logger:this.#logger}),
        extensions:new ExtensionsControlFacade(registries),
        debugChat,
        chatRunner,
        // Inbound platform webhooks enter the bound bot's formal pipeline
        // (same chain as a gateway DM); reply segments are captured for the
        // synchronous webhook response instead of going to a gateway.
        webhookRunner: async (botId, message) => {
          const bot = this.#bots.get(botId);
          if (!bot || !bot.running) throw new Error(`bot ${botId} is not running`);
          const parts: string[] = [];
          const outcome = await bot.runChatPipeline(message, {
            send: async (out) => {
              const text = out.content ?? [out.embed?.title, out.embed?.description].filter(Boolean).join('\n');
              if (text) parts.push(text);
              return { status: 'delivered' as const };
            },
          });
          return { outcome: outcome.outcome, reason: outcome.reason, reply: parts.join('\n') || undefined };
        },
        crossChat,
        mcp: this.#mcp,
        applyMcpServers: (servers) => this.#applyMcpServers(servers),
        applyToolCommandPolicy: (policy) => this.#applyToolCommandPolicy(policy),
        sendImMessage: createImSendCapability(() => this.#bots.values()),
        guildPlanner,
        maritime: {
          schedulerMode: schedulerModeFromEnv(),
          chat: async (input) => {
            // Only a running bot with a real (non-mock) provider may
            // answer; otherwise refuse honestly (provider_unavailable,
            // same as webchat) instead of canned mock replies.
            const bot = [...this.#bots.values()].find((candidate) =>
              candidate.running && !isMockProviderName(candidate.snapshot().provider));
            if (!bot) throw new MaritimeChatUnavailableError();
            return await bot.maritimeChat(input);
          },
          onWake: () => {
            if (schedulerModeFromEnv() === 'maritime') {
              void this.#futureRunner?.pollOnce().catch((error) => {
                this.#logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'maritime wake poll failed');
              });
            }
          },
        },
        invalidateSession: (sessionKey) => {
          for (const bot of this.#bots.values()) bot.invalidateSession(sessionKey);
        },
        pluginCommands: () => {
          const seen = new Set<string>();
          const out: Array<{ pluginId: string; name: string; description?: string }> = [];
          for (const bot of this.#bots.values()) {
            for (const [name, entry] of bot.pluginManager?.commands() ?? []) {
              if (seen.has(name)) continue;
              seen.add(name);
              out.push({ pluginId: entry.pluginId, name, description: entry.command.description });
            }
          }
          return out;
        },
      });
      registerSecret(maritimeTokenFromEnv() || undefined);
      await this.#admin.start();
      if (!adminToken) this.#logger.info({ host: this.#config.global.admin.host, port: this.#config.global.admin.port }, 'admin WebUI in first-run setup mode; open the console to initialize the deployment');
    } else {
      this.#logger.info('admin WebUI disabled; persistent storage is required');
    }

    await this.#supervisor.startAll();

    if (this.#storage) {
      const futureStore = new FutureTaskStore(this.#storage);
      this.#futureRunner = new FutureTaskRunner({
        store: futureStore,
        logger: this.#logger,
        // Recurring cron jobs advance their chain on settle + reconcile
        // on every poll, in both in-process and Maritime modes.
        cronRescheduler: new CronRescheduler({ storage: this.#storage, store: futureStore, logger: this.#logger }),
      });
      this.#futureRunner.register('world.tick', async (task) => {
        const botId = task.payload.botId;
        if (typeof botId !== 'string' || !this.#bots.has(botId)) throw new Error('unknown botId for world.tick');
        const world = new WorldStore(ROOT_DIR, botId, { dataDir: DATA_DIR, storage: this.#storage });
        try { return await world.tick(); } finally { await world.close(); }
      });
      this.#futureRunner.register('discord.deliver', async (task) => {
        const payload = task.payload;
        if (Object.keys(payload).some((key) => !['botId', 'channelId', 'dedupeKey', 'content'].includes(key))) throw new Error('invalid payload for discord.deliver');
        if (typeof payload.botId !== 'string' || !this.#bots.has(payload.botId)) throw new Error('unknown botId for discord.deliver');
        if (typeof payload.channelId !== 'string' || !/^\d{1,32}$/.test(payload.channelId)) throw new Error('invalid channelId for discord.deliver');
        if (typeof payload.dedupeKey !== 'string' || !/^[\w:.\-]{1,160}$/.test(payload.dedupeKey)) throw new Error('invalid dedupeKey for discord.deliver');
        if (typeof payload.content !== 'string' || payload.content.length === 0 || payload.content.length > 2000) throw new Error('invalid content for discord.deliver');
        const outbox = new DiscordDeliveryOutbox(this.#storage!);
        const existing = await outbox.get(payload.dedupeKey);
        if (existing?.status === 'delivered') return { status: 'delivered', deduplicated: true, messageId: existing.messageId };
        const reservation = await outbox.reserve({ dedupeKey: payload.dedupeKey, botId: payload.botId, channelId: payload.channelId, content: payload.content });
        if (!reservation.reserved) {
          if (reservation.record.status === 'delivered') return { status: 'delivered', deduplicated: true, messageId: reservation.record.messageId };
          if (reservation.record.status === 'unknown' || reservation.record.status === 'sending') {
            return { status: 'unknown', error: reservation.record.error ?? `delivery already reserved: ${reservation.record.status}` };
          }
          throw new Error(`delivery already reserved: ${reservation.record.status}`);
        }
        const gateway = this.#bots.get(payload.botId)?.gateway;
        if (!gateway) throw new Error('gateway unavailable for discord.deliver');
        if (gateway.platform !== 'discord') throw new Error('discord gateway unavailable for discord.deliver');
        let result: DeliveryResult;
        try {
          result = await gateway.send({ channelId: payload.channelId, content: payload.content, suppressMentions: true });
        } catch (error) {
          const unknown = { status: 'unknown' as const, error: error instanceof Error ? error.message : String(error) };
          await outbox.record(payload.dedupeKey, unknown);
          return unknown;
        }
        await outbox.record(payload.dedupeKey, result);
        return result;
      });
      this.#futureRunner.register('cron.prompt', async (task) => {
        const payload = task.payload;
        if (Object.keys(payload).some((key) => !['botId', 'channelId', 'prompt'].includes(key))) throw new Error('invalid payload for cron.prompt');
        if (typeof payload.botId !== 'string' || !this.#bots.has(payload.botId)) throw new Error('unknown botId for cron.prompt');
        if (typeof payload.channelId !== 'string' || !/^\d{1,32}$/.test(payload.channelId)) throw new Error('invalid channelId for cron.prompt');
        if (typeof payload.prompt !== 'string' || payload.prompt.length === 0 || payload.prompt.length > 2000) throw new Error('invalid prompt for cron.prompt');
        const bot = this.#bots.get(payload.botId)!;
        return await bot.runCronPrompt({
          jobId: task.cronJobId ?? task.id,
          channelId: payload.channelId,
          prompt: payload.prompt,
        });
      });
      this.#futureRunner.register(AUTO_BACKUP_TASK_TYPE, async (task) => {
        const payload = task.payload;
        if (Object.keys(payload).some((key) => !['retain_count', 'retain_max_bytes'].includes(key))) {
          throw new Error('invalid payload for backup.auto');
        }
        // Auto-backup chain: a recurring cron job with payload
        // {type:'backup.auto'} materialises occurrences; CronRescheduler
        // advances them in both scheduler modes. No job = off (default).
        return runAutoBackup(
          { opts: { rootDir: ROOT_DIR, dataDir: DATA_DIR, storage: this.#storage }, futureTasks: futureStore },
          { cronJobId: task.cronJobId, payload },
        );
      });
      // Scheduler modes are mutually exclusive: in-process mode polls on
      // timers (local always-on primary deployment); maritime mode leaves
      // timers off and executes due work when the platform wakes the
      // process through /chat or /schedules (see docs/DEPLOY.md).
      if (schedulerModeFromEnv() === 'maritime') {
        this.#logger.info({}, 'future task runner in maritime mode: no polling timers, executes on contract wake');
      } else {
        this.#futureRunner.start();
      }
    }

    if (this.#config.global.hotReload.enabled) {
      this.#hotReload = new HotReloader({
        config: this.#config.global.hotReload,
        rootDir: ROOT_DIR,
        dataDir: DATA_DIR,
        logger: this.#logger,
        onReload: (event) => this.#onReload(event),
      });
      await this.#hotReload.start();
    }

    const statuses = this.#supervisor.status();
    const running = statuses.filter((status) => status.state === 'running').length;
    const total = this.#bots.size + this.#botFailures.size;
    if (running !== total) {
      // Degraded, NOT fatal: exiting here is what turned one bad bot config
      // into a pm2 restart loop with no dashboard to fix it from. The admin
      // console is already listening; failed bots report state=crashed with
      // their error via the API and can be retried with restart.
      const failed = [
        ...statuses
          .filter((status) => status.state !== 'running')
          .map((status) => ({ bot: status.name, state: status.state, err: status.lastError })),
        ...[...this.#botFailures].map(([id, failure]) => ({ bot: id, state: 'crashed' as const, err: failure.error })),
      ];
      this.#logger.warn(
        { running, total, failed },
        'MohoBot is up (degraded: some bots failed to start; fix config in the admin console and restart them)',
      );
    } else {
      this.#logger.info({ running, total }, 'MohoBot is up');
    }
  }

  /** Hot reload dispatcher. Failure keeps the previous version running. */
  async #onReload(event: ReloadEvent): Promise<void> {
    if (event.kind === 'config') {
      const next = await this.#loader.reload();
      discordChatLog.configure(next.global.chatLog);
      const enabled = new Map(next.bots.filter((config) => config.enabled).map((config) => [config.id, config]));
      for (const id of [...this.#botFailures.keys()]) {
        if (!enabled.has(id)) this.#botFailures.delete(id);
      }
      // Stop and unregister bots removed from config or explicitly disabled.
      for (const [id, bot] of [...this.#bots]) {
        if (enabled.has(id)) continue;
        this.#logger.info({ bot: id }, 'bot removed or disabled by config; stopping');
        try {
          await this.#supervisor.stopComponent(bot.name);
        } catch (error) {
          this.#logger.warn({ bot: id, err: String(error) }, 'bot stop during config reload failed');
        }
        this.#supervisor.unregister(bot.name);
        this.#bots.delete(id);
      }
      // Restart only bots whose config actually changed.
      for (const botConfig of enabled.values()) {
        const bot = this.#bots.get(botConfig.id);
        if (!bot) {
          this.#logger.info({ bot: botConfig.id }, 'new bot in config; starting');
          if (this.#tryRegisterBot(botConfig, next.global)) {
            const started = await this.#supervisor.startComponent(`bot:${botConfig.id}`);
            if (!started) {
              this.#logger.error(
                { bot: botConfig.id },
                'new bot failed to start; left registered as crashed for dashboard restart (continuing)',
              );
            }
          }
          continue;
        }
        const before = JSON.stringify(this.#config.bots.find((b) => b.id === botConfig.id));
        const after = JSON.stringify(botConfig);
        if (before === after) continue;
        this.#logger.info({ bot: botConfig.id }, 'bot config changed; restarting');
        bot.applyConfig(botConfig);
        await this.#supervisor.restartComponent(bot.name);
      }
      this.#config = next;
      applyPluginLogLevels(next.global.plugins.logLevels);
      return;
    }

    if (event.kind === 'plugin' && event.target) {
      for (const bot of this.#bots.values()) {
        if (event.action === 'unlink') {
          await bot.unloadPlugin(event.target);
        } else {
          const ok = await bot.reloadPlugin(event.target);
          this.#logger.info({ plugin: event.target, bot: bot.id, ok }, 'plugin reload result');
        }
      }
    }
  }

  /**
   * Live MCP fan-out for the v1 mcp domain: reconcile the shared manager
   * against the persisted server list, then refresh every bot's chat-tool
   * registry (plugin-precedent semantics: per-bot results, a not-running
   * bot does not veto - it syncs on start - but a refresh error does).
   */
  async #applyMcpServers(servers: McpServerConfig[]): Promise<McpLiveApplyResult> {
    if (!this.#mcp) {
      return {
        applied: false,
        servers: servers.map((server) => ({
          id: server.id, applied: false, connected: false, tools: [],
          error: 'mcp manager unavailable',
        })),
        bots: [],
      };
    }
    const result = await this.#mcp.reconcile(servers);
    const bots: McpLiveApplyResult['bots'] = [];
    for (const bot of this.#bots.values()) {
      try {
        bots.push({ botId: bot.id, refreshed: bot.refreshMcpTools() === 'refreshed' });
      } catch (error) {
        bots.push({
          botId: bot.id, refreshed: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return {
      applied: result.applied && bots.every((bot) => !bot.error),
      servers: result.servers,
      bots,
    };
  }

  /**
   * Fan a saved commands/tools policy out to every bot's chat-tool
   * registry. A bot that is not running picks it up on start, so only
   * per-bot errors make the apply partial (MCP precedent).
   */
  async #applyToolCommandPolicy(policy: ToolCommandPolicy): Promise<{
    applied: boolean;
    bots: Array<{ botId: string; refreshed: boolean; error?: string }>;
  }> {
    const bots: Array<{ botId: string; refreshed: boolean; error?: string }> = [];
    for (const bot of this.#bots.values()) {
      try {
        bots.push({
          botId: bot.id,
          refreshed: (await bot.refreshToolCommandPolicy(policy)) === 'refreshed',
        });
      } catch (error) {
        bots.push({
          botId: bot.id, refreshed: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { applied: bots.every((bot) => !bot.error), bots };
  }

  #registerBot(botConfig: ResolvedConfig['bots'][number], global = this.#config.global): void {
    const bot = new BotRuntime({
      config: botConfig,
      global,
      rootDir: ROOT_DIR,
      dataDir: DATA_DIR,
      events: this.#events,
      logger: this.#logger,
      tasks: this.#tasks,
      storage: this.#storage,
      registries,
      mcp: this.#mcp,
    });
    // Not critical: one dead bot must never take the runtime with it.
    // Supervisor first: if registration throws, #bots holds no half-state.
    this.#supervisor.register(bot, { critical: false });
    this.#bots.set(botConfig.id, bot);
    this.#botFailures.delete(botConfig.id);
  }

  /**
   * Register one bot, isolating construction/registration failures: the
   * failure is recorded for the admin plane (state=crashed + scrubbed
   * error, retryable via restart) and boot/reload carries on with the
   * remaining bots. Returns true when the bot is registered.
   */
  #tryRegisterBot(botConfig: ResolvedConfig['bots'][number], global = this.#config.global): boolean {
    try {
      this.#registerBot(botConfig, global);
      return true;
    } catch (error) {
      const detail = scrub(error instanceof Error ? error.message : String(error));
      this.#botFailures.set(botConfig.id, { config: botConfig, error: detail, at: Date.now() });
      this.#logger.error(
        { bot: botConfig.id, err: detail },
        'bot failed to construct/register; isolated as crashed (fix config and restart it from the admin console)',
      );
      return false;
    }
  }

  /** Re-attempt construction + start for a bot in #botFailures. */
  async #retryFailedBot(botId: string): Promise<boolean> {
    const failure = this.#botFailures.get(botId);
    if (!failure) return false;
    const config = this.#config.bots.find((bot) => bot.id === botId) ?? failure.config;
    if (!this.#tryRegisterBot(config)) return false;
    return this.#supervisor.startComponent(`bot:${botId}`);
  }

  /**
   * Snapshots for the admin plane: live bots overlaid with supervisor
   * lifecycle state (crashed + scrubbed last error + restarts), plus a
   * synthetic crashed snapshot per construction-failed bot so it stays
   * visible and restartable instead of vanishing from the dashboard.
   */
  #snapshots(): BotSnapshot[] {
    const statuses = new Map(this.#supervisor.status().map((status) => [status.name, status]));
    const snapshots = [...this.#bots.values()].map((bot) => {
      const snapshot = bot.snapshot();
      const status = statuses.get(bot.name);
      if (!status) return snapshot;
      return {
        ...snapshot,
        state: status.state,
        ...(status.lastError === undefined ? {} : { lastError: scrub(status.lastError) }),
        restarts: status.restarts,
      };
    });
    for (const [id, failure] of this.#botFailures) {
      if (this.#bots.has(id)) continue;
      snapshots.push({
        id,
        name: failure.config.name,
        running: false,
        adapter: failure.config.adapter,
        model: failure.config.ai.model,
        provider: failure.config.ai.provider,
        gateway: { connected: false, ping: -1, reconnects: 0 },
        sessions: 0,
        plugins: [],
        pipeline: { handled: 0, replied: 0, skipped: 0, aiFailures: 0, rateLimited: 0 },
        state: 'crashed',
        lastError: failure.error,
        restarts: 0,
      });
    }
    return snapshots;
  }

  /**
   * Load `extensions/*.ts` before storage/bots start.
   *
   * This is the non-plugin extension path: a module here gets the registries
   * and can add AI providers, gateways, storage drivers or memory adapters.
   * The directory is optional, and one broken extension never blocks boot.
   * The bundled demo extension is gated off by default
   * (src/core/extension-gate.ts); operator-placed modules always load.
   */
  async #loadExtensions(): Promise<void> {
    const dir = process.env.MOHO_COMPILED === '1'
      ? path.join(ROOT_DIR, 'dist', 'extensions')
      : path.join(ROOT_DIR, 'extensions');
    let entries: string[];
    try {
      entries = (await fs.readdir(dir)).filter((f) => /\.(ts|js|mjs)$/.test(f) && !f.endsWith('.d.ts')).sort();
    } catch {
      return; // no extensions/ directory - perfectly normal
    }

    const demoEnabled = demoExtensionEnabled(this.#config.global.extensions.demo);
    for (const file of entries) {
      if (!shouldLoadExtension(file, demoEnabled)) {
        this.#logger.info(
          { extension: file },
          'demo extension skipped (enable via global config extensions.demo: true or MOHO_DEMO_EXTENSION=1)',
        );
        continue;
      }
      const full = path.join(dir, file);
      try {
        const mod: unknown = await import(`${pathToFileURL(full).href}?v=${Date.now()}`);
        const register = (mod as { register?: unknown; default?: unknown }).register
          ?? (mod as { default?: unknown }).default;
        if (typeof register === 'function') {
          await (register as (r: typeof registries, l: Logger) => unknown)(registries, this.#logger);
        }
        this.#logger.info({ extension: file }, 'extension loaded');
      } catch (error) {
        this.#logger.error(
          { extension: file, err: error instanceof Error ? error.message : String(error) },
          'extension failed to load (skipped)',
        );
      }
    }

    this.#logger.info(
      {
        providers: registries.providers.names(),
        gateways: registries.gateways.names(),
        storages: registries.storages.names(),
        memories: registries.memories.names(),
      },
      'extension registries ready',
    );
  }

  #logGatewayEvents(): void {
    this.#events.on('gateway:ready', ({ botId, username }) =>
      this.#logger.info({ bot: botId, username }, 'gateway ready'),
    );
    this.#events.on('gateway:disconnect', ({ botId, reason }) => {
      this.#logger.warn({ bot: botId, reason }, 'gateway disconnected');
    });
    this.#events.on('gateway:error', ({ botId, error }) => {
      this.#logger.error({ bot: botId, err: error }, 'gateway error');
    });
    this.#events.on('plugin:error', ({ pluginId, error, phase }) => {
      this.#logger.warn({ plugin: pluginId, phase, err: error }, 'plugin error');
    });
  }

  #installSignalHandlers(): void {
    const onSignal = (signal: NodeJS.Signals) => {
      this.#logger.info({ signal }, 'signal received');
      void this.shutdown(0);
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
  }

  async shutdown(code: number): Promise<void> {
    if (this.#shuttingDown) return;
    this.#shuttingDown = true;
    this.#logger.info('shutting down');

    const timeout = setTimeout(() => {
      this.#logger.error('graceful shutdown timed out; forcing exit');
      (this.#options.exit ?? process.exit)(code === 0 ? 1 : code);
    }, this.#config?.global.supervisor.shutdownTimeoutMs ?? 10_000);
    timeout.unref?.();

    try {
      await this.#mcp?.stop();
      await this.#admin?.stop();
      await this.#futureRunner?.stop(3000);
      await this.#hotReload?.stop();
      await this.#tasks?.stopAll(3000);
      await this.#supervisor?.shutdown();
      await this.#storage?.close();
    } catch (error) {
      this.#logger.error({ err: error instanceof Error ? error.message : String(error) }, 'shutdown error');
    } finally {
      clearTimeout(timeout);
      this.#logger.info('bye');
      (this.#options.exit ?? process.exit)(code);
    }
  }
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const runtime = new Runtime();
  runtime.boot().catch((error: unknown) => {
    // Boot failure is the ONE place where exiting is correct: nothing is running yet.
    console.error('[mohobot] fatal boot error:', error instanceof Error ? error.stack : error);
    process.exit(1);
  });
}
