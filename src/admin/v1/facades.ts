/**
 * Frozen domain facade interfaces for the `/api/v1` adaptation layer
 * (stage 1). Status after integration: NO domain handler consumes
 * `ctx.deps.facades` — every domain (chat, skills, plugins, providers,
 * ...) landed its real implementation directly in `domains/*.ts`
 * against the backend services in `V1Deps`, so e.g. skills CRUD/files
 * are real routes even though `SkillsFacade` below is still the 409
 * default. The defaults therefore describe this unused surface only,
 * NOT feature availability; do not read them as "unimplemented".
 *
 * The surface is retained (AdminServer still accepts
 * `AdminServerOptions.v1Facades` overrides) so removing it stays a
 * deliberate framework change: coordinate first, `V1Deps.facades` and
 * the server option are public wiring. Until then the defaults throw
 * a 409-shaped error: an unwired facade must never fake success.
 */
import { HttpError } from '../api-errors.js';

/** 409-shaped "facade not implemented yet" error (error envelope upstream). */
export class V1FacadeUnavailableError extends HttpError {
  constructor(facade: string, method: string) {
    super(409, `${facade}.${method} is not implemented in MohoBot yet`);
    this.name = 'V1FacadeUnavailableError';
  }
}

export type V1FacadeInput = Record<string, unknown>;
export type V1FacadeResult = unknown;

export interface ChatFacade {
  listSessions(input: V1FacadeInput): Promise<V1FacadeResult>;
  createSession(input: V1FacadeInput): Promise<V1FacadeResult>;
  getSession(sessionId: string): Promise<V1FacadeResult>;
  updateSession(sessionId: string, input: V1FacadeInput): Promise<V1FacadeResult>;
  deleteSession(sessionId: string): Promise<V1FacadeResult>;
  /** Send one chat message through the real pipeline (memory/plugins intact). */
  send(input: V1FacadeInput): Promise<V1FacadeResult>;
  /** Stream a chat run; yields SSE-ready chunks. */
  stream(input: V1FacadeInput): AsyncIterable<unknown>;
  transcribe(input: V1FacadeInput): Promise<V1FacadeResult>;
  listThreads(input: V1FacadeInput): Promise<V1FacadeResult>;
  createThread(input: V1FacadeInput): Promise<V1FacadeResult>;
  listProjects(input: V1FacadeInput): Promise<V1FacadeResult>;
  createProject(input: V1FacadeInput): Promise<V1FacadeResult>;
}

export interface ConversationsFacade {
  list(input: V1FacadeInput): Promise<V1FacadeResult>;
  filterOptions(): Promise<V1FacadeResult>;
  get(conversationId: string): Promise<V1FacadeResult>;
  update(conversationId: string, input: V1FacadeInput): Promise<V1FacadeResult>;
  delete(conversationId: string): Promise<V1FacadeResult>;
  batchDelete(input: V1FacadeInput): Promise<V1FacadeResult>;
  export(input: V1FacadeInput): Promise<V1FacadeResult>;
  replaceMessages(conversationId: string, input: V1FacadeInput): Promise<V1FacadeResult>;
}

export interface PluginsFacade {
  list(input: V1FacadeInput): Promise<V1FacadeResult>;
  get(pluginId: string): Promise<V1FacadeResult>;
  setEnabled(pluginId: string, enabled: boolean): Promise<V1FacadeResult>;
  reload(pluginId: string): Promise<V1FacadeResult>;
  uninstall(pluginId: string): Promise<V1FacadeResult>;
  getConfig(pluginId: string): Promise<V1FacadeResult>;
  updateConfig(pluginId: string, input: V1FacadeInput): Promise<V1FacadeResult>;
  install(input: V1FacadeInput): Promise<V1FacadeResult>;
  listSources(): Promise<V1FacadeResult>;
  updateSources(input: V1FacadeInput): Promise<V1FacadeResult>;
}

export interface ConfigFacade {
  getSystemConfig(): Promise<V1FacadeResult>;
  updateSystemConfig(input: V1FacadeInput): Promise<V1FacadeResult>;
  systemConfigSchema(): Promise<V1FacadeResult>;
  listProfiles(): Promise<V1FacadeResult>;
  getProfile(configId: string): Promise<V1FacadeResult>;
  createProfile(input: V1FacadeInput): Promise<V1FacadeResult>;
  updateProfile(configId: string, input: V1FacadeInput): Promise<V1FacadeResult>;
  deleteProfile(configId: string): Promise<V1FacadeResult>;
  listRoutes(): Promise<V1FacadeResult>;
  replaceRoutes(input: V1FacadeInput): Promise<V1FacadeResult>;
}

export interface FilesFacade {
  upload(input: V1FacadeInput): Promise<V1FacadeResult>;
  get(attachmentId: string): Promise<V1FacadeResult>;
  download(attachmentId: string): Promise<V1FacadeResult>;
  delete(attachmentId: string): Promise<V1FacadeResult>;
  initChunkedUpload(input: V1FacadeInput): Promise<V1FacadeResult>;
  uploadChunk(input: V1FacadeInput): Promise<V1FacadeResult>;
  completeChunkedUpload(input: V1FacadeInput): Promise<V1FacadeResult>;
  abortChunkedUpload(input: V1FacadeInput): Promise<V1FacadeResult>;
}

export interface KnowledgeFacade {
  list(): Promise<V1FacadeResult>;
  get(kbId: string): Promise<V1FacadeResult>;
  create(input: V1FacadeInput): Promise<V1FacadeResult>;
  update(kbId: string, input: V1FacadeInput): Promise<V1FacadeResult>;
  delete(kbId: string): Promise<V1FacadeResult>;
  listDocuments(kbId: string, input: V1FacadeInput): Promise<V1FacadeResult>;
  uploadDocument(kbId: string, input: V1FacadeInput): Promise<V1FacadeResult>;
  deleteDocument(kbId: string, documentId: string): Promise<V1FacadeResult>;
  retrieve(kbId: string, input: V1FacadeInput): Promise<V1FacadeResult>;
}

export interface BotsFacade {
  list(): Promise<V1FacadeResult>;
  get(botId: string): Promise<V1FacadeResult>;
  create(input: V1FacadeInput): Promise<V1FacadeResult>;
  update(botId: string, input: V1FacadeInput): Promise<V1FacadeResult>;
  delete(botId: string): Promise<V1FacadeResult>;
  setEnabled(botId: string, enabled: boolean): Promise<V1FacadeResult>;
  test(botId: string): Promise<V1FacadeResult>;
}

export interface ProvidersFacade {
  list(): Promise<V1FacadeResult>;
  get(providerId: string): Promise<V1FacadeResult>;
  create(input: V1FacadeInput): Promise<V1FacadeResult>;
  update(providerId: string, input: V1FacadeInput): Promise<V1FacadeResult>;
  delete(providerId: string): Promise<V1FacadeResult>;
  setEnabled(providerId: string, enabled: boolean): Promise<V1FacadeResult>;
  test(providerId: string): Promise<V1FacadeResult>;
}

export interface PersonasFacade {
  list(input: V1FacadeInput): Promise<V1FacadeResult>;
  get(personaId: string): Promise<V1FacadeResult>;
  create(input: V1FacadeInput): Promise<V1FacadeResult>;
  update(personaId: string, input: V1FacadeInput): Promise<V1FacadeResult>;
  delete(personaId: string): Promise<V1FacadeResult>;
  listFolders(): Promise<V1FacadeResult>;
  createFolder(input: V1FacadeInput): Promise<V1FacadeResult>;
  updateFolder(folderId: string, input: V1FacadeInput): Promise<V1FacadeResult>;
  deleteFolder(folderId: string): Promise<V1FacadeResult>;
}

export interface BackupsFacade {
  list(): Promise<V1FacadeResult>;
  create(input: V1FacadeInput): Promise<V1FacadeResult>;
  download(filename: string): Promise<V1FacadeResult>;
  rename(filename: string, input: V1FacadeInput): Promise<V1FacadeResult>;
  delete(filename: string): Promise<V1FacadeResult>;
  check(filename: string): Promise<V1FacadeResult>;
  import(filename: string, input: V1FacadeInput): Promise<V1FacadeResult>;
}

export interface CronFacade {
  listJobs(): Promise<V1FacadeResult>;
  createJob(input: V1FacadeInput): Promise<V1FacadeResult>;
  updateJob(jobId: string, input: V1FacadeInput): Promise<V1FacadeResult>;
  deleteJob(jobId: string): Promise<V1FacadeResult>;
  runJob(jobId: string): Promise<V1FacadeResult>;
}

export interface McpFacade {
  listServers(): Promise<V1FacadeResult>;
  createServer(input: V1FacadeInput): Promise<V1FacadeResult>;
  updateServer(serverName: string, input: V1FacadeInput): Promise<V1FacadeResult>;
  deleteServer(serverName: string): Promise<V1FacadeResult>;
  setEnabled(serverName: string, enabled: boolean): Promise<V1FacadeResult>;
  testServer(input: V1FacadeInput): Promise<V1FacadeResult>;
}

export interface CommandsFacade {
  list(): Promise<V1FacadeResult>;
  update(commandId: string, input: V1FacadeInput): Promise<V1FacadeResult>;
  conflicts(): Promise<V1FacadeResult>;
}

export interface ToolsFacade {
  list(): Promise<V1FacadeResult>;
  setEnabled(toolId: string, enabled: boolean): Promise<V1FacadeResult>;
  setPermission(toolId: string, input: V1FacadeInput): Promise<V1FacadeResult>;
}

export interface SkillsFacade {
  list(): Promise<V1FacadeResult>;
  upload(input: V1FacadeInput): Promise<V1FacadeResult>;
  update(skillName: string, input: V1FacadeInput): Promise<V1FacadeResult>;
  delete(skillName: string): Promise<V1FacadeResult>;
  downloadArchive(skillName: string): Promise<V1FacadeResult>;
  listFiles(skillName: string): Promise<V1FacadeResult>;
  getFile(skillName: string, filePath: string): Promise<V1FacadeResult>;
  updateFile(skillName: string, filePath: string, input: V1FacadeInput): Promise<V1FacadeResult>;
}

export interface LogsFacade {
  history(input: V1FacadeInput): Promise<V1FacadeResult>;
  export(input: V1FacadeInput): Promise<V1FacadeResult>;
  /** Live log stream; yields SSE-ready chunks. */
  live(input: V1FacadeInput): AsyncIterable<unknown>;
}

export interface StatsFacade {
  overview(): Promise<V1FacadeResult>;
  version(): Promise<V1FacadeResult>;
  providerTokens(input: V1FacadeInput): Promise<V1FacadeResult>;
  storage(): Promise<V1FacadeResult>;
  cleanupStorage(): Promise<V1FacadeResult>;
}

export interface ApiKeysFacade {
  list(): Promise<V1FacadeResult>;
  create(input: V1FacadeInput): Promise<V1FacadeResult>;
  revoke(keyId: string): Promise<V1FacadeResult>;
  delete(keyId: string): Promise<V1FacadeResult>;
}

export interface SessionsFacade {
  activeUmos(): Promise<V1FacadeResult>;
  senders(): Promise<V1FacadeResult>;
  overrides(): Promise<V1FacadeResult>;
  listRules(): Promise<V1FacadeResult>;
  upsertRule(input: V1FacadeInput): Promise<V1FacadeResult>;
  deleteRules(input: V1FacadeInput): Promise<V1FacadeResult>;
  listGroups(): Promise<V1FacadeResult>;
  createGroup(input: V1FacadeInput): Promise<V1FacadeResult>;
  updateGroup(groupId: string, input: V1FacadeInput): Promise<V1FacadeResult>;
  deleteGroup(groupId: string): Promise<V1FacadeResult>;
}

/** Every domain facade, frozen at stage 1. */
export interface V1Facades {
  chat: ChatFacade;
  conversations: ConversationsFacade;
  plugins: PluginsFacade;
  config: ConfigFacade;
  files: FilesFacade;
  knowledge: KnowledgeFacade;
  bots: BotsFacade;
  providers: ProvidersFacade;
  personas: PersonasFacade;
  backups: BackupsFacade;
  cron: CronFacade;
  mcp: McpFacade;
  commands: CommandsFacade;
  tools: ToolsFacade;
  skills: SkillsFacade;
  logs: LogsFacade;
  stats: StatsFacade;
  apiKeys: ApiKeysFacade;
  sessions: SessionsFacade;
}

function unavailable<T extends object>(facade: string, methods: readonly string[]): T {
  const impl: Record<string, unknown> = {};
  for (const method of methods) {
    impl[method] = async () => {
      throw new V1FacadeUnavailableError(facade, method);
    };
  }
  return impl as T;
}

/**
 * Default facades: every method throws {@link V1FacadeUnavailableError}
 * (409). `overrides` are shallow-merged per domain. No domain calls
 * these today (real implementations live in `domains/*.ts`); this is
 * fail-closed plumbing for the retained surface, not a feature gate.
 */
export function createDefaultFacades(overrides: Partial<V1Facades> = {}): V1Facades {
  const defaults: V1Facades = {
    chat: unavailable('chat', ['listSessions', 'createSession', 'getSession', 'updateSession', 'deleteSession', 'send', 'stream', 'transcribe', 'listThreads', 'createThread', 'listProjects', 'createProject']),
    conversations: unavailable('conversations', ['list', 'filterOptions', 'get', 'update', 'delete', 'batchDelete', 'export', 'replaceMessages']),
    plugins: unavailable('plugins', ['list', 'get', 'setEnabled', 'reload', 'uninstall', 'getConfig', 'updateConfig', 'install', 'listSources', 'updateSources']),
    config: unavailable('config', ['getSystemConfig', 'updateSystemConfig', 'systemConfigSchema', 'listProfiles', 'getProfile', 'createProfile', 'updateProfile', 'deleteProfile', 'listRoutes', 'replaceRoutes']),
    files: unavailable('files', ['upload', 'get', 'download', 'delete', 'initChunkedUpload', 'uploadChunk', 'completeChunkedUpload', 'abortChunkedUpload']),
    knowledge: unavailable('knowledge', ['list', 'get', 'create', 'update', 'delete', 'listDocuments', 'uploadDocument', 'deleteDocument', 'retrieve']),
    bots: unavailable('bots', ['list', 'get', 'create', 'update', 'delete', 'setEnabled', 'test']),
    providers: unavailable('providers', ['list', 'get', 'create', 'update', 'delete', 'setEnabled', 'test']),
    personas: unavailable('personas', ['list', 'get', 'create', 'update', 'delete', 'listFolders', 'createFolder', 'updateFolder', 'deleteFolder']),
    backups: unavailable('backups', ['list', 'create', 'download', 'rename', 'delete', 'check', 'import']),
    cron: unavailable('cron', ['listJobs', 'createJob', 'updateJob', 'deleteJob', 'runJob']),
    mcp: unavailable('mcp', ['listServers', 'createServer', 'updateServer', 'deleteServer', 'setEnabled', 'testServer']),
    commands: unavailable('commands', ['list', 'update', 'conflicts']),
    tools: unavailable('tools', ['list', 'setEnabled', 'setPermission']),
    skills: unavailable('skills', ['list', 'upload', 'update', 'delete', 'downloadArchive', 'listFiles', 'getFile', 'updateFile']),
    logs: unavailable('logs', ['history', 'export', 'live']),
    stats: unavailable('stats', ['overview', 'version', 'providerTokens', 'storage', 'cleanupStorage']),
    apiKeys: unavailable('apiKeys', ['list', 'create', 'revoke', 'delete']),
    sessions: unavailable('sessions', ['activeUmos', 'senders', 'overrides', 'listRules', 'upsertRule', 'deleteRules', 'listGroups', 'createGroup', 'updateGroup', 'deleteGroup']),
  };
  return { ...defaults, ...overrides };
}
