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
 * Still degraded (explicit 501, never fake success): chat websockets
 * and project workspace files; see the route comments for the exact
 * blockers. debug-chat.ts bypasses the pipeline and is not used here.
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
function projectView(project: ChatProjectRow): Rec {
  const { ...rest } = project as ChatProjectRow & { creator?: string };
  delete (rest as Rec).creator;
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
  return ok(projects.map(projectView));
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
  return ok(projectView(project), 201);
}

async function getProject(ctx: V1Context): Promise<Result> {
  const project = ownedProject(storeFor(ctx), ctx, str(paramsOf(ctx).project_id));
  if (!project) return err(404, 'project not found');
  return ok(projectView(project));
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
  return ok(projectView(updated ?? project));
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

const RUNS_PENDING =
  'chat websockets are not available yet; use the SSE chat runs (POST /api/v1/chat)';

async function chatConfigs(ctx: V1Context): Promise<Result> {
  const deps = depsOf(ctx);
  if (deps.chatConfigs) return ok(await deps.chatConfigs());
  return err(501, 'chat config profiles are not wired into the v1 chat domain (deps.chatConfigs)');
}

/**
 * Audio transcription via a configured OpenAI-compatible STT provider.
 *
 * The providers domain stores speech_to_text entries (legacy type
 * `openai_whisper_api`) in `<rootDir>/data/config.json`
 * (`provider[]` + `provider_sources[]`); they are stored-only for the
 * bot runtime, but the endpoint config (source `api_base`, env-placeholder
 * key, model) is exactly what `POST {api_base}/audio/transcriptions`
 * needs, so this handler consumes that store read-only. No provider
 * configured / disabled / missing key env is an explicit error, never a
 * fake transcript. Keys are resolved from env placeholders (legacy
 * plaintext in the file is used internally only, never echoed), mirroring
 * the providers domain secret rules.
 */
const MAX_TRANSCRIPTION_BYTES = 25 * 1024 * 1024;
const TRANSCRIPTION_TIMEOUT_MS = 120_000;
const ENV_PLACEHOLDER_RE = /^\$\{([A-Z_][A-Z0-9_]*)\}$/;
const ENV_REF_RE = /^env:([A-Z_][A-Z0-9_]*)$/;

interface TranscriptionDeps {
  rootDir?: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  providersDomain?: { rootDir?: string; env?: Record<string, string | undefined>; fetchImpl?: typeof fetch };
  opts?: { rootDir?: string; env?: Record<string, string | undefined>; fetchImpl?: typeof fetch };
}

function isRec(value: unknown): value is Rec {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function providerTypeOf(entry: Rec): string {
  const explicit = str(entry.provider_type);
  if (explicit) return explicit;
  const type = str(entry.type);
  if (type === 'openai_whisper_api') return 'speech_to_text';
  return type || 'chat_completion';
}

function resolveSecret(value: unknown, env: Record<string, string | undefined>):
  { key: string; keyEnv?: string } {
  const first = Array.isArray(value)
    ? value.find((v) => typeof v === 'string' && v.trim() !== '')
    : value;
  if (typeof first !== 'string' || first.trim() === '') return { key: '' };
  const trimmed = first.trim();
  const placeholder = ENV_PLACEHOLDER_RE.exec(trimmed) ?? ENV_REF_RE.exec(trimmed);
  if (placeholder) return { key: env[placeholder[1]!] ?? '', keyEnv: placeholder[1] };
  return { key: trimmed };
}

async function transcribeAudio(ctx: V1Context): Promise<Result> {
  const body = rec(bodyOf(ctx));
  const files = Array.isArray(body.files) ? body.files.filter(isRec) : [];
  const fields = isRec(body.fields) ? body.fields : {};
  const file = files.find((f) => f.name === 'file') ?? files[0];
  if (!file || !Buffer.isBuffer(file.data)) {
    return err(400, 'multipart audio file field is required');
  }
  if (file.data.length === 0) return err(400, 'audio file is empty');
  if (file.data.length > MAX_TRANSCRIPTION_BYTES) {
    return err(413, `audio file exceeds the ${MAX_TRANSCRIPTION_BYTES} byte transcription limit`);
  }
  const deps = depsOf(ctx) as TranscriptionDeps;
  const rootDir = deps.providersDomain?.rootDir ?? deps.rootDir
    ?? deps.opts?.rootDir ?? process.cwd();
  const env = deps.providersDomain?.env ?? deps.env ?? deps.opts?.env ?? process.env;
  const fetchImpl = deps.providersDomain?.fetchImpl ?? deps.fetchImpl
    ?? deps.opts?.fetchImpl ?? fetch;

  let root: Rec = {};
  try {
    const parsed: unknown = JSON.parse(
      await readFile(path.join(rootDir, 'data', 'config.json'), 'utf8'),
    );
    if (isRec(parsed)) root = parsed;
  } catch {
    root = {};
  }
  const providers = Array.isArray(root.provider) ? root.provider.filter(isRec) : [];
  const sources = Array.isArray(root.provider_sources)
    ? root.provider_sources.filter(isRec) : [];
  const sttProviders = providers.filter(
    (entry) => providerTypeOf(entry) === 'speech_to_text',
  );
  const requestedId = str(fields.provider_id);
  const entry = requestedId
    ? sttProviders.find((candidate) => str(candidate.id) === requestedId)
    : sttProviders.find((candidate) => candidate.enable !== false);
  if (!entry) {
    if (requestedId && providers.some((candidate) => str(candidate.id) === requestedId)) {
      return err(422, `provider "${requestedId}" is not a speech_to_text provider`);
    }
    return err(422, requestedId
      ? `speech_to_text provider "${requestedId}" is not configured`
      : 'no speech_to_text provider is configured; add one in provider settings first');
  }
  if (entry.enable === false) {
    return err(422, `speech_to_text provider "${str(entry.id)}" is disabled`);
  }
  const sourceId = str(entry.provider_source_id);
  const source = sourceId
    ? sources.find((candidate) => str(candidate.id) === sourceId)
    : undefined;
  const apiBaseRaw = str(entry.api_base) || str(entry.baseUrl)
    || (source ? str(source.api_base) : '');
  let apiBase = '';
  try {
    const url = new URL(apiBaseRaw);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:')
      || url.username || url.password) throw new Error('invalid');
    apiBase = apiBaseRaw.replace(/\/+$/, '');
  } catch {
    return err(422, `speech_to_text provider "${str(entry.id)}" has no valid api_base configured`);
  }
  const model = str(entry.model);
  if (!model) {
    return err(422, `speech_to_text provider "${str(entry.id)}" has no model configured`);
  }
  const { key, keyEnv } = resolveSecret(
    entry.key ?? entry.api_key ?? entry.apiKey ?? source?.key, env,
  );
  if (!key && keyEnv) {
    return err(422, `API key env ${keyEnv} is not set in the runtime environment`);
  }

  const form = new FormData();
  form.append('file', new Blob([file.data], {
    type: str(file.contentType) || 'application/octet-stream',
  }), str(file.filename) || 'audio.webm');
  form.append('model', model);
  form.append('response_format', 'json');
  let response: Response;
  try {
    response = await fetchImpl(`${apiBase}/audio/transcriptions`, {
      method: 'POST',
      headers: key ? { authorization: `Bearer ${key}` } : {},
      body: form,
      signal: AbortSignal.timeout(TRANSCRIPTION_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error instanceof Error
      && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return err(timedOut ? 504 : 502, timedOut
      ? `transcription request timed out after ${TRANSCRIPTION_TIMEOUT_MS}ms`
      : 'transcription request failed (network error)');
  }
  if (!response.ok) {
    return err(502, `transcription provider returned HTTP ${response.status}`);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return err(502, 'transcription provider returned invalid JSON');
  }
  const text = isRec(payload) && typeof payload.text === 'string' ? payload.text : '';
  if (!text) return err(502, 'transcription provider returned no text');
  return ok({ text, provider_id: str(entry.id) });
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
  // Degraded, blockers: the v1 transport has no wsHandler wired for the
  // AstrBot chat socket protocol (frame shapes, run resume and stop
  // semantics over one socket), and the frontend's live path is the SSE
  // runs above. Faking an upgrade that drops messages would be worse
  // than the explicit 501. live-chat additionally needs a realtime
  // audio pipeline (streaming STT/TTS + VAD) that does not exist yet;
  // unified-chat needs the multi-platform UMO routing protocol mapped.
  defineRoute({
    method: 'GET', path: '/api/v1/chat/ws', action: 'v1.chat.ws',
    permission: 'chat.write', risk: 'reversible', confirmation: false, auth: 'session',
    status: 'degraded', transport: 'ws',
    handler: async () => err(501, RUNS_PENDING),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/live-chat/ws', action: 'v1.chat.live-ws',
    permission: 'chat.write', risk: 'reversible', confirmation: false, auth: 'session',
    status: 'degraded', transport: 'ws',
    handler: async () => err(501, 'live voice chat is not available in the MohoBot backend'),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/unified-chat/ws', action: 'v1.chat.unified-ws',
    permission: 'chat.write', risk: 'reversible', confirmation: false, auth: 'session',
    status: 'degraded', transport: 'ws',
    handler: async () => err(501, RUNS_PENDING),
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
  // Degraded, blockers: no workspace directory is materialised for a
  // project (workspace_type/path are stored metadata only), and the
  // files domain has no project association or directory-tree/path
  // semantics to map onto safely -- listing a principal's uploads as a
  // project workspace would fake the semantics, and reading a custom
  // workspace_path off disk needs a sandbox/containment design first.
  defineRoute({
    method: 'GET', path: '/api/v1/chat/projects/{project_id}/workspace/files',
    action: 'v1.chat.projects.workspace.files',
    permission: 'chat.read', risk: 'read', confirmation: false, auth: 'session',
    status: 'degraded', transport: 'json',
    handler: async () => err(501, 'project workspace files are not available yet (no workspace directory is materialised)'),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/chat/projects/{project_id}/workspace/file',
    action: 'v1.chat.projects.workspace.file',
    permission: 'chat.read', risk: 'read', confirmation: false, auth: 'session',
    status: 'degraded', transport: 'json',
    handler: async () => err(501, 'project workspace files are not available yet (no workspace directory is materialised)'),
  }),
  defineRoute({
    method: 'GET', path: '/api/v1/chat/projects/{project_id}/workspace/file/download',
    action: 'v1.chat.projects.workspace.download',
    permission: 'chat.read', risk: 'read', confirmation: false, auth: 'session',
    status: 'degraded', transport: 'binary',
    handler: async () => err(501, 'project workspace files are not available yet (no workspace directory is materialised)'),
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
