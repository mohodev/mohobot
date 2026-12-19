// Chat message engine: history paging, SSE + WebSocket streaming,
// stop/regenerate/edit, active-run resume, button interactions and
// plugin-view actions.
//
// Transport contract (backend, unchanged):
//  - SSE: POST /api/v1/chat, POST .../messages/{id}/regenerate,
//    GET /api/v1/chat/runs/{runId}/stream (resume), thread messages and
//    view actions — all `data: {json}` frames (see chatCore).
//  - WS: /api/v1/unified-chat/ws with the session token as the
//    `mohobot.bearer.<token>` subprotocol (never ?token= in the URL —
//    query strings land in logs and the server refuses them). Client
//    sends {ct:'chat', t:'send', session_id, message_id, message, flags,
//    locale, selected_provider, selected_model}; server frames carry
//    message_id for routing and end with t/type 'end'.
import { computed, onBeforeUnmount, reactive, ref, type Ref } from 'vue';
import { chatApi, fileApi } from '@/api/v1';
import { fetchWithAuth, getSessionToken } from '@/api/http';
import { getLocale } from '@/i18n';
import {
  appendError,
  applyStreamPayload,
  buildChatRequestFlags,
  drainSseFrames,
  normalizeHistoryRecord,
  partToPayload,
  type StreamPayloadResult,
} from './chatCore.mjs';
import type {
  ChatRecord,
  ChatSession,
  ChatThread,
  MessagePart,
  SessionProjectRef,
  TransportMode,
} from './types';

export interface HistoryPagination {
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
  loading: boolean;
  error?: string;
}

interface ActiveRun {
  run_id: string;
  turn_id?: string | null;
  status?: string;
  content?: ChatRecord['content'];
}

interface Connection {
  sessionId: string;
  messageId: string;
  runId?: string;
  transport: TransportMode;
  abort?: AbortController;
  ws?: WebSocket;
  botRecord: ChatRecord;
  userRecord?: ChatRecord;
  completed?: boolean;
  errorShown?: boolean;
  botVisible: boolean;
  deferredBeforeBot?: ChatRecord;
}

export interface SendOptions {
  sessionId: string;
  messageId: string;
  parts: MessagePart[];
  transport: TransportMode;
  enableStreaming?: boolean;
  enableReasoning?: boolean;
  selectedProvider?: string;
  selectedModel?: string;
  userRecord?: ChatRecord;
  botRecord: ChatRecord;
  skipUserHistory?: boolean;
  turnId?: string | null;
}

export interface ViewActionInput {
  action_id: string;
  interaction_id: string;
  expected_revision: number;
  data: unknown;
}

export interface ViewReceipt {
  snapshot?: { data: Record<string, unknown>; revision: number };
  error?: { code: string; message: string } | null;
}

function newId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ||
    `${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}

export function useMessages(options: {
  currentSessionId: Ref<string>;
  onSessionsChanged?: () => Promise<void> | void;
  onStreamUpdate?: (sessionId: string) => void;
  connectionErrorText: () => string;
  closedErrorText: () => string;
}) {
  const messagesBySession = reactive<Record<string, ChatRecord[]>>({});
  const loadedSessions = reactive<Record<string, boolean>>({});
  const sessionDetails = reactive<Record<string, ChatSession>>({});
  const sessionProjects = reactive<Record<string, SessionProjectRef | null>>(
    {},
  );
  const paginationBySession = reactive<Record<string, HistoryPagination>>({});
  const connections = reactive<Record<string, Connection>>({});
  const loadingSessionId = ref<string | null>(null);

  const chatWebSockets: Record<string, WebSocket> = {};
  const closingWebSockets = new WeakSet<WebSocket>();
  const deferredAnchors = new WeakMap<ChatRecord, ChatRecord>();
  const mediaCache = new Map<string, Promise<string>>();
  const loadEpochs: Record<string, number> = {};

  const activeMessages = computed(() =>
    options.currentSessionId.value
      ? messagesBySession[options.currentSessionId.value] || []
      : [],
  );
  const loadingMessages = computed(
    () =>
      loadingSessionId.value !== null &&
      loadingSessionId.value === options.currentSessionId.value,
  );

  onBeforeUnmount(cleanupConnections);

  function isSessionRunning(sessionId: string): boolean {
    return Object.values(connections).some(
      (connection) => connection.sessionId === sessionId,
    );
  }

  function isMessageStreaming(message: ChatRecord): boolean {
    const sessionId = options.currentSessionId.value;
    if (!sessionId || message.content.type === 'user') return false;
    return Object.values(connections).some(
      (connection) =>
        connection.sessionId === sessionId &&
        connection.botVisible &&
        (connection.botRecord === message ||
          (connection.botRecord.id != null &&
            String(connection.botRecord.id) === String(message.id))),
    );
  }

  // ---- media ----------------------------------------------------------

  async function resolvePartMedia(part: MessagePart): Promise<void> {
    if (part.embedded_url) return;
    const lookup = part.stored_filename || part.filename || '';
    let cacheKey = '';
    let load: (() => Promise<string>) | null = null;
    if (part.attachment_id) {
      cacheKey = `att:${part.attachment_id}`;
      const url = fileApi.contentUrl(part.attachment_id);
      load = async () => {
        const response = await fetchWithAuth(url);
        if (!response.ok) throw new Error(`Media request failed: ${response.status}`);
        return URL.createObjectURL(await response.blob());
      };
    } else if (lookup) {
      cacheKey = `file:${lookup}`;
      load = async () => {
        const response = await fileApi.getByName(lookup);
        return URL.createObjectURL(response.data);
      };
    }
    if (!load) return;
    let promise = mediaCache.get(cacheKey);
    if (!promise) {
      promise = load();
      mediaCache.set(cacheKey, promise);
    }
    try {
      part.embedded_url = await promise;
    } catch (error) {
      mediaCache.delete(cacheKey);
      console.error('Failed to resolve media:', cacheKey, error);
    }
  }

  async function resolveRecordMedia(records: ChatRecord[]): Promise<void> {
    const tasks: Promise<void>[] = [];
    for (const record of records) {
      for (const part of record.content?.message || []) {
        if (
          ['image', 'record', 'video'].includes(part.type) &&
          !part.embedded_url &&
          (part.attachment_id || part.stored_filename || part.filename)
        ) {
          tasks.push(resolvePartMedia(part));
        }
      }
    }
    await Promise.all(tasks);
  }

  // ---- history --------------------------------------------------------

  function attachThreads(records: ChatRecord[], threads: ChatThread[]): void {
    const byMessage = new Map<string, ChatThread[]>();
    for (const thread of threads) {
      const key = String(thread.parent_message_id);
      byMessage.set(key, [...(byMessage.get(key) || []), thread]);
    }
    for (const record of records) {
      record.threads =
        record.id == null ? [] : byMessage.get(String(record.id)) || [];
    }
  }

  function normalizeProject(value: unknown): SessionProjectRef | null {
    if (!value || typeof value !== 'object') return null;
    const project = value as Record<string, unknown>;
    if (
      typeof project.project_id !== 'string' ||
      typeof project.title !== 'string'
    ) {
      return null;
    }
    return {
      project_id: project.project_id,
      title: project.title,
      emoji: typeof project.emoji === 'string' ? project.emoji : undefined,
    };
  }

  async function loadSessionMessages(
    sessionId: string,
    resumeRuns = true,
    showLoading = true,
    preserveLoadedPages = false,
  ): Promise<void> {
    if (!sessionId) return;
    if (showLoading) loadingSessionId.value = sessionId;
    const epoch = (loadEpochs[sessionId] || 0) + 1;
    loadEpochs[sessionId] = epoch;
    try {
      const response = await chatApi.getSession(sessionId, {
        page: 1,
        page_size: 50,
      });
      if (response.data?.status !== 'ok') {
        throw new Error(response.data?.message || 'Failed to load messages');
      }
      const payload = response.data?.data || {};
      const records: ChatRecord[] = (payload.history || []).map(
        (record: Record<string, unknown>) => normalizeHistoryRecord(record),
      );
      attachThreads(records, payload.threads || []);
      await resolveRecordMedia(records);
      if (loadEpochs[sessionId] !== epoch) return;
      // A completion refresh must not replace a turn started mid-fetch.
      if (preserveLoadedPages && isSessionRunning(sessionId)) return;
      const previous = paginationBySession[sessionId];
      if (preserveLoadedPages && previous && previous.page > 1) {
        const refreshed = new Map(
          records
            .filter((record) => record.id != null)
            .map((record) => [String(record.id), record]),
        );
        const existing = messagesBySession[sessionId] || [];
        const existingIds = new Set(
          existing
            .filter((record) => record.id != null)
            .map((record) => String(record.id)),
        );
        messagesBySession[sessionId] = [
          ...existing.map(
            (record) => refreshed.get(String(record.id)) || record,
          ),
          ...records.filter(
            (record) =>
              record.id == null || !existingIds.has(String(record.id)),
          ),
        ];
        paginationBySession[sessionId] = {
          ...previous,
          total: Number(payload.total) || previous.total,
          loading: false,
          error: undefined,
        };
      } else {
        messagesBySession[sessionId] = records;
        paginationBySession[sessionId] = {
          page: Number(payload.page) || 1,
          pageSize: Number(payload.page_size) || 50,
          total: Number(payload.total) || records.length,
          hasMore: Boolean(payload.has_more),
          loading: false,
        };
      }
      sessionProjects[sessionId] = normalizeProject(payload.project);
      if (payload.session) sessionDetails[sessionId] = payload.session;
      loadedSessions[sessionId] = true;
      if (resumeRuns && Array.isArray(payload.active_runs)) {
        await restoreActiveRun(sessionId, payload.active_runs);
      }
    } catch (error) {
      if (loadEpochs[sessionId] !== epoch) return;
      console.error('Failed to load session messages:', error);
      messagesBySession[sessionId] = messagesBySession[sessionId] || [];
      const previous = paginationBySession[sessionId];
      paginationBySession[sessionId] = {
        page: previous?.page || 1,
        pageSize: previous?.pageSize || 50,
        total: previous?.total || messagesBySession[sessionId].length,
        hasMore: previous?.hasMore || false,
        loading: false,
        error: String((error as Error)?.message || error),
      };
    } finally {
      if (showLoading && loadingSessionId.value === sessionId) {
        loadingSessionId.value = null;
      }
    }
  }

  async function loadEarlierMessages(sessionId: string): Promise<void> {
    const state = paginationBySession[sessionId];
    if (!sessionId || !state?.hasMore || state.loading) return;
    const epoch = loadEpochs[sessionId] || 0;
    const nextPage = state.page + 1;
    state.loading = true;
    state.error = undefined;
    try {
      const response = await chatApi.getSession(sessionId, {
        page: nextPage,
        page_size: state.pageSize,
      });
      if (loadEpochs[sessionId] !== epoch) return;
      if (response.data?.status !== 'ok') {
        throw new Error(
          response.data?.message || 'Failed to load earlier messages',
        );
      }
      const payload = response.data?.data || {};
      const records: ChatRecord[] = (payload.history || []).map(
        (record: Record<string, unknown>) => normalizeHistoryRecord(record),
      );
      attachThreads(records, payload.threads || []);
      await resolveRecordMedia(records);
      if (loadEpochs[sessionId] !== epoch) return;
      const existing = messagesBySession[sessionId] || [];
      const existingIds = new Set(
        existing
          .filter((record) => record.id != null)
          .map((record) => String(record.id)),
      );
      messagesBySession[sessionId] = [
        ...records.filter(
          (record) => record.id == null || !existingIds.has(String(record.id)),
        ),
        ...existing,
      ];
      state.page = Number(payload.page) || nextPage;
      state.total = Number(payload.total) || state.total;
      state.hasMore = Boolean(payload.has_more);
    } catch (error) {
      if (loadEpochs[sessionId] !== epoch) return;
      state.error = String((error as Error)?.message || error);
    } finally {
      if (loadEpochs[sessionId] === epoch) state.loading = false;
    }
  }

  async function restoreActiveRun(
    sessionId: string,
    activeRuns: ActiveRun[],
  ): Promise<void> {
    const run = activeRuns[0];
    if (!run?.run_id || isSessionRunning(sessionId)) return;
    const turnId = run.turn_id || null;
    const records = (messagesBySession[sessionId] || []).filter(
      (record) =>
        !(
          turnId &&
          record.turn_id === turnId &&
          record.content.type === 'bot'
        ),
    );
    const botRecord = normalizeHistoryRecord({
      id: `active-run-${run.run_id}`,
      content: run.content || { type: 'bot', message: [] },
      turn_id: turnId,
      created_at: new Date().toISOString(),
    });
    botRecord.content.isLoading = botRecord.content.message.length === 0;
    records.push(botRecord);
    messagesBySession[sessionId] = records;
    const reactiveBot = records[records.length - 1];
    await resolveRecordMedia([reactiveBot]);
    startResumeStream(sessionId, run.run_id, reactiveBot);
  }

  // ---- local exchange / visibility -------------------------------------

  function stripUploadOnlyFields(part: MessagePart): MessagePart {
    const copied = { ...part };
    delete copied.path;
    return copied;
  }

  function createLocalExchange(sessionId: string, messageId: string, parts: MessagePart[]) {
    loadedSessions[sessionId] = true;
    messagesBySession[sessionId] = messagesBySession[sessionId] || [];
    const userRecord = reactive<ChatRecord>({
      id: `local-user-${messageId}`,
      created_at: new Date().toISOString(),
      content: { type: 'user', message: parts.map(stripUploadOnlyFields) },
    });
    const botRecord = reactive<ChatRecord>({
      id: `local-bot-${messageId}`,
      created_at: new Date().toISOString(),
      content: { type: 'bot', message: [], reasoning: '', isLoading: true },
    });
    const records = messagesBySession[sessionId];
    if (isSessionRunning(sessionId)) {
      // Follow-up while a reply streams: queue the user bubble before the
      // active bot bubble; the bot bubble appears when its run starts.
      const activeBots = Object.values(connections).filter(
        (connection) =>
          connection.sessionId === sessionId &&
          connection.botVisible &&
          records.includes(connection.botRecord),
      );
      const anchor = activeBots[activeBots.length - 1]?.botRecord;
      if (anchor) {
        records.splice(records.indexOf(anchor), 0, userRecord);
        deferredAnchors.set(botRecord, anchor);
      } else {
        records.push(userRecord);
      }
    } else {
      records.push(userRecord, botRecord);
    }
    return { userRecord, botRecord };
  }

  function ensureBotVisible(connection: Connection): void {
    const { botRecord, userRecord } = connection;
    const records =
      messagesBySession[connection.sessionId] ||
      (messagesBySession[connection.sessionId] = []);
    if (records.includes(botRecord)) {
      connection.botVisible = true;
      return;
    }
    if (!userRecord) {
      records.push(botRecord);
      connection.botVisible = true;
      return;
    }
    let anchor = connection.deferredBeforeBot;
    if (anchor) {
      for (const candidate of Object.values(connections)) {
        if (candidate.messageId === connection.messageId) break;
        if (
          candidate.sessionId === connection.sessionId &&
          candidate.deferredBeforeBot === connection.deferredBeforeBot &&
          candidate.botVisible &&
          records.includes(candidate.botRecord)
        ) {
          anchor = candidate.botRecord;
        }
      }
    }
    const anchorIndex = anchor ? records.indexOf(anchor) : -1;
    const userIndex = records.indexOf(userRecord);
    if (anchorIndex >= 0) records.splice(anchorIndex + 1, 0, botRecord);
    else if (userIndex >= 0) records.splice(userIndex + 1, 0, botRecord);
    else records.push(botRecord);
    connection.botVisible = true;
  }

  // ---- payload handling -------------------------------------------------

  function processPayload(
    connection: Connection,
    payload: unknown,
  ): StreamPayloadResult {
    const result = applyStreamPayload(connection.botRecord, payload);
    switch (result.type) {
      case 'follow_up_captured': {
        const target = Object.values(connections).find(
          (candidate) => candidate.runId === result.followUpTargetRunId,
        );
        const records = messagesBySession[connection.sessionId] || [];
        if (target && connection.userRecord) {
          const userIndex = records.indexOf(connection.userRecord);
          const targetIndex = records.indexOf(target.botRecord);
          if (targetIndex >= 0) {
            if (userIndex > targetIndex) {
              records.splice(userIndex, 1);
              records.splice(
                records.indexOf(target.botRecord),
                0,
                connection.userRecord,
              );
            } else if (userIndex < 0) {
              records.splice(targetIndex, 0, connection.userRecord);
            }
            connection.deferredBeforeBot = target.botRecord;
          } else if (userIndex < 0) {
            records.push(connection.userRecord);
          }
        }
        break;
      }
      case 'run_started':
        connection.runId = result.runId || connection.messageId;
        ensureBotVisible(connection);
        break;
      case 'user_message_saved':
        if (connection.userRecord && result.userSaved) {
          if (result.userSaved.id != null) {
            connection.userRecord.id = result.userSaved.id as string;
          }
          if (result.userSaved.created_at) {
            connection.userRecord.created_at = String(
              result.userSaved.created_at,
            );
          }
          if (result.userSaved.turn_id) {
            connection.userRecord.turn_id = String(result.userSaved.turn_id);
          }
        }
        break;
      case 'end':
        connection.completed = true;
        break;
      case 'session_id':
      case 'session_bound':
        break;
      default:
        ensureBotVisible(connection);
        if (result.mediaPart) {
          const part = result.mediaPart;
          void resolvePartMedia(part).then(() => {
            connection.botRecord.content.message.push(part);
            options.onStreamUpdate?.(connection.sessionId);
          });
        }
        if (result.snapshot) {
          void resolveRecordMedia([connection.botRecord]);
        }
    }
    return result;
  }

  async function readSseStream(
    body: ReadableStream<Uint8Array>,
    onPayload: (payload: unknown) => void,
  ): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const drained = drainSseFrames(buffer);
      buffer = drained.rest;
      for (const payload of drained.payloads) onPayload(payload);
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const payload of drainSseFrames(`${buffer}\n\n`).payloads) {
        onPayload(payload);
      }
    }
  }

  async function finishSseConnection(
    connection: Connection,
    aborted: boolean,
  ): Promise<void> {
    // connections is reactive: compare by abort identity, not object identity.
    if (connections[connection.messageId]?.abort !== connection.abort) return;
    delete connections[connection.messageId];
    if (
      !aborted &&
      !connection.completed &&
      !isSessionRunning(connection.sessionId)
    ) {
      // Stream ended without `end` (disconnect): reconcile with history,
      // which also resumes a still-running run server-side.
      await loadSessionMessages(connection.sessionId, true, false, true);
    }
    await options.onSessionsChanged?.();
  }

  function runSseRequest(
    connection: Connection,
    request: (signal: AbortSignal) => Promise<Response>,
    failureText: () => string,
  ): void {
    const abort = new AbortController();
    connection.abort = abort;
    connections[connection.messageId] = connection;
    void (async () => {
      try {
        const response = await request(abort.signal);
        if (!response.ok || !response.body) {
          throw new Error(`${failureText()} (${response.status})`);
        }
        const contentType = response.headers.get('content-type') || '';
        if (!contentType.includes('text/event-stream')) {
          const payload = await response.json().catch(() => null);
          throw new Error(payload?.message || failureText());
        }
        await readSseStream(response.body, (payload) => {
          processPayload(connection, payload);
          options.onStreamUpdate?.(connection.sessionId);
        });
      } catch (error) {
        if (!abort.signal.aborted) {
          ensureBotVisible(connection);
          appendError(connection.botRecord, error, 'connection_error');
          console.error('Chat stream failed:', error);
        }
      } finally {
        await finishSseConnection(connection, abort.signal.aborted);
      }
    })();
  }

  // ---- send paths --------------------------------------------------------

  function sendMessageStream(send: SendOptions): void {
    if (send.transport === 'websocket') {
      startWebSocketStream(send);
      return;
    }
    const connection: Connection = {
      sessionId: send.sessionId,
      messageId: send.messageId,
      transport: 'sse',
      botRecord: send.botRecord,
      userRecord: send.userRecord,
      botVisible:
        messagesBySession[send.sessionId]?.includes(send.botRecord) ?? false,
      deferredBeforeBot: deferredAnchors.get(send.botRecord),
    };
    runSseRequest(
      connection,
      (signal) =>
        fetchWithAuth(chatApi.sendStreamUrl(), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            session_id: send.sessionId,
            message: send.parts.map(partToPayload),
            flags: buildChatRequestFlags(
              send.enableStreaming ?? true,
              send.enableReasoning ?? true,
            ),
            locale: getLocale(),
            selected_provider: send.selectedProvider || '',
            selected_model: send.selectedModel || '',
            _skip_user_history: send.skipUserHistory ?? false,
            _turn_id: send.turnId || undefined,
          }),
          signal,
        }),
      options.connectionErrorText,
    );
  }

  function sendButtonInteraction(
    sessionId: string,
    sourceMessageId: string | number | undefined,
    callbackData: string,
  ): void {
    if (!sessionId || !callbackData) return;
    const messageId = newId();
    const botRecord = reactive<ChatRecord>({
      id: `local-button-bot-${messageId}`,
      created_at: new Date().toISOString(),
      content: { type: 'bot', message: [], reasoning: '', isLoading: true },
    });
    sendMessageStream({
      sessionId,
      messageId,
      parts: [
        {
          type: 'button_interaction',
          callback_data: callbackData,
          source_message_id: sourceMessageId,
        },
      ],
      transport: 'sse',
      botRecord,
      skipUserHistory: true,
    });
  }

  async function regenerateMessage(
    sessionId: string,
    botRecord: ChatRecord,
    selectedProvider = '',
    selectedModel = '',
    enableStreaming = true,
    enableReasoning = true,
  ): Promise<void> {
    if (!sessionId || botRecord.id == null) return;
    const targetMessageId = botRecord.id;
    const records = messagesBySession[sessionId] || [];
    const targetIndex = records.indexOf(botRecord);
    const userRecord = records
      .slice(0, targetIndex)
      .reverse()
      .find(
        (record) =>
          record.content.type === 'user' &&
          record.turn_id === botRecord.turn_id,
      );
    if (targetIndex >= 0) {
      messagesBySession[sessionId] = records.slice(0, targetIndex + 1);
    }
    botRecord.id = `local-regenerate-${Date.now()}`;
    botRecord.created_at = new Date().toISOString();
    botRecord.content = {
      type: 'bot',
      message: [],
      reasoning: '',
      isLoading: true,
    };
    botRecord.threads = [];
    const connection: Connection = {
      sessionId,
      messageId: String(botRecord.id),
      transport: 'sse',
      botRecord,
      userRecord,
      botVisible: true,
    };
    runSseRequest(
      connection,
      (signal) =>
        fetchWithAuth(chatApi.regenerateMessageUrl(sessionId, targetMessageId), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            selected_provider: selectedProvider,
            selected_model: selectedModel,
            flags: buildChatRequestFlags(enableStreaming, enableReasoning),
            locale: getLocale(),
          }),
          signal,
        }),
      options.connectionErrorText,
    );
  }

  async function editMessage(
    sessionId: string,
    record: ChatRecord,
    editedText: string,
  ): Promise<{ needsRegenerate: boolean; truncatedAfterMessage: boolean }> {
    if (!sessionId || record.id == null) {
      return { needsRegenerate: false, truncatedAfterMessage: false };
    }
    const message = record.content.message.map((part) => ({ ...part }));
    let replaced = false;
    for (const part of message) {
      if (part.type === 'plain') {
        part.text = editedText;
        replaced = true;
        break;
      }
    }
    if (!replaced && editedText) message.push({ type: 'plain', text: editedText });
    const response = await chatApi.updateMessage(sessionId, record.id, {
      content: { ...record.content, message } as unknown as Record<
        string,
        unknown
      >,
    });
    const payload = response.data?.data || {};
    if (payload.message) {
      Object.assign(record, normalizeHistoryRecord(payload.message));
      await resolveRecordMedia([record]);
    }
    if (payload.truncated_after_message) {
      const records = messagesBySession[sessionId] || [];
      const index = records.findIndex(
        (item) => String(item.id) === String(record.id),
      );
      if (index >= 0) messagesBySession[sessionId] = records.slice(0, index + 1);
      const pagination = paginationBySession[sessionId];
      if (pagination?.hasMore) {
        // Deleting later rows shifts OFFSET pages; restart paging.
        pagination.page = 0;
        pagination.error = undefined;
      }
    }
    return {
      needsRegenerate: Boolean(payload.needs_regenerate),
      truncatedAfterMessage: Boolean(payload.truncated_after_message),
    };
  }

  function continueEditedMessage(
    sessionId: string,
    sourceRecord: ChatRecord,
    selectedProvider = '',
    selectedModel = '',
    enableStreaming = true,
    enableReasoning = true,
  ): void {
    if (!sessionId) return;
    const messageId = newId();
    const botRecord = reactive<ChatRecord>({
      id: `local-edited-bot-${messageId}`,
      created_at: new Date().toISOString(),
      content: { type: 'bot', message: [], reasoning: '', isLoading: true },
    });
    messagesBySession[sessionId] = messagesBySession[sessionId] || [];
    messagesBySession[sessionId].push(botRecord);
    sendMessageStream({
      sessionId,
      messageId,
      parts: sourceRecord.content.message.map(stripUploadOnlyFields),
      transport: 'sse',
      enableStreaming,
      enableReasoning,
      selectedProvider,
      selectedModel,
      botRecord,
      skipUserHistory: true,
      turnId: sourceRecord.turn_id || null,
    });
  }

  async function stopSession(sessionId: string): Promise<void> {
    if (!sessionId) return;
    await chatApi.stopSession(sessionId);
  }

  // ---- resume stream ------------------------------------------------------

  function startResumeStream(
    sessionId: string,
    runId: string,
    botRecord: ChatRecord,
  ): void {
    const abort = new AbortController();
    const connection: Connection = {
      sessionId,
      messageId: runId,
      runId,
      transport: 'sse',
      abort,
      botRecord,
      botVisible: true,
    };
    connections[runId] = connection;
    void (async () => {
      let receivedEnd = false;
      let lastError: unknown = null;
      for (let attempt = 0; attempt < 5 && !abort.signal.aborted; attempt++) {
        let retryable = true;
        try {
          const response = await fetchWithAuth(
            chatApi.resumeRunStreamUrl(runId),
            { headers: { Accept: 'text/event-stream' }, signal: abort.signal },
          );
          const contentType = response.headers.get('content-type') || '';
          if (
            !response.ok ||
            !response.body ||
            !contentType.includes('text/event-stream')
          ) {
            retryable = response.status >= 500;
            throw new Error(`Resume stream failed: ${response.status}`);
          }
          await readSseStream(response.body, (payload) => {
            const result = processPayload(connection, payload);
            if (result.type === 'end') receivedEnd = true;
            options.onStreamUpdate?.(sessionId);
          });
          if (receivedEnd) break;
          lastError = new Error('Resume stream closed before completion.');
        } catch (error) {
          if (abort.signal.aborted) return;
          lastError = error;
        }
        if (!retryable || attempt === 4 || abort.signal.aborted) break;
        await new Promise<void>((resolve) => {
          const timeout = window.setTimeout(resolve, 250 * 2 ** attempt);
          abort.signal.addEventListener(
            'abort',
            () => {
              window.clearTimeout(timeout);
              resolve();
            },
            { once: true },
          );
        });
      }
      if (!receivedEnd && lastError && !abort.signal.aborted) {
        console.error('Resume chat stream failed:', lastError);
      }
      if (connections[runId]?.abort === abort) delete connections[runId];
      if (!abort.signal.aborted) {
        if (!isSessionRunning(sessionId)) {
          await loadSessionMessages(sessionId, true, false, true);
        }
        await options.onSessionsChanged?.();
      }
    })();
  }

  // ---- WebSocket transport -------------------------------------------------

  function wsConnections(sessionId: string, ws?: WebSocket): Connection[] {
    return Object.values(connections).filter(
      (connection) =>
        connection.sessionId === sessionId &&
        connection.transport === 'websocket' &&
        (!ws || connection.ws === ws),
    );
  }

  function getOrCreateWebSocket(sessionId: string): WebSocket {
    const existing = chatWebSockets[sessionId];
    if (
      existing &&
      (existing.readyState === WebSocket.OPEN ||
        existing.readyState === WebSocket.CONNECTING)
    ) {
      return existing;
    }
    const token = getSessionToken() || '';
    // Auth travels as a subprotocol, never in the query string.
    const ws = new WebSocket(
      chatApi.unifiedWebSocketUrl(),
      token ? [`mohobot.bearer.${token}`] : undefined,
    );
    chatWebSockets[sessionId] = ws;
    ws.onmessage = (event) => handleWebSocketMessage(sessionId, event);
    ws.onerror = () => {
      for (const connection of wsConnections(sessionId, ws)) {
        connection.errorShown = true;
        ensureBotVisible(connection);
        appendError(
          connection.botRecord,
          options.connectionErrorText(),
          'connection_error',
        );
      }
    };
    ws.onclose = async () => {
      if (chatWebSockets[sessionId] === ws) delete chatWebSockets[sessionId];
      const affected = wsConnections(sessionId, ws);
      for (const connection of affected) {
        if (
          !connection.completed &&
          !connection.errorShown &&
          !closingWebSockets.has(ws)
        ) {
          ensureBotVisible(connection);
          appendError(
            connection.botRecord,
            options.closedErrorText(),
            'connection_error',
          );
        }
        delete connections[connection.messageId];
      }
      if (affected.length) await options.onSessionsChanged?.();
    };
    return ws;
  }

  function startWebSocketStream(send: SendOptions): void {
    const ws = getOrCreateWebSocket(send.sessionId);
    const connection: Connection = {
      sessionId: send.sessionId,
      messageId: send.messageId,
      transport: 'websocket',
      ws,
      botRecord: send.botRecord,
      userRecord: send.userRecord,
      completed: false,
      errorShown: false,
      botVisible:
        messagesBySession[send.sessionId]?.includes(send.botRecord) ?? false,
      deferredBeforeBot: deferredAnchors.get(send.botRecord),
    };
    connections[send.messageId] = connection;
    const payload = {
      ct: 'chat',
      t: 'send',
      session_id: send.sessionId,
      message_id: send.messageId,
      message: send.parts.map(partToPayload),
      flags: buildChatRequestFlags(
        send.enableStreaming ?? true,
        send.enableReasoning ?? true,
      ),
      locale: getLocale(),
      selected_provider: send.selectedProvider || '',
      selected_model: send.selectedModel || '',
    };
    const deliver = () => {
      const current = connections[send.messageId];
      if (
        current?.transport !== 'websocket' ||
        current.messageId !== send.messageId ||
        current.ws !== ws
      ) {
        return;
      }
      try {
        ws.send(JSON.stringify(payload));
      } catch (error) {
        current.errorShown = true;
        ensureBotVisible(current);
        appendError(
          current.botRecord,
          options.connectionErrorText(),
          'connection_error',
        );
        console.error('Failed to send WebSocket payload:', error);
        void finishWebSocketStream(send.sessionId, send.messageId);
      }
    };
    if (ws.readyState === WebSocket.OPEN) deliver();
    else if (ws.readyState === WebSocket.CONNECTING) {
      ws.addEventListener('open', deliver, { once: true });
    } else {
      void finishWebSocketStream(send.sessionId, send.messageId);
    }
  }

  function handleWebSocketMessage(sessionId: string, event: MessageEvent): void {
    try {
      const payload = JSON.parse(String(event.data));
      const payloadMessageId =
        payload?.message_id == null ? '' : String(payload.message_id);
      let connection = payloadMessageId
        ? connections[payloadMessageId]
        : undefined;
      if (!connection) connection = wsConnections(sessionId)[0];
      if (connection?.transport !== 'websocket') return;
      const result = processPayload(connection, payload);
      options.onStreamUpdate?.(sessionId);
      if (result.type === 'end') {
        void finishWebSocketStream(sessionId, connection.messageId);
      }
    } catch (error) {
      console.error('Failed to parse WebSocket payload:', error);
    }
  }

  async function finishWebSocketStream(
    sessionId: string,
    messageId: string,
  ): Promise<void> {
    const connection = connections[messageId];
    if (
      connection?.transport !== 'websocket' ||
      connection.messageId !== messageId ||
      connection.sessionId !== sessionId
    ) {
      return;
    }
    // (identity via messageId+sessionId; reactive proxies break ===)
    connection.completed = true;
    delete connections[messageId];
    await options.onSessionsChanged?.();
  }

  // ---- plugin view actions ---------------------------------------------------

  /**
   * Run one plugin-view action: POST /chat/views/{id}/actions streams
   * ui_action_result (the receipt) plus normal chat payloads, which land
   * in a fresh bot bubble. If the stream drops before the receipt, the
   * outcome is polled once from .../actions/{interaction_id}.
   */
  function runViewAction(
    viewId: string,
    input: ViewActionInput,
  ): Promise<ViewReceipt> {
    const sessionId = options.currentSessionId.value;
    const botRecord = reactive<ChatRecord>({
      id: `local-view-${input.interaction_id}`,
      created_at: new Date().toISOString(),
      content: { type: 'bot', message: [], reasoning: '', isLoading: true },
    });
    const connection: Connection = {
      sessionId,
      messageId: input.interaction_id,
      transport: 'sse',
      botRecord,
      botVisible: false,
    };
    return new Promise<ViewReceipt>((resolve, reject) => {
      let acknowledged = false;
      let messageSaved = false;
      const receive = (payload: { type?: string; data?: unknown }) => {
        if (payload.type === 'ui_action_result') {
          acknowledged = true;
          resolve(payload.data as ViewReceipt);
          return;
        }
        const result = processPayload(connection, payload);
        if (result.type === 'message_saved') messageSaved = true;
        if (connection.botVisible) {
          connections[connection.messageId] = connection;
          options.onStreamUpdate?.(sessionId);
        }
      };
      void (async () => {
        try {
          const response = await fetchWithAuth(
            `/api/v1/chat/views/${encodeURIComponent(viewId)}/actions`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(input),
            },
          );
          if (
            !response.headers.get('content-type')?.includes('text/event-stream')
          ) {
            const result = await response.json().catch(() => ({}));
            if (!response.ok) {
              throw Object.assign(
                new Error(result.message || 'View action failed.'),
                {
                  code:
                    response.status === 422
                      ? 'INVALID_INPUT'
                      : 'ACTION_FAILED',
                },
                result,
              );
            }
            acknowledged = true;
            resolve(result as ViewReceipt);
            return;
          }
          if (!response.ok || !response.body) {
            throw new Error('View action stream unavailable.');
          }
          await readSseStream(response.body, (payload) =>
            receive(payload as { type?: string; data?: unknown }),
          );
          if (!acknowledged) {
            const status = await fetchWithAuth(
              `/api/v1/chat/views/${encodeURIComponent(viewId)}/actions/${encodeURIComponent(input.interaction_id)}`,
            );
            const outcome = await status.json().catch(() => ({}));
            if (status.ok) resolve(outcome as ViewReceipt);
            else {
              throw Object.assign(
                new Error(outcome.message || 'The action outcome is unknown.'),
                outcome,
              );
            }
          }
        } catch (error) {
          if (!acknowledged) reject(error);
          else {
            processPayload(connection, {
              type: 'error',
              data: String((error as Error).message),
            });
          }
        } finally {
          delete connections[connection.messageId];
          if (messageSaved) void options.onSessionsChanged?.();
        }
      })();
    });
  }

  function cleanupConnections(): void {
    for (const connection of Object.values(connections)) {
      connection.abort?.abort();
    }
    for (const ws of Object.values(chatWebSockets)) {
      closingWebSockets.add(ws);
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
        ws.close();
      }
    }
    for (const key of Object.keys(connections)) delete connections[key];
    for (const key of Object.keys(chatWebSockets)) delete chatWebSockets[key];
    for (const promise of mediaCache.values()) {
      promise.then((url) => URL.revokeObjectURL(url)).catch(() => {});
    }
    mediaCache.clear();
  }

  return {
    messagesBySession,
    loadedSessions,
    sessionDetails,
    sessionProjects,
    paginationBySession,
    activeMessages,
    loadingMessages,
    isSessionRunning,
    isMessageStreaming,
    loadSessionMessages,
    loadEarlierMessages,
    createLocalExchange,
    sendMessageStream,
    sendButtonInteraction,
    editMessage,
    continueEditedMessage,
    regenerateMessage,
    stopSession,
    runViewAction,
    resolveRecordMedia,
    cleanupConnections,
  };
}
