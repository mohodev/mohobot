/**
 * AstrBot `/api/v1/chat*` 域（第二波 15/18/19，流式 runs 除外）。
 *
 * Real: webchat sessions / projects / side threads CRUD + latest-user
 * message edit, persisted in SQLite via {@link ChatStore}
 * (`<dataDir>/chat/chat.db`, never JSON files, never the guarded main db).
 * Session list/detail shapes mirror the frontend consumers
 * (useSessions.ts / useMessages.ts / useProjects.ts): paginated
 * `{sessions,page,page_size,total}` when page params are present, the
 * legacy bare array otherwise; detail `{session,history,threads,project,
 * active_runs,page,page_size,total,has_more}` with page 1 = newest chunk.
 *
 * Streaming runs are real (chat-runs.ts): send / run-stream resume /
 * stop / regenerate / thread send execute through the formal pipeline
 * via the injected chat runner, and `active_runs` lists live runs.
 * Chat configs are real: production wiring (AdminServer) serves the
 * config-profiles store as `[{id, conf_id, name}]` via deps.chatConfigs
 * (501 only when that dep is not wired, e.g. bare unit contexts).
 * Transcriptions are real against a configured OpenAI-compatible
 * speech_to_text provider (providers domain store); with none
 * configured they fail explicitly instead of faking a transcript.
 * Chat websockets are real (chat-ws.ts): chat/ws and unified-chat/ws
 * dispatch send/stop frames onto the same run handlers as the SSE
 * routes, with framework header/subprotocol auth (never a query
 * token). Project workspace files are real (chat-workspace.ts):
 * read-only listing/preview/download from a managed directory under
 * DATA_DIR with traversal/symlink containment. Live voice chat is
 * real (chat-live-ws.ts): utterance-buffered audio (binary or
 * base64 chunks, silence/commit endpointing -- no streaming VAD)
 * through the configured STT provider, the same formal chat
 * pipeline, and chunked TTS audio back; unconfigured STT/TTS is an
 * explicit error frame, never fake speech. No dashboard code opens
 * it yet (liveWebSocketUrl has no caller), so its frame protocol
 * follows this domain's {ct,t,message_id,session_id,data}
 * convention and is documented in chat-live-ws.ts.
 * Audio transcription is real: POST /chat/transcriptions resolves the
 * requested (or first enabled) speech_to_text provider from
 * <DATA_DIR>/config.json and calls {api_base}/audio/transcriptions;
 * no usable STT provider is an explicit 422, never fake text.
 * Speech synthesis is real: POST /chat/tts (registry-only; the generated
 * frontend client has no TTS call surface yet, only STT) resolves the
 * requested (or first enabled) text_to_speech provider, calls
 * {api_base}/audio/speech via src/ai/tts.ts and stores the audio through
 * the files domain, returning the attachment reference + download url.
 * No usable TTS provider is an explicit degraded 422, never fake audio.
 * Discord voice-channel playback is not wired.
 * Chat websockets (chat/ws, unified-chat/ws), live voice
 * (live-chat/ws) and project workspace files are real (chat-ws.ts /
 * chat-live-ws.ts / chat-workspace.ts). debug-chat.ts bypasses the
 * pipeline and is not used here.
 *
 * Ownership: sessions/projects/threads are scoped to the authenticated
 * principal (creator). Without a principal (local/dev wiring) the creator
 * is `guest` and only guest-owned rows are visible.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { defineRoute, type V1Context, type V1Route } from '../registry.js';
import {
  ChatStoreError, bodyOf, depsOf, err, intOf, normalizeRecordContent, ok, rec,
  paramsOf, principalIdOf, queryOf, storeFor, str, threadSessionKey,
  type ChatProjectRow, type ChatSessionRow, type ChatStore, type Rec, type Result,
} from './chat-store.js';
import {
  activeRunsForSession, regenerateChatMessage, resumeChatRun, sendChatMessage,
  sendThreadMessage, stopChatSession,
} from './chat-runs.js';
import { chatWebSocketHttpHandler, handleChatWebSocket } from './chat-ws.js';
import { handleLiveWebSocket, liveWebSocketHttpHandler } from './chat-live-ws.js';
import {
  downloadProjectWorkspaceFile, getProjectWorkspaceFile, listProjectWorkspaceFiles,
} from './chat-workspace.js';
import {
  ProviderSelectionError, loadConfiguredProviders, resolveCapabilityEndpoint,
} from '../../../ai/configured-providers.js';
import {
  OpenAICompatibleTtsClient, TTS_MAX_INPUT_CHARS, TTS_RESPONSE_FORMATS,
  TtsError, isTtsResponseFormat,
} from '../../../ai/tts.js';
import { resolveDataDir } from '../../../core/data-dir.js';
import { logicalWorkspacePath } from '../../../core/chat-workspace.js';
import { FilesStore, FilesStoreError, fileKind } from './files-store.js';

export type { ChatDeps } from './chat-store.js';

const PLATFORM_ID = /^[A-Za-z0-9_-]{1,64}$/;
const WORKSPACE_TYPES = new Set(['session', 'project', 'custom']);

function creatorOf(ctx: V1Context): string {
  return principalIdOf(ctx) ?? 'guest';
}

/** Session visible to this principal, or undefined (404, no existence leak). */
function ownedSession(store: ChatStore, ctx: V1Context, sessionId: string): ChatSessionRow | undefined {
  if (!sessionId) return undefined;
  const session = store.getSession(sessionId);
  if (!session || session.creator !== creatorOf(ctx)) return undefined;
  return session;
}
function ownedProject(store: ChatStore, ctx: V1Context, projectId: string):
  (ChatProjectRow & { creator: string }) | undefined {
  if (!projectId) return undefined;
  const project = store.getProject(projectId);
  if (!project || project.creator !== creatorOf(ctx)) return undefined;
  return project;
}

function sessionView(session: ChatSessionRow): Rec {
  return { ...session };
}
function projectView(ctx: V1Context, project: ChatProjectRow): Rec {
  const { ...rest } = project as ChatProjectRow & { creator?: string };
  delete (rest as Rec).creator;
  const deps = depsOf(ctx);
  rest.resolved_workspace_path = logicalWorkspacePath(
    resolveDataDir({
      dataDir: deps.dataDir ?? deps.opts?.dataDir,
      rootDir: deps.rootDir ?? deps.opts?.rootDir,
    }),
    project,
  );
  return { ...rest };
}

function pagination(query: Rec): { page: number; pageSize: number } | Result {
  const pageRaw = intOf(query.page);
  const sizeRaw = intOf(query.page_size);
  if (query.page !== undefined && (pageRaw === undefined || pageRaw < 1)) {
    return err(400, 'invalid page');
  }
  if (query.page_size !== undefined && (sizeRaw === undefined || sizeRaw < 1)) {
    return err(400, 'invalid page_size');
  }
  return { page: pageRaw ?? 1, pageSize: Math.min(sizeRaw ?? 20, 100) };
}
function isResult(value: unknown): value is Result {
  return Boolean(value) && typeof value === 'object'
    && 'status' in (value as Rec) && 'body' in (value as Rec);
}

async function listSessions(ctx: V1Context): Promise<Result> {
  const query = queryOf(ctx);
  const store = storeFor(ctx);
  const creator = creatorOf(ctx);
  const username = str(query.username);
  // Scoped to the authenticated user; asking for someone else is empty,
  // not an error and never their data.
  if (username && username !== creator) {
    if (query.page !== undefined || query.page_size !== undefined) {
      const page = pagination(query);
      if (isResult(page)) return page;
      return ok({ sessions: [], page: page.page, page_size: page.pageSize, total: 0 });
    }
    return ok([]);
  }
  if (query.page === undefined && query.page_size === undefined) {
    // Legacy shape (useConversations): bare array, capped at 100.
    const { sessions } = store.listSessions({ creator, limit: 100, offset: 0 });
    return ok(sessions.map(sessionView));
  }
  const page = pagination(query);
  if (isResult(page)) return page;
  const { sessions, total } = store.listSessions({
    creator,
    limit: page.pageSize,
    offset: (page.page - 1) * page.pageSize,
  });
  return ok({
    sessions: sessions.map(sessionView),
    page: page.page,
    page_size: page.pageSize,
    total,
  });
}

async function createSession(ctx: V1Context): Promise<Result> {
  const platformId = str(queryOf(ctx).platform_id) || 'webchat';
  if (!PLATFORM_ID.test(platformId)) return err(400, 'invalid platform_id');
  const session = storeFor(ctx).createSession({ creator: creatorOf(ctx), platformId });
  return ok(sessionView(session));
}

async function getSession(ctx: V1Context): Promise<Result> {
  const store = storeFor(ctx);
  const session = ownedSession(store, ctx, str(paramsOf(ctx).session_id));
  if (!session) return err(404, 'session not found');
  const page = pagination(queryOf(ctx));
  if (isResult(page)) return page;
  const pageSize = queryOf(ctx).page_size === undefined ? 50 : page.pageSize;
  const { records, total, hasMore } = store.listMessages(session.session_id, page.page, pageSize);
  const project = session.project_id ? store.getProject(session.project_id) : undefined;
  return ok({
    session: sessionView(session),
    history: records,
    threads: store.listThreadsForSession(session.session_id),
    project: project
      ? { project_id: project.project_id, title: project.title, emoji: project.emoji }
      : null,
    active_runs: activeRunsForSession(session.session_id, creatorOf(ctx)),
    page: page.page,
    page_size: pageSize,
    total,
    has_more: hasMore,
  });
}

async function updateSession(ctx: V1Context): Promise<Result> {
  const store = storeFor(ctx);
  const session = ownedSession(store, ctx, str(paramsOf(ctx).session_id));
  if (!session) return err(404, 'session not found');
  const body = bodyOf(ctx);
  if (!('display_name' in body)) return err(400, 'display_name required');
  const raw = body.display_name;
  if (raw !== null && typeof raw !== 'string') return err(400, 'display_name must be a string');
  const displayName = typeof raw === 'string' ? raw.trim() : null;
  if (displayName && displayName.length > 200) return err(400, 'display_name too long');
  const updated = store.updateSessionDisplayName(session.session_id, displayName || null);
  return ok(sessionView(updated ?? session));
}

async function deleteSession(ctx: V1Context): Promise<Result> {
  const store = storeFor(ctx);
  const session = ownedSession(store, ctx, str(paramsOf(ctx).session_id));
  if (!session) return err(404, 'session not found');
  store.deleteSession(session.session_id);
  return ok({ deleted: true, session_id: session.session_id });
}

async function batchDeleteSessions(ctx: V1Context): Promise<Result> {
  const body = bodyOf(ctx);
  if (!Array.isArray(body.session_ids)) return err(400, 'session_ids (array) required');
  if (body.session_ids.length > 500) return err(400, 'too many session_ids');
  const store = storeFor(ctx);
  const failed: Array<{ session_id: string; reason: string }> = [];
  let deleted = 0;
  for (const raw of body.session_ids) {
    const sessionId = str(raw);
    if (!sessionId) {
      failed.push({ session_id: String(raw ?? ''), reason: 'invalid session_id' });
      continue;
    }
    const session = ownedSession(store, ctx, sessionId);
    if (!session) {
      failed.push({ session_id: sessionId, reason: 'session not found' });
      continue;
    }
    store.deleteSession(sessionId);
    deleted += 1;
  }
  return ok({ deleted_count: deleted, failed_count: failed.length, failed_items: failed });
}

async function updateMessage(ctx: V1Context): Promise<Result> {
  const store = storeFor(ctx);
  const params = paramsOf(ctx);
  const session = ownedSession(store, ctx, str(params.session_id));
  if (!session) return err(404, 'session not found');
  const messageId = intOf(params.message_id);
  if (messageId === undefined) return err(400, 'invalid message_id');
  const content = normalizeRecordContent({ content: bodyOf(ctx).content });
  if (!content) return err(400, 'content with message parts required');
  try {
    const record = store.updateLatestUserMessage(session.session_id, messageId, content);
    return ok({ message: record, session_id: session.session_id });
  } catch (error) {
    if (error instanceof ChatStoreError) return err(error.status, error.message);
    throw error;
  }
}

/* ---------------- projects ---------------- */

function projectInput(body: Rec, partial: boolean):
  { title?: string; emoji?: string; description?: string; workspaceType?: string; workspacePath?: string | null } | Result {
  const out: {
    title?: string; emoji?: string; description?: string;
    workspaceType?: string; workspacePath?: string | null;
  } = {};
  if ('title' in body || !partial) {
    const title = str(body.title);
    if (!title) return err(400, 'title required');
    if (title.length > 200) return err(400, 'title too long');
    out.title = title;
  }
  if ('emoji' in body) {
    if (typeof body.emoji !== 'string') return err(400, 'emoji must be a string');
    if (body.emoji.length > 32) return err(400, 'emoji too long');
    out.emoji = body.emoji;
  }
  if ('description' in body) {
    if (typeof body.description !== 'string') return err(400, 'description must be a string');
    if (body.description.length > 2000) return err(400, 'description too long');
    out.description = body.description;
  }
  if ('workspace_type' in body || !partial) {
    const type = str(body.workspace_type) || 'project';
    if (!WORKSPACE_TYPES.has(type)) return err(400, `invalid workspace_type: ${type}`);
    out.workspaceType = type;
  }
  if ('workspace_path' in body) {
    const raw = body.workspace_path;
    if (raw !== null && typeof raw !== 'string') return err(400, 'workspace_path must be a string');
    const workspacePath = typeof raw === 'string' ? raw.trim() : null;
    if (workspacePath && (workspacePath.length > 1000 || workspacePath.includes('\0'))) {
      return err(400, 'invalid workspace_path');
    }
    out.workspacePath = workspacePath || null;
  }
  const effectiveType = out.workspaceType;
  if (effectiveType === 'custom' && !partial && !out.workspacePath) {
    return err(400, 'workspace_path required for workspace_type=custom');
  }
  if (effectiveType && effectiveType !== 'custom' && out.workspacePath) {
    // A stored path only has meaning for custom workspaces; drop it rather
    // than pretending a session/project workspace lives there.
    out.workspacePath = null;
  }
  return out;
}

async function listProjects(ctx: V1Context): Promise<Result> {
  const projects = storeFor(ctx).listProjects(creatorOf(ctx));
  return ok(projects.map((project) => projectView(ctx, project)));
}

async function createProject(ctx: V1Context): Promise<Result> {
  const input = projectInput(bodyOf(ctx), false);
  if (isResult(input)) return input;
  const project = storeFor(ctx).createProject(creatorOf(ctx), {
    title: input.title!,
    emoji: input.emoji,
    description: input.description,
    workspaceType: input.workspaceType,
    workspacePath: input.workspacePath ?? null,
  });
  return ok(projectView(ctx, project), 201);
}

async function getProject(ctx: V1Context): Promise<Result> {
  const project = ownedProject(storeFor(ctx), ctx, str(paramsOf(ctx).project_id));
  if (!project) return err(404, 'project not found');
  return ok(projectView(ctx, project));
}

async function updateProject(ctx: V1Context): Promise<Result> {
  const store = storeFor(ctx);
  const project = ownedProject(store, ctx, str(paramsOf(ctx).project_id));
  if (!project) return err(404, 'project not found');
  const input = projectInput(bodyOf(ctx), true);
  if (isResult(input)) return input;
  const effectiveType = input.workspaceType ?? project.workspace_type;
  const effectivePath = input.workspacePath !== undefined
    ? input.workspacePath : project.workspace_path;
  if (effectiveType === 'custom' && !effectivePath) {
    return err(400, 'workspace_path required for workspace_type=custom');
  }
  if (effectiveType !== 'custom') input.workspacePath = null;
  const updated = store.updateProject(project.project_id, input);
  return ok(projectView(ctx, updated ?? project));
}

async function deleteProject(ctx: V1Context): Promise<Result> {
  const store = storeFor(ctx);
  const project = ownedProject(store, ctx, str(paramsOf(ctx).project_id));
  if (!project) return err(404, 'project not found');
  store.deleteProject(project.project_id);
  return ok({ deleted: true, project_id: project.project_id });
}

async function listProjectSessions(ctx: V1Context): Promise<Result> {
  const store = storeFor(ctx);
  const project = ownedProject(store, ctx, str(paramsOf(ctx).project_id));
  if (!project) return err(404, 'project not found');
  const sessions = store.listProjectSessions(project.project_id)
    .filter((session) => session.creator === creatorOf(ctx));
  return ok(sessions.map(sessionView));
}

async function addProjectSession(ctx: V1Context): Promise<Result> {
  const store = storeFor(ctx);
  const params = paramsOf(ctx);
  const project = ownedProject(store, ctx, str(params.project_id));
  if (!project) return err(404, 'project not found');
  const session = ownedSession(store, ctx, str(params.session_id));
  if (!session) return err(404, 'session not found');
  store.setSessionProject(session.session_id, project.project_id);
  return ok({
    project_id: project.project_id,
    session_id: session.session_id,
    session: sessionView(store.getSession(session.session_id) ?? session),
  });
}

async function removeProjectSession(ctx: V1Context): Promise<Result> {
  const store = storeFor(ctx);
  const session = ownedSession(store, ctx, str(paramsOf(ctx).session_id));
  if (!session) return err(404, 'session not found');
  const previous = session.project_id;
  store.setSessionProject(session.session_id, null);
  return ok({ session_id: session.session_id, project_id: previous, removed: previous !== null });
}

/* ---------------- threads ---------------- */

async function createThread(ctx: V1Context): Promise<Result> {
  const body = bodyOf(ctx);
  const store = storeFor(ctx);
  const session = ownedSession(store, ctx, str(body.session_id));
  if (!session) return err(404, 'session not found');
  const parentMessageId = intOf(body.parent_message_id);
  if (parentMessageId === undefined) return err(400, 'parent_message_id required');
  const selectedText = typeof body.selected_text === 'string' ? body.selected_text : '';
  if (!selectedText.trim()) return err(400, 'selected_text required');
  if (selectedText.length > 4000) return err(400, 'selected_text too long');
  if (!store.getMessage(session.session_id, parentMessageId)) {
    return err(404, 'parent message not found');
  }
  const { thread, created } = store.createThread(creatorOf(ctx), {
    sessionId: session.session_id,
    parentMessageId,
    selectedText,
  });
  return ok({ ...thread, history: [] }, created ? 201 : 200);
}

async function getThread(ctx: V1Context): Promise<Result> {
  const store = storeFor(ctx);
  const thread = store.getThread(str(paramsOf(ctx).thread_id));
  if (!thread || thread.creator !== creatorOf(ctx)) return err(404, 'thread not found');
  const { creator: _creator, ...view } = thread;
  return ok({ ...view, history: store.allMessages(threadSessionKey(thread.thread_id)) });
}

async function deleteThread(ctx: V1Context): Promise<Result> {
  const store = storeFor(ctx);
  const thread = store.getThread(str(paramsOf(ctx).thread_id));
  if (!thread || thread.creator !== creatorOf(ctx)) return err(404, 'thread not found');
  store.deleteThread(thread.thread_id);
  return ok({ deleted: true, thread_id: thread.thread_id });
}

/* ---------------- transcriptions / configs ---------------- */

interface TranscriptionFile {
  name?: string;
  field?: string;
  filename?: string;
  contentType?: string;
  data?: Buffer;
}

const MAX_TRANSCRIPTION_BYTES = 25 * 1024 * 1024;

/**
 * POST /api/v1/chat/transcriptions (multipart: file + provider_id).
 * Real upstream call to the configured speech_to_text provider; the
 * frontend consumer reads data.text. Errors are explicit: 400 no file,
 * 413 too large, 422 no usable STT provider (incl. unset key env),
 * 502 upstream failure. The API key never leaves this handler.
 */
async function transcribeAudio(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const body = bodyOf(ctx);
  const fields = (body['fields'] && typeof body['fields'] === 'object'
    ? body['fields']
    : {}) as Rec;
  const files = (Array.isArray(body['files']) ? body['files'] : []) as TranscriptionFile[];
  const file = files.find((f) => (f.field ?? f.name) === 'file') ?? files[0];
  if (!file || !file.data || file.data.length === 0) {
    return err(400, 'audio file is required (multipart field "file")');
  }
  if (file.data.length > MAX_TRANSCRIPTION_BYTES) {
    return err(413, `audio file exceeds ${MAX_TRANSCRIPTION_BYTES} bytes`);
  }
  const providerId = str(fields['provider_id']) || str(body['provider_id']) || undefined;
  const rootDir = deps.rootDir ?? deps.opts?.rootDir ?? process.cwd();
  const dataDir = deps.dataDir ?? deps.opts?.dataDir;
  let endpoint;
  try {
    const store = await loadConfiguredProviders({
      rootDir,
      dataDir,
      env: deps.env ?? deps.opts?.env,
    });
    endpoint = resolveCapabilityEndpoint(store, 'speech_to_text', providerId);
  } catch (error) {
    if (error instanceof ProviderSelectionError) return err(422, error.message);
    throw error;
  }
  const form = new FormData();
  form.append(
    'file',
    new Blob([new Uint8Array(file.data)], { type: file.contentType || 'application/octet-stream' }),
    file.filename || 'audio.webm',
  );
  form.append('model', endpoint.model);
  const fetchImpl = deps.fetchImpl ?? deps.opts?.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), endpoint.timeoutMs ?? 60_000);
  try {
    const response = await fetchImpl(`${endpoint.apiBase}/audio/transcriptions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${endpoint.apiKey}` },
      body: form,
      signal: controller.signal,
    });
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      json = undefined;
    }
    if (response.status < 200 || response.status >= 300) {
      return err(502, `transcription upstream failed: HTTP ${response.status} from ${endpoint.apiBase}/audio/transcriptions`);
    }
    const text = (json as Rec | undefined)?.['text'];
    if (typeof text !== 'string') {
      return err(502, 'transcription upstream response did not contain text');
    }
    return ok({ text, provider_id: endpoint.providerId, model: endpoint.model });
  } catch (error) {
    if ((error as Error).name === 'AbortError') return err(504, 'transcription upstream timed out');
    return err(502, `transcription upstream failed: ${error instanceof Error ? error.message : 'network error'}`);
  } finally {
    clearTimeout(timer);
  }
}

const ttsFilesStoreCache = new Map<string, FilesStore>();

function filesStoreFor(ctx: V1Context): FilesStore {
  const deps = depsOf(ctx);
  const injected = deps.filesStore ?? deps.files;
  if (injected) return injected;
  const dataDir = deps.dataDir ?? deps.opts?.dataDir;
  const rootDir = deps.rootDir ?? deps.opts?.rootDir;
  const key = resolveDataDir({ dataDir, rootDir });
  let store = ttsFilesStoreCache.get(key);
  if (!store) {
    store = new FilesStore({ dataDir, rootDir });
    ttsFilesStoreCache.set(key, store);
  }
  return store;
}

/**
 * POST /api/v1/chat/tts (json: text|input, provider_id?, voice?,
 * response_format?, speed?, instructions?).
 * Real upstream synthesis against the configured text_to_speech provider;
 * the audio is stored via the files domain and the response carries the
 * attachment reference (attachment_id/filename/type/url, the shape the
 * chat UI stages attachments from) plus provider/model/voice/format.
 * Errors are explicit: 400 empty text / bad format / bad speed, 413 text
 * over the input cap, 422 degraded when no usable TTS provider is
 * configured (incl. unset key env), 502/504 upstream failure/timeout.
 * The API key never leaves this handler; no audio is ever fabricated.
 */
async function synthesizeSpeech(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  const body = bodyOf(ctx);
  const text = typeof body['text'] === 'string' ? body['text']
    : typeof body['input'] === 'string' ? body['input'] : '';
  if (!text.trim()) return err(400, 'tts text is required (json field "text")');
  if (text.length > TTS_MAX_INPUT_CHARS) {
    return err(413, `tts text exceeds ${TTS_MAX_INPUT_CHARS} characters (got ${text.length}); split it into shorter segments`);
  }
  const formatRaw = body['response_format'] ?? body['format'] ?? 'mp3';
  if (!isTtsResponseFormat(formatRaw)) {
    return err(400, `unsupported tts response_format "${String(formatRaw)}" (supported: ${TTS_RESPONSE_FORMATS.join(', ')})`);
  }
  const speed = body['speed'];
  if (speed !== undefined && (typeof speed !== 'number' || !Number.isFinite(speed) || speed < 0.25 || speed > 4)) {
    return err(400, 'tts speed must be a number between 0.25 and 4');
  }
  const providerId = str(body['provider_id']) || undefined;
  const rootDir = deps.rootDir ?? deps.opts?.rootDir ?? process.cwd();
  const dataDir = deps.dataDir ?? deps.opts?.dataDir;
  let endpoint;
  try {
    const store = await loadConfiguredProviders({
      rootDir,
      dataDir,
      env: deps.env ?? deps.opts?.env,
    });
    endpoint = resolveCapabilityEndpoint(store, 'text_to_speech', providerId);
  } catch (error) {
    if (error instanceof ProviderSelectionError) return err(422, `degraded: ${error.message}`);
    throw error;
  }
  const client = new OpenAICompatibleTtsClient({
    baseUrl: endpoint.apiBase,
    apiKey: endpoint.apiKey,
    model: endpoint.model,
    voice: endpoint.voice,
    timeoutMs: endpoint.timeoutMs ?? 60_000,
    fetchImpl: deps.fetchImpl ?? deps.opts?.fetchImpl ?? fetch,
  });
  let result;
  try {
    result = await client.synthesize({
      text,
      voice: str(body['voice']) || undefined,
      responseFormat: formatRaw,
      speed: typeof speed === 'number' ? speed : undefined,
      instructions: str(body['instructions']) || undefined,
      signal: ctx.signal,
    });
  } catch (error) {
    if (error instanceof TtsError) return err(error.status, error.message);
    throw error;
  }
  let meta;
  try {
    meta = filesStoreFor(ctx).put({
      filename: `tts-speech.${result.format}`,
      contentType: result.contentType,
      data: result.audio,
      owner: principalIdOf(ctx) ?? null,
    });
  } catch (error) {
    if (error instanceof FilesStoreError) return err(error.status, error.message);
    throw error;
  }
  return ok({
    attachment_id: meta.id,
    id: meta.id,
    filename: meta.storedFilename,
    stored_filename: meta.storedFilename,
    original_name: meta.originalName,
    type: fileKind(meta.contentType),
    content_type: meta.contentType,
    mime_type: meta.contentType,
    size: meta.size,
    sha256: meta.sha256,
    url: `/api/v1/files/${encodeURIComponent(meta.id)}/content`,
    provider_id: endpoint.providerId,
    model: result.model,
    voice: result.voice,
    format: result.format,
  });
}

async function chatConfigs(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  if (deps.chatConfigs) return ok(await deps.chatConfigs());
  return err(501, 'chat config profiles are not wired into the v1 chat domain (deps.chatConfigs)');
}

const read = { permission: 'chat.read', risk: 'read', confirmation: false, auth: 'session', status: 'real', transport: 'json' } as const;
const writeReversible = { permission: 'chat.write', risk: 'reversible', confirmation: false, auth: 'session', status: 'real', transport: 'json' } as const;
const writeImpact = { permission: 'chat.write', risk: 'impact', confirmation: true, auth: 'session', status: 'real', transport: 'json' } as const;
const writeDangerous = { permission: 'chat.write', risk: 'dangerous', confirmation: true, auth: 'session', status: 'real', transport: 'json' } as const;

export const routes: V1Route[] = [
  // Streaming runs: handlers live in chat-runs.ts (formal pipeline via
  // the injected chat runner; explicit error events when unwired).
  defineRoute({
    method: 'POST', path: '/api/v1/chat', action: 'v1.chat.send',
    permission: 'chat.write', risk: 'reversible', confirmation: false, auth: 'session',
    status: 'real', transport: 'sse',
    handler: (ctx: V1Context) => sendChatMessage(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/chat/transcriptions', action: 'v1.chat.transcriptions',
    permission: 'chat.write', risk: 'reversible', confirmation: false, auth: 'session',
    status: 'real', transport: 'multipart',
    handler: (ctx: V1Context) => transcribeAudio(ctx),
  }),
  // Registry-only (no generated-client call surface yet): real synthesis
  // via the configured text_to_speech provider, delivered as a files
  // attachment. Static segment, registered before any {param} chat route.
  defineRoute({
    method: 'POST', path: '/api/v1/chat/tts', action: 'v1.chat.tts',
    permission: 'chat.write', risk: 'reversible', confirmation: false, auth: 'session',
    status: 'real', transport: 'json',
    handler: (ctx: V1Context) => synthesizeSpeech(ctx),
  }),
  // Real websockets (chat-ws.ts): the dashboard's websocket transport
  // mode opens unified-chat/ws and sends {ct:'chat',t:'send'} frames;
  // chat/ws is the same channel for generated-client consumers. Both
  // dispatch onto sendChatMessage/stopChatSession, so run events,
  // persistence and stop semantics are identical to SSE. Auth is the
  // framework upgrade chain (Authorization header or
  // mohobot.bearer.<token> subprotocol, never a query token); a plain
  // HTTP hit gets an explicit 426 from the handler.
  // live-chat/ws is real (chat-live-ws.ts): utterance-buffered voice
  // turns -- audio chunks in, configured STT, the same formal chat
  // pipeline, chunked TTS audio out, explicit error frames when
  // STT/TTS is unconfigured (text turns keep working). Same upgrade
  // auth as chat/ws; a plain HTTP hit gets the same explicit 426.
  defineRoute({
    method: 'GET', path: '/api/v1/chat/ws', action: 'v1.chat.ws',
    permission: 'chat.write', risk: 'reversible', confirmation: false, auth: 'session',
    status: 'real', transport: 'ws',
    handler: (ctx: V1Context) => chatWebSocketHttpHandler(),
    wsHandler: handleChatWebSocket,
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/live-chat/ws', action: 'v1.chat.live-ws',
    permission: 'chat.write', risk: 'reversible', confirmation: false, auth: 'session',
    status: 'real', transport: 'ws',
    handler: (ctx: V1Context) => liveWebSocketHttpHandler(),
    wsHandler: handleLiveWebSocket,
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/unified-chat/ws', action: 'v1.chat.unified-ws',
    permission: 'chat.write', risk: 'reversible', confirmation: false, auth: 'session',
    status: 'real', transport: 'ws',
    handler: (ctx: V1Context) => chatWebSocketHttpHandler(),
    wsHandler: handleChatWebSocket,
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/chat/sessions', action: 'v1.chat.sessions.list', ...read,
    handler: (ctx: V1Context) => listSessions(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/chat/sessions/new', action: 'v1.chat.sessions.create',
    ...writeReversible,
    handler: (ctx: V1Context) => createSession(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/chat/sessions/batch-delete', action: 'v1.chat.sessions.batch-delete',
    ...writeDangerous,
    handler: (ctx: V1Context) => batchDeleteSessions(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/chat/sessions/{session_id}', action: 'v1.chat.sessions.get', ...read,
    handler: (ctx: V1Context) => getSession(ctx),
  }),
  defineRoute({
    method: 'PATCH', path: '/api/v1/chat/sessions/{session_id}', action: 'v1.chat.sessions.update',
    ...writeReversible,
    handler: (ctx: V1Context) => updateSession(ctx),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/chat/sessions/{session_id}', action: 'v1.chat.sessions.delete',
    ...writeDangerous,
    handler: (ctx: V1Context) => deleteSession(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/chat/sessions/{session_id}/stop', action: 'v1.chat.sessions.stop',
    permission: 'chat.write', risk: 'reversible', confirmation: false, auth: 'session',
    status: 'real', transport: 'json',
    handler: (ctx: V1Context) => stopChatSession(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/chat/runs/{run_id}/stream', action: 'v1.chat.runs.stream',
    permission: 'chat.read', risk: 'read', confirmation: false, auth: 'session',
    status: 'real', transport: 'sse',
    handler: (ctx: V1Context) => resumeChatRun(ctx),
  }),
  defineRoute({
    method: 'PATCH', path: '/api/v1/chat/sessions/{session_id}/messages/{message_id}',
    action: 'v1.chat.messages.update', ...writeImpact,
    handler: (ctx: V1Context) => updateMessage(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/chat/sessions/{session_id}/messages/{message_id}/regenerate',
    action: 'v1.chat.messages.regenerate',
    permission: 'chat.write', risk: 'reversible', confirmation: false, auth: 'session',
    status: 'real', transport: 'sse',
    handler: (ctx: V1Context) => regenerateChatMessage(ctx),
  }),
  // Real: AdminServer wires deps.chatConfigs to the config-profiles
  // store ([{id, conf_id, name}]); the handler 501s only unwired.
  defineRoute({
    method: 'GET', path: '/api/v1/chat/configs', action: 'v1.chat.configs',
    permission: 'chat.read', risk: 'read', confirmation: false, auth: 'session',
    status: 'real', transport: 'json',
    handler: (ctx: V1Context) => chatConfigs(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/chat/threads', action: 'v1.chat.threads.create', ...writeReversible,
    handler: (ctx: V1Context) => createThread(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/chat/threads/{thread_id}', action: 'v1.chat.threads.get', ...read,
    handler: (ctx: V1Context) => getThread(ctx),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/chat/threads/{thread_id}', action: 'v1.chat.threads.delete',
    ...writeImpact,
    handler: (ctx: V1Context) => deleteThread(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/chat/threads/{thread_id}/messages', action: 'v1.chat.threads.send',
    permission: 'chat.write', risk: 'reversible', confirmation: false, auth: 'session',
    status: 'real', transport: 'sse',
    handler: (ctx: V1Context) => sendThreadMessage(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/chat/projects', action: 'v1.chat.projects.list', ...read,
    handler: (ctx: V1Context) => listProjects(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/chat/projects', action: 'v1.chat.projects.create', ...writeReversible,
    handler: (ctx: V1Context) => createProject(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/chat/projects/{project_id}', action: 'v1.chat.projects.get', ...read,
    handler: (ctx: V1Context) => getProject(ctx),
  }),
  defineRoute({
    method: 'PATCH', path: '/api/v1/chat/projects/{project_id}', action: 'v1.chat.projects.update',
    ...writeReversible,
    handler: (ctx: V1Context) => updateProject(ctx),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/chat/projects/{project_id}', action: 'v1.chat.projects.delete',
    ...writeDangerous,
    handler: (ctx: V1Context) => deleteProject(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/chat/projects/{project_id}/sessions',
    action: 'v1.chat.projects.sessions', ...read,
    handler: (ctx: V1Context) => listProjectSessions(ctx),
  }),
  // Real workspace files (chat-workspace.ts): read-only list/preview/
  // download from a managed directory under DATA_DIR
  // (chat/workspaces/projects|/sessions/<id>), materialised on first
  // access, with traversal/symlink containment and text/size caps.
  // A custom workspace_path outside that managed tree is an explicit
  // 422, never an arbitrary host read. No write route exists in the
  // AstrBot surface and the panel is read-only, so none is invented.
  defineRoute({
    method: 'GET', path: '/api/v1/chat/projects/{project_id}/workspace/files',
    action: 'v1.chat.projects.workspace.files',
    permission: 'chat.read', risk: 'read', confirmation: false, auth: 'session',
    status: 'real', transport: 'json',
    handler: (ctx: V1Context) => listProjectWorkspaceFiles(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/chat/projects/{project_id}/workspace/file',
    action: 'v1.chat.projects.workspace.file',
    permission: 'chat.read', risk: 'read', confirmation: false, auth: 'session',
    status: 'real', transport: 'json',
    handler: (ctx: V1Context) => getProjectWorkspaceFile(ctx),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/chat/projects/{project_id}/workspace/file/download',
    action: 'v1.chat.projects.workspace.download',
    permission: 'chat.read', risk: 'read', confirmation: false, auth: 'session',
    status: 'real', transport: 'binary',
    handler: (ctx: V1Context) => downloadProjectWorkspaceFile(ctx),
  }),
  defineRoute({
    method: 'POST', path: '/api/v1/chat/projects/{project_id}/sessions/{session_id}',
    action: 'v1.chat.projects.sessions.add', ...writeReversible,
    handler: (ctx: V1Context) => addProjectSession(ctx),
  }),
  defineRoute({
    method: 'DELETE', path: '/api/v1/chat/projects/sessions/{session_id}',
    action: 'v1.chat.projects.sessions.remove', ...writeReversible,
    handler: (ctx: V1Context) => removeProjectSession(ctx),
  }),
];
